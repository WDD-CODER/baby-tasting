/**
 * Run measure — one row per plan from a run folder (`calls.csv` + `status.json`), with no model call and no network.
 * Shared by brain.mjs (send, backfill), orch-state.mjs (scorecard) and the kit's trend (tools/kit-learn.mjs).
 *
 *   import { measureRun, parkClass } from './lib/run-measure.mjs'
 *   measureRun('<project>/.claude/orchestrator-runs/<run>', { root: '<project>' })  →  { run: {...}, plans: [...] } | null
 *
 * calls.csv columns (written by run-plans.mjs): plan, stage, model, seconds, input_tokens, output_tokens, exit. The
 * input column holds fresh input + cache creation + cache reads (claude-run.mjs `tokensOf`), so rows name it
 * `input_tokens_incl_cache` (INPUT_FIELD). A gate command may hold commas and quotes: a quoted cell is read whole.
 * Node built-ins only; no placeholders (tools import it).
 */
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve, basename } from 'node:path'

/** The stages a plan row sums its calls into (`reviewer`: the runs of kits before the tester). */
export const STAGES = ['builder', 'builder fix', 'judgment builder', 'reviewer', 'tester', 'gates', 'final gate', 'merge check']
/** What the logged input tokens are: fresh input plus cache creation plus cache reads (claude-run.mjs tokensOf). */
export const INPUT_FIELD = 'input_tokens_incl_cache'

/** A calls.csv stage → one of STAGES, or null for a stage the row list does not know. */
export function stageOf(stage) {
  const s = String(stage ?? '')
  if (/^gate: /.test(s)) return 'gates'
  if (/^merge check: /.test(s)) return 'merge check'
  if (/^final gate: /.test(s)) return 'final gate'
  return STAGES.includes(s) ? s : null
}

/** calls.csv text → rows { plan, stage, model, seconds, input, output, exit } (a quoted cell may hold commas and quotes). */
export function parseCallRows(text) {
  const rows = []
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n').slice(1).filter(Boolean)
  for (const line of lines) {
    const cells = []
    let cur = ''
    let q = false
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]
      if (q) {
        if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++ } else if (ch === '"') q = false
        else cur += ch
      } else if (ch === '"') q = true
      else if (ch === ',') { cells.push(cur); cur = '' } else cur += ch
    }
    cells.push(cur)
    rows.push({ plan: cells[0], stage: cells[1] ?? '', model: cells[2] ?? '', seconds: Number(cells[3]) || 0, input: Number(cells[4]) || 0, output: Number(cells[5]) || 0, exit: cells[6] ?? '' })
  }
  return rows
}

// A park or stop caused by the PC, not by the plan: a folder locked (EPERM/EBUSY), git that could not start, a folder
// that is no longer a worktree, low memory, a rate limit, a program not found. One list; everything else is `plan`.
const INFRA_RES = [
  /\bEPERM\b/i, /\bEBUSY\b/i, /\bEACCES\b.*\b(rmdir|unlink|rename|folder|director)/i, /permission denied.*(rmdir|unlink|folder|director|orch-review)/i,
  /\bgit could not start\b/i, /\bnot a git (worktree|repository)\b/i, /\bno longer a git worktree\b/i,
  // Memory and rate limits only as the run's own wording at the start of the reason (`rate-limit: …`, `low memory: …`)
  // or as an error code: a gate command that names them (a rate-limit test that failed) stays a plan park.
  /^low memory\b/i, /\bENOMEM\b/, /^out of memory\b/i, /^rate[- ]limit/i, /\bspawn \S*\s*ENOENT\b/i, /\bENOENT\b.*\bspawn\b/i,
]
/** `infra` when the reason is the PC's (a locked folder, git or memory, a rate limit), `plan` otherwise; null for no reason. */
export function parkClass(reason) {
  const t = String(reason ?? '').trim()
  if (!t) return null
  return INFRA_RES.some((re) => re.test(t)) ? 'infra' : 'plan'
}

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}
const emptyStages = () => Object.fromEntries(STAGES.map((s) => [s, { calls: 0, seconds: 0, input: 0, output: 0 }]))
const add = (stages, stage, r) => {
  const x = stages[stage]
  x.calls++
  x.seconds = Math.round((x.seconds + r.seconds) * 10) / 10
  x.input += r.input
  x.output += r.output
}
const sum = (stages, k) => Object.values(stages).reduce((s, x) => s + x[k], 0)
const minutesBetween = (a, b) => {
  const x = Date.parse(a)
  const y = Date.parse(b)
  return Number.isFinite(x) && Number.isFinite(y) && y >= x ? Math.round(((y - x) / 60000) * 10) / 10 : null
}

const FINAL = new Set(['merged', 'parked', 'left-run', 'skipped'])
/** True when the plan's last history entry at or before `at` is a state that is not final (the plan was being worked on). */
function inFlightAt(history, at) {
  const t = Date.parse(at)
  if (!Number.isFinite(t) || !Array.isArray(history)) return false
  const before = history.filter((h) => h && Number.isFinite(Date.parse(h.at)) && Date.parse(h.at) <= t)
  const last = before[before.length - 1]
  return Boolean(last && last.state && !FINAL.has(last.state))
}

/** The kit version of a project root (`.kit/install.json` kit.version), or 'unknown'. */
export function kitVersionOf(root) {
  const install = root ? readJson(join(root, '.kit', 'install.json')) : null
  return String(install?.kit?.version ?? 'unknown')
}

/** { tester: { calls, tokens, minutes, faults } } of a run the tester answered in (faults = proved by a script), else {}. */
function testerOf(status, runStages, plans) {
  const tests = [...Object.values(status.tester?.early ?? {}), status.tester?.final].filter((t) => t && !t.error)
  if (!tests.length) return {}
  const cost = [runStages, ...plans.map((p) => p.stages)].map((s) => s.tester)
  const total = (f) => cost.reduce((n, x) => n + f(x), 0)
  return { tester: { calls: total((x) => x.calls), tokens: total((x) => x.input + x.output), minutes: Math.round(total((x) => x.seconds) / 6) / 10, faults: tests.reduce((n, t) => n + (t.found?.length ?? 0), 0) } }
}

/** After this many runs the tester has to show at least one proved fault per run, or it goes. */
export const TESTER_TRIAL_RUNS = 3
/**
 * Does the tester earn its place? `runs`: every measured run row of the project, `run`: this one's name, `cards`: the rows
 * of docs/brain/card-outcomes.jsonl (a `failed` one is a fault the Human found). [] when it did not answer in this run.
 */
export function testerLines(runs, run, cards = []) {
  const t = runs.find((r) => r.run === run)?.tester
  if (!t) return []
  const missed = (names) => cards.filter((c) => c.outcome === 'failed' && names.includes(c.run)).length
  const tried = runs.filter((r) => r.tester)
  const faults = tried.reduce((n, r) => n + r.tester.faults, 0)
  const verdict = tried.length < TESTER_TRIAL_RUNS ? `${TESTER_TRIAL_RUNS} runs decide` : faults >= tried.length ? 'at least one per run: it earns its place' : 'less than one per run: remove it'
  return [
    `- Tester: ${t.calls} call(s), ${kilo(t.tokens)} tokens, ${t.minutes} min · faults it proved: ${t.faults} · faults you found after it: ${missed([run])}`,
    `- Tester in all ${tried.length} run(s) so far: ${faults} fault(s) proved, ${missed(tried.map((r) => r.run))} found by you — ${verdict}`,
  ]
}

/**
 * One row per plan and one run row from a run folder. `root` (the project) gives the kit version unless `kitVersion`
 * is passed; default: three folders up from the run folder (`<root>/.claude/orchestrator-runs/<run>`). Rows with plan
 * `final` go to the run row only. No status.json → null.
 */
export function measureRun(runDir, { root, kitVersion } = {}) {
  const status = readJson(join(runDir, 'status.json'))
  if (!status || typeof status !== 'object' || !status.plans) return null
  const csv = join(runDir, 'calls.csv')
  const rows = existsSync(csv) ? parseCallRows(readFileSync(csv, 'utf8')) : []
  const version = kitVersion ?? kitVersionOf(root ?? resolve(runDir, '..', '..', '..'))
  const runStages = emptyStages()
  const perPlan = new Map()
  const models = new Map()
  for (const r of rows) {
    const stage = stageOf(r.stage)
    if (!stage) continue
    if (r.plan === 'final') {
      add(runStages, stage, r)
      continue
    }
    if (!perPlan.has(r.plan)) perPlan.set(r.plan, emptyStages())
    add(perPlan.get(r.plan), stage, r)
    if (r.model && r.model !== '-') {
      if (!models.has(r.plan)) models.set(r.plan, new Set())
      models.get(r.plan).add(r.model)
    }
  }
  const selfDecided = Array.isArray(status.selfDecided) ? status.selfDecided : []
  const stops = (Array.isArray(status.stops) ? status.stops : []).map((s) => ({ reason: String(s?.reason ?? ''), class: parkClass(s?.reason) }))
  const nnns = [...new Set([...Object.keys(status.plans), ...perPlan.keys()])].sort()
  const plans = nnns.map((nnn) => {
    const p = status.plans[nnn] ?? { nnn }
    const stages = perPlan.get(nnn) ?? emptyStages()
    const parked = p.state === 'parked' || p.state === 'left-run'
    const reason = parked ? String(p.reason ?? p.state) : null
    const tiers = Array.isArray(p.tiers) ? p.tiers : []
    return {
      nnn, state: p.state ?? null, stages,
      tokensIn: sum(stages, 'input'), tokensOut: sum(stages, 'output'), seconds: Math.round(sum(stages, 'seconds') * 10) / 10,
      inputField: INPUT_FIELD,
      fixRounds: Number(p.round) || 0,
      escalated: (Array.isArray(p.escalations) && p.escalations.length > 0) || tiers.includes('judgment') || stages['judgment builder'].calls > 0,
      parkedReason: reason, parkClass: parked ? parkClass(reason) : null,
      firstPass: p.state === 'merged' && !(Number(p.round) > 0),
      // A stop is the run's (status.stops: { at, reason, attempt }, no plan): it counts for every plan still in flight then.
      stops: (Array.isArray(status.stops) ? status.stops : []).filter((s) => inFlightAt(p.history, s?.at)).length,
      selfDecided: selfDecided.filter((d) => String(d?.plan ?? '') === nnn).length,
      models: [...(models.get(nnn) ?? [])].sort(),
      kitVersion: version,
    }
  })
  const run = {
    run: String(status.run ?? basename(runDir)), kitVersion: version, startedAt: status.startedAt ?? null, finishedAt: status.finishedAt ?? null,
    wallMinutes: minutesBetween(status.startedAt, status.finishedAt), stages: runStages, inputField: INPUT_FIELD,
    plans: plans.length, merged: plans.filter((p) => p.state === 'merged').length,
    infraParks: plans.filter((p) => p.parkClass === 'infra').length,
    stops, selfDecided: selfDecided.length, attempts: status.attempts ?? 1,
    ...(testerOf(status, runStages, plans)),
  }
  return { run, plans }
}

const kilo = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n))
/** One line per plan for a terminal (orch-state.mjs scorecard). */
export function measureLines(m) {
  if (!m) return []
  return m.plans.map((p) => {
    const st = STAGES.filter((s) => p.stages[s].calls).map((s) => `${s} ${p.stages[s].seconds}s/${kilo(p.stages[s].input + p.stages[s].output)}`).join(' · ') || 'no calls'
    return `- ${p.nnn} ${p.state ?? '?'}: ${st} · fix rounds ${p.fixRounds}${p.escalated ? ' · escalated' : ''}${p.parkClass ? ` · parked (${p.parkClass})` : ''}`
  })
}
