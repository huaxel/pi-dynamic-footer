#!/usr/bin/env node
// Proves the changelog leads with the version being released, and that it ships.
//
// Pi shows a package changelog on update and pairs it with `package.json`'s
// version, so a stale heading is not a cosmetic problem: the release notes
// simply never appear, and nothing else in the pipeline notices. The same is
// true of a `files` list that leaves CHANGELOG.md out of the tarball - the
// heading check would still pass while users received no notes at all - so this
// asks npm what it would actually pack.

import { execFileSync } from 'node:child_process'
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

const packed = JSON.parse(
  execFileSync('npm', ['pack', '--dry-run', '--json'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }),
)[0]

const shipped = packed.files.some((file) => file.path === 'CHANGELOG.md')

if (!shipped) {
  console.error(
    'CHANGELOG.md is not in the packed file list. Add it to `files` in ' +
      'package.json, or npm users never see the release notes.',
  )
  process.exit(1)
}

console.log(`CHANGELOG.md leads with ${pkg.version} and ships in ${packed.filename}.`)
