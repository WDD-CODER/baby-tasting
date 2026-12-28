#!/usr/bin/env node
/**
 * Which tests a builder runs (orchestrator.builderTests). `focused` (the default): the builder runs the cheap checks and
 * only the tests its change needs (the test files it changed, plus the tests that name a changed file); every whole suite
 * — the plan's own whole-suite commands too — is left to the gate. `full`: every gate check, as before.
 *
 * The builder's shell hook (`node scripts/lib/builder-tests.mjs hook pre|post`, run by Claude Code on every Bash call of a
 * builder) enforces it, and the run's limits, by script and not only by the prompt: a whole-suite command run bare, a poll
 * loop on a test log, a command whose same form failed `sameFailure` times in a row and a suite cut at the shell limit
 * `shellTimeouts` times are refused with the focused command; every heavy command (test runs, builds) takes the PC-wide
 * heavy lock (lib/heavy-lock.mjs).
 *
 *   import { splitBuilderChecks, builderFocusedTests } from './lib/builder-tests.mjs'
 *   node scripts/lib/builder-tests.mjs --base origin/<run branch>   (prints the focused test files of this folder's diff)
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { focusedTests } from './local-ci.mjs'

const NOT_A_SUITE = /(?:lint|seed|fixture|data|watch)/
/**
 * A gate command that runs a whole test suite, exactly: `<npm|pnpm> [--dir X|-C X] [run] [--if-present] <script>
 * [--if-present]` where the script is the project's test script, `test` or `test:<name>`; or `node --test` over a glob.
 * Anything with arguments (`test -- src/a.spec.ts`), a compound command or another shape is not: the builder runs it,
 * as before (a wrong "no" costs time, never a check).
 */
export function isSuiteCommand(command, { testScripts = [] } = {}) {
  const c = String(command ?? '').trim()
  if (/&&|\|\||[;|]/.test(c)) return false
  const run = /^(?:npm|pnpm)(?: --dir \S+| -C \S+)? (?:run )?(?:--if-present )?([A-Za-z0-9:_-]+)(?: --if-present)?$/.exec(c)
  if (run) return testScripts.includes(run[1]) || run[1] === 'test' || (/^test:[A-Za-z0-9_-]+$/.test(run[1]) && !NOT_A_SUITE.test(run[1]))
  const node = /^node --test\b(.*)$/.exec(c)
  if (node) return node[1].trim().split(/\s+/).filter((a) => a && !a.startsWith('-')).some((a) => /[*?{]/.test(a))
  return false
}

/**
 * The builder's checks for `mode`: `full` (or any value but `focused`) = { checks: every gate check, suites: [] };
 * `focused` = { checks: the gate checks that are not a whole suite, suites: the ones left to the gate }. A whole suite is
 * left to the gate whoever wrote it — the plan's own `[auto]` command (`own`) too — and so is the project's lint script
 * (`lintScripts`): the gate runs both whole.
 */
export function splitBuilderChecks(checks, { mode = 'full', testScripts = [], lintScripts = [] } = {}) {
  const list = Array.isArray(checks) ? checks : []
  if (mode !== 'focused') return { checks: list, suites: [] }
  const cmd = (c) => (typeof c === 'string' ? c : c?.command)
  const suite = (c) => isSuiteCommand(cmd(c), { testScripts: [...testScripts, ...lintScripts] })
  return { checks: list.filter((c) => !suite(c)), suites: list.filter(suite).map((c) => (typeof c === 'string' ? c : c.command)) }
}

const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', 'out', 'tmp'])
/** Every test file under `root` (`*.test.*` / `*.spec.*`), repo-relative with `/`, skipping build, package and dot folders. */
export function testFilesIn(root) {
  const out = []
  const walk = (rel) => {
    let entries = []
    try { entries = readdirSync(join(root, rel), { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const p = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) walk(p) }
      else if (TEST_FILE.test(e.name)) out.push(p)
    }
  }
  walk('')
  return out.sort()
}

/** The focused tests of a change: the changed test files plus every test that names a changed file (local CI's rule). */
export function builderFocusedTests({ changed, files, read }) {
  return focusedTests({ changed, files, read })
}

// ---- the builder's shell hook ---------------------------------------------------------------------------------------
/** orchestrator.limits defaults, from the run data of 49 runs (docs/agent/orchestrator.md "Limits"). */
export const DEFAULT_LIMITS = { sameFailure: 3, shellTimeouts: 2, builderCalls: 5, builderMinutes: 120 }

/** A command line cut into its simple commands (split at `&&`, `||`, `;`, a newline), each without a pipe tail, a redirect or a `cd`. */
export function segmentsOf(command) {
  // A command the hook wrapped in the heavy lock is read as the command inside it.
  const wrapped = /heavy-lock\.mjs" run-b64 ([A-Za-z0-9+/=]+)\s*$/.exec(String(command ?? ''))
  const text = wrapped ? Buffer.from(wrapped[1], 'base64').toString('utf8') : String(command ?? '')
  return text
    .split(/&&|\|\||;|\r?\n/)
    .map((s) => s.split(/(?<![|])\|(?![|])/)[0])
    .map((s) => s.replace(/\s\d?>>?\s*\S+/g, ' ').replace(/\s2>&1/g, ' ').replace(/\s+/g, ' ').trim())
    .filter((s) => s && !/^cd(\s|$)/.test(s))
}
/** The form of a command: its segments as written, joined — the same command with another tail or redirect is the same form. */
export const formOf = (command) => segmentsOf(command).join(' && ').slice(0, 300)

// A test runner started with no file: the whole suite of its project.
// `runners`: the first words of the project's own test and build scripts (its framework's command line), read from package.json.
const runnerRe = (runners, verbs) => (runners.length ? new RegExp(`^(?:npx |pnpm exec |yarn )?(?:${runners.map((r) => r.replace(/[^\w.-]/g, '')).filter(Boolean).join('|')}) (?:${verbs})\\b`) : null)
const BARE_RUNNER = /^(?:npx |pnpm exec |pnpm dlx |yarn )?(?:vitest|jest|playwright test|karma start)(?: (?:run|--run|--watch=false|--no-watch|--watch false|--coverage|--reporter[= ]\S+|--browsers[= ]\S+|--silent|--ci|--runInBand))*$/
/** True when one simple command runs a whole suite bare (the project's test or lint script, a stack test script, a glob of tests, a bare runner). */
export function isWholeSuite(segment, { testScripts = [], lintScripts = [], suites = [], runners = [] } = {}) {
  const c = String(segment ?? '').trim().replace(/\s+/g, ' ')
  if (!c) return false
  if (isSuiteCommand(c, { testScripts: [...testScripts, ...lintScripts] }) || BARE_RUNNER.test(c)) return true
  const own = runnerRe(runners, 'test')
  if (own?.test(c) && !c.split(' ').some((w) => /\.(?:[cm]?[jt]sx?|spec|test)\b|^--(?:include|spec|test-path-pattern)/.test(w))) return true
  return suites.some((s) => String(s).trim().replace(/\s+/g, ' ') === c)
}
// A heavy command: it takes the PC's memory and cores (test runs, builds); it runs under the heavy lock.
const HEAVY = /^(?:(?:npm|pnpm|yarn)(?: --dir \S+| -C \S+)? (?:run )?(?:build|test|e2e)(?::[\w-]+)?\b|(?:npx |pnpm exec )?(?:vitest|jest|playwright test|tsc|vite build|webpack)\b|node (?:--[\w-]+ )*--test\b)/
/** True when one simple command is a heavy job (a build, or a whole or focused test run). */
export const isHeavy = (segment, runners = []) => HEAVY.test(String(segment ?? '').trim()) || Boolean(runnerRe(runners, 'test|build|e2e')?.test(String(segment ?? '').trim()))
/** True when one simple command runs tests (whole or focused), not a build. */
export const isTestRun = (segment, runners = []) => isHeavy(segment, runners) && !/\b(?:build|tsc|webpack)\b/.test(String(segment))
/** A poll loop on a test's output: `until grep … test.log; do sleep …`, a `while` that waits on a log. */
export const isTestPollLoop = (command) => /\b(?:until|while)\b[\s\S]*\bsleep\b/.test(String(command ?? '')) && /\b(?:grep|tail|cat|pgrep|wc)\b/.test(String(command ?? '')) && /(?:\.log|\.out|vitest|jest|karma|test[\w:.-]*)/i.test(String(command ?? ''))

/** The focused command for a whole-suite segment: its own files only, or the way to list them. */
export function focusedHint(segment, { files = [], runBranch = '' } = {}) {
  const c = String(segment).trim()
  const list = files.slice(0, 12)
  if (list.length) return /^node --test\b/.test(c) ? `node --test ${list.join(' ')}` : `${c} -- ${list.join(' ')}`
  return `${/^node --test\b/.test(c) ? 'node --test' : `${c} --`} <your own test files>${runBranch ? ` (list them: node scripts/lib/builder-tests.mjs --base origin/${runBranch})` : ''}`
}

const emptyState = () => ({ forms: {}, timeouts: 0, limits: [] })
export function readState(file) {
  try {
    const s = JSON.parse(readFileSync(file, 'utf8'))
    return { ...emptyState(), ...s, forms: s?.forms && typeof s.forms === 'object' ? s.forms : {}, limits: Array.isArray(s?.limits) ? s.limits : [] }
  } catch { return emptyState() }
}
export function writeState(file, state) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`)
  } catch { /* a state that cannot be written only loosens the limit */ }
}
/** One command result into the state: a success clears the form's streak, a failure adds to it; a timeout is counted. */
export function recordResult(state, { command, failed, timedOut = false, tail = '' }) {
  const form = formOf(command)
  if (!form) return state
  const f = state.forms[form] ?? { streak: 0 }
  state.forms[form] = failed ? { streak: f.streak + 1, last: String(tail).split(/\r?\n/).filter(Boolean).slice(-8).join('\n').slice(0, 800) } : { streak: 0 }
  if (timedOut) state.timeouts = (state.timeouts ?? 0) + 1
  return state
}
const addLimit = (state, row) => {
  if (!state.limits.some((x) => x.kind === row.kind && x.form === row.form)) state.limits.push({ ...row, at: new Date().toISOString() })
}

/**
 * The decision for one Bash call of a builder. `cfg`: { testScripts, lintScripts, suites (the project's whole-suite commands),
 * atomicText (the plan's Atomic Sub-tasks: a whole suite it names is allowed), runBranch, root (the kit scripts' folder),
 * limits: { sameFailure, shellTimeouts }, files (the focused test files) }; `state` as readState gives it (updated here with
 * the limit rows). Returns { action: 'allow' } | { action: 'deny', kind, reason } | { action: 'wrap', command }.
 */
export function shellDecision({ command, cfg = {}, state = emptyState(), env = process.env }) {
  const limits = { ...DEFAULT_LIMITS, ...(cfg.limits ?? {}) }
  const segs = segmentsOf(command)
  const form = formOf(command)
  const streak = state.forms?.[form]?.streak ?? 0
  if (form && streak >= limits.sameFailure && segs.some((s) => isHeavy(s, cfg.runners) || isWholeSuite(s, cfg) || /^(?:node|npm|pnpm|yarn|npx)\b/.test(s) || (cfg.runners ?? []).some((r) => s.startsWith(`${r} `)))) {
    const last = state.forms[form].last ? `\nLast output:\n${state.forms[form].last}` : ''
    addLimit(state, { kind: 'sameFailure', count: streak, limit: limits.sameFailure, form, last: state.forms[form].last })
    return { action: 'deny', kind: 'sameFailure', reason: `BUILDER_SHELL: this command failed ${streak} times in a row in this plan (limit ${limits.sameFailure}) — do not run it again. Stop and return status "blocked" with the failing output as the blocker; the run parks the plan and asks the Human.${last}` }
  }
  const tests = segs.filter((s) => isTestRun(s, cfg.runners))
  if (tests.length && (state.timeouts ?? 0) >= limits.shellTimeouts) {
    addLimit(state, { kind: 'shellTimeouts', count: state.timeouts, limit: limits.shellTimeouts, form })
    return { action: 'deny', kind: 'shellTimeouts', reason: `BUILDER_SHELL: ${state.timeouts} commands of this plan were cut at the shell's time limit (limit ${limits.shellTimeouts}) — no more test runs from you. The gate runs the suite; report what you could not run in checksRun as not-run.` }
  }
  const atomic = String(cfg.atomicText ?? '')
  for (const s of segs) {
    if (isWholeSuite(s, cfg) && !(atomic && atomic.includes(s))) {
      return { action: 'deny', kind: 'wholeSuite', reason: `BUILDER_SHELL: ${s} runs a whole suite — the gate runs the whole suite after you, a builder runs only the tests of its own change. Run: ${focusedHint(s, { files: cfg.files ?? [], runBranch: cfg.runBranch })}` }
    }
  }
  if (isTestPollLoop(command)) {
    return { action: 'deny', kind: 'pollLoop', reason: 'BUILDER_SHELL: a loop that waits on a test log (until … sleep) is not run — run the focused tests in the foreground with their own time limit, or leave the suite to the gate (it runs the whole suite after you).' }
  }
  if (segs.some((s) => isHeavy(s, cfg.runners)) && env.KIT_HEAVY_LOCK !== 'off' && !/heavy-lock\.mjs/.test(String(command)) && cfg.root) {
    const lock = `${String(cfg.root).replace(/\\/g, '/')}/scripts/lib/heavy-lock.mjs`
    return { action: 'wrap', command: `node "${lock}" run-b64 ${Buffer.from(String(command), 'utf8').toString('base64')}` }
  }
  return { action: 'allow' }
}

/**
 * Was a Bash call cut at the shell's time limit? Claude Code moves a foreground command that reaches its timeout to the
 * background and answers as a normal result ("Command did not complete within its 600s timeout and was moved to the
 * background"); with backgrounding off it stops it ("Command timed out …"). A test log that only says "timeout" is not one.
 */
export const isShellTimeout = (text) => /did not complete within its \d+\s*m?s timeout|moved to the background|^Command timed out/im.test(String(text ?? ''))

/** The hook's JSON answer to Claude Code for a decision (printed by the CLI). */
export function hookAnswer(d, toolInput = {}) {
  if (d.action === 'deny') return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: d.reason } }
  if (d.action === 'wrap') return { hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { ...toolInput, command: d.command } } }
  return null
}

/** The focused test files of the folder's diff against `base` (what the CLI prints), or [] when git cannot say. */
export function focusedFilesOf(root, base) {
  try {
    const lines = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    const changed = [...new Set([...lines(['diff', '--name-only', '--no-renames', `${base}...HEAD`]), ...lines(['diff', '--name-only', '--no-renames', 'HEAD']), ...lines(['ls-files', '--others', '--exclude-standard'])])]
    return builderFocusedTests({ changed, files: testFilesIn(root), read: (f) => readFileSync(join(root, f), 'utf8') })
  } catch { return [] }
}

function runHook(phase) {
  const cfgFile = process.env.KIT_BUILDER_HOOK
  if (!cfgFile || !existsSync(cfgFile)) return
  let cfg
  let input
  try {
    cfg = JSON.parse(readFileSync(cfgFile, 'utf8'))
    input = JSON.parse(readFileSync(0, 'utf8'))
  } catch { return }
  if (input?.tool_name && input.tool_name !== 'Bash') return
  const command = String(input?.tool_input?.command ?? '')
  if (!command) return
  const state = readState(cfg.stateFile)
  if (phase === 'pre') {
    // The focused files are looked up only for a refusal: git runs then, not on every command.
    const first = shellDecision({ command, cfg: { ...cfg, files: [] }, state })
    const d = first.action === 'deny' && first.kind === 'wholeSuite' ? shellDecision({ command, cfg: { ...cfg, files: focusedFilesOf(input.cwd || process.cwd(), `origin/${cfg.runBranch}`) }, state }) : first
    if (d.action === 'deny') writeState(cfg.stateFile, state)
    const answer = hookAnswer(d, input.tool_input)
    if (answer) process.stdout.write(`${JSON.stringify(answer)}\n`)
    return
  }
  // post: PostToolUse (the command succeeded) or PostToolUseFailure (it failed or was cut)
  // A timeout comes as a normal PostToolUse result (the command was moved to the background), so both texts are read.
  const failed = input.hook_event_name === 'PostToolUseFailure' || Boolean(input.error)
  const tail = failed ? String(input.error ?? '') : ''
  const response = typeof input.tool_response === 'string' ? input.tool_response : JSON.stringify(input.tool_response ?? '')
  writeState(cfg.stateFile, recordResult(state, { command, failed, timedOut: isShellTimeout(`${tail}\n${response.slice(0, 2000)}`), tail }))
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  if (process.argv[2] === 'hook') {
    runHook(process.argv[3] === 'post' ? 'post' : 'pre')
    process.exit(0)
  }
  const i = process.argv.indexOf('--base')
  const base = i > 0 ? process.argv[i + 1] : null
  if (!base) { console.error('usage: node scripts/lib/builder-tests.mjs --base origin/<run branch>'); process.exit(1) }
  const root = process.cwd()
  const lines = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  let changed
  try {
    // Committed since the base, plus what is not committed yet (changed and new files).
    changed = [...new Set([...lines(['diff', '--name-only', '--no-renames', `${base}...HEAD`]), ...lines(['diff', '--name-only', '--no-renames', 'HEAD']), ...lines(['ls-files', '--others', '--exclude-standard'])])]
  } catch (e) {
    console.error(`BUILDER_TESTS: cannot diff against ${base}: ${String(e.stderr ?? e.message).trim().split('\n').pop()}`)
    process.exit(2)
  }
  const picked = builderFocusedTests({ changed, files: testFilesIn(root), read: (f) => readFileSync(join(root, f), 'utf8') })
  // stdout holds only test files; the "none" line goes to stderr.
  if (picked.length) console.log(picked.join('\n'))
  else console.error('BUILDER_TESTS: none — no test file changed or names a changed file')
}

/**
 * The plan-level limits: null, or the first one a plan reaches before its next builder call — the 5th builder call
 * (`builderCalls`: `calls` made so far, the next would be the limit's) or `builderMinutes` of builder time spent.
 * Returns { kind, count, limit, text } — the run parks the plan and asks the Human (continue | park).
 */
export function limitCheck({ calls = 0, seconds = 0, limits = DEFAULT_LIMITS }) {
  const l = { ...DEFAULT_LIMITS, ...limits }
  const minutes = Math.round(seconds / 60)
  if (calls + 1 >= l.builderCalls) return { kind: 'builderCalls', count: calls + 1, limit: l.builderCalls, text: `this would be builder call ${calls + 1} of the plan (limit ${l.builderCalls}); ${minutes} builder minutes spent so far` }
  if (minutes >= l.builderMinutes) return { kind: 'builderMinutes', count: minutes, limit: l.builderMinutes, text: `${minutes} builder minutes spent (limit ${l.builderMinutes}) in ${calls} builder call(s)` }
  return null
}
