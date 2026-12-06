#!/usr/bin/env node
// Proves the changelog leads with the version being released.
//
// Pi shows a package changelog on update and pairs it with `package.json`'s
// version, so a stale heading is not a cosmetic problem: the release notes
// simply never appear, and nothing else in the pipeline notices.

import { readFileSync } from 'node:fs'

const pkg = JSON.parse(readFileSync('package.json', 'utf8'))

let changelog
try {
  changelog = readFileSync('CHANGELOG.md', 'utf8')
} catch {
  console.error('CHANGELOG.md is missing; Pi shows release notes from it.')
  process.exit(1)
}

const newest = changelog.match(/^## +\[?v?(\d+\.\d+\.\d+)/m)?.[1]

if (!newest) {
  console.error('CHANGELOG.md has no "## [x.y.z]" heading; Pi cannot match it to a version.')
  process.exit(1)
}

if (newest !== pkg.version) {
  console.error(
    `CHANGELOG.md's newest heading is ${newest}, expected ${pkg.version}. ` +
      'Add the section for this version, or the release notes never reach users.',
  )
  process.exit(1)
}

console.log(`CHANGELOG.md leads with ${pkg.version}, matching package.json.`)
