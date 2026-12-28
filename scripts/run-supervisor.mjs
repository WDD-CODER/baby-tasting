/**
 * run-supervisor — starts scripts/run-plans.mjs on its own, outside the Claude Code session, and brings the run back
 * after a death or a rate limit (docs/agent/orchestrator.md → The supervisor). No model call: it starts, watches and
 * relaunches run-plans.mjs, and decides nothing a plan's tiers decide (INV-1).
 *
 *   node scripts/run-supervisor.mjs --run <run> --plans <NNN,NNN> [any run-plans.mjs flag]
 *     → prints `SUPERVISOR_STARTED <pid>` and returns at once; the supervisor runs detached (its own process group,
 *       no window), its output and the run's appended to .claude/orchestrator-runs/<run>.console.log.
 *   node scripts/run-supervisor.mjs --free-mem   → the free memory in GB (the helper /orchestrate's second-run rule uses)
 *
 * At start and again when the run ends it sweeps what runs left (orphan-sweep.mjs, free-merged-slots.mjs, the kit-made
 * worktrees worktree-clean.mjs judges safe) and prints one line per folder it removed or kept. Per launch of run-plans.mjs:
 * - `finished`, or `stopped` with any reason but a rate limit, or a refusal before the start: the supervisor ends;
 * - a child that exits while status.json still says `running`: the death is written as a stop
 *   (`process died (exit <code>)`) and the same command is launched again (merged plans are left out, git is the
 *   ledger), at most MAX_RELAUNCHES times; the next death stops the run with
 *   `supervisor gave up after <n> relaunches: <cause>`;
 * - `stopped` with `rate-limit`: relaunched after the reset time the error names, else after
 *   orchestrator.rateLimitWaitMin minutes; these relaunches do not count against MAX_RELAUNCHES, and the waits
 *   together stop at 6 hours;
 * - before every relaunch, free memory below MIN_FREE_MEM_GB waits, re-checked every 2 minutes, up to 60 minutes,
 *   then the run stops with `low memory: <n> GB free`.
 * - B8: every `refused` start sends the Human the same notice an ASK sends (lib/notify.mjs), with the refusal line;
 * - B10: the supervisor ends when status.json says the run is finished (a run-plans.mjs that lingers after that is left
 *   alone, FINISH_GRACE_MS later), and a second supervisor for a run whose supervisor.json holds a live pid is refused
 *   with that pid (a dead pid does not block).
 * - C11: a heartbeat (heartbeat.json: time + pid) is written every HEARTBEAT_MS (a minute) while the supervisor lives;
 *   scripts/run-restarter.mjs relaunches a run whose heartbeat went stale. The free-memory rule counts the runs already
 *   live: at most maxLiveRuns(total GB) = total ÷ 8, never below 1 (two on a 16 GB PC); `--free-mem` prints 0 at that cap.
 * - C12: `--then "<run> --plans <NNN,…> [flags]"`: when this run is finished with no plan parked, the next run starts
 *   (its own supervisor), its run branch cut from this run's branch tip on origin; a parked or refused run starts nothing
 *   and the supervisor says why. Several steps are separated by `;`; a step of just `<NNN,…>` continues the same run on the
 *   same branch. A run marked finished and launched with plans its status does not hold is relaunched and supervised.
 * Writes .claude/orchestrator-runs/<run>/supervisor.json (pid, launches, relaunches, waits).
 * Tests only: RUN_SUPERVISOR_MAX_RELAUNCHES, RUN_SUPERVISOR_MIN_FREE_MEM_GB replace the two limits;
 * RUN_SUPERVISOR_RUN_PLANS replaces the run-plans.mjs path (a fake child).
 */
import { spawn, spawnSync } from 'node:child_process'
import { openSync, closeSync, mkdirSync, existsSync, readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { freemem, totalmem } from 'node:os'
import { resolve, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { freeMemGb, runNameProblem } from './lib/orch-run.mjs'
import { sweep as sweepWorktrees } from './worktree-clean.mjs'
import { notifyHuman } from './lib/notify.mjs'

const SELF = fileURLToPath(import.meta.url)
const ROOT = resolve(dirname(SELF), '..')
// Fixed in code, the way BUILDER_IDLE_MIN is in run-plans.mjs: no setting (size budget orchestratorKeys is full).
export const MAX_RELAUNCHES = 3
export const MIN_FREE_MEM_GB = 4
export const MEM_POLL_MIN = 2
export const MEM_WAIT_MAX_MIN = 60
export const RATE_LIMIT_CAP_MIN = 6 * 60
const RUN_PREFIX = "orch/"
export const HEARTBEAT_MS = 60_000
const RATE_LIMIT_WAIT_MIN = Number(30) >= 0 ? Number(30) : 30

const envNum = (k, d) => {
  const v = process.env[k]
  return v !== undefined && v !== '' && Number(v) >= 0 ? Number(v) : d
}
/** The two limits, with their test-only overrides. */
export const limits = () => ({ maxRelaunches: envNum('RUN_SUPERVISOR_MAX_RELAUNCHES', MAX_RELAUNCHES), minFreeMemGb: envNum('RUN_SUPERVISOR_MIN_FREE_MEM_GB', MIN_FREE_MEM_GB) })

/** C11b: how many runs one PC carries at once: one per 8 GB of memory, at least one (two on a 16 GB PC). */
export const maxLiveRuns = (totalGb) => Math.max(1, Math.floor(Number(totalGb) / 8))

const nowIso = () => new Date().toISOString()
export const runsDir = (root) => join(root, '.claude', 'orchestrator-runs')
export const consoleLogPath = (root, run) => join(runsDir(root), `${run}.console.log`)
const statusFile = (root, run) => join(runsDir(root), run, 'status.json')
const readJson = (p) => {
  try {
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}

export const heartbeatFile = (root, run) => join(runsDir(root), run, 'heartbeat.json')
/** The runs whose supervisor.json says `supervising` with a live pid (a dead pid is not live), `except` left out. */
export function liveRuns(root, except = null) {
  const dir = runsDir(root)
  let names = []
  try {
    names = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
  } catch { /* no runs yet */ }
  return names.filter((n) => n !== except).filter((n) => {
    const s = readJson(join(dir, n, 'supervisor.json'))
    return s && s.phase === 'supervising' && pidAlive(s.pid)
  })
}
/** Why a run may not start or relaunch now (the live-run cap, then the free-memory floor), or null. */
export function startRefusal({ root, except = null, freeGb, totalGb, minFreeGb = MIN_FREE_MEM_GB }) {
  const live = liveRuns(root, except)
  const max = maxLiveRuns(totalGb)
  if (live.length >= max) return `${live.length} run(s) already live (${live.join(', ')}); at most ${max} on ${totalGb} GB`
  if (freeGb < minFreeGb) return `${freeGb} GB free memory, ${minFreeGb} GB needed`
  return null
}

/** C12: `--then "<run> --plans <NNN,…> [flags]"` as run-plans arguments, or { problem }. */
export function parseThen(text, current = null) {
  // Steps separated by `;`. A step is `<run> --plans <NNN,…> [flags]` (a new run, its branch cut from this
  // run's tip) or just `<NNN,…> [flags]` (more plans on this same run and branch). The first step starts when this run
  // ends; the later ones ride on its own `--then` (`rest`).
  const [first, ...later] = String(text ?? '').split(';').map((s) => s.trim()).filter(Boolean)
  const words = String(first ?? '').split(/\s+/).filter(Boolean)
  const same = /^\d[\d,]*$/.test(words[0] ?? '')
  const run = same ? current : words.shift()
  if (same) words.unshift('--plans', words.shift())
  const problem = !first ? '--then is empty' : !run ? 'a --then step of plans only needs the run it continues' : runNameProblem(run) ?? (!valueOf(words, 'plans') ? '--then needs --plans <NNN,…>' : null)
  if (problem) return { problem }
  return { run, argv: ['--run', run, ...words], ...(same ? { same: true } : {}), ...(later.length ? { rest: later.join('; ') } : {}) }
}
/** The plan numbers `--plans` names that the run's status does not hold yet (a finished run given new plans). */
export function newPlansOf(runArgs, status) {
  const named = String(valueOf(runArgs, 'plans') ?? '').split(',').map((p) => p.trim()).filter(Boolean)
  const have = Object.keys(status?.plans ?? {})
  return named.filter((p) => !have.includes(p) && !have.includes(p.padStart(3, '0')))
}
/** C12: the next run's branch, cut from this run's branch tip on origin (an existing one is kept). Returns { ok, line }. */
export function cutNextBranch({ root, from, next }) {
  const git = (...a) => spawnSync('git', a, { cwd: root, encoding: 'utf8', windowsHide: true })
  git('fetch', '--quiet', 'origin')
  const has = (ref) => git('rev-parse', '--verify', '--quiet', ref).status === 0
  if (has(`refs/remotes/origin/${RUN_PREFIX}${next}`)) return { ok: true, line: `${RUN_PREFIX}${next} already on origin` }
  if (!has(`refs/remotes/origin/${RUN_PREFIX}${from}`)) return { ok: false, line: `origin/${RUN_PREFIX}${from} not found` }
  const p = git('push', '--quiet', 'origin', `refs/remotes/origin/${RUN_PREFIX}${from}:refs/heads/${RUN_PREFIX}${next}`)
  return p.status === 0 ? { ok: true, line: `${RUN_PREFIX}${next} cut from origin/${RUN_PREFIX}${from}` } : { ok: false, line: `git push: ${String(p.stderr).trim().split('\n').pop()}` }
}
/**
 * C12: why the next run does not start after this one, or null: the run must be finished (a stopped run — its final gate
 * failed, or it was stopped — starts nothing). A parked plan does not hold the chain: see chainParked.
 */
export function chainRefusal(root, run) {
  const st = readJson(statusFile(root, run))
  return st?.phase !== 'finished' ? `run ${run} is ${st?.phase ?? 'unknown'}, not finished` : null
}
/**
 * The plans this launch (`plans`, its --plans; null = every plan of the run) parked. The chain goes on without them; the
 * next run skips a plan that depends on one ("depends on parked <NNN>"). An installed project relaunched by hand 5 times
 * in one run when a park held the chain.
 */
export function chainParked(root, run, plans = null) {
  const st = readJson(statusFile(root, run))
  const mine = plans ? new Set(plans.map((p) => String(p).trim().replace(/^0+(?=\d)/, ''))) : null
  return Object.entries(st?.plans ?? {}).filter(([n, p]) => p?.state === 'parked' && (!mine || mine.has(String(n).replace(/^0+(?=\d)/, '')))).map(([n]) => n)
}

/**
 * The reset time a rate-limit message names, as epoch ms, or null: `…|1762606800` (epoch seconds, the CLI's usage
 * limit line), an ISO time, or `resets 3pm` / `reset at 15:30` (the next such local time). Past times give null.
 */
export function rateLimitResetMs(text, nowMs) {
  const s = String(text ?? '')
  let at = null
  const epoch = /\|\s*(\d{10})\b/.exec(s)
  const iso = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)/.exec(s)
  const clock = /\bresets?\b(?:\s+at)?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i.exec(s)
  if (epoch) at = Number(epoch[1]) * 1000
  else if (iso && Number.isFinite(Date.parse(iso[1]))) at = Date.parse(iso[1])
  else if (clock && (clock[3] || clock[2])) {
    let h = Number(clock[1]) % (clock[3] ? 12 : 24)
    if (clock[3] && clock[3].toLowerCase() === 'pm') h += 12
    const d = new Date(nowMs)
    d.setHours(h, Number(clock[2] ?? 0), 0, 0)
    if (d.getTime() <= nowMs) d.setDate(d.getDate() + 1)
    at = d.getTime()
  }
  return at !== null && at > nowMs ? at : null
}

/**
 * What one launch of run-plans.mjs ended in, from status.json before and after it:
 * finished | stopped | rate-limit | refused (the launch never reached `init`) | died.
 */
export function classify(before, after, exit) {
  if (!after || (after.attempts ?? 0) <= (before?.attempts ?? 0)) return { kind: 'refused', reason: `run-plans.mjs ended before the run started (exit ${exit})` }
  if (after.phase === 'finished') return { kind: 'finished', reason: 'finished' }
  if (after.phase === 'stopped') {
    const reason = String(after.stopReason ?? 'stopped')
    return /^rate-limit/.test(reason) ? { kind: 'rate-limit', reason } : { kind: 'stopped', reason }
  }
  return { kind: 'died', reason: `process died (exit ${exit})` }
}

/**
 * The spawn options of a child that outlives its parent, stdout and stderr to an append-mode fd. `console: true` (the
 * run itself): on Windows not detached, so it gets its own hidden console that every git and node call it makes shares —
 * a detached Windows process has no console, and then each console program it starts opens a window of its own. A
 * Windows child is not ended with its parent, so the run still outlives the supervisor. Elsewhere: its own process group.
 */
export function detachedOptions(fd, { cwd, env = process.env, console: own = false, platform = process.platform } = {}) {
  return { cwd, env, detached: !(own && platform === 'win32'), windowsHide: true, stdio: ['ignore', fd, fd] }
}

/** Starts the supervisor detached and returns its pid; the caller can exit at once. */
export function launch({ root = ROOT, argv, env = process.env, script = SELF }) {
  const run = valueOf(argv, 'run')
  const log = consoleLogPath(root, run)
  mkdirSync(dirname(log), { recursive: true })
  const fd = openSync(log, 'a')
  const child = spawn(process.execPath, [script, '--supervise', ...argv], detachedOptions(fd, { cwd: root, env }))
  child.unref()
  closeSync(fd)
  return child.pid
}

function valueOf(argv, key) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === `--${key}`) return argv[i + 1]
    if (argv[i].startsWith(`--${key}=`)) return argv[i].slice(key.length + 3)
  }
  return undefined
}

const sleepReal = (ms) => new Promise((r) => setTimeout(r, ms))

export const FINISH_GRACE_MS = 60_000
export const FINISH_POLL_MS = 5_000

/** True when a process with this pid is alive (signal 0 sends nothing). */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e?.code === 'EPERM'
  }
}
/** B10: the pid of another live supervisor of this run (supervisor.json, phase supervising), or null; a dead pid is none. */
export function liveSupervisor(root, run, self = process.pid) {
  const s = readJson(join(runsDir(root), run, 'supervisor.json'))
  return s && s.phase === 'supervising' && s.pid !== self && pidAlive(s.pid) ? s.pid : null
}
/** B8: the refusal line the launch printed last (the console log's tail), else the classified reason. */
export function refusalLine(root, run, fallback) {
  try {
    const lines = readFileSync(consoleLogPath(root, run), 'utf8').split(/\r?\n/)
    const hit = [...lines].reverse().find((l) => /RUN_PLANS: refused|ORCH_STATE: FAIL/.test(l))
    if (hit) return hit.slice(0, 400)
  } catch { /* no log */ }
  return fallback
}

/** One launch of run-plans.mjs, detached too (a supervisor that dies leaves the run alive): resolves with its exit. */
function runChild({ root, runPlans, runArgs, finishGraceMs = FINISH_GRACE_MS, pollMs = FINISH_POLL_MS, staleAttempts = null }) {
  return new Promise((done) => {
    const log = consoleLogPath(root, valueOf(runArgs, 'run'))
    mkdirSync(dirname(log), { recursive: true })
    const fd = openSync(log, 'a')
    const child = spawn(process.execPath, [runPlans, ...runArgs], detachedOptions(fd, { cwd: root, env: { ...process.env, RUN_SUPERVISOR_LOG: '1' }, console: true }))
    closeSync(fd)
    // B10: a run that wrote phase finished and whose process still lingers after the grace time is done.
    let finishedAt = null
    const watch = setInterval(() => {
      const st = readJson(statusFile(root, valueOf(runArgs, 'run')))
      // A finished run launched again still says `finished` until run-plans.mjs starts it again (its attempt count
      // moves): that old phase is not this launch's end.
      if (st?.phase !== 'finished' || (staleAttempts !== null && (st.attempts ?? 0) <= staleAttempts)) return void (finishedAt = null)
      finishedAt ??= Date.now()
      if (Date.now() - finishedAt >= finishGraceMs) {
        clearInterval(watch)
        done({ exit: 'finished (process still running)', pid: child.pid })
      }
    }, pollMs)
    child.on('error', (e) => (clearInterval(watch), done({ exit: `spawn error: ${e.message}`, pid: null })))
    child.on('exit', (code, signal) => (clearInterval(watch), done({ exit: code ?? signal ?? 'unknown', pid: child.pid })))
  })
}

/** `orch-state.mjs stop --reason <reason>`: the stop is appended to status.json stops[] and the slots go back. */
function stopRun(root, run, reason) {
  const r = spawnSync(process.execPath, [join(root, 'scripts', 'orch-state.mjs'), 'stop', '--run', run, '--reason', reason, '--keep-processes'], { cwd: root, encoding: 'utf8', windowsHide: true })
  return r.status === 0
}

/**
 * The supervisor loop. Everything outside the child is injectable for the tests: freeMem (GB), sleep, now, log.
 * Returns { outcome, reason, launches, relaunches, rateWaitMin }.
 */
export async function supervise({ root = ROOT, runArgs, runPlans = process.env.RUN_SUPERVISOR_RUN_PLANS || join(root, 'scripts', 'run-plans.mjs'), freeMem = () => freeMemGb(freemem()), sleep = sleepReal, now = Date.now, log = (l) => console.log(l), lim = limits(), rateLimitWaitMin = RATE_LIMIT_WAIT_MIN, sweep = true, notify = notifyHuman, finishGraceMs = FINISH_GRACE_MS, pollMs = FINISH_POLL_MS, then = null, totalGb = freeMemGb(totalmem()), heartbeatMs = HEARTBEAT_MS, startNext = (a) => launch({ root, argv: a }), cutBranch = (a) => cutNextBranch({ root, ...a }) } = {}) {
  const run = valueOf(runArgs, 'run')
  const other = liveSupervisor(root, run)
  if (other) {
    log(`SUPERVISOR: refused — a supervisor for run ${run} is already running (pid ${other})`)
    return { outcome: 'refused', reason: `a supervisor for run ${run} is already running (pid ${other})`, pid: other, launches: 0, relaunches: 0, rateWaitMin: 0 }
  }
  const sup = { run, pid: process.pid, startedAt: nowIso(), args: runArgs, ...(then ? { then } : {}), launches: [], relaunches: 0, waits: [], phase: 'supervising' }
  // C11: the heartbeat (time + pid), once now and every minute while this supervisor lives; run-restarter.mjs reads it.
  const beat = () => {
    try {
      mkdirSync(join(runsDir(root), run), { recursive: true })
      writeFileSync(heartbeatFile(root, run), `${JSON.stringify({ at: nowIso(), pid: process.pid })}\n`)
    } catch { /* a missed beat is only a late beat */ }
  }
  beat()
  const beatTimer = setInterval(beat, heartbeatMs)
  beatTimer.unref()
  const save = () => {
    mkdirSync(join(runsDir(root), run), { recursive: true })
    writeFileSync(join(runsDir(root), run, 'supervisor.json'), `${JSON.stringify({ ...sup, updatedAt: nowIso() }, null, 2)}\n`)
  }
  const end = (outcome, reason) => {
    // The run is over (finished, stopped or given up): its merged folders go now, not at the next start.
    if (sweep) for (const l of sweepLeftovers({ root })) log(`SUPERVISOR_SWEEP: ${l}`)
    clearInterval(beatTimer)
    sup.phase = outcome
    sup.reason = reason
    save()
    log(`SUPERVISOR: ${outcome} — ${reason}`)
    // C12: the next run starts after a finished run (its parked plans left behind), and only when the PC can carry it.
    if (then) {
      const next = parseThen(then, run)
      const why = next.problem ?? (outcome === 'done' ? chainRefusal(root, run) : `this supervisor ${outcome}: ${reason}`)
      const refusal = why ?? startRefusal({ root, except: run, freeGb: freeMem(), totalGb })
      const parked = refusal ? [] : chainParked(root, run, String(valueOf(runArgs, 'plans') ?? '').split(',').filter(Boolean))
      if (parked.length) log(`SUPERVISOR: --then goes on without parked plan(s) ${parked.join(', ')}; a later plan that depends on one is skipped by the run`)
      // The later steps of the chain ride on the next supervisor's own --then.
      const nextArgv = next.rest ? [...(next.argv ?? []), '--then', next.rest] : next.argv
      if (refusal) log(`SUPERVISOR: --then not started — ${refusal}`)
      else if (next.same) log(`SUPERVISOR: --then continued run ${run} with plans ${valueOf(next.argv, 'plans')} on the same branch, supervisor pid ${startNext(nextArgv)}`)
      else {
        const cut = cutBranch({ from: run, next: next.run })
        if (!cut.ok) log(`SUPERVISOR: --then not started — ${cut.line}`)
        else log(`SUPERVISOR: --then started run ${next.run} (${cut.line}), supervisor pid ${startNext(nextArgv)}`)
      }
    }
    return { outcome, reason, launches: sup.launches.length, relaunches: sup.relaunches, rateWaitMin: sup.waits.filter((w) => w.kind === 'rate-limit').reduce((a, w) => a + w.minutes, 0) }
  }
  const giveUp = (reason) => {
    stopRun(root, run, reason)
    return end('gave-up', reason)
  }
  // Written before anything else: until run-plans.mjs writes status.json (after its preflight and plan lint), this file
  // is how `orch-state.mjs watch` tells a run that is starting from one that does not exist.
  save()
  if (sweep) {
    for (const l of closeStaleRuns({ root, except: run })) log(`SUPERVISOR: ${l}`)
    for (const l of sweepLeftovers({ root })) log(`SUPERVISOR_SWEEP: ${l}`)
  }
  let rateWaitMs = 0
  for (;;) {
    const before = readJson(statusFile(root, run))
    log(`SUPERVISOR: launch ${sup.launches.length + 1} · ${nowIso()} · node ${runPlans.replace(/\\/g, '/')} ${runArgs.join(' ')}`)
    // A run marked finished is relaunched like any other start, with new plans or with the ones it left (parked, skipped):
    // its old `finished` phase is not this launch's end (staleAttempts).
    const fresh = before?.phase === 'finished' && newPlansOf(runArgs, before).length > 0
    if (fresh) log(`SUPERVISOR: run ${run} was finished; relaunching it with new plan(s) ${newPlansOf(runArgs, before).join(', ')}`)
    const r = await runChild({ root, runPlans, runArgs, finishGraceMs, pollMs, staleAttempts: before?.phase === 'finished' ? (before.attempts ?? 0) : null })
    const c = classify(before, readJson(statusFile(root, run)), r.exit)
    sup.launches.push({ at: nowIso(), pid: r.pid, exit: r.exit, kind: c.kind, reason: c.reason })
    save()
    if (c.kind === 'refused') {
      // B8: a refused start reaches the Human at once, as an ask does.
      const line = refusalLine(root, run, c.reason)
      log(`SUPERVISOR: refused — ${line}`)
      try {
        notify({ title: `Run ${run}: the start was refused`, text: `${line.slice(0, 300)}\nSee: .claude/orchestrator-runs/${run}.console.log` })
      } catch { /* a notice never stops the supervisor */ }
    }
    if (['finished', 'stopped', 'refused'].includes(c.kind)) return end('done', `${c.kind}: ${c.reason}`)
    if (c.kind === 'died') {
      if (sup.relaunches >= lim.maxRelaunches) return giveUp(`supervisor gave up after ${lim.maxRelaunches} relaunches: ${c.reason}`)
      stopRun(root, run, c.reason)
      sup.relaunches++
      log(`SUPERVISOR: ${c.reason} — relaunch ${sup.relaunches} of ${lim.maxRelaunches}`)
    } else {
      const resetAt = rateLimitResetMs(c.reason, now())
      // One minute past a named reset; else the configured wait.
      const waitMs = resetAt ? resetAt - now() + 60_000 : rateLimitWaitMin * 60_000
      if (rateWaitMs + waitMs > RATE_LIMIT_CAP_MIN * 60_000) return giveUp(`supervisor gave up: the rate-limit waits would pass ${RATE_LIMIT_CAP_MIN / 60} hours (${Math.round(rateWaitMs / 60_000)} min waited, next ${Math.round(waitMs / 60_000)} min) — ${c.reason}`)
      rateWaitMs += waitMs
      sup.waits.push({ at: nowIso(), kind: 'rate-limit', minutes: Math.round(waitMs / 60_000), until: new Date(now() + waitMs).toISOString() })
      save()
      log(`SUPERVISOR: ${c.reason.slice(0, 200)} — waiting ${Math.round(waitMs / 60_000)} min${resetAt ? ' (the reset the error names)' : ''}, then the same command`)
      await sleep(waitMs)
    }
    // Free memory before every relaunch: wait while it is below the floor, re-checked every MEM_POLL_MIN minutes.
    // C11b: and while as many other runs are live as this PC carries (two on 16 GB), whatever the free memory.
    const others = () => liveRuns(root, run)
    let free = freeMem()
    let waited = 0
    while (free < lim.minFreeMemGb || others().length >= maxLiveRuns(totalGb)) {
      if (waited >= MEM_WAIT_MAX_MIN) {
        sup.waits.push({ at: nowIso(), kind: 'memory', minutes: waited })
        return giveUp(free < lim.minFreeMemGb ? `low memory: ${free} GB free` : `low memory: ${others().length} other run(s) live (${others().join(', ')}), at most ${maxLiveRuns(totalGb)} on ${totalGb} GB`)
      }
      log(free < lim.minFreeMemGb ? `SUPERVISOR: ${free} GB free memory, ${lim.minFreeMemGb} GB needed — re-checking in ${MEM_POLL_MIN} min (${waited} of ${MEM_WAIT_MAX_MIN} min waited)` : `SUPERVISOR: ${others().length} other run(s) live (${others().join(', ')}), at most ${maxLiveRuns(totalGb)} on ${totalGb} GB — re-checking in ${MEM_POLL_MIN} min (${waited} of ${MEM_WAIT_MAX_MIN} min waited)`)
      await sleep(MEM_POLL_MIN * 60_000)
      waited += MEM_POLL_MIN
      free = freeMem()
    }
    if (waited) sup.waits.push({ at: nowIso(), kind: 'memory', minutes: waited })
  }
}

/**
 * Runs whose status.json still says `running` but that nothing carries (no live supervisor, no fresh heartbeat, no status
 * update for a long time) are closed as `stopped` — `orch-state.mjs watch` does the judging and the closing, so their
 * evidence reaches the brain and their folders and open questions are listed. `except` (this supervisor's own run) is
 * left alone. Returns one line per run closed.
 */
export function closeStaleRuns({ root = ROOT, except = null, run = (args) => spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', timeout: 60_000, windowsHide: true }) } = {}) {
  const lines = []
  let names = []
  try {
    names = readdirSync(runsDir(root), { withFileTypes: true }).filter((d) => d.isDirectory() && d.name !== except).map((d) => d.name)
  } catch { /* no runs yet */ }
  for (const n of names) {
    if (readJson(statusFile(root, n))?.phase !== 'running') continue
    const r = run([join(root, 'scripts', 'orch-state.mjs'), 'watch', '--run', n])
    const first = String(r.stdout ?? '').split(/\r?\n/).find((l) => l.trim())
    if (first && /^STOPPED: process died/.test(first)) lines.push(`closed run ${n} as stopped — ${first.replace(/^STOPPED: /, '')}`)
  }
  return lines
}

// ---- the leftover sweep -----------------------------------------------------------------------------------------

/**
 * What dead runs left, at a run's start and end: one line per folder removed or kept, with the reason.
 * orphan-sweep.mjs (orphaned dev processes) and free-merged-slots.mjs --no-fetch --no-sweep (slots on merged branches,
 * merge folders of merged runs) run as they are; then worktree-clean.mjs's sweep judges every kit-made worktree
 * (builders, merge and review folders, agent folders) by its rules: clean, merged or safe on origin, not parked, not in
 * a hand-off, run not live. `git worktree remove` without --force, the branch kept; a held Windows folder is a line.
 */
export function sweepLeftovers({ root = ROOT } = {}) {
  const lines = []
  for (const [script, args] of [['orphan-sweep.mjs', ['--quiet']], ['free-merged-slots.mjs', ['--no-fetch', '--no-sweep']]]) {
    const p = join(root, 'scripts', script)
    if (!existsSync(p)) continue
    const r = spawnSync(process.execPath, [p, ...args], { cwd: root, encoding: 'utf8', timeout: 5 * 60_000, windowsHide: true })
    for (const l of `${r.stdout ?? ''}`.split('\n').map((x) => x.trim()).filter(Boolean)) lines.push(`${script}: ${l}`)
    if (r.status !== 0) lines.push(`${script}: exit ${r.status} — ${String(r.stderr ?? '').trim().split('\n').pop() || 'no output'}`)
  }
  lines.push(...sweepWorktrees({ root }))
  if (!lines.length) lines.push('nothing left by earlier runs')
  return lines
}

// ---- command line -----------------------------------------------------------------------------------------------

const isMain = process.argv[1] && resolve(process.argv[1]) === SELF
if (isMain) {
  const argv = process.argv.slice(2)
  if (argv.includes('--free-mem')) {
    // C11b: 0 while as many runs are live as this PC carries, so /orchestrate's "4 GB free" rule refuses a third run.
    const total = freeMemGb(totalmem())
    const live = liveRuns(ROOT)
    if (live.length >= maxLiveRuns(total)) console.error(`SUPERVISOR: ${live.length} run(s) live (${live.join(', ')}); at most ${maxLiveRuns(total)} on ${total} GB — free memory reported as 0`)
    console.log(live.length >= maxLiveRuns(total) ? 0 : freeMemGb(freemem()))
    process.exit(0)
  }
  const supervising = argv[0] === '--supervise'
  const all = supervising ? argv.slice(1) : argv
  const thenAt = all.findIndex((a) => a === '--then' || a.startsWith('--then='))
  const then = thenAt === -1 ? null : all[thenAt].startsWith('--then=') ? all[thenAt].slice(7) : all[thenAt + 1] ?? ''
  const runArgs = thenAt === -1 ? all : all.filter((_, i) => i !== thenAt && !(!all[thenAt].startsWith('--then=') && i === thenAt + 1))
  if (then !== null && parseThen(then, valueOf(runArgs, 'run')).problem) {
    console.error(`usage: --then "<run> --plans <NNN,NNN>[; <NNN,NNN>…]" — ${parseThen(then, valueOf(runArgs, 'run')).problem}`)
    process.exit(2)
  }
  const run = valueOf(runArgs, 'run')
  const problem = !run ? '--run is missing' : runNameProblem(run) ?? (!valueOf(runArgs, 'plans') ? '--plans is missing' : runArgs.includes('--dry-run') ? '--dry-run is run with run-plans.mjs itself' : null)
  if (problem) {
    console.error(`usage: node scripts/run-supervisor.mjs --run <run> --plans <NNN,NNN> [run-plans.mjs flags] — ${problem}`)
    process.exit(2)
  }
  const live = supervising ? null : liveSupervisor(ROOT, run)
  if (live) {
    console.error(`SUPERVISOR_REFUSED: a supervisor for run ${run} is already running (pid ${live})`)
    process.exit(2)
  }
  if (!supervising) {
    console.log(`SUPERVISOR_STARTED ${launch({ argv: then === null ? runArgs : [...runArgs, '--then', then] })}`)
    process.exit(0)
  }
  supervise({ runArgs, then }).then((r) => process.exit(r.outcome === 'done' ? 0 : 2), (e) => {
    console.error(`SUPERVISOR: crashed — ${e?.stack ?? e}`)
    process.exit(1)
  })
}
