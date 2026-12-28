/**
 * Room for one more builder on this PC, and the pool that starts a wave's builders by it (scripts/run-plans.mjs;
 * docs/agent/orchestrator.md "Builders at once").
 *
 * Room = free memory (GB, the same figure as `run-supervisor.mjs --free-mem` prints) and the CPU busy share between two
 * os.cpus() samples CPU_SAMPLE_MS apart.
 */
import os from 'node:os'
import { freeMemGb } from './orch-run.mjs'

export const CPU_SAMPLE_MS = 5_000
export const ROOM_POLL_MS = 30_000

const delay = (ms) => new Promise((r) => setTimeout(r, ms))

/** The CPU busy share (0–100, whole) between two os.cpus() samples; 0 when no time passed. */
export function cpuBusyPct(before, after) {
  let idle = 0
  let total = 0
  for (let i = 0; i < Math.min(before.length, after.length); i++) {
    for (const [k, v] of Object.entries(after[i].times)) total += v - before[i].times[k]
    idle += after[i].times.idle - before[i].times.idle
  }
  return total > 0 ? Math.round((1 - idle / total) * 100) : 0
}

/** { freeGb, cpuPct } of this PC, the CPU sampled over `sampleMs`. */
export async function measureRoom({ sampleMs = CPU_SAMPLE_MS, cpus = () => os.cpus(), freemem = () => os.freemem(), sleep = delay } = {}) {
  const before = cpus()
  await sleep(sampleMs)
  return { freeGb: freeMemGb(freemem()), cpuPct: cpuBusyPct(before, cpus()) }
}

/** Why there is no room for one more builder, or null: free memory under `builderMemGb`, or the CPU not under `maxCpuPct`. */
export function roomProblem({ freeGb, cpuPct }, { builderMemGb, maxCpuPct }) {
  if (freeGb < builderMemGb) return `${freeGb} GB free, needs ${builderMemGb}`
  if (cpuPct >= maxCpuPct) return `CPU ${cpuPct} % busy, needs under ${maxCpuPct} %`
  return null
}

/**
 * The builder pool. `admit(nnn, rank)` resolves when plan `nnn` may start: fewer than `cap` plans run, `mayBeside(nnn,
 * other)` holds for every running one, and — only while something runs, so a run never stalls — `room()` returns null.
 * A plan without room is asked again every `pollMs` (and when a running plan ends); `onWait(nnn, why)` is told once per
 * plan. The lowest `rank` that may run goes first. `done(nnn)` ends it. `room: null` = no room check (a forced number).
 * `outside(nnn, fn)` runs a plan the pool did not start (a resumed answer): it starts at once, and with `countOutside`
 * the pool's plans respect it like their own.
 */
export function createPool({ cap, mayBeside, room = null, pollMs = ROOM_POLL_MS, onWait = () => {}, countOutside = true }) {
  const waiting = []
  const running = []
  let wake = null
  let version = 0
  let pumping = false
  const changed = () => {
    version++
    wake?.()
  }
  const nextChange = (ms = null) => new Promise((res) => {
    const timer = ms === null ? null : setTimeout(() => wake?.(), ms)
    wake = () => {
      wake = null
      clearTimeout(timer)
      res()
    }
  })
  const mayRun = (nnn) => running.length < cap && running.every((other) => mayBeside(nnn, other))
  const pump = async () => {
    if (pumping) return
    pumping = true
    try {
      while (waiting.length) {
        // Every request of this turn is in before one is picked.
        await new Promise((r) => setImmediate(r))
        const next = [...waiting].sort((a, b) => a.rank - b.rank).find((w) => mayRun(w.nnn))
        if (!next) {
          await nextChange()
          continue
        }
        if (room && running.length) {
          const seen = version
          const why = await room()
          // A plan ended or started while the PC was measured: decide again with what runs now.
          if (version !== seen) continue
          if (why) {
            if (!next.waited) {
              next.waited = true
              onWait(next.nnn, why)
            }
            await nextChange(pollMs)
            continue
          }
        }
        waiting.splice(waiting.indexOf(next), 1)
        running.push(next.nnn)
        next.start()
      }
    } finally {
      pumping = false
    }
  }
  const end = (nnn) => {
    const at = running.indexOf(nnn)
    if (at >= 0) running.splice(at, 1)
    changed()
  }
  return {
    admit(nnn, rank = 0) {
      return new Promise((start) => {
        waiting.push({ nnn, rank, start })
        changed()
        pump()
      })
    },
    done: end,
    async outside(nnn, fn) {
      if (!countOutside) return fn()
      running.push(nnn)
      changed()
      try {
        return await fn()
      } finally {
        end(nnn)
      }
    },
  }
}
