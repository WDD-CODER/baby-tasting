/**
 * The tester of a run (agent: .claude/agents/run-tester.md; docs/agent/orchestrator.md "The tester"): one headless call that
 * uses the merged work in a throwaway folder and proves each fault with a script. Node built-ins only.
 *
 *   import { testPrompt, readTest, proveFaults, repeatOn, testerSection } from './lib/run-test.mjs'
 *
 * What counts is never the model's word: a fault stands only when its script (.run-tester/<id>.mjs) prints `FAULT:` and
 * exits 1 again in the cleaned folder, run here without the model. After the fix the same script must print OK, which costs
 * no model call. A PASS that tried nothing is not a result.
 */
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { parseResult } from './claude-run.mjs'

export const TEST_DIR = '.run-tester'
export const FAILING = ['blocker', 'major']
const SEVERITIES = ['blocker', 'major', 'minor', 'nit']
/** One proof script at most (the agent file says under two minutes; a busy PC gets twice that). */
export const PROOF_TIMEOUT_MS = 240_000

const isStr = (v) => typeof v === 'string' && v.trim() !== ''
const ID_RE = /^[A-Za-z0-9][\w-]{0,60}$/

/** The parts of a plan that say how to build it, not what the owner gets: left out of the tester's prompt. */
const HOW_RE = /execution|sub-?tasks|read-?write scope|escalation|reuse check|milestones|architecture impact|\breview/i
export function requestText(planText) {
  const out = []
  let keep = true
  for (const line of String(planText ?? '').replace(/\r\n/g, '\n').split('\n')) {
    const h = /^##\s+(.*)$/.exec(line)
    if (h) keep = !HOW_RE.test(h[1])
    // An answer given during the run (withAmendment) overrides the text above it, so it is always part of what was asked.
    if (keep || /^- Amendment \(ask /.test(line)) out.push(line)
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

/**
 * The tester's task. `plans`: [{ nnn, text, tested }] (`tested`: it was tried alone before its merge, so only its work
 * together with the others is still open). `app`: lines on how to start and sign in to the app (names of .env keys, never
 * values), or none. `items`: [{ id, plan, text }], the owner's hand checks (`handChecks`).
 */
export function testPrompt({ run, base, head = 'HEAD', plans, files = [], app = [], items = [], early = false }) {
  const shown = files.slice(0, 200)
  return [
    `Test ${early ? `plan ${plans[0].nnn}, before it is merged,` : `the ${plans.length === 1 ? 'plan' : `${plans.length} plans`}`} of run ${run}. Follow your instructions and return only your JSON result.`,
    `BASE: ${base} (before the work). Your folder is at ${head} (the finished work): git diff ${base} is the change.`,
    app.length ? `The app:\n${app.map((l) => `- ${l}`).join('\n')}` : '',
    `Changed files (${files.length}):\n${shown.join('\n')}${files.length > shown.length ? `\n… and ${files.length - shown.length} more` : ''}`,
    ...plans.map((p) => `--- plan ${p.nnn}: what was asked${p.tested ? ' (already tried alone: check only that it still works together with the others)' : ''} ---\n${requestText(p.text)}`),
    items.length ? `--- hand checks the owner would do next; try each one, with its number as \`item\` ---\n${items.map((x) => `${x.id}: ${x.text}`).join('\n')}` : '',
  ].filter(Boolean).join('\n\n')
}

/**
 * The tester's reply: { ok, errors, checked, problems, major, minor }. A problem with no usable id, rule or severity is an
 * error; the verdict is the caller's (proveFaults), so the model's own `verdict` and `pass` are not read.
 */
export function readTest(text) {
  const none = { checked: [], problems: [], major: [], minor: [] }
  let r
  try { r = parseResult(text) } catch (e) { return { ok: false, errors: [`no JSON result: ${e.message}`], ...none } }
  if (!r || typeof r !== 'object' || !Array.isArray(r.problems) || !Array.isArray(r.checked)) return { ok: false, errors: ['the result needs the lists checked and problems'], ...none }
  const errors = []
  const checked = r.checked.filter((c) => isStr(c?.what) && isStr(c?.ran))
  if (!checked.length) errors.push('nothing was tried (checked is empty)')
  const seen = new Set()
  const problems = r.problems.filter((p, i) => {
    const bad = !p || !ID_RE.test(String(p.id ?? '')) || seen.has(p.id) ? 'a unique id' : !isStr(p.rule) ? 'rule' : !SEVERITIES.includes(p.severity) ? `severity (${SEVERITIES.join(', ')})` : null
    if (bad) errors.push(`problems[${i}] needs ${bad}`)
    else seen.add(p.id)
    return !bad
  })
  return { ok: errors.length === 0, errors, checked, problems, major: problems.filter((p) => FAILING.includes(p.severity)), minor: problems.filter((p) => !FAILING.includes(p.severity)) }
}

// The git settings a proof script may get from the environment: none of them can hold a login.
const GIT_PLAIN = /^(user\.(name|email)|core\.(autocrlf|eol|safecrlf|longpaths)|safe\.directory|init\.defaultbranch|(commit|tag)\.gpgsign)$/i
/**
 * The environment of a proof script: this one without what holds a key, a token, a password or an address with a login in
 * it. Of git's own numbered settings (GIT_CONFIG_COUNT, _KEY_n, _VALUE_n) only the plain ones stay, counted anew.
 */
export const proofEnv = (env = process.env) => {
  const kept = Object.fromEntries(Object.entries(env).filter(([k, v]) => !/^GIT_CONFIG_|TOKEN|SECRET|PASS|CREDENTIAL|KEY|(^|_)(PAT|URI|DSN|AUTH)$|DATABASE_URL|DB_URL|CONNECTION/i.test(k) && !/:\/\/[^/\s]*@/.test(String(v))))
  let n = 0
  for (let i = 0; i < (Number(env.GIT_CONFIG_COUNT) || 0); i++) {
    if (!GIT_PLAIN.test(env[`GIT_CONFIG_KEY_${i}`] ?? '')) continue
    kept[`GIT_CONFIG_KEY_${n}`] = env[`GIT_CONFIG_KEY_${i}`]
    kept[`GIT_CONFIG_VALUE_${n++}`] = env[`GIT_CONFIG_VALUE_${i}`] ?? ''
  }
  return n ? { ...kept, GIT_CONFIG_COUNT: String(n) } : kept
}

/** Run one proof script from the folder root: { state: 'fault' | 'ok' | 'unclear', line, seconds }. */
export function repeatFault({ folder, file, timeoutMs = PROOF_TIMEOUT_MS, env = proofEnv() }) {
  return new Promise((done) => {
    const started = Date.now()
    let out = ''
    const child = spawn(process.execPath, [file], { cwd: folder, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] })
    const add = (d) => { out = (out + d).slice(-200_000) } // the end: a script says FAULT or OK last
    child.stdout.on('data', add)
    child.stderr.on('data', add)
    let late = false
    const timer = setTimeout(() => {
      late = true
      try {
        if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true })
        else process.kill(-child.pid, 'SIGKILL')
      } catch { /* gone */ }
    }, timeoutMs)
    const end = (code) => {
      clearTimeout(timer)
      const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
      const fault = lines.find((l) => l.startsWith('FAULT:'))
      const state = late ? 'unclear' : code === 1 && fault ? 'fault' : code === 0 && !fault ? 'ok' : 'unclear'
      done({ state, line: late ? `stopped after ${Math.round(timeoutMs / 1000)} s` : (fault ?? lines.find((l) => /^\w*Error\b/.test(l)) ?? lines.at(-1) ?? `no output, exit ${code}`).slice(0, 400), seconds: Math.round((Date.now() - started) / 100) / 10 })
    }
    child.on('error', () => end(null))
    child.on('exit', end)
  })
}

/** Put a throwaway test folder back to its commit (ignored files such as installed packages stay), without the proofs. */
export function cleanFolder(folder, git = (...a) => spawnSync('git', a, { cwd: folder, encoding: 'utf8' })) {
  git('reset', '--quiet', '--hard')
  git('clean', '--quiet', '-fd')
  rmSync(join(folder, TEST_DIR), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}

/**
 * Keep the faults that fail again. The tester's whole TEST_DIR (scripts and any helper they share) is copied to `keepDir`
 * (outside the folder), the folder is cleaned, and each script is put back and run alone. Returns
 * { proved: [{ ...problem, script, line, shown }], small: the same for the minor ones, dropped: [{ id, rule, why }] }.
 */
export async function proveFaults({ folder, problems, keepDir, clean = cleanFolder, repeat = repeatFault }) {
  mkdirSync(keepDir, { recursive: true })
  const from = join(folder, TEST_DIR)
  if (existsSync(from)) cpSync(from, keepDir, { recursive: true, force: true })
  const proved = []
  const small = []
  const dropped = []
  for (const p of problems) {
    const script = join(keepDir, `${p.id}.mjs`)
    if (!existsSync(script)) { dropped.push({ id: p.id, rule: p.rule, why: 'no script that shows it' }); continue }
    const r = await repeatOn({ folder, script, clean, repeat })
    if (r.state === 'fault') (FAILING.includes(p.severity) ? proved : small).push({ ...p, script, line: Number.isInteger(p.line) && p.line > 0 ? p.line : 1, shown: r.line })
    else dropped.push({ id: p.id, rule: p.rule, why: r.state === 'ok' ? 'works when repeated' : `could not be repeated: ${r.line}` })
  }
  return { proved, small, dropped }
}

/** One kept script (with the helpers kept beside it) on the folder as it is now, cleaned first and after: repeatFault's answer. */
export async function repeatOn({ folder, script, clean = cleanFolder, repeat = repeatFault }) {
  clean(folder)
  cpSync(dirname(script), join(folder, TEST_DIR), { recursive: true })
  try { return await repeat({ folder, file: join(TEST_DIR, basename(script)) }) } finally { clean(folder) }
}

/** What the builder gets for one proved fault (the finder schema of docs/agent/agent-roles.md); `copy`: its folder of scripts. */
const findingOf = (p, copy) => ({
  id: p.id, file: isStr(p.file) ? p.file : '(see the steps)', line: p.line, severity: p.severity, rule: `tester: ${p.rule}`,
  reasoning: `${p.reasoning ?? ''}\nSee it fail: copy the folder ${copy.replace(/\\/g, '/')} to ${TEST_DIR}/ in your folder and run node ${TEST_DIR}/${p.id}.mjs there. It prints "${p.shown}" now and must print OK after your fix. Fix the cause everywhere it applies, not only this example; add a test of your own for it; never commit ${TEST_DIR}/.${FAILING.includes(p.severity) ? '' : ' It is a small one that goes along with this round: fix it when the fix is small too, else leave it.'}`.trim(),
})
/** The findings of the faults of one test, with a copy of its scripts for the builder: the kept ones judge the fix and are never read from there. */
export function findingsFor(faults, copyDir) {
  rmSync(copyDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  cpSync(dirname(faults[0].script), copyDir, { recursive: true })
  return faults.map((f) => findingOf(f, copyDir))
}

// ---- when, and whose fault ----------------------------------------------------------------------------------------
/** A file that holds or shapes the project's data: migrations, schemas, seeds, models, SQL. */
export const isDataPath = (f) => /(^|\/)(migrations?|schemas?|seeds?|seeders?|models?|entities|prisma)\/|\.sql$|(^|[/._-])(migration|schema|seed|model|entity)\.\w+$/i.test(f)
const isSharedPath = (f) => /(^|\/)(shared|common)\//i.test(f)

/**
 * Why a plan is tried alone before its merge, or null (the test of the finished run is enough). `open`: the run's other
 * plans that have not ended; `edges`: the run order's ({ from, to, lock? }: `to` needs `from`; a lock is only a shared file).
 */
export function earlyTestWhy({ nnn, files, open, edges = [], isSensitive }) {
  if (!open.length) return null
  const next = edges.find((e) => !e.lock && e.from === nnn && open.includes(e.to))
  if (next) return `plan ${next.to} builds on it`
  for (const [what, is] of [['sign-in or permissions', isSensitive], ['data', isDataPath], ['a shared part', isSharedPath]]) {
    const f = files.find((x) => is(x))
    if (f) return `it touches ${what} (${f})`
  }
  return null
}

/** The merged plan a fault goes back to: its own, else the last one that changed the file, else the last merged one. */
export function planOfFault(p, merged) {
  const own = merged.find((m) => m.nnn === String(p.plan ?? '').padStart(3, '0'))
  return (own ?? merged.findLast((m) => m.files.includes(p.file)) ?? merged.at(-1))?.nnn ?? null
}

// ---- the owner's hand checks and the report -------------------------------------------------------------------------
/** A plan's hand checks with their numbers: [{ id: '012-H1', plan, text }]. */
export const handChecks = (nnn, texts) => (texts ?? []).map((text, i) => ({ id: `${nnn}-H${i + 1}`, plan: nnn, text }))

/** The hand checks the tester settled: every entry it gave for the item is exactly `ok`. One it did not try stays the owner's. */
export function settled(items, checked) {
  return items.flatMap((x) => {
    const own = checked.filter((c) => String(c.item ?? '').trim() === x.id)
    return own.length && own.every((c) => /^ok$/i.test(String(c.result ?? '').trim())) ? [{ ...x, saw: own.map((c) => `${c.what} (ran: ${c.ran})`).join('; ').slice(0, 400) }] : []
  })
}

/** Every record of status.json `tester` that gave an answer: the early ones by plan, then the finished run's. */
export const testsOf = (tester) => [...Object.values(tester?.early ?? {}), tester?.final].filter((t) => t && !t.error)
/** The hand checks (`<NNN>|<text>` → what the tester ran and saw) that are no card of the owner any more. The finished run's word on one wins. */
export function closedChecks(tester) {
  const last = tester?.final?.error ? null : tester?.final
  const said = new Set((last?.checked ?? []).map((c) => String(c.item ?? '').trim()))
  const early = testsOf({ early: tester?.early }).flatMap((t) => t.settled ?? []).filter((x) => !said.has(x.id))
  return new Map([...early, ...(last?.settled ?? [])].map((x) => [`${x.plan}|${x.text}`, x.saw]))
}
/** One sentence when nobody tried the finished work, else null. */
export const untestedLine = (tester) => (tester?.final?.error ? `NOBODY TRIED THIS WORK: the tester could not do its job (${tester.final.error}). Every hand check below is yours.` : null)

/** The report's "The tester" section ([] when no tester ran): a count and at most five lines each. */
export function testerSection(tester) {
  const tests = testsOf(tester)
  const spent = [...Object.values(tester?.early ?? {}), tester?.final].flatMap((t) => (t?.tokens ? [t.tokens] : []))
  const cost = spent.length ? [`- What the tester cost: ${spent.reduce((n, t) => n + t.calls, 0)} call(s), ${spent.reduce((n, t) => n + t.input + t.output, 0)} tokens`] : []
  if (!tests.length) return cost.length ? ['## The tester', '', ...cost, ''] : []
  const flat = (k) => tests.flatMap((t) => t[k] ?? [])
  const one = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 240)
  const list = (title, rows, line) => [`- ${title}: ${rows.length}`, ...rows.slice(0, 5).map((r) => `  - ${line(r)}`), ...(rows.length > 5 ? [`  - … and ${rows.length - 5} more (status.json)`] : [])]
  const open = (c) => /^(not tried|owner)\b/i.test(String(c.result ?? '').trim())
  const fault = (f) => `${f.plan}: ${one(f.rule)}`
  const unclear = flat('dropped').filter((d) => /could not be repeated/.test(d.why))
  return ['## The tester', '', ...cost,
    ...list('Tried', flat('checked').filter((c) => !open(c)), (c) => `${c.plan ? `${c.plan}: ` : ''}${one(c.what)}`),
    ...list('Faults found and fixed', [...flat('found'), ...flat('minor')].filter((f) => f.fixed), fault),
    ...list('Faults left', flat('found').filter((f) => !f.fixed), (f) => `${fault(f)} — ${one(f.shown)}`),
    ...(unclear.length ? list('Named, but its script would not run a second time: look yourself', unclear, (d) => one(d.rule)) : []),
    ...list('Could not try', flat('checked').filter(open), (c) => `${c.item ?? c.plan ?? ''}: ${one(c.what)} — ${one(c.result)}`),
    ...list('Small things noticed', flat('minor').filter((f) => !f.fixed), fault), '']
}
