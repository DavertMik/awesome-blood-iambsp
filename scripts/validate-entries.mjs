#!/usr/bin/env node
// Checks the list against the rules in CONTRIBUTING.md.
//
//   node scripts/validate-entries.mjs --all              the whole list
//   node scripts/validate-entries.mjs --base <sha>       only the entries a pull request adds
//   node scripts/validate-entries.mjs --network ...      also check the repository behind each entry
//
// The structure checks need no network and always run. The repository checks
// ask GitHub whether the project still exists, whether it is archived, whether
// it has been touched in the last year, and — for anything that claims to be
// written in Blood — whether it actually contains Blood source.
//
// Exit code 1 means the list breaks a rule. Every message says which line and
// what to change, because the person reading it is usually a contributor who
// cannot see this script.

import { readFileSync } from 'node:fs'
import {
  TOOLING_SECTION,
  allEntries,
  anchor,
  changesSince,
  entrySections,
  githubRepo,
  normaliseUrl,
  parseReadme,
  requiresBloodSource,
  readArgs,
  sortKey
} from './readme.mjs'

const README = 'README.md'
const YEAR_MS = 365 * 24 * 60 * 60 * 1000
const API = 'https://api.github.com'
const CONCURRENCY = 6

const problems = []
const notes = []

function problem(line, message) {
  problems.push({ line, message })
}

function note(message) {
  notes.push(message)
}

function format(line, message) {
  return `${README}:${line}: ${message}`
}

// ---------------------------------------------------------------- structure

function checkStructure(entries, parsed, added) {
  const isAdded = entry => !added || added.has(entry.line)

  // Entries are one line each, in the form the list uses.
  for (const section of entrySections(parsed)) {
    // A section may open with a line of prose before its first entry; a stray
    // line after that is a broken entry.
    const blurb = section.entries.length > 0
      ? section.strays.filter(stray => stray.line < section.entries[0].line)
      : section.strays
    if (blurb.length > 0) section.strays = section.strays.filter(stray => !blurb.includes(stray))
    for (const stray of section.strays) {
      if (added && !added.has(stray.line)) continue
      problem(
        stray.line,
        `not an entry: every entry is one line, "- [Name](link) - What it does." ` +
        `(found "${stray.text.slice(0, 60)}${stray.text.length > 60 ? '…' : ''}" under "${section.title}")`
      )
    }
  }

  const seen = new Map()
  for (const entry of entries) {
    const key = normaliseUrl(entry.url)
    if (!seen.has(key)) seen.set(key, entry)
  }

  for (const entry of entries) {
    if (!isAdded(entry)) continue
    if (!entry.description.endsWith('.')) {
      problem(entry.line, `"${entry.name}" does not end with a full stop`)
    }

    if (!isAdded(entry)) continue
    const key = normaliseUrl(entry.url)
    const first = seen.get(key)
    if (first && first.line !== entry.line) {
      problem(entry.line, `"${entry.name}" links to the same place as "${first.name}" on line ${first.line}: ${entry.url}`)
    }
  }

  // Alphabetical inside a section.
  for (const section of entrySections(parsed)) {
    let previous = null
    for (const entry of section.entries) {
      if (previous && previous.key > sortKey(entry.name) && isAdded(entry)) {
        problem(
          entry.line,
          `"${entry.name}" comes before "${previous.name}" but sorts after it; ` +
          `"${section.title}" is alphabetical`
        )
      }
      previous = { name: entry.name, key: sortKey(entry.name) }
    }
  }

  // Sections and Contents agree with each other.
  const headings = new Map()
  for (const section of parsed.sections) headings.set(anchor(section.title), section)

  for (const item of parsed.contents) {
    const target = item.anchor.replace(/^#/, '')
    if (!headings.has(target)) {
      problem(item.line, `Contents links to "#${target}" but no section has that heading`)
    }
  }

  const listed = new Set(parsed.contents.map(item => item.anchor.replace(/^#/, '')))
  for (const section of entrySections(parsed)) {
    if (section.entries.length > 0 && !listed.has(anchor(section.title))) {
      problem(section.line, `section "${section.title}" has entries but is not in the Contents`)
    }
  }

  // The two categories, structurally: tooling says what it is written in.
  for (const entry of entries) {
    if (entry.section !== TOOLING_SECTION) continue
    if (!isAdded(entry)) continue
    if (!/\bwritten in\b/i.test(entry.description)) {
      problem(
        entry.line,
        `"${entry.name}" is in ${TOOLING_SECTION}, so its description has to say what it is written in ` +
        `(for example "; written in Node.js")`
      )
    }
  }
}

// ---------------------------------------------------------------- repository

function token() {
  return process.env.GITHUB_TOKEN || process.env.GH_TOKEN || ''
}

async function api(path) {
  const headers = {
    accept: 'application/vnd.github+json',
    'user-agent': 'awesome-blood-entry-check'
  }
  if (token()) headers.authorization = `Bearer ${token()}`

  const response = await fetch(`${API}${path}`, {
    headers,
    signal: AbortSignal.timeout(20000)
  })

  const remaining = response.headers.get('x-ratelimit-remaining')
  if (remaining === '0') {
    const reset = response.headers.get('x-ratelimit-reset')
    throw Object.assign(new Error('rate limited'), { rateLimited: true, reset })
  }

  return response
}

// What GitHub says about one repository link, in the terms the rules use.
async function inspectRepo(entry) {
  const repo = githubRepo(entry.url)
  if (!repo) {
    return { verdict: 'skipped', detail: 'not a repository link, so the repository checks do not apply' }
  }

  const slug = `${repo.owner}/${repo.repo}`
  let response
  try {
    response = await api(`/repos/${slug}`)
  } catch (error) {
    if (error.rateLimited) throw error
    return { verdict: 'unreachable', detail: `GitHub could not be reached for ${slug}` }
  }

  if (response.status === 404) {
    return { verdict: 'gone', detail: `${slug} does not exist: deleted, renamed, or private` }
  }
  if (response.status === 451) {
    return { verdict: 'blocked', detail: `${slug} is unavailable for legal reasons` }
  }
  if (!response.ok) {
    return { verdict: 'unreachable', detail: `GitHub answered ${response.status} for ${slug}` }
  }

  const data = await response.json()

  if (data.archived) {
    return { verdict: 'archived', detail: `${slug} is archived: it comes off the list, or stays with "archived" in its description` }
  }

  const pushed = Date.parse(data.pushed_at ?? '')
  if (Number.isFinite(pushed) && Date.now() - pushed > YEAR_MS) {
    const days = Math.round((Date.now() - pushed) / (24 * 60 * 60 * 1000))
    return { verdict: 'stale', detail: `${slug} has not been touched in ${days} days, which is over a year` }
  }

  // Written in Blood has to mean the repository contains Blood source.
  if (!requiresBloodSource(entry.section)) {
    return { verdict: 'ok', detail: `${slug} is alive` }
  }

  let tree
  try {
    tree = await api(`/repos/${slug}/git/trees/${encodeURIComponent(data.default_branch)}?recursive=1`)
  } catch (error) {
    if (error.rateLimited) throw error
    return { verdict: 'unverified', detail: `could not read the file tree of ${slug}` }
  }

  if (!tree.ok) {
    return { verdict: 'unverified', detail: `could not read the file tree of ${slug} (HTTP ${tree.status})` }
  }

  const listing = await tree.json()
  const paths = (listing.tree ?? []).map(node => node.path)
  const blood = paths.filter(path => path.toLowerCase().endsWith('.blood'))

  if (blood.length === 0) {
    if (listing.truncated) {
      return { verdict: 'unverified', detail: `${slug} has too many files to list, so its Blood source could not be counted` }
    }
    return {
      verdict: 'no-blood',
      detail: `${slug} has no .blood file in it, so it is not a Blood program: it belongs in ${TOOLING_SECTION}, or not in the list`
    }
  }

  return { verdict: 'ok', detail: `${slug} is alive, with ${blood.length} .blood file${blood.length === 1 ? '' : 's'}` }
}

async function checkRepositories(entries) {
  const queue = [...entries]
  let stopped = null

  async function worker() {
    while (queue.length > 0 && !stopped) {
      const entry = queue.shift()
      let result
      try {
        result = await inspectRepo(entry)
      } catch (error) {
        if (error.rateLimited) {
          stopped = 'GitHub rate limit reached before every repository was checked'
          return
        }
        result = { verdict: 'unverified', detail: `could not check ${entry.url}: ${error.message}` }
      }

      if (result.verdict === 'ok' || result.verdict === 'skipped') continue
      if (result.verdict === 'unverified') {
        note(format(entry.line, `${entry.name}: ${result.detail}`))
        continue
      }
      problem(entry.line, `${entry.name}: ${result.detail}`)
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, worker))
  if (stopped) note(stopped)
}

// --------------------------------------------------------------------- main

async function main() {
  const args = readArgs(process.argv.slice(2))
  if (args.help) {
    console.log('node scripts/validate-entries.mjs [--all | --base <sha>] [--network]')
    return 0
  }

  const parsed = parseReadme(readFileSync(README, 'utf8'))
  const everything = allEntries(parsed)
  let added = null
  let entries = everything

  if (args.base) {
    added = changesSince(args.base).lines
    entries = everything.filter(entry => added.has(entry.line))
    if (entries.length === 0) {
      console.log('This pull request adds no entries, so nothing is checked against the network.')
    }
  }

  checkStructure(everything, parsed, added)

  if (args.network && entries.length > 0) {
    await checkRepositories(entries)
  }

  const checked = args.base ? entries.length : everything.length
  for (const message of notes) console.log(`note: ${message}`)

  if (problems.length === 0) {
    console.log(`The list is in shape: ${checked} entr${checked === 1 ? 'y' : 'ies'} checked${args.network ? ', repositories included' : ''}.`)
    return 0
  }

  console.error(`\n${problems.length} problem${problems.length === 1 ? '' : 's'} in the list:\n`)
  for (const item of problems) console.error(`  ${format(item.line, item.message)}`)
  console.error('\nThe rules are in CONTRIBUTING.md. Fix these and push again.')
  return 1
}

main().then(code => process.exit(code)).catch(error => {
  console.error(error)
  process.exit(2)
})
