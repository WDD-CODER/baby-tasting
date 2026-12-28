/**
 * A lesson is a hypothesis with a source, a signal and an end — the rules of the kit's own lessons
 * (docs/agent/kit-lessons/<role>.md, written only by the kit's tools/kit-lessons.mjs after the Human's yes).
 *
 * - The line: `- K<n>: <text> — scope <globs | stage X | -> — signal <cause key> — added <YYYY-MM-DD> — why: … (issue I<n>, since v<x.y.z>)`.
 * - Never from one event: a lesson is proposed only when the same stable cause key recurs 3 times in at least 2 runs. A
 *   park of class `infra` (the PC's, not the plan's) and a finding id never count.
 * - The always-read text of a role (scope `-`) is capped at ALWAYS_CAP characters; a scoped line does not count.
 * - A lesson whose signal did not get rarer over 20 exposures than in the 20 runs before it was added is proposed for
 *   retirement (`retire? …`), never retired by a script.
 */
import { parkClass } from './run-measure.mjs'

export const ALWAYS_CAP = 1600
export const PROPOSE_TIMES = 3
export const PROPOSE_RUNS = 2
export const RETIRE_EXPOSURES = 20

const oneLine = (s) => String(s ?? '').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim()
const bare = (line) => String(line ?? '').trim().replace(/^-\s+/, '')

/** The kind of a gate command: e2e, lint, test, build, the `npm run <x>` script name, or the program's name. */
export function commandKind(command) {
  const c = String(command ?? '').trim()
  if (!c) return '-'
  if (/--e2e\b|\be2e\b|playwright/i.test(c)) return 'e2e'
  if (/\blint\b|eslint/i.test(c)) return 'lint'
  if (/\btest\b|--test\b|vitest|jest/i.test(c)) return 'test'
  if (/\bbuild\b|\btsc\b/i.test(c)) return 'build'
  const run = /\bnpm\s+run\s+([\w:-]+)/.exec(c)
  if (run) return run[1].toLowerCase()
  const prog = c.split(/\s+/)[0].split(/[\\/]/).pop()
  return prog.replace(/\.\w+$/, '').toLowerCase() || '-'
}

/** The folder of a path, at most two segments deep (`src/app/list.ts` → `src/app`); `-` for none. */
export function folderOf(path) {
  const parts = String(path ?? '').replace(/\\/g, '/').replace(/^\.\//, '').split('/').filter(Boolean)
  if (parts.length < 2) return parts.length && !/\.\w+$/.test(parts[0]) ? parts[0] : '-'
  return parts.slice(0, Math.min(2, parts.length - 1)).join('/')
}

/**
 * The stable prefix of a park reason: the words before the first colon, dash or bracket, paths, digits and every other
 * character but letters and spaces removed — so the key is accepted by every tool that carries it (no " — ", no brackets).
 */
const reasonPrefix = (reason) => oneLine(reason).split(/:| — | - |[([<]/)[0].toLowerCase().replace(/[\w.-]*[\\/][\w./\\-]*/g, '').replace(/[^a-z ]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40).trim()

/**
 * The stable cause key of one event, or null when it has none: a gate failure → `gate-fail:<command kind>:<folder>`,
 * a park → `park:<reason prefix>` (null for an infra park), an INV question → `inv:<id>`, a Human ask → `ask:<kind>`, a timeout → `timeout:<command kind>`. A finding id is never a key.
 */
export function causeKey(ev) {
  if (!ev || ev.parkClass === 'infra') return null
  const kind = String(ev.kind ?? '')
  if (kind === 'gate-fail') return `gate-fail:${commandKind(ev.command)}:${folderOf(ev.path)}`
  if (kind === 'park') {
    const reason = ev.reason ?? ev.text
    if (parkClass(reason) !== 'plan') return null
    const p = reasonPrefix(reason)
    // A park the Human or the supervisor stopped is not the plan's cause.
    return p && p !== 'stopped' ? `park:${p}` : null
  }
  if (kind === 'inv') return /^INV-\d+$/.test(String(ev.inv ?? '')) ? `inv:${ev.inv}` : null
  if (kind === 'ask') return ev.askKind ? `ask:${String(ev.askKind).toLowerCase()}` : null
  // An env-fail is the PC's, never the plan's; a timeout keys on its command (`timed out: npm run e2e` → timeout:e2e).
  if (kind === 'timeout') {
    const text = String(ev.text ?? '')
    return `timeout:${commandKind(ev.command ?? (text.includes(':') ? text.replace(/^[^:]*:\s*/, '') : ''))}`
  }
  return null
}

const ROLE_OF = { 'gate-fail': 'builder', park: 'builder', timeout: 'builder', 'env-fail': 'builder', inv: 'planner', ask: 'planner' }

/**
 * Proposed lessons (never written): { id, role, scope, source, reason, signal, added, text } for every cause key seen
 * PROPOSE_TIMES times in at least PROPOSE_RUNS runs. A key an `existing` lesson watches is skipped.
 */
export function proposeLessons({ causes = [], existing = [], now = new Date().toISOString() }) {
  const watched = new Set(existing.map((l) => l.signal).filter(Boolean))
  const added = String(now).slice(0, 10)
  const groups = new Map()
  for (const c of causes) {
    const key = causeKey(c)
    if (!key || watched.has(key)) continue
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(c)
  }
  const out = []
  for (const [key, list] of groups) {
    const runs = [...new Set(list.map((c) => String(c.run ?? '-')))]
    if (list.length < PROPOSE_TIMES || runs.length < PROPOSE_RUNS) continue
    const first = list[0]
    const folder = first.kind === 'gate-fail' ? folderOf(first.path) : '-'
    out.push({
      role: first.role ?? ROLE_OF[first.kind] ?? 'builder', scope: folder === '-' ? '-' : `${folder}/**`, source: `runs ${runs.join(',')}`,
      reason: `${list.length} times in ${runs.length} runs (${key})`, signal: key, added, text: `before the gate, prevent ${key}`,
    })
  }
  return out.map((p, i) => ({ id: `P${i + 1}`, ...p }))
}

/** The scope of a lesson line, or null when the line has none. */
export const scopeOf = (line) => / — scope (.+?) — /.exec(bare(line))?.[1]?.trim() ?? null

/** A scope read in every plan: `-`, or a glob with no fixed folder (`**`, `*.md`) — it counts against the cap too. */
export const isAlwaysScope = (scope) => scope === null || scope === undefined || scope === '-' || (!/^stage\s/.test(scope) && String(scope).split(',').some((g) => staticPrefix(g) === ''))

export const capMessage = (role) => `LESSON_CAP: ${role} full — merge or retire a line first`

/** The static part of a glob, before the first wildcard. */
const staticPrefix = (glob) => String(glob).trim().replace(/\\/g, '/').replace(/^\.\//, '').split(/[*?[{]/)[0]
/** Two globs meet when one's static prefix starts with the other's. */
export const globsMeet = (a, b) => {
  const pa = staticPrefix(a)
  const pb = staticPrefix(b)
  return pa.startsWith(pb) || pb.startsWith(pa)
}

/**
 * The lines a role reads for one plan, without the leading dash: every always-read line (scope `-`, or a kit line with no
 * scope yet), the glob-scoped lines whose globs meet `planScope`, and `stage X` lines when `stage` is X.
 */
export function lessonsFor(lines, planScope = [], { stage = null } = {}) {
  const scope = (planScope ?? []).filter(Boolean)
  return (lines ?? []).map(bare).filter((l) => {
    if (!l) return false
    const s = scopeOf(l)
    if (s === null || s === '-') return true
    if (/^stage\s/.test(s)) return Boolean(stage) && s.replace(/^stage\s+/, '').split(',').map((x) => x.trim()).includes(stage)
    return s.split(',').some((g) => scope.some((p) => globsMeet(g, p)))
  })
}

/**
 * Retirement candidates: for each lesson { id, signal, added }, the RETIRE_EXPOSURES runs before `added` and the first
 * RETIRE_EXPOSURES runs on or after it (runs: { run, date }); listed when the share of runs with the signal did not drop.
 * Rows { id, before, beforeN, after, afterN, line }.
 */
export function retireCandidates({ lessons = [], runs = [], causes = [], exposures = RETIRE_EXPOSURES }) {
  const ordered = runs.map((r, i) => ({ ...r, i })).sort((a, b) => (String(a.date) < String(b.date) ? -1 : String(a.date) > String(b.date) ? 1 : a.i - b.i))
  const hits = new Map()
  for (const c of causes) {
    const key = causeKey(c)
    if (!key) continue
    if (!hits.has(key)) hits.set(key, new Set())
    hits.get(key).add(String(c.run))
  }
  const rows = []
  for (const l of lessons) {
    if (!l?.signal || !l?.added) continue
    const before = ordered.filter((r) => String(r.date).slice(0, 10) < l.added).slice(-exposures)
    const after = ordered.filter((r) => String(r.date).slice(0, 10) >= l.added).slice(0, exposures)
    if (after.length < exposures || !before.length) continue
    const seen = hits.get(l.signal) ?? new Set()
    const b = before.filter((r) => seen.has(String(r.run))).length
    const a = after.filter((r) => seen.has(String(r.run))).length
    if (a / after.length < b / before.length) continue
    rows.push({ id: l.id, before: b, beforeN: before.length, after: a, afterN: after.length, line: `retire? ${l.id} exposures ${after.length} signal before ${b}/${before.length} after ${a}/${after.length}` })
  }
  return rows
}
