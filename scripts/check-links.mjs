#!/usr/bin/env node
// Checks the links in the list and says what each one did.
//
//   node scripts/check-links.mjs --all              every link (the scheduled run)
//   node scripts/check-links.mjs --base <sha>       only the links a pull request adds
//
// A pull request adds links that strangers chose, so this fetches defensively:
// only http and https, never a host inside a private network, a timeout on
// every request, a cap on anything it reads, and no more than a few requests at
// once. It never reads a page body, only the answer.
//
// Not every answer is a verdict about the project. A 403 or a 429 is the site
// talking to a robot, so it is reported as blocked and does not fail the run. A
// 404, a domain that no longer resolves, a redirect to a login page or a link
// that never answered are verdicts about the link, and those fail.

import { readFileSync, writeFileSync } from 'node:fs'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { allEntries, changesSince, normaliseUrl, parseReadme, readArgs } from './readme.mjs'

const README = 'README.md'
const USER_AGENT = 'awesome-blood-link-check (+https://github.com/iambsp/awesome-blood)'
const TIMEOUT_MS = 12000
const MAX_BYTES = 512 * 1024
const MAX_REDIRECTS = 5
const CONCURRENCY = 6
const MAX_SECONDS = 15 * 60
const POLITE_DELAY_MS = 100

// Verdicts that mean a reader would have a bad time. Everything else is either
// fine or the site declining to talk to a robot.
const HARD = new Set(['dead', 'unreachable', 'login_wall', 'bad_url', 'insecure', 'timeout'])

const EXPLANATIONS = {
  ok: 'answered normally',
  dead: 'is gone: the page answered 404 or 410, or the domain no longer resolves',
  unreachable: 'could not be reached: the connection was refused, dropped, or failed TLS',
  login_wall: 'wants a sign-in before it shows anything, so a reader cannot see the project',
  timeout: 'did not answer in time, twice',
  blocked: 'answered 401, 403 or 451 to this checker; a browser may still work, so it is not counted as dead',
  rate_limited: 'rate limited this checker (429); not a verdict about the link',
  server_error: 'answered with a server error; often temporary, so not counted as dead',
  bad_url: 'is not a link this checker will fetch',
  too_large: 'answered, but the response was larger than the checker will read'
}

// A redirect to one of these is a sign-in page, not the project.
const LOGIN_HOSTS = [
  /^accounts\.google\.com$/i,
  /^login\.microsoftonline\.com$/i,
  /^login\.live\.com$/i,
  /^.*\.auth0\.com$/i,
  /^.*\.okta\.com$/i,
  /^.*\.onelogin\.com$/i,
  /^.*\.duosecurity\.com$/i,
  /^.*\.jumpcloud\.com$/i
]
const LOGIN_PATH = /\/(login|log-in|signin|sign-in|auth|sso|session|oauth)(\/|$)/i

function isPrivateAddress(address) {
  if (isIP(address) === 4) {
    const [a, b] = address.split('.').map(Number)
    return (
      a === 0 || a === 10 || a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a >= 224
    )
  }
  const lower = address.toLowerCase()
  return (
    lower === '::' || lower === '::1' ||
    lower.startsWith('fc') || lower.startsWith('fd') ||
    lower.startsWith('fe80') ||
    lower.startsWith('::ffff:127') || lower.startsWith('::ffff:169.254')
  )
}

// Refuses to fetch anything that points back inside the network the job runs in.
async function blockedHost(hostname) {
  const name = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (name === 'localhost' || name.endsWith('.localhost') || name.endsWith('.local') || name.endsWith('.internal')) {
    return `${name} is a local name`
  }
  if (isIP(name)) return isPrivateAddress(name) ? `${name} is a private address` : null
  try {
    const addresses = await lookup(name, { all: true, verbatim: true })
    const bad = addresses.find(entry => isPrivateAddress(entry.address))
    return bad ? `${name} resolves to ${bad.address}` : null
  } catch {
    return null
  }
}

function looksLikeLogin(url) {
  try {
    const parsed = new URL(url)
    if (LOGIN_HOSTS.some(pattern => pattern.test(parsed.hostname))) return true
    return LOGIN_PATH.test(parsed.pathname)
  } catch {
    return false
  }
}

// Reads at most MAX_BYTES, then stops. The list never needs a page body, so in
// practice this only ever cancels the stream.
async function drain(response) {
  if (!response.body) return { truncated: false }
  const length = Number(response.headers.get('content-length') ?? '0')
  if (length > MAX_BYTES) {
    await response.body.cancel().catch(() => {})
    return { truncated: true, bytes: length }
  }
  const reader = response.body.getReader()
  let bytes = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > MAX_BYTES) {
        await reader.cancel().catch(() => {})
        return { truncated: true, bytes }
      }
    }
  } finally {
    reader.releaseLock?.()
  }
  return { truncated: false, bytes }
}

function verdictFor(status, finalUrl, originalUrl, headers) {
  if (headers.get('cf-mitigated') === 'challenge') {
    return { verdict: 'blocked', note: 'the site served a bot challenge' }
  }
  if (status === 401 || status === 407) return { verdict: 'login_wall', note: `HTTP ${status}` }
  if (status === 403 || status === 451) return { verdict: 'blocked', note: `HTTP ${status}` }
  if (status === 429) return { verdict: 'rate_limited', note: 'HTTP 429' }
  if (status === 404 || status === 410) return { verdict: 'dead', note: `HTTP ${status}` }
  if (status >= 500) return { verdict: 'server_error', note: `HTTP ${status}` }
  if (status >= 200 && status < 300) {
    if (finalUrl !== originalUrl && looksLikeLogin(finalUrl)) {
      return { verdict: 'login_wall', note: `redirected to ${finalUrl}` }
    }
    return { verdict: 'ok', note: finalUrl === originalUrl ? 'HTTP 200' : `HTTP 200 after redirect to ${finalUrl}` }
  }
  if (status >= 300 && status < 400) return { verdict: 'unreachable', note: `HTTP ${status} without a usable redirect` }
  return { verdict: 'unreachable', note: `HTTP ${status}` }
}

async function once(url) {
  let current = url
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    let parsed
    try {
      parsed = new URL(current)
    } catch {
      return { verdict: 'bad_url', note: 'not a URL' }
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { verdict: 'bad_url', note: `uses ${parsed.protocol}` }
    }
    if (parsed.username || parsed.password) {
      return { verdict: 'bad_url', note: 'carries a username or password' }
    }
    const blocked = await blockedHost(parsed.hostname)
    if (blocked) return { verdict: 'bad_url', note: blocked }

    let response
    try {
      response = await fetch(current, {
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml,*/*;q=0.8' }
      })
    } catch (error) {
      const code = error?.cause?.code ?? error?.code ?? ''
      if (
        error?.name === 'TimeoutError' || error?.name === 'AbortError' ||
        code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'UND_ERR_HEADERS_TIMEOUT'
      ) {
        return { verdict: 'timeout', note: `no answer within ${TIMEOUT_MS / 1000}s` }
      }
      if (code === 'ENOTFOUND' || code === 'ECONNREFUSED' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH' || code === 'ECONNRESET') {
        return { verdict: 'dead', note: `the domain does not answer (${code})` }
      }
      if (/CERT|TLS|SSL/i.test(code) || /certificate/i.test(error?.message ?? '')) {
        return { verdict: 'insecure', note: `TLS failed (${code || error.message})` }
      }
      return { verdict: 'unreachable', note: error?.message ?? 'request failed' }
    }

    if (response.status >= 300 && response.status < 400 && response.headers.get('location')) {
      const next = new URL(response.headers.get('location'), current).toString()
      await response.body?.cancel().catch(() => {})
      current = next
      continue
    }

    const size = await drain(response)
    const result = verdictFor(response.status, current, url, response.headers)
    if (size.truncated && result.verdict === 'ok') {
      return { verdict: 'ok', note: `${result.note}; body over ${Math.round(MAX_BYTES / 1024)} KB, not read` }
    }
    return { ...result, finalUrl: current }
  }
  return { verdict: 'unreachable', note: `more than ${MAX_REDIRECTS} redirects` }
}

// One retry, because a single slow answer is not a verdict.
async function check(url) {
  let result = await once(url)
  if (result.verdict === 'timeout' || result.verdict === 'server_error') {
    await new Promise(resolve => setTimeout(resolve, 1500))
    const second = await once(url)
    if (second.verdict === 'ok' || second.verdict === 'blocked') return second
    result = second
  }
  return result
}

function writeReports(results, mode) {
  const counts = {}
  for (const result of results) counts[result.verdict] = (counts[result.verdict] ?? 0) + 1

  const failing = results.filter(result => HARD.has(result.verdict))
  const order = ['dead', 'unreachable', 'login_wall', 'timeout', 'insecure', 'bad_url', 'blocked', 'rate_limited', 'server_error']

  const lines = [
    `Checked ${results.length} links (${mode}).`,
    Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([verdict, count]) => `${count} ${verdict}`).join(', '),
    ''
  ]

  if (failing.length === 0) {
    lines.push('Every link answered, or the site declined to talk to a robot rather than being gone.')
  } else {
    lines.push(`${failing.length} link${failing.length === 1 ? '' : 's'} need${failing.length === 1 ? 's' : ''} a look:`, '')
    for (const verdict of order) {
      if (!HARD.has(verdict)) continue
      const group = results.filter(result => result.verdict === verdict)
      if (group.length === 0) continue
      lines.push(`**${verdict}** — ${EXPLANATIONS[verdict]}`)
      for (const item of group) {
        const where = item.section ? `${item.name} (${item.section})` : item.name
        lines.push(`- ${item.url} — ${where}${item.note ? ` — ${item.note}` : ''}`)
      }
      lines.push('')
    }
  }

  const soft = results.filter(result => !HARD.has(result.verdict) && result.verdict !== 'ok')
  if (soft.length > 0) {
    lines.push('Reported but not counted as failures:', '')
    for (const item of soft) {
      lines.push(`- ${item.verdict}: ${item.url}${item.note ? ` — ${item.note}` : ''}`)
    }
    lines.push('')
  }

  writeFileSync('link-report.txt', `${lines.join('\n')}\n`)
  writeFileSync('link-report.json', `${JSON.stringify({ mode, checked: results.length, counts, results }, null, 2)}\n`)
  console.log(lines.join('\n'))
  return failing.length
}

async function main() {
  const args = readArgs(process.argv.slice(2))
  if (args.help) {
    console.log('node scripts/check-links.mjs [--all | --base <sha>]')
    return 0
  }

  const parsed = parseReadme(readFileSync(README, 'utf8'))
  let entries = allEntries(parsed)

  if (args.base) {
    const added = changesSince(args.base)
    const wanted = new Set(added.entries.map(item => normaliseUrl(item.url)))
    entries = entries.filter(entry => wanted.has(normaliseUrl(entry.url)))
  }

  // One check per link, keeping the first entry that names it.
  const byUrl = new Map()
  for (const entry of entries) {
    const key = normaliseUrl(entry.url)
    if (!byUrl.has(key)) byUrl.set(key, entry)
  }

  const queue = [...byUrl.values()]
  const results = []
  const deadline = Date.now() + MAX_SECONDS * 1000

  async function worker() {
    while (queue.length > 0) {
      if (Date.now() > deadline) return
      const entry = queue.shift()
      const result = await check(entry.url)
      results.push({ url: entry.url, name: entry.name, section: entry.section, ...result })
      process.stdout.write(`${result.verdict.padEnd(12)} ${entry.url}\n`)
      await new Promise(resolve => setTimeout(resolve, POLITE_DELAY_MS))
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, worker))

  if (queue.length > 0) {
    console.error(`Stopped after ${MAX_SECONDS / 60} minutes with ${queue.length} link(s) unchecked.`)
  }

  const mode = args.base ? `the links this pull request adds, base ${args.base.slice(0, 7)}` : 'every link in the list'
  const failing = writeReports(results, mode)
  return failing > 0 ? 1 : 0
}

main().then(code => process.exit(code)).catch(error => {
  console.error(error)
  process.exit(2)
})
