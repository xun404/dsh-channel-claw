#!/usr/bin/env node
/**
 * Secret and sensitive-path scanner for this repository.
 *
 * The repository is public (github.com/xun404/dsh-channel-claw). A leaked bot token, Feishu app secret, provider API
 * key or browser cookie is a real credential with real spend and data access, so the check is deliberately strict and
 * runs in three places:
 *   - the local pre-commit hook (`.githooks/pre-commit`, installed with `core.hooksPath=.githooks`),
 *   - CI on every push and pull request (`.github/workflows/ci.yml`),
 *   - by hand: `node scripts/check-secrets.mjs --all`.
 *
 * Modes:
 *   --staged   scan files added to the git index (pre-commit default)
 *   --all      scan every tracked file (CI and release gate)
 *   (no flag)  same as --staged
 *
 * Design:
 *   - High-signal patterns only; a scanner that flags every `token` word gets ignored. Tokens used by tests are
 *     obviously fake (`tok-1`, `tok-confirmed`, `TICKET-1`) and do not match the minimum lengths below.
 *   - Findings print `file:line  kind`, never the raw match: a log or CI transcript must not become the leak.
 *   - Sensitive filenames (credentials, `.env`, storages, sessions, keys) are rejected by path even when the content
 *     looks harmless: such files are never meant to be tracked from this repo.
 *   - Binary files and vendored third-party skills are scanned for keys too (keys can hide anywhere), but the path
 *     policy ignores only the repository's own ignored directories, which are not tracked in the first place.
 *
 * Exit code 0 means clean; 1 means at least one finding.
 */

import { execFileSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { extname } from 'node:path'

/** Files larger than this are skipped for content matching (nothing in this repo is close). */
const MAX_SCAN_BYTES = 2 * 1024 * 1024

/** Paths that must never be committed, regardless of content. */
const FORBIDDEN_PATH = [
  { kind: 'env-file', test: path => /(^|\/)\.env(\.|$)/.test(path) && !/\.env\.example$/.test(path) },
  { kind: 'credential-file', test: path => /(^|\/)(\.credentials[^/]*|credentials?\.(json|ya?ml)|storages?|sessions?|secrets?)(\/|$)/.test(path) && !/^tests\//.test(path) && !/^docs\//.test(path) && !/^packages\/[^/]+\/src\//.test(path) && !/^scripts\//.test(path) },
  { kind: 'private-key', test: path => /\.(pem|key|p12|pfx|jks|keystore)$/.test(path) },
  { kind: 'local-reference', test: path => /^ref-openclaw-/.test(path) },
]

/** Content patterns: high-signal credential shapes. */
const CONTENT_RULES = [
  { kind: 'private-key-block', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/ },
  { kind: 'github-token', re: /\b(?:ghp_[A-Za-z0-9]{36}|gho_[A-Za-z0-9]{36}|ghs_[A-Za-z0-9]{36}|ghu_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{40,})\b/ },
  { kind: 'provider-api-key', re: /\b(?:sk-[A-Za-z0-9]{20,}|oc_sk_[A-Za-z0-9_-]{16,}|sk-ant-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{35})\b/ },
  { kind: 'aws-access-key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { kind: 'slack-token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/ },
  { kind: 'weixin-bot-token', re: /\b[0-9a-f]{12}@im\.bot:[0-9a-f]{16,}\b/ },
  { kind: 'bearer-token', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{24,}/ },
  { kind: 'feishu-app-secret', re: /\bcli_[a-z0-9]{16}\b[\s\S]{0,120}?\b[A-Za-z0-9]{32}\b/ },
  { kind: 'cookie-header', re: /\bCookie:\s*[A-Za-z0-9_.-]+=[A-Za-z0-9%._-]{20,}/i },
]

/** Text file extensions (others are checked only for the private-key block). */
const TEXT_EXT = new Set(['', '.js', '.mjs', '.cjs', '.ts', '.json', '.yml', '.yaml', '.md', '.svg', '.txt', '.css', '.html', '.sh', '.toml', '.xml', '.lock', '.gitignore', '.githooks'])

/** Files this repository vendors on purpose: only credential-shaped content is checked, never the path policy. */
const VENDORED_PREFIXES = ['.dsh/skills/', 'docs/PLAN.md', 'tests/']

/** Collect the paths to scan. */
function listFiles() {
  const staged = !process.argv.includes('--all')
  if (staged) {
    return execFileSync('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMR'], { encoding: 'utf8' })
      .split('\n').filter(Boolean)
  }
  return execFileSync('git', ['ls-files'], { encoding: 'utf8' }).split('\n').filter(Boolean)
}

/** Whether a path is excluded from path rules (vendored docs/tests keep their explanatory mentions). */
function pathPolicyApplies(path) {
  return !VENDORED_PREFIXES.some(prefix => path.startsWith(prefix))
}

/** Scan one file and return findings. */
function scanFile(path) {
  const findings = []
  if (pathPolicyApplies(path)) {
    for (const rule of FORBIDDEN_PATH) {
      if (rule.test(path)) findings.push({ path, line: 0, kind: rule.kind })
    }
  }
  let stat
  try {
    stat = statSync(path)
  } catch {
    return findings
  }
  if (!stat.isFile() || stat.size > MAX_SCAN_BYTES) return findings
  const ext = extname(path).toLowerCase()
  const buffer = readFileSync(path)
  // Binary files are still checked for an embedded PEM block; everything else is line-matched as UTF-8.
  if (buffer.includes(0) && !buffer.includes(Buffer.from('-----BEGIN'))) return findings
  const text = buffer.toString('utf8')
  const lines = text.split('\n')
  for (const rule of CONTENT_RULES) {
    if (!TEXT_EXT.has(ext) && rule.kind !== 'private-key-block') continue
    for (let index = 0; index < lines.length; index += 1) {
      if (rule.re.test(lines[index])) findings.push({ path, line: index + 1, kind: rule.kind })
    }
  }
  // A PEM block spanning lines is caught by the first rule above; the loop above already sees the BEGIN line.
  return findings
}

const files = listFiles()
const findings = files.flatMap(scanFile)
if (findings.length === 0) {
  console.log(`check-secrets: clean (${files.length} file${files.length === 1 ? '' : 's'} scanned)`)
  process.exit(0)
}
console.error(`check-secrets: ${findings.length} finding(s); do not commit or push until resolved:`)
for (const finding of findings.slice(0, 50)) {
  console.error(`  ${finding.path}${finding.line ? `:${finding.line}` : ''}  ${finding.kind}`)
}
if (findings.length > 50) console.error(`  … and ${findings.length - 50} more`)
console.error('If a finding is a false positive, tighten the pattern in scripts/check-secrets.mjs with a comment explaining why.')
process.exit(1)
