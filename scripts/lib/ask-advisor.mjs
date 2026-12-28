/**
 * The run's advisor: plain rules, no model call, that answer a low-risk ask so the run goes on, and the
 * weakened-test flag for the report. The Human validates at the end, before the merge into main; every advisor answer is
 * listed in the report's "Decided without you" section with how to undo it. A `humanOnly` ask is never answered here.
 *
 *   import { adviseAsk, advisorOff, weakenedTest } from './lib/ask-advisor.mjs'
 */

/** At most this many paths the advisor adds to one plan's scope in one run; the next scope ask goes to the Human. */
export const ADVISOR_MAX_PATHS = 5

import picomatch from 'picomatch'

/** A plan opts out with an `Advisor: off` line (its `## Execution Mode`, or anywhere in the plan). */
export function advisorOff(planText) {
  return /^\s*(?:[-*]\s*)?Advisor:\s*off\b/im.test(String(planText ?? ''))
}

/**
 * The debt ratchet's baseline (paths.debtBaseline; any `debt-baseline.json`). A plan that asks to write it asks to raise
 * the debt the project allows: across an installed project's runs the advisor granted that 19 times, so the ratchet only
 * went up. Such an ask is the Human's, and its recommended option is to fix the code instead (DEBT_FIX_OPTION).
 */
export const DEBT_BASELINE_RE = /(^|\/)debt-baseline\.json$/i
export const DEBT_FIX_OPTION = 'retry: do not raise the debt baseline; fix the new debt in the plan\'s own files with the existing shared piece (kit-checks names it)'
/** True when a scope ask's paths include the debt baseline. */
export const raisesDebtBaseline = (paths) => (paths ?? []).some((p) => DEBT_BASELINE_RE.test(String(p).replace(/\\/g, '/')))

// Paths the advisor never grants: secrets, dependencies, CI and hooks, migrations, other plans, the Human's decisions.
const DENY = [
  [/(^|\/)\.env(\.|$)/i, 'an environment file'],
  [/(^|\/)package\.json$/i, 'package.json (dependencies)'],
  [/(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|npm-shrinkwrap\.json)$/i, 'a lockfile'],
  [/^\.github\//i, 'a CI workflow'],
  [/^\.husky\//i, 'a git hook'],
  [/(^|\/)migrations?\//i, 'a database migration'],
  [/^plans\//i, 'a plan file'],
  // Settings, hooks, agents and commands steer every later session; the kit's own config steers every sync.
  [/(^|\/)\.claude\//i, 'Claude Code configuration (.claude/)'],
  [/^\.kit\//i, 'the kit configuration (.kit/)'],
  [/^docs\/brain\/(invariants\.md|human-decisions\.md|decisions\/)/i, 'an architecture rule or a Human decision'],
  [DEBT_BASELINE_RE, 'the debt baseline (only the Human raises it)'],
]
/**
 * Why the advisor will not add `path` to a plan's scope, or null when it may. A `*.test.*` / `*.spec.*` file that is
 * sensitive only for its own file name (`server/test/restaurant-schema.test.js`, `diagnosis.guard.spec.ts`) may be
 * granted; one inside a sensitive folder (`auth/login.spec.ts`) and every source file go to the Human. The report names
 * each one granted, and a test left with fewer checks (weakenedTest).
 */
export function scopePathProblem(path, { isSensitive = () => false } = {}) {
  const p = String(path ?? '').trim().replace(/\\/g, '/')
  if (!p) return 'an empty path'
  if (/^[a-z]:|^\//i.test(p) || p.split('/').includes('..')) return 'outside the repository'
  // A glob could reach a denied file (`docs/brain/*.md` covers the invariants): only named files are granted.
  if (/[*?[\]{}]/.test(p)) return 'a glob (only named files are granted)'
  for (const [re, why] of DENY) if (re.test(p)) return why
  if (isSensitive(p) && !sensitiveNameTest(p, isSensitive)) return 'a sensitive path'
  return null
}

const TEST_NAME_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/
/**
 * A test file that only its own file name makes sensitive: with a neutral name in the same folder the path is not. The
 * bare folder is not enough: a pattern such as `^server/billing/.+` matches only once a file name follows.
 */
function sensitiveNameTest(p, isSensitive) {
  const suffix = TEST_NAME_RE.exec(p)?.[0]
  if (!suffix || !isSensitive(p)) return false
  const dir = p.slice(0, p.lastIndexOf('/') + 1)
  const ext = suffix.slice(suffix.lastIndexOf('.'))
  return ![dir, `${dir}x`, `${dir}x${ext}`, `${dir}x${suffix}`].some((f) => isSensitive(f))
}

const optionStarting = (ask, prefix) => (Array.isArray(ask.options) ? ask.options : []).find((o) => String(o).toLowerCase().startsWith(prefix))
const PARK = 'park: leave the plan parked for the Human to replan'
const listed = (ask) => Array.isArray(ask?.options) && ask.options.length > 0
/**
 * The advisor answers only with an option the ask lists (ask 881-1 offered "finish 885 first / park" and the advisor
 * answered an unlisted "retry"). `fallback` is the default text for an ask that lists no options at all.
 */
const pick = (ask, prefix, fallback) => optionStarting(ask, prefix) ?? (listed(ask) ? null : fallback)
const isStaged = (p) => /^\.kit\/staged-claude\//.test(p)
/** The project path a staged copy stands for: `.kit/staged-claude/core/_claude/x.md` → `core/.claude/x.md`. */
export const stagedTarget = (p) => String(p).replace(/^\.kit\/staged-claude\//, '').split('/').map((x) => (x === '_claude' ? '.claude' : x)).join('/')
const matcherOf = (scope) => {
  if (!Array.isArray(scope) || !scope.length) return () => false
  const m = picomatch(scope.map((g) => String(g).replace(/\\/g, '/')), { dot: true })
  return (f) => m(f)
}
/** Why this scope path is not granted: the reason, or null. A staged copy whose target the plan's scope lists is fine. */
function pathProblem(p, { isSensitive, inScope }) {
  if (isStaged(p)) {
    const target = stagedTarget(p)
    if (p.split('/').includes('..')) return 'outside the repository'
    if (inScope(target)) return null
    return `a staged copy of ${target}, which the plan's scope does not list`
  }
  return scopePathProblem(p, { isSensitive })
}

/**
 * The advisor's answer to one ask, or null (the Human answers). `paths`: the project paths the scope ask names;
 * `granted`: paths the advisor already added to this plan in this run; `used`: { technical, review } advisor answers this
 * plan already got in this run; `off`: the plan or the run turned the advisor off.
 * Returns { option, why, undo } — `option` is written as the answer, exactly like a Human's.
 */
export function adviseAsk(ask, opts = {}) {
  return decide(ask, opts).advice
}
/** Why the advisor left a not-humanOnly ask to the Human, as one line (`advisor declined: <reason>`); null when it answers or the ask is humanOnly. */
export function declineReason(ask, opts = {}) {
  if (!ask || ask.humanOnly) return null
  const d = decide(ask, opts)
  return d.advice ? null : `advisor declined: ${d.why}`
}
function decide(ask, { paths = [], granted = 0, used = {}, off = false, isSensitive = () => false, scope = null } = {}) {
  const no = (why) => ({ advice: null, why })
  const yes = (advice) => ({ advice, why: '' })
  if (!ask) return no('no question')
  // A run never waits for a design (docs/agent/orchestrator.md, Designs in a run): a fixed answer, also with the advisor off.
  if (ask.kind === 'design') {
    return yes({
      option: 'go on without a mockup: use the closest existing piece with its own look, build the simplest version that does what the plan says, and name it in decisions',
      why: 'design: a run never waits for a design; what people see and no mockup covers is a card at the end', undo: "answer its card at the run's end",
    })
  }
  if (off) return no('the advisor is off for this plan or run')
  if (ask.humanOnly) return no('only the Human answers this kind of question')
  if (ask.kind === 'scope') {
    const list = [...new Set(paths.map((p) => String(p).trim().replace(/\\/g, '/')).filter(Boolean))]
    if (!list.length) return no('the question names no path')
    const inScope = matcherOf(scope)
    for (const p of list) {
      const why = pathProblem(p, { isSensitive, inScope })
      if (why) return no(why)
    }
    if (granted + list.length > ADVISOR_MAX_PATHS) return no(`more than ${ADVISOR_MAX_PATHS} paths already added to this plan`)
    const named = list.filter((p) => sensitiveNameTest(p, isSensitive))
    // The answer is the ask's own `approved:` option when it lists one (never a shorter, rewritten list).
    const own = optionStarting(ask, 'approved:')
    if (listed(ask) && !own) return no('the ask lists no approved: option')
    return yes({
      option: own ?? `approved: ${list.join(', ')}`,
      why: `scope: ${list.length} path(s) inside the repo, ${named.length ? `test file(s) with a sensitive name: ${named.join(', ')}` : 'none sensitive'} (${granted + list.length} of ${ADVISOR_MAX_PATHS} for this plan)`,
      undo: `before merge it: on the run branch, git checkout origin/main -- ${list.join(' ')} (drops the plan's change to ${list.length === 1 ? 'that file' : 'those files'}), commit, push`,
    })
  }
  const park = (why, undo) => {
    const option = pick(ask, 'park:', PARK)
    return option ? yes({ option, why, undo }) : no('the ask lists no park option')
  }
  if (ask.kind === 'technical') {
    // INV-1 (ADR 0016): once the judgment-tier builder has failed, the plan stops for the Human — no third builder.
    const c = ask.context ?? {}
    if (c.escalated === true || c.tier === 'judgment' || /needs the Human|fix rounds used/i.test(String(c.reason ?? ''))) {
      return park('technical: the judgment-tier builder already failed — INV-1: no third builder, parked for the Human', 'replan it, or answer with a new approach and relaunch the run')
    }
    if ((used.technical ?? 0) >= 1) return park('technical: the advisor already gave this plan its one retry in this run — parked', 'replan it, or answer with a new approach and relaunch the run')
    // An ask that names its own ways through and recommends one gets that one (946-2 and 968-3 of an installed project's
    // run waited hours for the Human, who then picked the recommended option).
    const rec = listed(ask) && Number.isInteger(Number(ask.recommendation)) ? ask.options[Number(ask.recommendation) - 1] : null
    if (rec && !/^retry:/i.test(String(rec))) {
      return yes({ option: rec, why: 'technical: the option the ask recommends (once per plan in a run)', undo: /^park:/i.test(String(rec)) ? 'replan it, or answer with another option and relaunch the run' : 'before merge it: read the plan\'s change; a second question on this plan goes to the Human or parks' })
    }
    const option = pick(ask, 'retry:', 'retry: a fresh judgment-tier builder with the hand-off and this answer')
    if (!option) return no('the ask lists no retry option and recommends none')
    return yes({ option, why: 'technical: one retry on the judgment tier with the hand-off', undo: 'nothing to undo: the retry is checked by the same gate; a second failure parks' })
  }
  if (ask.kind === 'review') {
    if ((used.review ?? 0) >= 1) return park('review: the tester could not run again — parked', 'run /review-it on the park branch, or relaunch the run')
    const option = pick(ask, 'review again:', 'review again: the gate and the tester run again on the saved commits')
    if (!option) return no('the ask lists no review-again option')
    return yes({ option, why: 'review: one more gate and test on the same commits', undo: 'nothing to undo: no code changes' })
  }
  if (ask.kind === 'environment') {
    // A setup problem the run already tried to heal: one retry when the ask offers one, then park. Parking stops only
    // this plan; the rest of the run goes on. Something only the Human can supply (a login in .env) has no retry: park.
    const retry = optionStarting(ask, 'retry:')
    if (retry && (used.environment ?? 0) < 1) return yes({ option: retry, why: "environment: one retry after the run's own repair", undo: 'nothing to undo: the retry is checked by the same gate; a second failure parks' })
    return park(retry ? 'environment: the same setup problem came back after the retry — parked' : 'environment: nothing the run can retry (a setup only the Human can give) — parked, the rest of the run goes on', 'fix the setup (the ask names it), then relaunch the run')
  }
  return no(`a ${ask.kind ?? 'unstated'} question is left to the Human`)
}

/** The report groups of "Decided without you", in report order, matched on a row's kind. */
const GROUPS = [
  ['questions up front', /readiness/],
  ['scope', /scope/],
  ['retry or park', /technical|review/],
  ['environment', /environment/],
  ['written a different way', /written a different way|plan file copied/],
  ['tests that check less', /test changed/],
]
const groupOf = (kind) => (GROUPS.find(([, re]) => re.test(String(kind ?? ''))) ?? ['other'])[0]

/**
 * The report's "## Decided without you" lines from status.selfDecided ({ plan, kind, what, why, undo }), grouped by
 * kind: one line per decision, its reason and how to undo it; a run that decided nothing says so.
 */
export function selfDecidedSection(rows) {
  const list = Array.isArray(rows) ? rows : []
  const out = ['## Decided without you', '']
  if (!list.length) return [...out, 'none — every question in this run went to the Human, or none came up.']
  out.push(`${list.length} decision(s) the run made itself. Read them before \`merge it\`; each says how to undo it.`)
  for (const name of [...GROUPS.map(([n]) => n), 'other']) {
    const group = list.filter((r) => groupOf(r.kind) === name)
    if (!group.length) continue
    out.push('', `### ${name[0].toUpperCase()}${name.slice(1)} (${group.length})`, '')
    for (const r of group) {
      out.push(`- plan ${r.plan || '—'} · ${r.kind}: ${r.what}`)
      if (r.why) out.push(`  - why: ${r.why}`)
      if (r.undo) out.push(`  - undo: ${r.undo}`)
    }
  }
  return out
}

/** The checks in a test file's text: `assert…(`, `expect(`, `t.assert…(`, `should.` calls. */
export function assertionCount(text) {
  return (String(text ?? '').match(/\b(?:assert(?:\.\w+)?|expect|t\.assert(?:\.\w+)?)\s*\(|\.should\./g) ?? []).length
}
const SKIP_RE = /\b(?:it|test|describe)\.(?:skip|only|todo)\s*\(|\bx(?:it|describe)\s*\(|\{\s*(?:skip|todo)\s*:\s*true/g
/**
 * An existing test the plan made weaker: fewer checks than before, or a skip/only/todo it added. Returns
 * { before, after, added } (added: the new skip-like markers) or null.
 */
export function weakenedTest(beforeText, afterText) {
  const before = assertionCount(beforeText)
  const after = assertionCount(afterText)
  const count = (t) => (String(t ?? '').match(SKIP_RE) ?? []).length
  const added = Math.max(0, count(afterText) - count(beforeText))
  return after < before || added ? { before, after, added } : null
}
