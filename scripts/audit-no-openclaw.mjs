#!/usr/bin/env node
/**
 * Dependency and source audit: this repository must not depend on OpenClaw.
 *
 * The channel behaviour was informed by two OpenClaw reference plugins (`openclaw-lark`, `openclaw-weixin`), but the
 * delivered code runs entirely on DeepSeek Harness services. The reference names may appear in prose comments that
 * explain a design decision; what must never appear is an OpenClaw *import*, *require* or dependency entry.
 *
 * The audit walks `packages/` and `tests/`, so a stray import fails the same CI job that runs the tests.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = join(fileURLToPath(import.meta.url), '..', '..')
const ROOTS = ['packages', 'tests', 'scripts']
const CODE_EXT = /\.(?:js|mjs|cjs|ts|json)$/
const IMPORT_RULE = /(?:from\s+|import\s*\(|require\s*\()\s*['"](?:@?openclaw[^'"]*|openclaw\/[^'"]*)['"]/
const DEPENDENCY_RULE = /"(?:openclaw|@openclaw\/[^"]+)"\s*:/

/** Walk a directory tree, skipping node_modules. */
function* walk(dir) {
  let entries
  try {
    entries = readdirSync(dir)
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry === 'node_modules' || entry === '.git') continue
    const full = join(dir, entry)
    const stat = statSync(full)
    if (stat.isDirectory()) yield* walk(full)
    else if (CODE_EXT.test(entry)) yield full
  }
}

const findings = []
for (const root of ROOTS) {
  for (const file of walk(join(REPO, root))) {
    const lines = readFileSync(file, 'utf8').split('\n')
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]
      const rule = IMPORT_RULE.test(line) ? 'openclaw-import' : DEPENDENCY_RULE.test(line) ? 'openclaw-dependency' : undefined
      if (rule !== undefined) findings.push(`${relative(REPO, file)}:${index + 1}  ${rule}`)
    }
  }
}

if (findings.length === 0) {
  console.log('audit-no-openclaw: clean (no OpenClaw imports, requires or dependencies)')
  process.exit(0)
}
console.error('audit-no-openclaw: OpenClaw must not be imported or depended on:')
for (const finding of findings) console.error(`  ${finding}`)
process.exit(1)
