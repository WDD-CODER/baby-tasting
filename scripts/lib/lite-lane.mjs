/**
 * The lite lane (docs/agent/orchestrator.md "The lite lane"): a small plan run by `/orchestrate lite NNN`
 * (`run-plans.mjs --lite`). The plan says `Lane: lite` in its header and keeps inside the lite limits; its gate is
 * build, lint, the tests related to the changed files, the scope and diff checks and the plan's own commands; it gets
 * one fix round, then parks with `promote: full lane`. The full suites run once, at the run's final gate.
 *
 *   import { isLitePlan, liteProblems, liteChecks, LITE_MAX_FILES, PROMOTE } from './lite-lane.mjs'
 */
import { extractScopeGlobs } from './plan-scope.mjs'
import { parseArchImpact } from './invariants.mjs'

/** The most scope lines a lite plan may have (the Human, 2026-11-27). */
export const LITE_MAX_FILES = 8
/** The fix rounds a lite plan gets before it parks. */
export const LITE_FIX_ROUNDS = 1
/** The park reason's prefix: the plan is too big or too hard for the lite lane. */
export const PROMOTE = 'promote: full lane'

/** True when the plan's header (before the first `## ` heading) has a `Lane: lite` line. */
export function isLitePlan(planText) {
  const head = String(planText ?? '').replace(/\r\n/g, '\n').split(/\n##\s/)[0]
  return /^Lane:\s*lite\s*$/im.test(head)
}

/** A scope line that is a pattern, not one file: `*`, `?`, `[`, `{`, or a folder (ends with `/`). */
export const isGlob = (line) => /[*?[\]{}]/.test(line) || /\/$/.test(line)

/**
 * The lite limits for one plan: [] when it may run in the lite lane. `lite` = the run was started with --lite;
 * `isSensitive(path)` = the project's security.sensitivePaths test. The two must agree: --lite needs `Lane: lite`, and
 * a `Lane: lite` plan runs only through --lite (the command picks the lane, the plan agrees).
 */
export function liteProblems({ planText, lite, isSensitive = () => false }) {
  const text = String(planText ?? '').replace(/\r\n/g, '\n')
  const marked = isLitePlan(text)
  if (!lite) return marked ? ['lite limit: the plan says Lane: lite — run it with /orchestrate lite (run-plans.mjs --lite)'] : []
  if (!marked) return ['lite limit: no "Lane: lite" line in the plan header — /orchestrate lite runs only lite plans']
  const problems = []
  const globs = extractScopeGlobs(text) ?? []
  if (!globs.length) problems.push('lite limit: no readable Read-Write Scope')
  if (globs.length > LITE_MAX_FILES) problems.push(`lite limit: ${globs.length} scope lines, at most ${LITE_MAX_FILES}`)
  for (const g of globs.filter(isGlob)) problems.push(`lite limit: scope line ${g} is a pattern — a lite plan names each file`)
  for (const g of globs.filter((p) => !isGlob(p) && isSensitive(p))) problems.push(`lite limit: ${g} is a sensitive path (security.sensitivePaths)`)
  const impact = parseArchImpact(text)
  const named = impact.entries.filter((e) => e.id !== 'INV-none')
  if (!impact.present || !impact.entries.length) problems.push('lite limit: no "- INV-none: preserves — …" line under ## Architecture Impact')
  else if (named.length) problems.push(`lite limit: Architecture Impact names ${named.map((e) => e.id).join(', ')} — a lite plan is INV-none`)
  return problems
}

/**
 * A lite plan's gate list: the full list without the project test suites (`drop`: the test/testCi commands) and the
 * ciMirror suites, with the related-tests line after build and lint. Order is kept otherwise.
 */
export function liteChecks(checks, { drop = [], mirror = [], related = '' } = {}) {
  const off = new Set([...drop, ...mirror].filter(Boolean))
  const kept = (checks ?? []).filter((c) => !off.has(c) && c !== related)
  if (!related) return kept
  // Right after the prepare steps and the project scripts (build, lint) at the head of the list.
  const at = kept.findIndex((c) => !/^(?:npm|pnpm) run \S+$/.test(c) && !/orch-state\.mjs"? prepare\b/.test(c))
  const i = at === -1 ? kept.length : at
  return [...kept.slice(0, i), related, ...kept.slice(i)]
}

/** What a lite plan does after a failure: 'fix' (its one fix round) or 'park' (promote to the full lane). */
export function liteAfterFailure({ round }) {
  return round + 1 > LITE_FIX_ROUNDS ? 'park' : 'fix'
}
