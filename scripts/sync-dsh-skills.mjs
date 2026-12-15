#!/usr/bin/env node
/**
 * Refresh `.dsh/skills/` from the DSH installation that ships the official development skills.
 *
 * The repository vendors `dsh-doc` (the official DSH plugin/bundle development reference) and
 * `dsh-upgrade-plugin` (the compatibility-upgrade guide) so an agent working from a fresh clone has them without
 * depending on the running profile. They are copied verbatim from `@deepseek-ai/dsh-agent-preset/skills`, which is
 * the package that ships them in a DSH installation.
 *
 * Usage:
 *   node scripts/sync-dsh-skills.mjs [--from /path/to/dsh-install-or-package-dir]
 *
 * Resolution order for the source package:
 *   1. `--from <dir>` (a DSH installation directory, or a directory whose `node_modules` holds it)
 *   2. `$DSH_INSTALL_DIR`
 *   3. `<repo>/node_modules`
 *
 * The script never talks to the network: a fresh clone without a DSH installation keeps the vendored copy until the
 * next sync. It is deliberately separate from the checks so a normal test run never rewrites tracked files.
 */

import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const TARGET = join(REPO, '.dsh', 'skills')
const SKILLS = ['dsh-doc', 'dsh-upgrade-plugin']

/** Locate `@deepseek-ai/dsh-agent-preset` from one anchor directory. */
function findPreset(anchor) {
  const candidates = [
    join(anchor, 'node_modules', '@deepseek-ai', 'dsh-agent-preset'),
    join(anchor, '@deepseek-ai', 'dsh-agent-preset'),
    join(anchor, '..', 'dsh-agent-preset'),
  ]
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'skills'))) return candidate
  }
  return undefined
}

/** Resolve the DSH installation anchor from the CLI or the environment. */
function resolveSource() {
  const flag = process.argv.indexOf('--from')
  const explicit = flag >= 0 ? process.argv[flag + 1] : undefined
  const anchors = [
    explicit,
    process.env.DSH_INSTALL_DIR,
    join(REPO, 'node_modules'),
  ].filter(Boolean)
  for (const anchor of anchors) {
    const preset = findPreset(resolve(anchor))
    if (preset !== undefined) return preset
  }
  return undefined
}

const preset = resolveSource()
if (preset === undefined) {
  console.error('sync-dsh-skills: no DSH installation found. Pass --from <dsh-install-dir> or set DSH_INSTALL_DIR.')
  process.exit(1)
}

const version = JSON.parse(readFileSync(join(preset, 'package.json'), 'utf8')).version ?? 'unknown'
mkdirSync(TARGET, { recursive: true })
for (const skill of SKILLS) {
  const source = join(preset, 'skills', skill)
  if (!existsSync(source)) {
    console.error(`sync-dsh-skills: ${skill} is missing from ${preset}/skills`)
    process.exit(1)
  }
  rmSync(join(TARGET, skill), { recursive: true, force: true })
  cpSync(source, join(TARGET, skill), { recursive: true })
}
writeFileSync(join(TARGET, 'SOURCE.md'), [
  '# Vendored DSH skills',
  '',
  'These directories are verbatim copies of the official skills shipped by `@deepseek-ai/dsh-agent-preset`:',
  '',
  ...SKILLS.map(skill => `- \`${skill}/\` — copied from \`skills/${skill}\``),
  '',
  `Source package version: \`${version}\` (license: MIT, DeepSeek Harness).`,
  '',
  'Refresh them after upgrading the DSH installation:',
  '',
  '```sh',
  'node scripts/sync-dsh-skills.mjs --from "$DSH_INSTALL_DIR"',
  '```',
  '',
  'Do not edit the copied files by hand; edit the upstream skill and re-sync.',
  '',
].join('\n'))
const count = readdirSync(TARGET, { recursive: true }).length
console.log(`sync-dsh-skills: copied ${SKILLS.join(', ')} from ${preset} (v${version}); ${count} paths under .dsh/skills`)
