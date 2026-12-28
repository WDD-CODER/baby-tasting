/**
 * A counted number of heavy jobs on this PC at once (2; KIT_HEAVY_JOBS=1-3 sets another count).
 * Every kit script that runs a gate, a merge check, the final gate or local CI takes a place first, whichever session,
 * project or run started it; builders and reviewers (model calls, mostly waiting) never take one.
 *
 * Place 1 is a folder under ~/.ai-workflow-kit/ (`heavy.lock`; KIT_HEAVY_LOCK_DIR overrides the parent), place n is
 * `heavy.lock.<n>`; creating a folder is atomic. A place past the first is taken only while the PC has room: free
 * memory at least orchestrator.builderMemGb and the CPU under orchestrator.maxCpuPct (the same room a run asks for one
 * more builder), because test suites use every core and two at once each run slower. An exclusive job (a rerun that
 * must run alone, local CI, the final gate) takes place 1 and waits until every other place is free; while it holds
 * place 1 nobody takes another. Each owner.json names the holder's pid, label and start. A holder whose process is gone
 * is taken over at once (by an atomic rename, so only one waiter wins). The holder sets KIT_HEAVY_LOCK_HELD=<pid> in
 * its environment, so the commands it starts never wait for their own job. KIT_HEAVY_LOCK=off turns it off; under
 * `node --test` it is off unless KIT_HEAVY_LOCK=on (a test's fake gates).
 *
 *   import { holdHeavyLock, holdHeavyLockSync } from './lib/heavy-lock.mjs'
 *   const release = await holdHeavyLock('the plan gate'); try { … } finally { release() }
 *   const release = await holdHeavyLock('the rerun', { exclusive: true })
 */
import { mkdirSync, readFileSync, writeFileSync, rmSync, renameSync, existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir, cpus, freemem } from 'node:os'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

// Two places by default (the Human, 2026-12-20); KIT_HEAVY_JOBS (1-3) sets another count for one shell or a PC's
// environment. No config key: the orchestrator key budget (tools/size-budget.json) holds.
const HEAVY_JOBS = 2
const ROOM_MEM_GB = Number(3) || 3
const ROOM_CPU_PCT = Number(70) || 70
const WAIT_MS = 2000
const SAY_EVERY_MS = 60_000
// A folder that is still being made or removed on Windows answers EPERM / EACCES / EBUSY: held, try again.
const BUSY = new Set(['EEXIST', 'EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'])
const rmQuiet = (p) => { try { rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* next try */ } }

export const lockDir = (env = process.env) => join(env.KIT_HEAVY_LOCK_DIR || join(homedir(), '.ai-workflow-kit'), 'heavy.lock')
/** How many heavy jobs may run at once: KIT_HEAVY_JOBS, else 2; 1 to 3. */
export const heavyJobs = (env = process.env) => Math.min(3, Math.max(1, Math.floor(Number(env.KIT_HEAVY_JOBS) || HEAVY_JOBS)))
/** Place n's folder: heavy.lock, heavy.lock.2, heavy.lock.3. */
const placeDir = (env, n) => (n === 1 ? lockDir(env) : `${lockDir(env)}.${n}`)

function alive(pid) {
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}

function owner(dir) {
  try { return JSON.parse(readFileSync(join(dir, 'owner.json'), 'utf8')) } catch { return null }
}
/** A place's live holder ({ pid, label, at, exclusive }) or null (free, or its holder is gone). */
function liveOwner(dir) {
  const o = existsSync(dir) ? owner(dir) : null
  return o && alive(o.pid) ? o : null
}

/**
 * Whether this process should take a place: not when the lock is off, under a test runner, or when a parent process
 * holds one now (KIT_HEAVY_LOCK_HELD names another pid that owns a place). This process itself always takes one: its
 * second gate counts as a second job.
 */
export function lockWanted(env = process.env) {
  if (env.KIT_HEAVY_LOCK === 'off') return false
  if (env.NODE_TEST_CONTEXT && env.KIT_HEAVY_LOCK !== 'on') return false
  const held = Number(env.KIT_HEAVY_LOCK_HELD)
  if (held && held !== process.pid && alive(held) && [1, 2, 3].some((n) => owner(placeDir(env, n))?.pid === held)) return false
  return true
}

/** One try at one place: { got: true } or { got: false, holder }. A holder that is gone is renamed away (one waiter wins) and retried. */
function tryPlace(dir, label, say, exclusive) {
  for (let i = 0; i < 2; i++) {
    try {
      mkdirSync(join(dir, '..'), { recursive: true })
      mkdirSync(dir)
      writeFileSync(join(dir, 'owner.json'), JSON.stringify({ pid: process.pid, label, at: new Date().toISOString(), ...(exclusive ? { exclusive: true } : {}) }))
      return { got: true }
    } catch (e) {
      if (!BUSY.has(e.code)) throw e
      const o = owner(dir)
      // No owner.json: another process is between its mkdir and its write (wait), or died there (30 s on: take over).
      let orphan = false
      if (!o) { try { orphan = Date.now() - statSync(dir).mtimeMs > 30_000 } catch { continue } }
      if (orphan || (o && o.pid !== process.pid && !alive(o.pid))) {
        const gone = `${dir}.gone-${process.pid}-${Date.now()}`
        try { renameSync(dir, gone) } catch { return { got: false, holder: owner(dir) } }
        say(`HEAVY_LOCK: taken over — ${o ? `${o.label} (pid ${o.pid}) is gone` : 'a holder that never wrote its name'}`)
        rmQuiet(gone)
        continue
      }
      return { got: false, holder: o }
    }
  }
  return { got: false, holder: owner(dir) }
}

/**
 * The PC's room for one more heavy job, measured between two tries (`prev` keeps the last CPU sample): null when free
 * memory is at least ROOM_MEM_GB and the CPU under ROOM_CPU_PCT, else why not. The first try has no CPU figure yet.
 */
export function heavyRoom(prev, { mem = () => freemem(), cpu = () => cpus(), memGb = ROOM_MEM_GB, cpuPct = ROOM_CPU_PCT } = {}) {
  const now = cpu()
  const before = prev.cpus
  prev.cpus = now
  const freeGb = Math.floor((Number(mem()) / 2 ** 30) * 10) / 10
  if (freeGb < memGb) return `${freeGb} GB free, a second heavy job needs ${memGb}`
  if (!before) return 'measuring the CPU'
  let idle = 0
  let total = 0
  for (let i = 0; i < Math.min(before.length, now.length); i++) {
    for (const [k, v] of Object.entries(now[i].times)) total += v - before[i].times[k]
    idle += now[i].times.idle - before[i].times.idle
  }
  const busy = total > 0 ? Math.round((1 - idle / total) * 100) : 0
  return busy >= cpuPct ? `CPU ${busy} % busy, a second heavy job needs under ${cpuPct} %` : null
}

/**
 * One try at the lock: { got: true, dir } or { got: false, holder, why }. Place 1 first. A later place only when no
 * exclusive job holds place 1 and `room()` says there is room. An exclusive job takes place 1 and is then waiting
 * (got: false, dir: place 1) until every other place is free.
 */
function tryTake(env, label, say, { exclusive, room, max }) {
  const first = placeDir(env, 1)
  const one = tryPlace(first, label, say, exclusive)
  if (one.got) return { got: true, dir: first }
  if (exclusive || max < 2) return { got: false, holder: one.holder, why: max < 2 ? '' : 'an exclusive job waits for place 1' }
  if (one.holder?.exclusive) return { got: false, holder: one.holder, why: `${one.holder.label} runs alone` }
  const why = room()
  if (why) return { got: false, holder: one.holder, why }
  for (let n = 2; n <= max; n++) {
    const t = tryPlace(placeDir(env, n), label, say, false)
    if (t.got) return { got: true, dir: placeDir(env, n) }
  }
  return { got: false, holder: one.holder, why: `all ${max} places are held` }
}
/** The other places' live holders (an exclusive holder of place 1 waits for them). */
const othersHeld = (env) => [2, 3].map((n) => liveOwner(placeDir(env, n))).filter(Boolean)

function releaser(dir, env) {
  let done = false
  const prev = env.KIT_HEAVY_LOCK_HELD
  env.KIT_HEAVY_LOCK_HELD = String(process.pid)
  const release = () => {
    if (done) return
    done = true
    if (prev === undefined) delete env.KIT_HEAVY_LOCK_HELD
    else env.KIT_HEAVY_LOCK_HELD = prev
    if (owner(dir)?.pid === process.pid) rmQuiet(dir)
    process.off('exit', release)
  }
  process.on('exit', release)
  return release
}

const waitingLine = (h, why, max) => `HEAVY_LOCK: waiting — ${h?.label ?? 'another heavy job'}${h?.pid ? ` (pid ${h.pid})` : ''} holds it${h?.at ? ` since ${String(h.at).slice(11, 16)} UTC` : ''}; ${max < 2 ? 'one heavy job on this PC at a time' : `up to ${max} heavy jobs at once${why ? ` — ${why}` : ''}`}`

/**
 * Wait for a place (async); returns release(). No lock wanted: returns a no-op. `exclusive`: run alone (place 1 and no
 * other place held). `room`: the room check for a later place (tests).
 */
export async function holdHeavyLock(label, { env = process.env, say = (l) => console.log(l), waitMs = WAIT_MS, exclusive = false, room = null } = {}) {
  if (!lockWanted(env)) return () => {}
  const max = heavyJobs(env)
  const sample = {}
  const roomNow = room ?? (() => heavyRoom(sample))
  let last = 0
  for (;;) {
    const t = tryTake(env, label, say, { exclusive, room: roomNow, max })
    if (t.got) {
      const release = releaser(t.dir, env)
      if (!exclusive) return release
      // Place 1 is held: wait until the other places are free; nobody takes a new one meanwhile.
      for (let others = othersHeld(env); others.length; others = othersHeld(env)) {
        if (Date.now() - last >= SAY_EVERY_MS) { say(waitingLine(others[0], `${label} runs alone and waits for it`, max)); last = Date.now() }
        await new Promise((r) => setTimeout(r, waitMs))
      }
      return release
    }
    if (Date.now() - last >= SAY_EVERY_MS) { say(waitingLine(t.holder, t.why, max)); last = Date.now() }
    await new Promise((r) => setTimeout(r, waitMs))
  }
}

/** The same, blocking (for the scripts whose gate runs synchronously). */
export function holdHeavyLockSync(label, { env = process.env, say = (l) => console.log(l), waitMs = WAIT_MS, exclusive = false, room = null } = {}) {
  if (!lockWanted(env)) return () => {}
  const max = heavyJobs(env)
  const sample = {}
  const roomNow = room ?? (() => heavyRoom(sample))
  const sleeper = new Int32Array(new SharedArrayBuffer(4))
  let last = 0
  for (;;) {
    const t = tryTake(env, label, say, { exclusive, room: roomNow, max })
    if (t.got) {
      const release = releaser(t.dir, env)
      if (!exclusive) return release
      for (let others = othersHeld(env); others.length; others = othersHeld(env)) {
        if (Date.now() - last >= SAY_EVERY_MS) { say(waitingLine(others[0], `${label} runs alone and waits for it`, max)); last = Date.now() }
        Atomics.wait(sleeper, 0, 0, waitMs)
      }
      return release
    }
    if (Date.now() - last >= SAY_EVERY_MS) { say(waitingLine(t.holder, t.why, max)); last = Date.now() }
    Atomics.wait(sleeper, 0, 0, waitMs)
  }
}

/** Who holds place 1 now ({ pid, label, at } or null) — for a status line. */
export function heavyLockHolder(env = process.env) {
  const dir = lockDir(env)
  return existsSync(dir) ? owner(dir) : null
}
/** The live holders of every place, and the number of places: { held: [{ pid, label, at }], max } — "heavy n/max". */
export function heavyLockUse(env = process.env) {
  const max = heavyJobs(env)
  return { held: [1, 2, 3].map((n) => liveOwner(placeDir(env, n))).filter(Boolean), max }
}

// CLI, for a heavy command typed by hand or run by an agent:
//   node scripts/lib/heavy-lock.mjs run -- <command…>   wait for the lock, run the command, free the lock, exit with its code
//   node scripts/lib/heavy-lock.mjs status              who holds it now (HEAVY_LOCK: free | held by …)
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [verb, ...rest] = process.argv.slice(2)
  if (verb === 'status') {
    const h = heavyLockHolder()
    // A holder that is gone counts as free: the next job takes the lock over at once.
    if (h && !alive(h.pid)) console.log(`HEAVY_LOCK: free (left by ${h.label}, pid ${h.pid}, which is gone)`)
    else console.log(h ? `HEAVY_LOCK: held by ${h.label} (pid ${h.pid}) since ${String(h.at).slice(11, 16)} UTC` : 'HEAVY_LOCK: free')
  } else if (verb === 'run' && rest[0] === '--' && rest.length > 1) {
    const command = rest.slice(1).join(' ')
    const release = holdHeavyLockSync(`${command.slice(0, 60)} (by hand)`)
    let code = 1
    try { code = spawnSync(command, { shell: true, stdio: 'inherit', env: process.env }).status ?? 1 } finally { release() }
    process.exit(code)
  } else if (verb === 'run-b64' && /^[A-Za-z0-9+/=]+$/.test(rest[0] ?? '')) {
    // The builder hook's form: the command's exact bytes as base64 (no quoting layer), run as `<bash> -c "<exact string>"` —
    // the shell the builder's own Bash tool uses (KIT_BUILDER_SHELL = hooks.shellPath, else bash) — never cmd.exe.
    const command = Buffer.from(rest[0], 'base64').toString('utf8')
    const release = holdHeavyLockSync(`${command.slice(0, 60)} (builder)`)
    let code = 1
    try { code = spawnSync(process.env.KIT_BUILDER_SHELL || 'bash', ['-c', command], { stdio: 'inherit', env: process.env }).status ?? 1 } finally { release() }
    process.exit(code)
  } else {
    console.error('usage: node scripts/lib/heavy-lock.mjs run -- <command…> | run-b64 <base64> | status')
    process.exit(1)
  }
}
