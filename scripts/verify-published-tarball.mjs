#!/usr/bin/env node
// Proves the published tarball contains this working tree.
//
// npm pack digests are not comparable across machines: the tarball is gzipped by
// whatever environment runs `npm publish` (here: the CI runner), so identical
// contents compress to different bytes and therefore different shasums. The
// decompressed archives are identical, so compare those instead of digests.

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'

const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
const registry = process.env.npm_config_registry || 'https://registry.npmjs.org/'
const metaUrl = new URL(`${pkg.name.replace('/', '%2f')}`, registry).href

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex')

function filesUnder(root) {
  const found = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) found.push(full)
    }
  }
  walk(root)
  return found
    .map((full) => {
      const buffer = readFileSync(full)
      return {
        path: relative(root, full).split(sep).join('/'),
        size: buffer.byteLength,
        sha256: sha256(buffer),
      }
    })
    .sort((a, b) => a.path.localeCompare(b.path))
}

function compare(local, published) {
  const problems = []
  const localByPath = new Map(local.map((f) => [f.path, f]))
  const publishedByPath = new Map(published.map((f) => [f.path, f]))

  for (const [path, file] of publishedByPath) {
    const mine = localByPath.get(path)
    if (!mine) problems.push(`only in published tarball: ${path}`)
    else if (mine.sha256 !== file.sha256) problems.push(`content differs: ${path}`)
  }
  for (const path of localByPath.keys()) {
    if (!publishedByPath.has(path)) problems.push(`missing from published tarball: ${path}`)
  }
  return problems
}

const workdir = mkdtempSync(join(tmpdir(), 'verify-published-'))
try {
  const response = await fetch(metaUrl, { headers: { accept: 'application/json' } })
  if (!response.ok) {
    console.error(`Cannot read registry metadata for ${pkg.name}: HTTP ${response.status}`)
    process.exit(1)
  }
  const dist = (await response.json()).versions?.[pkg.version]?.dist
  if (!dist?.tarball) {
    console.log(`${pkg.name}@${pkg.version} is not published yet — nothing to compare.`)
    process.exit(0)
  }

  const localDir = join(workdir, 'local')
  const publishedDir = join(workdir, 'published')
  mkdirSync(localDir)
  mkdirSync(publishedDir)

  const packed = JSON.parse(
    execFileSync('npm', ['pack', '--json', '--pack-destination', workdir], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
    }),
  )[0]

  const tarball = await fetch(dist.tarball)
  if (!tarball.ok) {
    console.error(`Cannot download ${dist.tarball}: HTTP ${tarball.status}`)
    process.exit(1)
  }
  const publishedTgz = join(workdir, 'published.tgz')
  writeFileSync(publishedTgz, Buffer.from(await tarball.arrayBuffer()))

  execFileSync('tar', ['-xzf', join(workdir, packed.filename), '-C', localDir])
  execFileSync('tar', ['-xzf', publishedTgz, '-C', publishedDir])

  const local = filesUnder(join(localDir, 'package'))
  const published = filesUnder(join(publishedDir, 'package'))
  const problems = compare(local, published)

  console.log(`${pkg.name}@${pkg.version}`)
  console.log(`  local pack   ${packed.shasum}  ${packed.integrity ?? ''}`)
  console.log(`  published    ${dist.shasum}  ${dist.integrity ?? ''}`)
  console.log(`  files        ${local.length} local / ${published.length} published`)

  if (problems.length > 0) {
    console.error('\nPublished tarball does not match this tree:')
    for (const problem of problems) console.error(`  - ${problem}`)
    process.exit(1)
  }

  console.log(
    '\nContents identical. Digests differ because the tarball is re-compressed\n' +
      'during publish (the CI runner gzips it) — that is expected, not a mismatch.',
  )
} finally {
  rmSync(workdir, { recursive: true, force: true })
}
