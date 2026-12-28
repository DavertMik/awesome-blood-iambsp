// Re-checks every link in README.md and writes a report.
// Exits non-zero when anything other than a 200 comes back, so the workflow
// can open an issue naming what died.

import { readFileSync, writeFileSync } from 'node:fs'

const readme = readFileSync('README.md', 'utf8')

const urls = [...new Set(
  [...readme.matchAll(/\]\((https?:\/\/[^)\s]+)\)/g)].map(match => match[1])
)].filter(url => !url.startsWith('https://awesome.re'))

const results = []

for (const url of urls) {
  let status = 0
  try {
    const response = await fetch(url, {
      redirect: 'follow',
      headers: { 'user-agent': 'awesome-blood-link-check' }
    })
    status = response.status
  } catch (error) {
    status = `error: ${error.message}`
  }
  results.push({ url, status })
  process.stdout.write(`${status} ${url}\n`)
  await new Promise(resolve => setTimeout(resolve, 250))
}

const bad = results.filter(result => result.status !== 200)
const report = [
  `Checked ${results.length} links. ${bad.length} did not answer with a 200.`,
  '',
  ...bad.map(result => `- ${result.status} ${result.url}`)
].join('\n')

writeFileSync('link-report.txt', report)
console.log(`\n${report}`)

if (bad.length > 0) process.exit(1)
