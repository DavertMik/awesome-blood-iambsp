// Shared parsing for the list. No network, no dependencies.
//
// Both scripts read the list the same way, so a rule that the validator
// enforces is a rule the link checker agrees with.

import { execFileSync } from 'node:child_process'

// Sections that are prose rather than entries. Everything else in the list is
// a section of entries and has to be in the Contents.
export const PROSE_SECTIONS = new Set([
  'What belongs here',
  'How this list stays current',
  'Contributors',
  'Contributing'
])

// The one section for tools that are not written in Blood.
export const TOOLING_SECTION = 'Tooling built for Blood'

// The language's own machinery: compilers, grammars, package managers,
// builders. Judged by what they do for Blood, so they are not asked to contain
// Blood source. Stated as an exception in CONTRIBUTING.md.
export const TOOLCHAIN_SECTION = 'The language and toolchain'

// Sections where an entry has to contain .blood source to count as written in
// Blood.
export function requiresBloodSource(section) {
  return section !== TOOLING_SECTION && section !== TOOLCHAIN_SECTION
}

// The order the list is written in: names sort as slugs, with a space and a
// hyphen treated as the same separator, which sorts before letters. So
// "Blood Office" sorts as "blood-office", before "bloodcast", and "Blood Trail"
// as "blood-trail", after "bloodstream".
export function sortKey(name) {
  return name.toLowerCase().replace(/[\s-]+/g, '-')
}

// The anchor GitHub generates for a heading, so a Contents link can be checked
// against a real heading instead of being taken on trust.
export function anchor(title) {
  return title
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
}

export function isEntrySection(title) {
  return !PROSE_SECTIONS.has(title)
}

// Parses headings, Contents links and entries out of README.md.
export function parseReadme(text) {
  const sections = []
  const contents = []
  let current = null
  let inContents = false

  text.split('\n').forEach((raw, index) => {
    const line = raw.trimEnd()
    const heading = /^(#{2,3})\s+(.+)$/.exec(line)
    if (heading) {
      const title = heading[2].trim()
      inContents = title === 'Contents'
      current = { title, depth: heading[1].length, line: index + 1, entries: [], strays: [] }
      sections.push(current)
      return
    }
    if (!current) return
    if (!line.trim()) return

    if (inContents) {
      const link = /^-\s+\[([^\]]+)\]\(([^)]+)\)/.exec(line.trim())
      if (link) contents.push({ title: link[1].trim(), anchor: link[2].trim(), line: index + 1 })
      return
    }

    const entry = /^-\s+\[([^\]]+)\]\(([^)\s]+)\)\s+-\s+(.*)$/.exec(line)
    if (entry) {
      current.entries.push({
        name: entry[1].trim(),
        url: entry[2].trim(),
        description: entry[3].trim(),
        line: index + 1,
        section: current.title
      })
      return
    }

    current.strays.push({ text: line.trim(), line: index + 1 })
  })

  return { sections, contents }
}

export function entrySections(parsed) {
  return parsed.sections.filter(section => isEntrySection(section.title))
}

export function allEntries(parsed) {
  return entrySections(parsed).flatMap(section => section.entries)
}

// Compares links the way a reader would: the same project linked with or
// without a trailing slash, a ".git" suffix or a different host case is the
// same project.
export function normaliseUrl(value) {
  try {
    const url = new URL(value)
    url.hash = ''
    url.search = ''
    let path = url.pathname.replace(/\/+$/, '')
    if (path.toLowerCase().endsWith('.git')) path = path.slice(0, -4)
    return `${url.protocol}//${url.host.toLowerCase()}${path}`.toLowerCase()
  } catch {
    return value.trim().toLowerCase()
  }
}

// Returns { owner, repo } for a GitHub repository link, or null for anything
// else (a project page, a gist, a file inside a repository).
export function githubRepo(value) {
  try {
    const url = new URL(value)
    const host = url.hostname.toLowerCase().replace(/^www\./, '')
    if (host !== 'github.com') return null
    const parts = url.pathname.split('/').filter(Boolean)
    if (parts.length !== 2) return null
    return { owner: parts[0], repo: parts[1].replace(/\.git$/i, '') }
  } catch {
    return null
  }
}

// What a pull request changed in the list: the entries it added, and the line
// numbers it added them on. Read from git so a pull request is checked for what
// it touched and not for the whole list.
export function changesSince(base, readmePath = 'README.md') {
  const diff = execFileSync(
    'git',
    ['diff', '--unified=0', `${base}...HEAD`, '--', readmePath],
    { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }
  )

  const lines = new Set()
  const entries = []
  let cursor = 0

  for (const line of diff.split('\n')) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (hunk) {
      cursor = Number(hunk[1])
      continue
    }
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) {
      lines.add(cursor)
      const entry = /^\+-\s+\[([^\]]+)\]\(([^)\s]+)\)\s+-\s+(.*)$/.exec(line)
      if (entry) {
        entries.push({ name: entry[1].trim(), url: entry[2].trim(), description: entry[3].trim() })
      }
      cursor += 1
    } else if (line.startsWith('-')) {
      // a removed line does not move the new file's cursor
    } else if (line.startsWith(' ')) {
      cursor += 1
    }
  }

  return { lines, entries }
}

// Small command line reader, so both scripts behave the same way.
export function readArgs(argv) {
  const args = { base: null, network: false, all: false }
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index]
    if (value === '--all') args.all = true
    else if (value === '--network') args.network = true
    else if (value === '--base') { args.base = argv[index + 1] ?? null; index += 1 }
    else if (value.startsWith('--base=')) args.base = value.slice('--base='.length)
    else if (value === '--help' || value === '-h') args.help = true
    else if (value.startsWith('--')) throw new Error(`unknown option ${value}`)
  }
  if (!args.all && !args.base) args.all = true
  return args
}
