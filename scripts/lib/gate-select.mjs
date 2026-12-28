/**
 * Which slow suites a gate runs (docs/agent/orchestrator.md "What a gate runs"). No model is involved.
 *
 *   import { selectGate, cacheKey } from './lib/gate-select.mjs'
 *   const { run, skipped, lines, keys } = selectGate({ commands, changed, ownCommands, testScript, cache, root })
 *
 * `commands` are orchestrator.ciMirror entries: a string (always runs) or `{ command, touches: [globs] }` (runs when a
 * changed file matches a glob). Every skip, `once` and `cached` decision is one `GATE:` line; nothing is skipped silently.
 */
import { readdirSync, readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { createHash } from 'node:crypto'
import picomatch from 'picomatch'
import { focusedTests } from './local-ci.mjs'

/** A diff that touches one of these selects every suite: the settings and the dependencies every suite reads. */
export const ALL_SELECT_FILES = ['kit.config.json', '.kit/config.json', 'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock']
const SKIP_DIRS = new Set(['.git', 'node_modules'])
/** Run folders under .claude/: written while a run goes (the cache file itself), never a command's input. */
const RUN_DIRS = new Set(['.claude/orchestrator-runs', '.claude/sessions', '.claude/worktrees'])
const norm = (p) => String(p).replace(/\\/g, '/').replace(/^\.\//, '')

/** { command, touches } of a ciMirror entry (touches null for a plain string), or null for a shape that is neither. */
export function entryOf(e) {
  if (typeof e === 'string') return e.trim() ? { command: e.trim(), touches: null } : null
  if (e && typeof e === 'object' && typeof e.command === 'string' && e.command.trim()) {
    const t = Array.isArray(e.touches) ? e.touches.filter((g) => typeof g === 'string' && g.trim()).map((g) => norm(g.trim())) : []
    return { command: e.command.trim(), touches: t.length ? t : null }
  }
  return null
}

/** Every file under `root` (posix paths, relative) a glob list matches. */
export function matchedFiles(root, touches) {
  const m = picomatch(touches.map(norm), { dot: true })
  const out = []
  const walk = (rel) => {
    let names = []
    try { names = readdirSync(join(root, rel), { withFileTypes: true }) } catch { return }
    for (const d of names) {
      const p = rel ? `${rel}/${d.name}` : d.name
      if (d.isDirectory()) { if (!SKIP_DIRS.has(d.name) && !RUN_DIRS.has(p)) walk(p) } else if (m(p)) out.push(p)
    }
  }
  walk('')
  return out.sort()
}

/** The command plus a hash of the content of every file its globs match (line endings ignored, so Windows and POSIX agree). */
export function cacheKey(command, touches, root) {
  const h = createHash('sha1')
  for (const f of matchedFiles(root, touches)) {
    h.update(`${f}\0`)
    h.update(String(readFileSync(join(root, f), 'utf8')).replace(/\r\n/g, '\n'))
    h.update('\0')
  }
  return `${command} @ ${h.digest('hex')}`
}

/** True when `testScript` (the body of the project's test script) already runs `command`. */
export function runsInside(command, testScript) {
  const parts = String(testScript ?? '').split(/&&|;|\|\|/).map((s) => s.trim().replace(/\s+/g, ' '))
  return parts.includes(String(command).trim().replace(/\s+/g, ' '))
}

/**
 * { run, skipped, lines, keys }: `run` = the commands to run (in order), `skipped` = those left out, `lines` = one `GATE:`
 * line per decision, `keys` = { command: cache key } of the commands that run (to record on a pass). `own` commands (the
 * plan's [auto] items) always run; `cache` = { key: plan } of earlier passes in this run. `suites` are
 * orchestrator.suiteTouches entries ({ command, touches }); `testCommand` is the gate's test script and `planOwn` the
 * plan's own [auto] commands, the only commands a suite entry applies to.
 */
export function selectGate({ commands = [], changed = [], ownCommands = [], testScript = '', cache = {}, root = null, suites = [], testCommand = '', planOwn = [], buildCommand = '', lintCommand = '' } = {}) {
  const files = (Array.isArray(changed) ? changed : []).map(norm)
  const own = new Set((ownCommands ?? []).map((c) => String(c).trim()))
  const everything = files.some((f) => ALL_SELECT_FILES.includes(f))
  // A test script that suiteTouches skips runs nothing: a suite it would have run (`once`) then runs on its own.
  const testEntry = String(testCommand).trim() && !(planOwn ?? []).map((c) => String(c).trim()).includes(String(testCommand).trim())
    ? (Array.isArray(suites) ? suites : []).map(entryOf).find((x) => x?.touches && x.command === String(testCommand).trim())
    : null
  const testSkipped = Boolean(testEntry) && !everything && !files.some((f) => picomatch(testEntry.touches, { dot: true })(f))
  const out = { run: [], skipped: [], lines: [], keys: {} }
  for (const e of (Array.isArray(commands) ? commands : []).map(entryOf).filter(Boolean)) {
    const { command, touches } = e
    if (own.has(command)) { out.run.push(command); continue }
    if (!testSkipped && runsInside(command, testScript)) {
      out.skipped.push(command)
      out.lines.push(`GATE: once ${command} — runs inside npm run test`)
      continue
    }
    if (!touches || everything) { out.run.push(command); continue }
    const hit = picomatch(touches, { dot: true })
    if (!files.some((f) => hit(f))) {
      out.skipped.push(command)
      out.lines.push(`GATE: skip ${command} — no change under ${touches.join(', ')}`)
      continue
    }
    if (root) {
      const key = cacheKey(command, touches, root)
      const plan = cache?.[key]
      if (plan) {
        out.skipped.push(command)
        out.lines.push(`GATE: cached ${command} — passed on the same files in plan ${plan}`)
        continue
      }
      out.keys[command] = key
    }
    out.run.push(command)
  }
  // orchestrator.suiteTouches: the test script and the plan's own [auto] commands with globs. They are in the gate list
  // already, so a decision here only adds them to `skipped` (with its line) or records their cache key. The test script
  // is skipped when no changed file matches; a plan-own command is never skipped by globs (its Done-when must pass once
  // on this plan's code), only reused from a pass on the same files. A settings or dependency change runs both.
  // The build and lint commands are treated like a plan-own command: reused only from a pass on the same files.
  const owned = new Set([...(planOwn ?? []), buildCommand, lintCommand].map((c) => String(c).trim()).filter(Boolean))
  for (const e of (Array.isArray(suites) ? suites : []).map(entryOf).filter((x) => x?.touches)) {
    const { command, touches } = e
    const isOwn = owned.has(command)
    if ((!isOwn && command !== String(testCommand).trim()) || everything) continue
    if (!isOwn && !files.some((f) => picomatch(touches, { dot: true })(f))) {
      out.skipped.push(command)
      out.lines.push(`GATE: skip ${command} — no change under ${touches.join(', ')}`)
      continue
    }
    if (!root) continue
    const key = cacheKey(command, touches, root)
    if (cache?.[key]) {
      out.skipped.push(command)
      out.lines.push(`GATE: cached ${command} — passed on the same files in plan ${cache[key]}`)
      continue
    }
    out.keys[command] = key
  }
  return out
}

/** The run's cache: { key: plan } in `file` (.claude/orchestrator-runs/<run>/gate-cache.json); {} when absent or unreadable. */
export function readCache(file) {
  try { const j = JSON.parse(readFileSync(file, 'utf8')); return j && typeof j === 'object' && !Array.isArray(j) ? j : {} } catch { return {} }
}
/** Record the passes: `keys` = { command: key }, `passed` = the commands that passed, `plan` = who ran them. */
export function writeCache(file, { keys = {}, passed = [], plan }) {
  const now = readCache(file)
  for (const c of passed) if (keys[c]) now[keys[c]] = String(plan)
  try {
    if (!existsSync(dirname(file))) mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${JSON.stringify(now, null, 2)}\n`)
  } catch { /* a cache that cannot be written only costs a rerun */ }
  return now
}
export const cacheFileOf = (root, run) => join(root, '.claude', 'orchestrator-runs', run, 'gate-cache.json')

// ---- orchestrator.gateTests "focused": a slow suite runs only the test files the diff needs ----------------------------
const SUITE_TEST_RE = /(?:\.(?:test|spec)\.[cm]?[jt]sx?$)|(?:(?:^|\/)__tests__\/[^/]+\.[cm]?[jt]sx?$)/
/** The words of the command a focused suite runs: `<pm> run <script> -- <files>` or `node --test <files>`; '' for another shape. */
export function focusedCommand(command, files) {
  const safe = files.filter((f) => /^[\w./@+-]+$/.test(f) && !f.includes('..'))
  if (!safe.length) return ''
  const c = String(command).trim().replace(/\s+/g, ' ')
  if (/^(?:npm|pnpm) run [A-Za-z0-9:_-]+$/.test(c)) return `${c} -- ${safe.join(' ')}`
  if (/^node --test\b/.test(c)) return `node --test ${safe.join(' ')}`
  return ''
}

/**
 * What one suite (`orchestrator.suiteTouches` entry with `focused: true`) runs in a plan's gate. `changed` = the plan's
 * diff; `tests` = every test file of the suite (its globs); `read(path)` = a test's text. A diff that touches a
 * `broadFiles` glob, or a settings / dependency file, runs the whole suite; `registries` (append-only files) are left out
 * of the diff first; the tests are then local CI's focusedTests of what is left under the suite's globs.
 * Returns { mode: 'whole' | 'focused' | 'none', files, command, line }.
 */
export function focusedSuite({ command, touches, changed = [], tests = [], read, registries = [], broadFiles = [] }) {
  const files = changed.map(norm)
  const hits = (globs, f) => picomatch(globs.map(norm), { dot: true })(f)
  const broad = (Array.isArray(broadFiles) ? broadFiles : []).filter(Boolean)
  const broadHit = files.find((f) => ALL_SELECT_FILES.includes(f) || (broad.length && hits(broad, f)))
  if (broadHit) return { mode: 'whole', files: [], command, line: `GATE: focused ${command} — the whole suite: ${broadHit} is a broad file` }
  const regs = (Array.isArray(registries) ? registries : []).filter(Boolean)
  const mine = (touches ?? []).length ? (f) => hits(touches, f) : () => true
  const left = files.filter((f) => !(regs.length && hits(regs, f)) && mine(f))
  if (!left.length) return { mode: 'none', files: [], command, line: `GATE: focused ${command} — no change under ${(touches ?? []).join(', ') || 'the suite'} beyond the registries; the final gate runs the whole suite` }
  const picked = focusedTests({ changed: left, files: tests, read })
  const cmd = picked.length ? focusedCommand(command, picked) : ''
  if (!picked.length) return { mode: 'none', files: [], command, line: `GATE: focused ${command} — no test file names the change; the final gate runs the whole suite` }
  if (!cmd) return { mode: 'whole', files: [], command, line: `GATE: focused ${command} — the whole suite: its command cannot take a test file list` }
  return { mode: 'focused', files: picked, command: cmd, line: `GATE: focused ${command} — ${picked.length} test file(s) the change needs instead of the whole suite; the final gate runs it whole` }
}

/**
 * The gate list `checks` with each `focused` suite replaced by what focusedSuite says: its focused command, itself (whole),
 * or nothing (no test needs the change). Returns { checks, lines }.
 */
export function focusedChecks({ checks = [], suites = [], changed = [], root, registries = [], broadFiles = [] }) {
  const lines = []
  const entries = (Array.isArray(suites) ? suites : []).filter((e) => e && typeof e === 'object' && e.focused === true).map(entryOf).filter(Boolean)
  const out = []
  for (const c of checks) {
    const e = entries.find((x) => x.command === c)
    if (!e || !root) { out.push(c); continue }
    const tests = matchedFiles(root, e.touches ?? ['**']).filter((f) => SUITE_TEST_RE.test(f))
    const r = focusedSuite({ command: c, touches: e.touches, changed, tests, read: (p) => readFileSync(join(root, p), 'utf8'), registries, broadFiles })
    lines.push(r.line)
    if (r.mode === 'none') continue
    out.push(r.mode === 'focused' ? r.command : c)
  }
  return { checks: out, lines }
}

// ---- a run of several plans: the whole suites run once, in the final gate ----------------------------------
/**
 * In a run of 2+ plans a plan's gate leaves each whole slow suite (the project's test script and the other
 * `orchestrator.suiteTouches` commands in `checks`, as they stand: a narrowed or focused command is another string and
 * stays) to the final gate, unless the plan's diff touches a `broadFiles` glob or a settings / dependency file. The build,
 * the lint and the plan's own [auto] commands always stay. A run of one plan changes nothing: the gate runs the whole
 * suites and the final gate reuses them by tree. Returns { checks, lines, deferred } (`deferred` = the commands left out).
 */
export function deferWholeSuites({ checks = [], suites = [], testCommand = '', buildCommand = '', lintCommand = '', planOwn = [], changed = [], broadFiles = [], runSize = 1 } = {}) {
  if (!(Number(runSize) >= 2)) return { checks, lines: [], deferred: [] }
  const suiteCommands = new Set([String(testCommand).trim(), ...(Array.isArray(suites) ? suites : []).map(entryOf).filter(Boolean).map((e) => e.command)].filter(Boolean))
  // A plan's own [auto] item that is exactly a whole suite (`pnpm run test:server passes`) is that suite, not a check of
  // its own: it runs once, in the final gate, like the others (KIT-FIXES item 12: 82 plan-minutes of test:server).
  const ownSuites = (planOwn ?? []).map((c) => String(c).trim()).filter((c) => suiteCommands.has(c))
  const keep = new Set([buildCommand, lintCommand, ...(planOwn ?? [])].map((c) => String(c).trim()).filter((c) => c && !ownSuites.includes(c)))
  const whole = new Set([...suiteCommands].filter((c) => !keep.has(c)))
  const files = (Array.isArray(changed) ? changed : []).map(norm)
  const broad = (Array.isArray(broadFiles) ? broadFiles : []).filter(Boolean)
  const broadHit = files.find((f) => ALL_SELECT_FILES.includes(f) || (broad.length && picomatch(broad.map(norm), { dot: true })(f)))
  const isWhole = (c) => whole.has(String(c).trim())
  const deferred = broadHit ? [] : checks.filter(isWhole)
  const lines = []
  if (broadHit && checks.some(isWhole)) lines.push(`GATE: whole suites — run in this gate: ${broadHit} is a broad file`)
  if (deferred.length) lines.push(`GATE: whole suites — left to the final gate (${runSize} plans in this run)`)
  const ownLeft = deferred.filter((c) => ownSuites.includes(String(c).trim()))
  if (ownLeft.length) lines.push(`GATE: the plan's own Done-when names the whole suite ${ownLeft.join(', ')} — its run in the final gate is that item's evidence`)
  return { checks: checks.filter((c) => !deferred.includes(c)), lines, deferred }
}
