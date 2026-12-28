/**
 * The test suite file by file: each test file runs as its own `node --test <file>` with a temp folder of its
 * own (plan-gate.mjs runCommand → stepTemp), `size` files at a time. One `node --test "<glob>"` ran every file in one
 * shared temp folder, two at a time, and a file working there broke another (three such failures in four release runs).
 * The per-file seconds are kept (test-timing.json) so the slow files are measured, not guessed.
 *
 * A release run reuses what passed on an unchanged tree (planReuse): a test file runs again only when the change since
 * its last pass can reach it, any other release-only check only when more than docs and tests changed.
 *
 *   import { poolSize, poolGlobs, runFiles, planReuse, readState, writeState, recordTiming } from './test-pool.mjs'
 */
import { cpus, freemem } from 'node:os'
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { focusedTests } from './local-ci.mjs'

export const POOL_MAX = 4
// Free memory a wider pool needs (GB): four node test processes with their git and fixture children.
export const POOL_FREE_GB = 6

/** How many test files run at once: LOCAL_CI_TEST_CONCURRENCY wins; else 4 on a PC with 4+ cores and enough free memory, else 2. */
export function poolSize({ env = process.env, cores = cpus().length, freeGb = freemem() / 1024 ** 3 } = {}) {
  const set = Number(env.LOCAL_CI_TEST_CONCURRENCY)
  if (set > 0) return Math.floor(set)
  return cores >= 4 && freeGb >= POOL_FREE_GB ? Math.min(POOL_MAX, cores) : 2
}

/**
 * A `node --test` command the pool can run file by file: its globs, when its only flag is --test-concurrency (another
 * flag, such as a reporter, would be lost), else null.
 */
export function poolGlobs(command) {
  const m = /^node --test\b(.*)$/.exec(String(command ?? '').trim())
  if (!m) return null
  const words = m[1].trim().split(/\s+/).filter(Boolean)
  if (words.some((w) => w.startsWith('--') && !/^--test-concurrency(=\d+)?$/.test(w))) return null
  const globs = words.filter((w) => !w.startsWith('--')).map((a) => a.replace(/^["']|["']$/g, ''))
  return globs.length ? globs : null
}

/**
 * Runs each of `files` as `node --test <file>` in `cwd`, `size` at a time, with `run(cmd, cwd, timeoutMs)` (runCommand).
 * Resolves { exit, seconds, files: [{ file, exit, seconds, out }] } — out only for a failed file (its last 40 lines).
 */
export async function runFiles({ files, cwd, size, timeoutMs, run, say = () => {} }) {
  const started = Date.now()
  const results = new Array(files.length)
  // A file's own `node --test` reports to its exit code, never to a test runner this process may itself run under.
  const { NODE_TEST_CONTEXT: _ctx, ...env } = process.env
  let next = 0
  const worker = async () => {
    while (next < files.length) {
      const i = next++
      const r = await run(`node --test ${files[i]}`, cwd, timeoutMs, env)
      const ok = r.exit === 0
      results[i] = { file: files[i], exit: r.exit, seconds: r.seconds, out: ok ? '' : String(r.out ?? '').split('\n').slice(-40).join('\n') }
      if (!ok) say(`FAIL ${files[i]} (${r.seconds}s)`)
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(size, files.length)) }, worker))
  const failed = results.filter((r) => r.exit !== 0)
  return { exit: failed.length ? 1 : 0, seconds: Math.round((Date.now() - started) / 100) / 10, files: results }
}

const posix = (f) => String(f).replace(/\\/g, '/')
const DOC_RE = /(?:\.md$)|(?:^(?:plans|feedback)\/)/i
const TEST_SIDE_RE = /^tools\/(?:test|fixtures)\//
export const isDoc = (f) => DOC_RE.test(posix(f))

/**
 * Which release-only work runs again. `items`: [{ key, kind: 'file' | 'command' }] (a suite file, or another release-only
 * command); `state`: { key: sha } of each one's last pass; `changedSince(sha)` → the files changed from that commit to
 * HEAD, or null when it cannot be read; `suiteFiles` and `read(path)` for the test-file selection.
 *   - no pass recorded, or the change cannot be read → runs
 *   - nothing changed since its pass → reused
 *   - a test file: runs when anything outside docs, tools/test/ and tools/fixtures/ changed (code reaches every test),
 *     else when the change can reach it (a changed test file itself, or one whose text names a changed file)
 *   - a command: reused when only docs and test files changed, else runs (a fixture change runs it)
 * Returns [{ key, kind, run: boolean, why }].
 */
export function planReuse({ items, state, changedSince, suiteFiles = [], read = () => '' }) {
  const cache = new Map()
  const since = (sha) => {
    if (!cache.has(sha)) cache.set(sha, changedSince(sha))
    return cache.get(sha)
  }
  const reach = new Map()
  const reached = (sha, changed) => {
    if (!reach.has(sha)) reach.set(sha, new Set(focusedTests({ changed: changed.filter((f) => !isDoc(f)), files: suiteFiles, read })))
    return reach.get(sha)
  }
  return items.map(({ key, kind }) => {
    const sha = state?.[key]
    if (!sha) return { key, kind, run: true, why: 'no pass recorded' }
    const short = sha.slice(0, 7)
    const changed = since(sha)
    if (!changed) return { key, kind, run: true, why: `the change since ${short} cannot be read` }
    if (!changed.length) return { key, kind, run: false, why: `passed on ${short}, nothing changed since` }
    const code = changed.filter((f) => !isDoc(f) && !TEST_SIDE_RE.test(posix(f)))
    if (kind === 'command') {
      const fixtures = changed.filter((f) => /^tools\/fixtures\//.test(posix(f)))
      return code.length || fixtures.length
        ? { key, kind, run: true, why: `${code.length + fixtures.length} file(s) beyond docs and tests changed since ${short}` }
        : { key, kind, run: false, why: `passed on ${short}; only docs and tests changed since` }
    }
    if (code.length) return { key, kind, run: true, why: `${code.length} code file(s) changed since ${short}` }
    return reached(sha, changed).has(key)
      ? { key, kind, run: true, why: `the change since ${short} reaches it` }
      : { key, kind, run: false, why: `passed on ${short}; the change since does not reach it` }
  })
}

/** The release reuse state: { key: sha } of each release-only item's last pass, in `dir` (beside the receipts). */
export function readState(dir) {
  try { return JSON.parse(readFileSync(join(dir, 'release-state.json'), 'utf8')) ?? {} } catch { return {} }
}
export function writeState(dir, state) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'release-state.json'), `${JSON.stringify(Object.fromEntries(Object.entries(state).sort(([a], [b]) => a.localeCompare(b))), null, 2)}\n`)
}

/** Adds a pool run's per-file seconds to `<dir>/test-timing.json` (the latest per file) and returns the merged map. */
export function recordTiming(dir, files, at = new Date().toISOString()) {
  const f = join(dir, 'test-timing.json')
  let old = {}
  if (existsSync(f)) {
    try { old = JSON.parse(readFileSync(f, 'utf8')).files ?? {} } catch { /* unreadable: start again */ }
  }
  for (const r of files) old[r.file] = { seconds: r.seconds, exit: r.exit, at }
  mkdirSync(dirname(f), { recursive: true })
  writeFileSync(f, `${JSON.stringify({ files: old }, null, 2)}\n`)
  return old
}

/** The timing map kept in `dir` ({} when none). */
export function readTiming(dir) {
  try { return JSON.parse(readFileSync(join(dir, 'test-timing.json'), 'utf8')).files ?? {} } catch { return {} }
}

/**
 * `files` with the slowest first (by `timing`; a file never timed counts as `unknown` seconds), so the longest file
 * starts at once instead of last: the suite then ends close to its longest file, not long after it.
 */
export function bySlowest(files, timing, unknown = 60) {
  const s = (f) => Number(timing?.[f]?.seconds ?? unknown)
  return [...files].sort((a, b) => s(b) - s(a) || a.localeCompare(b))
}
