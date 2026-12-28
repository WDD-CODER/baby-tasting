/**
 * The merge of one checked plan into the run branch, by script (docs/agent/orchestrator.md "The run"):
 *
 *   import { mergePlan } from './lib/plan-merge.mjs'
 *   const m = await mergePlan({ root, run, nnn, branch, runBranch, mergeFolder, checks, timeoutMin })
 *   // m = { merged: true, sha } | { merged: false, why, pin?: { merged, checkedHead }, env? }
 *
 * In the run's merge folder: fetch, fast-forward to origin/<run branch>, `git merge --no-ff` origin/<plan branch> with
 * the anchored subject `Merge <plan branch> into <run branch> (plan NNN)`, then `orch-state.mjs merge-verify` (the merge
 * commit's second parent must be the plan's checkedHead; else the folder is reset to HEAD^ and the plan parks with both
 * shas), then the merge checks (after `ensure`, the caller's ensure-env for the merge folder) (orchestrator.mergeChecks: the build by default), then ONE push of the run branch. A
 * conflict or a failing check undoes the merge in the merge folder (abort, or reset to HEAD^); origin never moves.
 * The main branch is never touched. Callers run one merge at a time (one merge folder per run).
 */
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { runGate } from './plan-gate.mjs'
import { createRequire } from 'node:module'
import { retryGit, sleepSync } from './orch-folders.mjs'
import { mergePlanFile } from './orch-run.mjs'

const rawGit = (cwd, ...a) => {
  const r = spawnSync('git', a, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  return { status: r.status ?? 1, out: String(r.stdout ?? '').trim(), err: String(r.stderr ?? '').trim() }
}
// fetch and push retry on a transient error (3 runs, 5 s apart); every other git call runs once.
const git = (cwd, ...a) => retryGit(cwd, a, { exec: (c, args) => rawGit(c, ...args) })
const lastLine = (s) => String(s ?? '').split('\n').filter(Boolean).pop() ?? ''

/** orch-state commands that only read, or that give the same state when run twice: an answer lost to a one-off failure is asked again. */
export const STATE_READ = new Set(['order', 'done', 'check-files', 'scripts', 'context', 'watch', 'disk', 'merge-ready', 'plan-info', 'diff', 'set', 'touch'])
/** Whether `orch-state <argv>` may be run again when it gave no readable ORCH_JSON (`note` only with an --id). */
export const stateRepeatable = (argv) => STATE_READ.has(argv[0]) || (argv[0] === 'note' && argv.some((a) => /^--id(=|$)/.test(a)))

/**
 * The run's state script: { ok, ...ORCH_JSON } or { ok: false, error }. An answer without a readable ORCH_JSON is asked
 * again up to 3 runs, 2 s apart, for a command in STATE_READ; any other command fails as before. `spawn(argv)` and
 * `sleep(ms)` are injectable for tests.
 */
export function orchState(root, argv, { spawn = null, sleep = sleepSync, tries = 3, delayMs = 2000 } = {}) {
  const call = spawn ?? ((a) => spawnSync(process.execPath, [join(root, 'scripts', 'orch-state.mjs'), ...a], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 30 * 60_000 }))
  let fail = null
  for (let i = 0; i < (stateRepeatable(argv) ? tries : 1); i++) {
    if (i > 0) sleep(delayMs)
    const r = call(argv)
    const line = String(r.stdout ?? '').split(/\r?\n/).reverse().find((l) => l.startsWith('ORCH_JSON '))
    if (!line) {
      fail = { ok: false, error: `orch-state ${argv[0]} gave no answer (exit ${r.status}): ${lastLine(r.stderr) || lastLine(r.stdout)}`, lines: String(r.stdout ?? '') }
      continue
    }
    try {
      return { ...JSON.parse(line.slice('ORCH_JSON '.length)), lines: String(r.stdout ?? '').split(/\r?\n/).filter((l) => l && !l.startsWith('ORCH_JSON ')) }
    } catch (e) {
      fail = { ok: false, error: `orch-state ${argv[0]}: unreadable answer: ${e.message}` }
    }
  }
  return fail
}

/** The anchored merge subject plan-order and `orch-state done` read back from git. */
export const mergeSubject = (branch, runBranch, nnn) => `Merge ${branch} into ${runBranch} (plan ${nnn})`

/** A conflicted path the run branch's copy wins: only the plans' own files (the Planner's and the Human's, never the builder's). */
export const isPlanFile = (p) => /^plans\/.+\.plan\.md$/.test(String(p).replace(/\\/g, '/'))

/** True when `p` is one of the append-only files (the hotspots, the registries): a listed path or glob, or under a listed "dir/". */
export function isAppendOnlyFile(p, appendOnly = []) {
  const file = String(p).replace(/\\/g, '/')
  const pats = (appendOnly ?? []).filter(Boolean).map((x) => String(x).replace(/\\/g, '/')).map((x) => (x.endsWith('/') ? `${x}**` : x))
  if (!pats.length) return false
  // picomatch is loaded here, not at import: orch-state.mjs loads this file and starts without it.
  return pats.includes(file) || createRequire(import.meta.url)('picomatch')(pats, { dot: true })(file)
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
// The run's value with the plan's changes since `start` (the value both began from; undefined: neither had it): what one
// side changed, added or removed is kept. A value both changed to different ones throws: no side's text is dropped.
const unionValue = (start, run, plan) => {
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  if (same(run, plan) || same(plan, start)) return run
  if (same(run, start)) return plan
  if (Array.isArray(run) && Array.isArray(plan)) {
    // What `list` holds beyond `from`; null when an item of `from` is gone, edited or moved in it.
    const added = (from, list) => {
      let at = 0
      const rest = list.filter((x) => !(at < from.length && same(x, from[at]) && ++at))
      return at === from.length ? rest : null
    }
    const began = Array.isArray(start) ? start : []
    const [byRun, byPlan] = [added(began, run), added(began, plan)]
    const missing = (items, list) => items.filter((x) => !list.some((y) => same(x, y)))
    if (byPlan) return [...run, ...missing(byPlan, byRun ?? run)]
    if (byRun) return [...plan, ...missing(byRun, plan)]
    if (added(run, began) && added(plan, began)) return run.filter((x) => plan.some((y) => same(x, y))) // both only removed
  }
  if (!isObj(run) || !isObj(plan)) throw new Error('both sides changed it')
  const keys = [...new Set([...Object.keys(run), ...Object.keys(plan)])]
  return Object.fromEntries(keys.map((k) => [k, unionValue(isObj(start) ? start[k] : undefined, run[k], plan[k])]).filter(([, v]) => v !== undefined))
}
/** Two JSON texts as one: the run branch's with the changes the plan made to `start`, the text both began from. Null when one does not parse or both changed the same value differently. The run's indent and final newline are kept. */
export function unionJsonText(run, plan, start = null) {
  try {
    const indent = /^([ \t]+)"/m.exec(run)?.[1] ?? '  '
    const out = JSON.stringify(unionValue(start?.trim() ? JSON.parse(start) : undefined, JSON.parse(run), JSON.parse(plan)), null, indent)
    const eol = run.includes('\r\n') ? '\r\n' : '\n'
    return `${eol === '\r\n' ? out.replace(/\n/g, '\r\n') : out}${/\r?\n$/.test(run) ? eol : ''}`
  } catch {
    return null
  }
}
/** Two versions of a text file as one, both sides' new lines kept where git places them (`git merge-file --union`); null when git fails. */
export function unionLinesText(base, ours, theirs) {
  const dir = mkdtempSync(join(tmpdir(), 'kit-union-'))
  try {
    const f = (name, text) => { const p = join(dir, name); writeFileSync(p, text); return p }
    const r = spawnSync('git', ['merge-file', '-p', '--union', f('ours', ours), f('base', base ?? ''), f('theirs', theirs)], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    return r.status === 0 && !r.error ? String(r.stdout ?? '') : null
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
/**
 * A `key: value` line with no trailing comma that is followed (past comment lines) by another `key: value` line gets a
 * comma: two sides that each added the last entry of a JS/TS object come out of a line union without one.
 */
export function addMissingEntryCommas(text) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)
  const entry = /^\s*(?:[A-Za-z_$][\w$]*|'[^']*'|"[^"]*")\s*:\s*\S/
  const comment = /^\s*\/\//
  for (let i = 0; i < lines.length; i++) {
    if (!entry.test(lines[i]) || /[,;{([]\s*$/.test(lines[i])) continue
    let j = i + 1
    while (j < lines.length && comment.test(lines[j])) j++
    if (j < lines.length && entry.test(lines[j])) lines[i] = lines[i].replace(/\s*$/, ',')
  }
  return lines.join(eol)
}
/** The commas a union lost, for JS/TS only; a file whose own sides write such lines without a comma (a type, a class) is left as it is. */
function unionCommas(file, merged, sides) {
  if (!/\.[cm]?[jt]s$/i.test(file) || sides.some((s) => addMissingEntryCommas(s) !== s)) return merged
  return addMissingEntryCommas(merged)
}
/**
 * Resolves the conflict of one append-only file in `cwd` (a merge in progress) and stages it: a JSON file gets both
 * sides' changes (a value both changed differently stays a conflict); any other text file both sides' new lines. `runStage`
 * is the run branch's side: 2 when the run branch is HEAD (the merge folder), 3 when it is merged in (a plan branch).
 * True when the file is staged; false leaves the conflict as it was.
 */
export function resolveAppendOnly(cwd, file, { runStage = 2 } = {}) {
  const side = (stage) => {
    const r = spawnSync('git', ['show', `:${stage}:${file}`], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    return r.status === 0 ? String(r.stdout ?? '') : null
  }
  const [base, ours, theirs] = [side(1), side(2), side(3)]
  if (ours === null || theirs === null) return false
  const [run, plan] = runStage === 3 ? [theirs, ours] : [ours, theirs]
  const merged = /\.json$/i.test(file) ? unionJsonText(run, plan, base) : unionLinesText(base, run, plan)
  if (merged === null) return false
  try { writeFileSync(join(cwd, file), unionCommas(file, merged, [run, plan])) } catch { return false }
  return rawGit(cwd, 'add', '--', file).status === 0
}

/** The line added at the end of the plan's `## Execution Notes` section (the section is made when the plan has none). */
export function appendExecutionNote(text, line) {
  const crlf = text.includes('\r\n')
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const at = lines.findIndex((l) => /^##\s+Execution Notes\b/i.test(l))
  let out
  if (at < 0) out = [...lines.filter((l, i) => !(i === lines.length - 1 && l === '')), '', '## Execution Notes', line, '']
  else {
    let end = lines.findIndex((l, i) => i > at && /^##\s/.test(l))
    if (end < 0) end = lines.length
    while (end - 1 > at && lines[end - 1].trim() === '') end--
    out = [...lines.slice(0, end), line, ...lines.slice(end)]
  }
  const joined = out.join('\n')
  return crlf ? joined.replace(/\n/g, '\r\n') : joined
}

/**
 * The plan file as the run branch holds it now (HEAD of `cwd`), against the commit the plan's builder started from: null
 * when it did not change, else { commits: [{ sha, author, subject }], diff (cut to 40 lines), warnings }. Written from
 * git, never by a model.
 */
export function planChangeRecord(cwd, { path, startCommit }) {
  if (!startCommit || !path) return null
  const log = git(cwd, 'log', '--format=%h%x1f%an%x1f%s', `${startCommit}..HEAD`, '--', path).out.split('\n').filter(Boolean)
  if (!log.length) return null
  const commits = log.map((l) => {
    const [sha, author, subject] = l.split('\x1f')
    return { sha, author, subject }
  })
  const diff = git(cwd, 'diff', '--no-color', startCommit, 'HEAD', '--', path).out.split('\n').slice(0, 40).join('\n')
  const warnings = commits
    .filter((c) => {
      const m = /^plan\(\d+\):\s*(.*)$/.exec(c.subject)
      return m && m[1].trim().length < 10
    })
    .map((c) => `plan-file commit ${c.sha} has no reason ("${c.subject}"): the subject after plan(NNN): is shorter than 10 characters`)
  return { commits, diff, warnings }
}

export async function mergePlan({ root, run, nnn, branch, runBranch, mergeFolder, checks = [], timeoutMin = 15, onResult = null, plan = null, ensure = null, appendOnly = [] }) {
  const mf = mergeFolder
  const undo = () => git(mf, 'reset', '--quiet', '--hard', 'HEAD^')
  const f = git(mf, 'fetch', '--quiet', 'origin')
  if (f.status !== 0) return { merged: false, env: true, why: `merge: git fetch origin failed: ${lastLine(f.err)}` }
  const ff = git(mf, 'merge', '--quiet', '--ff-only', `origin/${runBranch}`)
  if (ff.status !== 0) return { merged: false, why: `merge: the merge folder cannot fast-forward to origin/${runBranch}: ${lastLine(ff.err)}` }
  // The plan file as the run branch holds it, before the merge: a change since the builder started is recorded.
  const planChange = plan ? planChangeRecord(mf, plan) : null
  const m = git(mf, 'merge', '--no-ff', '--no-edit', '-m', mergeSubject(branch, runBranch, nnn), `origin/${branch}`)
  const planFiles = []
  const unionFiles = []
  // A clean `git merge` (no conflict to resolve) runs no merge check: the plan's own gate passed, the final gate runs
  // every whole suite once. A resolved conflict or union-resolve still runs them.
  const cleanMerge = m.status === 0
  if (m.status !== 0) {
    const conflicted = git(mf, 'diff', '--name-only', '--diff-filter=U').out.split('\n').filter(Boolean)
    // Only plans/** and append-only files in conflict. A plan file: the run branch's copy wins (in the merge folder the
    // run branch is HEAD = "ours"); an append-only file (hotspot, registry): both sides' additions are kept.
    let resolved = conflicted.length > 0 && conflicted.every((f) => isPlanFile(f) || isAppendOnlyFile(f, appendOnly))
    if (resolved) {
      for (const f of conflicted) {
        if (isPlanFile(f)) {
          if (git(mf, 'checkout', '--ours', '--', f).status !== 0 || git(mf, 'add', '--', f).status !== 0) resolved = false
          else planFiles.push(f)
        } else if (resolveAppendOnly(mf, f, { runStage: 2 })) unionFiles.push(f)
        else resolved = false
      }
      if (resolved && git(mf, 'commit', '--quiet', '-m', mergeSubject(branch, runBranch, nnn)).status !== 0) resolved = false
    }
    if (!resolved) {
      git(mf, 'merge', '--abort')
      return { merged: false, why: `merge: origin/${branch} does not merge into ${runBranch}${conflicted.length ? `: conflicts in ${conflicted.join(', ')}` : `: ${lastLine(m.err || m.out)}`}` }
    }
  }
  const v = orchState(root, ['merge-verify', `--run=${run}`, `--plan=${nnn}`])
  if (!v.ok) {
    if (v.refused) return { merged: false, pin: { merged: v.merged, checkedHead: v.checkedHead }, why: `merge refused: ${v.error}` }
    undo()
    return { merged: false, why: `merge-verify: ${v.error}` }
  }
  if (checks.length && !cleanMerge) {
    // ensure(clean, command, result): ensure-env in the merge folder; before the checks, and (clean) before a check's one retry.
    if (ensure) await ensure(false)
    const g = await runGate({ folder: mf, commands: checks, timeoutMin, receipt: false, onResult, beforeRetry: ensure ? (command, r) => ensure(true, command, r) : null })
    if (g.status !== 'pass') {
      undo()
      const bad = g.results.find((x) => x.status !== 'pass')
      return { merged: false, env: g.status === 'env', why: `merge check failed on the merged tree: ${bad?.command} — ${lastLine(bad?.tail)}`, gate: g }
    }
  }
  const sha = git(mf, 'rev-parse', 'HEAD').out
  // The record of a plan changed during the run: one line under the plan's Execution Notes, committed after the merge.
  let noted = false
  if (planChange && plan?.path) {
    const last = planChange.commits[0]
    const file = join(mf, plan.path)
    try {
      writeFileSync(file, appendExecutionNote(readFileSync(file, 'utf8'), `- ${new Date().toISOString().slice(0, 10)} changed during ${run} in ${last.sha}: ${last.subject}`))
      noted = git(mf, 'add', '--', plan.path).status === 0 && git(mf, 'commit', '--quiet', '-m', `plan(${nnn}): record the change made during ${run} (${last.sha})`).status === 0
    } catch { /* the record is a courtesy: the merge goes on without the line */ }
  }
  const p = git(mf, 'push', '--quiet', 'origin', `HEAD:refs/heads/${runBranch}`)
  if (p.status !== 0) {
    git(mf, 'reset', '--quiet', '--hard', noted ? 'HEAD~2' : 'HEAD^')
    return { merged: false, env: true, why: `merge: git push origin ${runBranch} failed: ${lastLine(p.err)}` }
  }
  git(mf, 'fetch', '--quiet', 'origin', runBranch)
  return { merged: true, sha, pinned: v.pinned !== false, ...(checks.length && cleanMerge ? { checkSkipped: 'clean merge' } : {}),...(planFiles.length ? { planFiles } : {}), ...(unionFiles.length ? { unionFiles } : {}), ...(planChange ? { planChange } : {}) }
}

/**
 * The main branch merged into a run branch after the run, in its merge folder, and pushed. The runner writes a scope
 * answer into both copies of a plan file, so such a merge conflicts on plans/*.plan.md: a plan file takes main's text
 * with the run branch's ticks and Execution Notes lines put back (mergePlanFile); an append-only file keeps both sides'
 * additions. Any other conflict aborts and leaves the run branch as it was. Answers { merged, sha, planFiles,
 * unionFiles } or { merged: false, upToDate } or { merged: false, why }.
 */
export function mergeMainIntoRun({ mergeFolder: mf, main, runBranch, appendOnly = [] }) {
  const dirty = git(mf, 'status', '--porcelain').out
  if (dirty) return { merged: false, why: `the merge folder has uncommitted changes: ${dirty.split('\n').slice(0, 3).join('; ')}` }
  const f = git(mf, 'fetch', '--quiet', 'origin')
  if (f.status !== 0) return { merged: false, why: `git fetch origin failed: ${lastLine(f.err)}` }
  const onBranch = git(mf, 'symbolic-ref', '-q', '--short', 'HEAD').out
  const to = onBranch === runBranch ? git(mf, 'merge', '--quiet', '--ff-only', `origin/${runBranch}`) : git(mf, 'checkout', '--quiet', '--detach', `origin/${runBranch}`)
  if (to.status !== 0) return { merged: false, why: `the merge folder cannot move to origin/${runBranch}: ${lastLine(to.err)}` }
  const before = git(mf, 'rev-parse', 'HEAD').out
  // A named subject, never git's default (a detached folder writes "... into HEAD"); no "(plan NNN)", so the ledger skips it.
  const subject = `Merge origin/${main} into ${runBranch}`
  const m = git(mf, 'merge', '--no-ff', '--no-edit', '-m', subject, `origin/${main}`)
  const planFiles = []
  const unionFiles = []
  if (m.status !== 0) {
    const conflicted = git(mf, 'diff', '--name-only', '--diff-filter=U').out.split('\n').map((x) => x.trim()).filter(Boolean)
    const other = conflicted.filter((x) => !isPlanFile(x) && !isAppendOnlyFile(x, appendOnly))
    const abort = (why) => { git(mf, 'merge', '--abort'); return { merged: false, why } }
    if (!conflicted.length) return abort(`git merge origin/${main} failed: ${lastLine(m.err || m.out)}`)
    if (other.length) return abort(`merging origin/${main} into ${runBranch} conflicts: ${other.join(', ')} — resolve it by hand in ${mf}`)
    // the two sides untrimmed (git() trims): 2 = the run branch (HEAD), 3 = main
    const side = (stage, x) => spawnSync('git', ['show', `:${stage}:${x}`], { cwd: mf, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    for (const x of conflicted) {
      if (isPlanFile(x)) {
        const run = side(2, x)
        const mainSide = side(3, x)
        if (run.status !== 0 || mainSide.status !== 0) return abort(`merging origin/${main} into ${runBranch}: ${x} (its two sides could not be read)`)
        writeFileSync(join(mf, x), mergePlanFile({ ours: run.stdout, theirs: mainSide.stdout }))
        if (git(mf, 'add', '--', x).status !== 0) return abort(`merging origin/${main} into ${runBranch}: git add ${x} failed`)
        planFiles.push(x)
      } else if (resolveAppendOnly(mf, x, { runStage: 2 })) unionFiles.push(x)
      else return abort(`merging origin/${main} into ${runBranch}: ${x} could not be merged as an append-only file`)
    }
    const c = git(mf, 'commit', '--quiet', '-m', subject)
    if (c.status !== 0) return abort(`merging origin/${main} into ${runBranch}: the commit failed: ${lastLine(c.err || c.out)}`)
  }
  const sha = git(mf, 'rev-parse', 'HEAD').out
  if (sha === before) return { merged: false, upToDate: true }
  const p = git(mf, 'push', '--quiet', 'origin', `HEAD:refs/heads/${runBranch}`)
  if (p.status !== 0) {
    git(mf, 'reset', '--quiet', '--hard', before)
    return { merged: false, why: `git push origin ${runBranch} failed: ${lastLine(p.err)}` }
  }
  git(mf, 'fetch', '--quiet', 'origin', runBranch)
  return { merged: true, sha, planFiles, unionFiles }
}
