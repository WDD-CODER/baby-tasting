/**
 * run-plans — the orchestrator as one script (docs/agent/orchestrator.md; the kit's ADR 0017). Builds,
 * gates, merges and tests saved plans in the run branch `<orchestrator.runBranchPrefix><run>`; never the main branch.
 *
 *   node scripts/run-plans.mjs --run <name> --plans <NNN,NNN> [--concurrency 1|2|3] [--db local|remote]
 *   node scripts/run-plans.mjs --dry-run [--run <name>] --plans <NNN,NNN>
 *
 * Only two steps are model calls, each one headless `claude -p` (scripts/lib/claude-run.mjs): the builder
 * (.claude/agents/orch-builder.md, models.build; cwd = the plan's own folder) and the tester
 * (.claude/agents/run-tester.md, orchestrator.testerModel; cwd = a throwaway folder at the tested commit), once on the
 * finished run after its final gate. Everything else is code: the readiness lint, the preflight, the run state (scripts/orch-state.mjs), the gate
 * (lib/plan-gate.mjs), the merge and its pin (lib/plan-merge.mjs, `orch-state.mjs merge-verify`), the order and what a
 * park blocks (lib/run-order.mjs), the park teardown (`orch-state.mjs park` → plan-park.mjs) and the report
 * (`orch-state.mjs finish`).
 *
 * Per plan: builder → gate → merge; a plan others build on, or that touches sign-in, data or shared parts, is tested alone
 * before its merge. A failed gate or a fault the tester proved gets one fix round on the same
 * tier with the findings; a second failure with a new reason gets `handoff --reset-base` and one fresh judgment-tier
 * builder (INV-1); the same reason twice, or a failure after that, asks (orchestrator.maxFixRounds counts those rounds,
 * default 2). An ask — those, or a builder's question — is one file
 * (.claude/orchestrator-runs/<run>/asks/<NNN>-<n>.json): only its plan waits, and what it blocks is held; once the rest
 * ended the run polls for answers (while plans still build, every ASK_POLL_MS too), resumes an answered plan, and keeps waiting for an unanswered one (a note at ASK_WAIT_MIN,
 * then at most once an hour); only after ASK_PARK_MIN does it park. A park skips
 * only the later plans that depend on it or share its files
 * (orchestrator.onPark "dependents"); the run goes on. A call that hits a rate or usage limit pauses the run
 * (env-paused), waits orchestrator.rateLimitWaitMin minutes and retries once; a second hit stops the run with
 * `stopped: rate-limit`, and scripts/run-supervisor.mjs relaunches it after the reset.
 *
 * --dry-run prints the waves, each plan's readiness lint, the preflight result and the commands the run would run, and
 * calls no model (nothing is created). Without --concurrency, a wave's plans that may run together start while the PC has
 * room (lib/pc-room.mjs), at most orchestrator.concurrency at once; --concurrency forces a number, no room check. RUN_PLANS_CLAUDE (or --claude <bin>) replaces the `claude` command: tests pass a fake.
 * Writes .claude/orchestrator-runs/<run>/status.json (through orch-state.mjs, so `orch-state.mjs watch` works) and
 * calls.csv (one row per model call and per gate command). Last line: `RUN_PLANS_JSON {…}`.
 * Exit 0 = every plan merged and the finished run tried, 2 = some parked or skipped, or not tried, 1 = refused before the start (nothing was built).
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync, rmSync, readdirSync, renameSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { resolve, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { extractScopeGlobs, testRefusals, plannedTestPaths, bareTestLines, bareLineReason } from './lib/plan-scope.mjs'
import { lessonsFor } from './lib/lesson-rules.mjs'
import { parkClass } from './lib/run-measure.mjs'
import { scopeWithoutHotspots } from './lib/plan-graph.mjs'
import { readAgent, claudeArgs, runAgent, parseResult, passedModel } from './lib/claude-run.mjs'
import { isSensitive } from './ship-prep.mjs'
import { adviseAsk, declineReason, advisorOff, weakenedTest, scopePathProblem, ADVISOR_MAX_PATHS, raisesDebtBaseline, DEBT_FIX_OPTION } from './lib/ask-advisor.mjs'
import { applyStaged, stagedFiles } from './lib/staged-claude.mjs'
import { notifyHuman } from './lib/notify.mjs'
import { visualStep, realVisualDriver, familiesOnPlan, uiFileMatcher, loadRoutes, STAGE as VISUAL_STAGE } from './lib/visual-check.mjs'
import { newDesignItems, showNewDesigns, showMissingLayouts, realShoot } from './lib/new-design-notice.mjs'
import { readRegistryFile, layoutLinesFor, REGISTRY_PATH } from './lib/registry.mjs'
import { recipeTaskLines } from './lib/page-recipe.mjs'
import { addedItems } from './lib/diff-items.mjs'
import { loadSettings as loadStyleSettings, PAGE_MAP } from './styleqa/config.mjs'
import { readPageMap, baseRoute } from './styleqa/pages.mjs'
import { breakpointsOf } from './styleqa/breakpoints.mjs'
import { proposeFor } from './styleqa/layout-draft.mjs'
import { liteProblems, liteChecks, liteAfterFailure, LITE_FIX_ROUNDS, PROMOTE } from './lib/lite-lane.mjs'
import { gateCommands, runGate, scopeCheck, scopeMarker, relatedMarker, relatedTests, TREE_PASSES_FILE, treeOf, readTreePasses, recordTreePasses, sameTreeSplit, RECEIPT_REL, deferTimedOut, failureKeys, sameBaseFailures, envRerunPlan, mergeGateRows } from './lib/plan-gate.mjs'
import { withInvRows } from './lib/invariants.mjs'
import { affectedTests, affectedCommand, usesNodeRunner, releaseTests } from './lib/affected-tests.mjs'
import { selectGate, entryOf, readCache, writeCache, cacheFileOf, focusedChecks, deferWholeSuites } from './lib/gate-select.mjs'
import { createLive } from './lib/run-live.mjs'
import { readContract, unansweredProposed, repeatedBehaviours } from './lib/product-defaults.mjs'
import { TEST_DIR, testPrompt, readTest, proveFaults, repeatOn, findingsFor, cleanFolder, earlyTestWhy, planOfFault, handChecks, settled, untestedLine } from './lib/run-test.mjs'
import { readinessAsks, copyQaLogin } from './lib/readiness-asks.mjs'
import { findOpenPlan } from './lib/plan-paths.mjs'
import { mergePlan, orchState } from './lib/plan-merge.mjs'
import { runOrder, unitsOf, afterPark, blockedBy, depGate } from './lib/run-order.mjs'
import { createPool, measureRoom, roomProblem, ROOM_POLL_MS } from './lib/pc-room.mjs'
import { mergePlanFile, planBranch, planBranchProblem, runNameProblem, startTier, NO_MOCKUP, humanOnlyAsk, ASK_KINDS, askCard, ASK_ID_RE, failingLines, NO_PLAN_FILE_NOTE, parseCalls, humanItems } from './lib/orch-run.mjs'
import { mockupState, uncovered } from './lib/mockups.mjs'
import { createHash } from 'node:crypto'
import { splitBuilderChecks, isWholeSuite, DEFAULT_LIMITS, limitCheck, readState as readBuilderState, writeState as writeBuilderState } from './lib/builder-tests.mjs'
import { ensureEnv, failingTree, depFolders, retryGit, dropScopeCommitsOnRef, repairWorktree, sleepSync } from './lib/orch-folders.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '..')
const MODELS = { build: "sonnet", judgment: "opus" }
const RUN_PREFIX = "orch/"
const PM = "pnpm" === 'pnpm' ? 'pnpm' : 'npm'
const COMMANDS = { build: "build", lint: "lint", test: "test", testCi: "" }
// The lite lane's test script: the test runner's related-files mode, given the changed files. '' = none.
const TEST_RELATED = typeof "" === 'string' ? "" : ''
const PREPARE = []
const CI_MIRROR = ["node scripts/override-check.mjs"]
// [{ command, touches }]: the test script and plan-own [auto] commands a gate may skip (test script) or reuse (both)
const SUITE_TOUCHES = []
const SUITES = Array.isArray(SUITE_TOUCHES) ? SUITE_TOUCHES : []
// full (default) = the final gate runs everything again; ci = it runs only the suites the run changed and not yet passed, CI runs the full set
const FINAL_GATE = "full" === 'ci' ? 'ci' : 'full'
// full (default) = every plan's gate runs the whole test script; affected = only the tests of the files the plan changed
// (a project whose test script is `node --test …`); the final gate always runs the full suite
const GATE_TESTS = ['affected', 'focused'].includes("full") ? "full" : 'full'
// gateTests focused: the append-only files a diff may touch without changing what a suite tests, and the files that make it run whole
const REGISTRIES = [].concat([]).filter((g) => typeof g === 'string' && g.trim())
const BROAD_FILES = [].concat([]).filter((g) => typeof g === 'string' && g.trim())
// [ui] specs in the plan gate (D18): both set = seed, then run the plan's specs; either empty = the gate is unchanged
const UI_SPEC = String("" ?? '').trim()
const UI_SEED = String("" ?? '').trim()
// The visual check and the new-design pictures: the project's catalog page, and what counts as a new design piece / a page template.
const UI_CATALOG = String("" ?? '').trim()
const DESIGN_SETTINGS = { enginePrefix: "c-" || '', globalStylesheet: "src/styles.scss" || '', componentFiles: [].concat(["src/app/**/*.component.ts"]).filter(Boolean), tokenPrefixes: ["", "", ""].filter(Boolean) }
// The look and the page recipes a builder reads before UI work (reuse.designDoc, reuse.pageRecipesDoc; '' = none).
const DESIGN_DOCS = { look: "" || '', recipes: "" || '' }
const SERVER_ROOT = 'server/'
const MERGE_CHECKS_MODE = "build"
const GATE_TIMEOUT_MIN = Number(15) || 15
// A builder has no wall-clock limit: it is stopped only after this many minutes in which no file in its folder changed
// and no check it started still runs (lib/claude-run.mjs spawnClaude). A fixed value, not a setting (the orchestrator settings are capped in size-budget.json).
export const BUILDER_IDLE_MIN = 15
// RUN_PLANS_BUILDER_IDLE_MS and RUN_PLANS_BUILDER_POLL_MS (tests only) replace them, like RUN_PLANS_CLAUDE replaces claude.
const BUILDER_IDLE_MS = Number(process.env.RUN_PLANS_BUILDER_IDLE_MS) > 0 ? Number(process.env.RUN_PLANS_BUILDER_IDLE_MS) : BUILDER_IDLE_MIN * 60_000
const BUILDER_POLL_MS = Number(process.env.RUN_PLANS_BUILDER_POLL_MS) > 0 ? Number(process.env.RUN_PLANS_BUILDER_POLL_MS) : 30_000
// A check the builder leaves to the gate: one in ci.releaseOnly, or one a plan or final gate on this PC took longer than this.
export const SLOW_CHECK_SEC = 120
// ci.releaseOnly: the checks a PR's local CI leaves to the release run. The plan gate runs the release-only `node --test`
// files the plan's change touches (lib/affected-tests.mjs releaseTests); the builder leaves these checks to the gate.
const RELEASE_ONLY = [].concat([]).filter((c) => typeof c === 'string' && c.trim())
// The number of plans in this run (the run's own plan list); a run of 2+ plans leaves the whole suites to the final gate.
let RUN_SIZE = 1
// A plan that asks waits, once every other plan of the run has ended, for its answer (polled every 30 s). After
// ASK_WAIT_MIN an unanswered ask gets a "still waiting" note (again at most once an hour) and stays open: parking costs
// a relaunch, waiting costs nothing. Only after ASK_PARK_MIN (24 h, so a run still ends some day) does it park with its
// question in the report. Fixed like BUILDER_IDLE_MIN, not a setting.
export const ASK_WAIT_MIN = 180
export const ASK_PARK_MIN = 24 * 60
const ASK_NOTE_EVERY_MS = 60 * 60_000
// RUN_PLANS_ASK_WAIT_MS, RUN_PLANS_ASK_PARK_MS and RUN_PLANS_ASK_POLL_MS (tests only) replace them.
const ASK_WAIT_MS = Number(process.env.RUN_PLANS_ASK_WAIT_MS) > 0 ? Number(process.env.RUN_PLANS_ASK_WAIT_MS) : ASK_WAIT_MIN * 60_000
const ASK_PARK_MS = Number(process.env.RUN_PLANS_ASK_PARK_MS) > 0 ? Number(process.env.RUN_PLANS_ASK_PARK_MS) : ASK_PARK_MIN * 60_000
const ASK_POLL_MS = Number(process.env.RUN_PLANS_ASK_POLL_MS) > 0 ? Number(process.env.RUN_PLANS_ASK_POLL_MS) : 30_000
// A plan asks at most this many times in one run; the next question parks it (an answer loop never runs forever).
const ASK_MAX = 3
const MAIN = 'main'
// Without --concurrency: at most orchestrator.concurrency plans of a wave at once, each further one only with room on the
// PC (free memory, CPU); the gates still take turns (lib/heavy-lock.mjs).
const CONCURRENCY = Number(2) || 1
const BUILDER_MEM_GB = Number(3) || 3
const MAX_CPU_PCT = Number(70) || 70
// RUN_PLANS_ROOM_FILE ({ freeGb, cpuPct }, read at every check) and RUN_PLANS_ROOM_POLL_MS (tests only) replace the PC.
const ROOM_FILE = process.env.RUN_PLANS_ROOM_FILE || null
const ROOM_POLL = Number(process.env.RUN_PLANS_ROOM_POLL_MS) > 0 ? Number(process.env.RUN_PLANS_ROOM_POLL_MS) : ROOM_POLL_MS
const ON_PARK = "dependents"
// onPark "depends-on": a plan that only shares files with a parked or asking plan still runs.
const SHARED_BLOCKS = ON_PARK !== 'depends-on'
const MAX_FIX_ROUNDS = Number(2) || 2
// focused = the builder runs the cheap checks and only the tests its change needs; anything else = every gate check.
const BUILDER_TESTS = "focused" === 'full' ? 'full' : 'focused'
// orchestrator.limits: when a plan stops (lib/builder-tests.mjs DEFAULT_LIMITS holds the defaults)
const LIMITS = { sameFailure: Number(3) || DEFAULT_LIMITS.sameFailure, shellTimeouts: Number(2) || DEFAULT_LIMITS.shellTimeouts, builderCalls: Number(5) || DEFAULT_LIMITS.builderCalls, builderMinutes: Number(120) || DEFAULT_LIMITS.builderMinutes }
const TESTER_MODEL = "sonnet" || 'sonnet'
const TESTER_TIMEOUT_MIN = 40
// How the tester starts the app: the project's dev command ('' = nothing to start).
const DEV_COMMAND = String("start" ?? '').trim()
const RATE_LIMIT_WAIT_MIN = Number(30) >= 0 ? Number(30) : 30
const STALE_MIN = Number(10) || 10
// What every plan may touch and what none may (the same lists scope-check.mjs renders), for the trusted scope check.
const HOTSPOTS = [
  '',
  'src/styles.scss', 'src/app/app.routes.ts'
].filter(Boolean)
// The files every plan only appends to: the hotspots and the registries the config names (family registry, inventory,
// orchestrator.registries).
const APPEND_ONLY = [...HOTSPOTS, "docs/brain/component-families.md" || 'docs/brain/component-families.md', "docs/brain/inventory.md" || 'docs/brain/inventory.md', ...[].concat([])].filter(Boolean)
const UPSTREAM = [].concat([]).filter(Boolean)
const VISUAL_TIMEOUT_MIN = 10
// The per-plan visual check (lib/visual-check.mjs) is off; the style check runs once per run (/orchestrate step 5).
const PER_PLAN_VISUAL = false
const MAX_CONCURRENCY = 3

// ---- check commands (the same allowlist as the workflow's checkProblem) ------------------------------------------
const DENY = /\brm\s+-[a-z]*[rf]|reset\s+--hard|push\s+(?:[^\n]*\s)?(?:--force|-f\b|--force-with-lease)|git\s+clean|branch\s+-D|stash\s+clear|filter-branch/
const SAFE_ARG = /^[A-Za-z0-9_./=:,@+-]+$/
// The kit's own scripts that push, start a run, write run/plan/slot state or install files are never a check.
const NOT_A_CHECK = new Set([
  'kit-feedback', 'orch-state', 'decision-log', 'take-plan', 'slot-serve', 'slot-stop', 'todo-query',
  'todo-archive', 'plan-close', 'free-merged-slots', 'orphan-sweep', 'local-excludes', 'brain-capture-comment', 'sync', 'install', 'kit-sync',
  'run-plans', 'plan-park',
])
export function checkProblem(cmd, scripts = null) {
  const c = String(cmd ?? '').trim()
  if (DENY.test(c)) return `${c}: on the deny list`
  const npm = /^(?:npm|pnpm) run ([A-Za-z0-9:_-]+)$/.exec(c)
  if (npm) return scripts && !scripts.includes(npm[1]) ? `${c}: no script ${npm[1]} in package.json` : null
  const w = c.split(/ +/)
  const safe = (ws) => ws.every((x) => SAFE_ARG.test(x) && !x.includes('..'))
  // The style check needs a served app and runs once per batch, after the final gate, on the run branch: never a plan's check.
  if (w[0] === 'node' && /^scripts\/styleqa\/(run|probe|sweep|shot)\.m?js$/.test(w[1] ?? '')) return `${c}: the style check runs once per run after the final gate, not as a plan's check — write the look as a [human] or [ui] item`
  if (w[0] === 'node' && /^(tools|scripts)\/[A-Za-z0-9_./-]+\.m?js$/.test(w[1] ?? '') && safe(w.slice(1))) {
    const name = w[1].split('/').pop().toLowerCase().replace(/\.m?js$/, '')
    if (NOT_A_CHECK.has(name)) return `${c}: ${name} changes state or pushes, it is not a check`
    const writes = w.slice(2).find((x) => /^--(write|apply|fix|update)(=.*)?$/.test(x))
    return writes ? `${c}: ${writes.split('=')[0]} writes files, it is not a check` : null
  }
  // A bare `node --test` (no file) is the whole suite named in prose, never a plan's check: it cost 45 min a gate.
  if (w[0] === 'node' && w[1] === '--test' && w.slice(2).some((x) => !x.startsWith('-')) && safe(w.slice(2)) && w.slice(2).every((x) => !x.startsWith('-') || /^--test-[a-z-]+(=[\w.,-]+)?$/.test(x))) return null
  return `${c}: not an allowed check (${PM} run <package.json script>, node tools/… or scripts/…, node --test <files>)`
}
/** The project files a check command names (node tools/x.mjs → that file; node --test a b → a and b). */
export function checkFilesOf(cmd) {
  const w = String(cmd ?? '').trim().split(/ +/)
  if (w[0] !== 'node') return []
  if (w[1] === '--test') return w.slice(2).filter((x) => !x.startsWith('-') && SAFE_ARG.test(x) && !x.includes('..'))
  return /^(tools|scripts)\/[A-Za-z0-9_./-]+\.m?js$/.test(w[1] ?? '') ? [w[1]] : []
}
const collapse = (s) => String(s ?? '').trim().replace(/\s+/g, ' ')

// ---- plan text --------------------------------------------------------------------------------------------------
const DONE_WHEN_SECTION_RE = /^##\s+.*(?:success criteria|done[- ]when)/i
/** The commands (backticked) of the plan's open [auto] Done-when items — not [auto:main], not a ticked item. */
export function autoCommands(planText) {
  const out = []
  let inSection = false
  for (const line of String(planText).replace(/\r\n/g, '\n').split('\n')) {
    if (/^#{1,6}\s/.test(line)) {
      inSection = DONE_WHEN_SECTION_RE.test(line)
      continue
    }
    if (!inSection) continue
    const m = /^\s*[-*]\s+(?:\[( |x|X)\]\s+)?\[auto\]\s*(.*)$/.exec(line)
    if (!m || /x/i.test(m[1] ?? '')) continue
    for (const span of m[2].matchAll(/`([^`]+)`/g)) {
      const c = collapse(span[1])
      // `node --test` with no file in prose ("names a `node --test` glob") is the runner's name, not a command.
      const bareNodeTest = /^node --test\b/.test(c) && !c.split(' ').slice(2).some((x) => !x.startsWith('-'))
      if (/^(node|npm run|pnpm run|npx) /.test(c) && !bareNodeTest && !out.includes(c)) out.push(c)
    }
  }
  return out
}
/** The open [auto] and [ui] Done-when items (not [auto:main], not ticked): [{ tag, text }], text without the tag. */
export function openDoneWhenItems(planText) {
  const out = []
  let inSection = false
  const lines = String(planText).replace(/\r\n/g, '\n').split('\n')
  for (const [i, line] of lines.entries()) {
    if (/^#{1,6}\s/.test(line)) {
      inSection = DONE_WHEN_SECTION_RE.test(line)
      continue
    }
    if (!inSection) continue
    const m = /^\s*[-*]\s+(?:\[( |x|X)\]\s+)?\[(auto|ui)\]\s*(.*)$/.exec(line)
    // `wrapped`: the item goes on below its first line, which is all that is read here.
    const next = lines[i + 1] ?? ''
    if (m && !/x/i.test(m[1] ?? '')) out.push({ tag: m[2], text: collapse(m[3]), wrapped: next.trim() !== '' && !/^([-*]\s|#{1,6}\s)/.test(next) })
  }
  return out
}
/**
 * The open [auto]/[ui] Done-when items a builder's `notDone` list names (its entries are free text): an entry names an
 * item when it holds the item's backticked command or its opening words, is a long part of it, or shares most of its
 * words with it. Returns [{ item, reason }] — `reason` is the entry that named it.
 */
export function undoneItems(planText, notDone) {
  // A [human] note is the Human's check, never an [auto] item, whatever words they share.
  const entries = (Array.isArray(notDone) ? notDone : []).filter((x) => typeof x === 'string').map(collapse).filter((x) => x && !/^[-*\s]*\[human\]/i.test(x))
  const found = []
  for (const item of openDoneWhenItems(planText)) {
    const low = item.text.toLowerCase()
    // A command has a space or a path in it; a bare backticked word is a data name or a key that other items share.
    const cmds = [...item.text.matchAll(/`([^`]+)`/g)].map((m) => collapse(m[1]).toLowerCase()).filter((c) => /[\s/]/.test(c))
    const entry = entries.find((e) => {
      const el = e.toLowerCase()
      if (cmds.some((c) => c.length > 6 && el.includes(c))) return true
      if (low.length >= 20 && el.includes(low.slice(0, 40))) return true
      // Only a named item counts: its command, its opening words, or the whole note inside it — never shared words.
      return el.length >= 20 && low.includes(el)
    })
    if (entry) found.push({ item: `[${item.tag}] ${item.text}`.slice(0, 200), reason: entry, tag: item.tag, wrapped: item.wrapped, commands: [...item.text.matchAll(/`([^`]+)`/g)].map((m) => collapse(m[1])).filter((c) => /[\s/]/.test(c)) })
  }
  return found
}
/**
 * The builder's undone items split in two: `fail`, the [auto] items, which fail the gate; `uiNotRun`, the [ui] items.
 * A builder's folder has no running app and no QA login, so it can write a [ui] spec but never run it: a [ui] item is a
 * note for the run's [ui] step and the Human, never a failure, a fix round or a tier change. `leftToGate`: an [auto] item
 * whose every command is a whole suite the gate runs — the builder may not run it, so the gate's result decides.
 */
export function undoneSplit(planText, notDone, suiteConfig = {}) {
  const all = undoneItems(planText, notDone)
  const gateRuns = autoCommands(planText)
  const forGate = (x) => x.tag === 'auto' && !x.wrapped && x.commands.length > 0 && x.commands.every((c) => gateRuns.includes(c) && isWholeSuite(c, suiteConfig))
  return { fail: all.filter((x) => x.tag !== 'ui' && !forGate(x)), uiNotRun: all.filter((x) => x.tag === 'ui'), leftToGate: all.filter(forGate) }
}
/** The fingerprint of undone items: the items only, in any order — the builder's wording differs on every attempt. */
export function undoneFingerprint(left) {
  const items = left.map((x) => x.item).sort()
  return `Done-when item left undone [${createHash('sha1').update(items.join('\n')).digest('hex').slice(0, 12)}]: ${items[0]}`.slice(0, 240)
}
/**
 * The [ui] spec step of a plan's gate (D18). Only when the project config names both a spec command and a seed command
 * (`ui.specCommand`, `ui.seedCommand`) and the plan has [ui] Done-when items: the seed command runs, then the spec
 * command with the plan's own spec files (changed files named `<NNN>-<n>.spec.*`). Returns null (nothing to run: the
 * gate is unchanged), { ok: true, files } or { ok: false, why, check, tail }. `exec(command, cwd)` → { status, out }.
 */
export function uiSpecGate({ folder, nnn, planText, files, seedCommand, specCommand, exec }) {
  if (!seedCommand || !specCommand) return null
  if (!openDoneWhenItems(planText).some((x) => x.tag === 'ui')) return null
  const specs = planSpecFiles(nnn, files)
  if (!specs.length) return null
  const seed = exec(seedCommand, folder)
  if (seed.status !== 0) return { ok: false, why: `ui seed: ${seedCommand}`, check: seedCommand, tail: String(seed.out ?? '').split('\n').slice(-20).join('\n') }
  const cmd = `${specCommand} ${specs.map((f) => `"${f}"`).join(' ')}`
  const r = exec(cmd, folder)
  if (r.status !== 0) return { ok: false, why: `ui specs: ${specCommand}`, check: cmd, tail: String(r.out ?? '').split('\n').slice(-20).join('\n') }
  return { ok: true, files: specs }
}
/** The plan's own [ui] spec files among `files` (`<NNN>-<n>.spec.*`). */
export function planSpecFiles(nnn, files) {
  const specRe = new RegExp(`(^|/)${String(nnn).padStart(3, '0')}-[^/]*\\.spec\\.[cm]?[jt]sx?$`)
  // The names come from the builder's branch and go into a shell command: only plain path characters, never `..`.
  return (files ?? []).map((f) => String(f).replace(/\\/g, '/')).filter((f) => specRe.test(f) && /^[\w./@+-]+$/.test(f) && !f.includes('..'))
}
/**
 * The builder's UI_SPECS line: which [ui] specs to run once on a served slot, and how. '' (the builder does not run
 * them) when the project names no `ui.specCommand` or the plan has no open [ui] item.
 */
export function uiSpecTask({ nnn, branch, planText, files, specCommand, seedCommand }) {
  if (!specCommand || !openDoneWhenItems(planText).some((x) => x.tag === 'ui')) return ''
  const specs = planSpecFiles(nnn, files)
  const names = specs.length ? specs.map((f) => `"${f}"`).join(' ') : `<your ${String(nnn).padStart(3, '0')}-<n>.spec.* files>`
  const seed = seedCommand ? `${seedCommand}, then ` : ''
  return `UI_SPECS: run each [ui] spec you write for this plan once before you return built. Push your branch, serve it on an idle slot (in that <repo>-wt-N folder: node scripts/slot-serve.mjs --ref ${branch}), and there run: ${seed}${specCommand} ${names}. It must pass once; list that command, with the spec file names, in checksRun. No idle slot, or it cannot be served: list it as not-run and say why in notDone.`
}
/** An added [ui] spec with no passing run in the builder's checksRun: what sends it back once, else null. */
export function uiSpecNotRun({ nnn, added, checksRun }) {
  const ran = (Array.isArray(checksRun) ? checksRun : []).filter((c) => c?.status === 'pass').map((c) => String(c.command ?? '').replace(/\\/g, '/'))
  const left = planSpecFiles(nnn, added).filter((f) => !ran.some((c) => c.includes(f.split('/').pop())))
  if (!left.length) return null
  return {
    why: `[ui] spec not run: ${left.join(', ')}`,
    findings: left.map((f, i) => ({ id: `ui-run-${i + 1}`, file: f, line: 1, rule: '[ui] spec not run', reasoning: 'Run it once on a served slot as UI_SPECS says, fix it until it passes, and list that command in checksRun.', severity: 'blocker' })),
  }
}
/** The main folder's servers a reason names: 'fe' (a dev server, the frontend), 'be' (a backend, a database, an API) or null. */
export function serversNamed(reason) {
  const t = String(reason ?? '')
  if (/\b(backend|back-end|database|mongo\w*|api)\b/i.test(t)) return 'be'
  return /\b(dev server|frontend|front-end)\b/i.test(t) ? 'fe' : null
}
/**
 * The merged plan a final-gate failure belongs to: `merged` is { nnn: [files the plan changed] }. A plan is blamed when
 * the failing command's output names a file that exactly one merged plan changed, and no other plan owns such a file.
 * Returns the plan number, or null (nothing named, a shared file, or two plans).
 */
export function blameFinalGate({ output, merged }) {
  const text = String(output ?? '').replace(/\\/g, '/')
  const owners = new Set()
  const files = new Set(Object.values(merged ?? {}).flat())
  for (const f of files) {
    if (!text.includes(f)) continue
    const who = Object.keys(merged).filter((n) => merged[n].includes(f))
    if (who.length === 1) owners.add(who[0])
  }
  return owners.size === 1 ? [...owners][0] : null
}
/**
 * The merged plan whose merge first breaks a final-gate command no file name explains. `steps` are the merged plans in
 * merge order ({ nnn, sha: the merge commit }); `passes(sha)` runs the failing command at that commit. A command that
 * fails at the run's `base` too is not a plan's (null); otherwise a binary search over the merges, so log2(n) + 1 runs.
 */
export async function bisectFinalGate({ base, steps, passes }) {
  if (!steps?.length) return null
  if (base && !(await passes(base))) return null
  let lo = 0
  let hi = steps.length - 1
  let first = null
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (await passes(steps[mid].sha)) lo = mid + 1
    else { first = mid; hi = mid - 1 }
  }
  return first == null ? null : steps[first].nnn
}
/** Does the failing output name any file a merged plan changed? `merged` is { nnn: [files the plan changed] }. */
export function planFileNamed({ output, merged }) {
  const text = String(output ?? '').replace(/\\/g, '/')
  return Object.values(merged ?? {}).flat().some((f) => f && text.includes(f))
}
/**
 * The run's stop reason when the final gate fails: the failing test names and the totals line (not the output's last
 * lines), and, when no merged plan changed a file the output names, that it may be this machine.
 */
export function finalGateStopReason({ command, tail, merged }) {
  const note = planFileNamed({ output: `${command}\n${tail}`, merged }) ? '' : ` — ${NO_PLAN_FILE_NOTE}`
  return `${`final gate failed: ${command} — ${failingLines(tail).join(' / ')}`.slice(0, 600 - note.length)}${note}`
}
/** orchestrator.ciMirror as the plan gate runs it: allowed commands only, the trusted manifest check left to its own entry. */
export function ciMirrorChecks(list, scripts = null, { manifest = false } = {}) {
  // An entry is a command string or { command, touches } (kept as an object so the gate can pick it by the diff).
  return (Array.isArray(list) ? list : []).map(entryOf).filter((e) => e && !checkProblem(e.command, scripts) && !(manifest && /kit-manifest-check/.test(e.command))).map((e) => (e.touches ? e : e.command))
}

/** Every `Q:` of `## Critical Questions` with its number and answer ('' when none): [{ n, question, answer }]. */
export function criticalQuestions(planText) {
  const lines = String(planText).replace(/\r\n/g, '\n').split('\n')
  const at = lines.findIndex((l) => /^##\s+Critical Questions\b/i.test(l))
  if (at < 0) return []
  const out = []
  for (let i = at + 1; i < lines.length && !/^##\s/.test(lines[i]); i++) {
    const q = /^\s*[-*]?\s*(?:\*\*)?Q(\d+)?(?:\*\*)?\s*[:.]\s*(.*)$/.exec(lines[i])
    if (!q) continue
    const inline = /\bA\s*:\s*(.*)$/.exec(q[2])
    let answer = inline ? inline[1] : null
    const question = (inline ? q[2].slice(0, inline.index) : q[2]).trim()
    if (answer === null) {
      const next = lines.slice(i + 1).find((l) => l.trim() !== '')
      const a = next ? /^\s*[-*]?\s*(?:\*\*)?A(?:\d+)?(?:\*\*)?\s*:\s*(.*)$/.exec(next) : null
      answer = a ? a[1] : ''
    }
    out.push({ n: q[1] ?? String(out.length + 1), question, answer: answer.trim() })
  }
  return out
}
const isOpen = (answer) => !answer || /^open\b/i.test(answer)
/** The open questions of `## Critical Questions`: a `Q:` whose answer says `A: open` (or has no answer). */
export function openQuestions(planText) {
  return criticalQuestions(planText).filter((q) => isOpen(q.answer)).map((q) => q.question)
}

// ---- the Human's decisions and the two hard limits ---------------------------------------------------------------
/** Given to every builder, word for word (docs/brain/human-decisions.md, section 4). */
export const HARD_LIMITS = [
  'Never choose more autonomy or more spend than the plan asks for.',
  'Never treat a database or folder as production without an explicit Human answer.',
]
/** D01, d1 and D1 are one decision: `D` and the number without leading zeros. */
const decisionId = (id) => `D${Number(String(id).slice(1))}`
/** id → status of the `## 1. Decisions` table of human-decisions.md (read-only); null text → null (no file). */
export function decisionStatuses(text) {
  if (text === null || text === undefined) return null
  const out = new Map()
  const lines = String(text).replace(/\r\n/g, '\n').split('\n')
  const at = lines.findIndex((l) => /^##\s+(?:\d+\.\s*)?Decisions\b/i.test(l))
  if (at < 0) return out
  let col = -1
  for (let i = at + 1; i < lines.length && !/^##\s/.test(lines[i]); i++) {
    if (!lines[i].trim().startsWith('|')) continue
    const cells = lines[i].trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim())
    if (col < 0) {
      col = cells.findIndex((c) => /^status$/i.test(c))
      continue
    }
    if (/^D\d+$/i.test(cells[0]) && cells[col] !== undefined) out.set(decisionId(cells[0]), cells[col])
  }
  return out
}
/** An answer marked as the Human's own: `A: (Human, <date>) …` or `A: Human …`. */
const isHumanAnswer = (answer) => /^\(?\s*Human\b/i.test(answer)
/** `A: default per D<n>` stands only while D<n> is `in force`; anything else (or no file) goes back to the Human. */
export function decisionProblems(planText, statuses) {
  const out = []
  for (const q of criticalQuestions(planText)) {
    if (isHumanAnswer(q.answer)) continue
    for (const m of q.answer.matchAll(/\bdefault per (D\d+)\b/gi)) {
      const id = m[1].toUpperCase()
      const status = statuses === null ? 'unknown (no docs/brain/human-decisions.md)' : statuses.get(decisionId(id)) ?? 'not recorded'
      if (!/^in force\b/i.test(status)) out.push(`default per ${id}: decision is ${status} — ask the Human (Q${q.n})`)
    }
  }
  return out
}
const PROD_WORD = /\b(?:production|prod|live)\b/i
const PLACE_WORD = /\b(?:databases?|dbs?|clusters?|atlas|folders?|servers?)\b/i
/** A production question (a production word and a database/folder word) needs the Human's own answer. */
export function productionProblems(nnn, planText) {
  return criticalQuestions(planText)
    .filter((q) => !isOpen(q.answer) && PROD_WORD.test(q.question) && PLACE_WORD.test(q.question) && !isHumanAnswer(q.answer))
    .map((q) => `production needs an explicit Human answer (plan ${nnn} Q${q.n})`)
}
/** What the plan asks for: only the lines of its `## Execution Mode`, case-insensitive, exact value. */
export function executionAsks(planText) {
  const lines = String(planText).replace(/\r\n/g, '\n').split('\n')
  const at = lines.findIndex((l) => /^##\s+Execution Mode\b/i.test(l))
  const section = []
  for (let i = at + 1; at >= 0 && i < lines.length && !/^##\s/.test(lines[i]); i++) section.push(lines[i])
  const asks = { concurrentPlans: [], parallelNo: false, dbRemote: false }
  const end = '\\s*(?:[.;,]|$)'
  for (const l of section) {
    const c = /\bConcurrent plans:\s*([^.;\n]*)/i.exec(l)
    if (c) asks.concurrentPlans.push(...(c[1].match(/\b\d{1,4}\b/g) ?? []).map((n) => n.padStart(3, '0')))
    if (/\bParallel:\s*no\b/i.test(l)) asks.parallelNo = true
    if (new RegExp(`\\bDatabase:\\s*remote${end}`, 'i').test(l)) asks.dbRemote = true
  }
  return asks
}
/**
 * May two plans build at once? Each one's Execution Mode names the other and neither says `Parallel: no`, and no edge of
 * the order links them (a dependency, or shared files). `a` and `b`: { nnn, asks: executionAsks() }.
 */
export function mayRunBeside(a, b, edges = []) {
  const allows = (x, y) => !x.asks.parallelNo && x.asks.concurrentPlans.includes(y.nnn)
  return allows(a, b) && allows(b, a) && !blockedBy([a.nnn], [b.nnn], edges).size && !blockedBy([b.nnn], [a.nnn], edges).size
}
/**
 * The run options against what plan `nnn` asks for: more spend or risk than it asks is refused.
 */
export function optionProblems({ nnn, planText, opts, runPlans }) {
  const asks = executionAsks(planText)
  const problems = []
  const notes = []
  // A plan that names no partner is not refused: it builds alone (the pool starts two plans together only when each
  // one's Execution Mode names the other), the rest of the run keeps its concurrency.
  if (opts.concurrency > 1 && !asks.concurrentPlans.some((p) => p !== nnn && runPlans.includes(p))) notes.push(`plan ${nnn} names no partner in Concurrent plans: it runs alone (--concurrency ${opts.concurrency} applies to the plans that do)`)
  if (opts.db === 'remote' && !asks.dbRemote) problems.push(`more spend/risk than plan ${nnn} asks for: --db remote`)
  return { problems, notes }
}

// ---- small helpers ----------------------------------------------------------------------------------------------
const nowIso = () => new Date().toISOString()
// A real run appends every line it prints to .claude/orchestrator-runs/<run>.console.log (consoleLog below), so the
// run keeps its own log: a relaunch adds to it, a kill keeps every line up to the kill.
let CONSOLE_LOG = null
export function consoleLogPath(root, run) {
  return join(root, '.claude', 'orchestrator-runs', `${run}.console.log`)
}
const say = (line) => {
  console.log(line)
  if (!CONSOLE_LOG) return
  try {
    appendFileSync(CONSOLE_LOG, `${line}\n`)
  } catch { /* the log is a convenience; the run goes on */ }
}
const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const lastLine = (s) => String(s ?? '').split('\n').map((l) => l.trim()).filter(Boolean).pop() ?? ''
// git fetch and git push retry on a transient error (incorrect old value, cannot lock ref, a network error): 3 runs, 5 s apart.
// A git that could not start, or was killed, has no stderr: retryGit puts the reason in err (withStartFailure).
const spawnGit = (c, args) => {
  const r = spawnSync('git', args, { cwd: c, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  return { status: r.status, out: String(r.stdout ?? '').trim(), err: String(r.stderr ?? '').trim(), error: r.error, signal: r.signal }
}
const gitWith = (exec) => (cwd, ...a) => retryGit(cwd, a, { exec })
const git = gitWith(spawnGit)
const node = (script, args, cwd = ROOT, timeoutMs = 10 * 60_000) => {
  const r = spawnSync(process.execPath, [join(ROOT, 'scripts', script), ...args], { cwd, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 })
  return { status: r.status ?? 1, out: `${r.stdout ?? ''}${r.stderr ?? ''}`, stdout: String(r.stdout ?? '') }
}
const orchJson = (out) => {
  const line = String(out).split(/\r?\n/).reverse().find((l) => l.startsWith('ORCH_JSON '))
  try {
    return line ? JSON.parse(line.slice('ORCH_JSON '.length)) : null
  } catch {
    return null
  }
}
const state = (cmd, flags = {}) => orchState(ROOT, [cmd, ...Object.entries(flags).filter(([, v]) => v !== undefined && v !== null && v !== false).map(([k, v]) => (v === true ? `--${k}` : `--${k}=${v}`))])

// ---- arguments --------------------------------------------------------------------------------------------------
function parseArgs(argv) {
  const o = { run: null, plans: [], dryRun: false, concurrency: null, db: 'local', claude: process.env.RUN_PLANS_CLAUDE || 'claude' }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const [k, inline] = a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined]
    const val = () => (inline !== undefined ? inline : argv[++i])
    if (k === '--run') o.run = val()
    else if (k === '--plans') o.plans = String(val() ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    else if (k === '--dry-run') o.dryRun = true
    else if (k === '--approve-asks') o.approveAsks = true
    else if (k === '--no-advisor') o.noAdvisor = true
    else if (k === '--no-mockups') o.noMockups = true
    else if (k === '--lite') o.lite = true
    else if (k === '--concurrency') o.concurrency = Number(val())
    else if (k === '--db') o.db = val()
    else if (k === '--claude') o.claude = val()
    else return { problem: `unknown argument ${a}` }
  }
  if (!o.run && o.dryRun) o.run = 'dry-run'
  if (!o.run) return { problem: '--run <name> is required' }
  const why = runNameProblem(o.run)
  if (why) return { problem: why }
  if (!o.plans.length || !o.plans.every((p) => /^\d{1,4}$/.test(p))) return { problem: '--plans takes plan numbers, comma-separated' }
  if (o.concurrency !== null && (!Number.isInteger(o.concurrency) || o.concurrency < 1 || o.concurrency > MAX_CONCURRENCY)) return { problem: `--concurrency takes 1 to ${MAX_CONCURRENCY}` }
  if (!['local', 'remote'].includes(o.db)) return { problem: '--db takes local or remote' }
  o.plans = o.plans.map((p) => p.padStart(3, '0'))
  return { opts: o }
}

// ---- readiness lint (script only) -------------------------------------------------------------------------------
let scriptBodies = null
function npmScripts() {
  if (scriptBodies === null) {
    const s = state('scripts')
    scriptBodies = s.ok && s.scripts && typeof s.scripts === 'object' ? s.scripts : {}
  }
  return scriptBodies
}
function lintPlan(nnn, path, runBranch, { statuses = null, opts = null, runPlans = [] } = {}) {
  const lines = []
  const problems = []
  const notes = []
  const text = readFileSync(join(ROOT, path), 'utf8')
  // The Human's decisions and the two hard limits: a stale default, a production default or a run option
  // above the plan's own Execution Mode lines makes the plan not ready.
  const opt = opts ? optionProblems({ nnn, planText: text, opts, runPlans }) : { problems: [], notes: [] }
  const decided = [...decisionProblems(text, statuses), ...productionProblems(nnn, text), ...opt.problems]
  problems.push(...decided)
  lines.push(`decisions: ${decided.length ? `${decided.length} problem(s)` : 'ok'}${opt.notes.length ? ` · ${opt.notes.join(' · ')}` : ''}`)
  lines.push(`advisor: ${opts?.noAdvisor ? 'off (--no-advisor)' : advisorOff(text) ? "off (the plan's Advisor: off line)" : `on (scope ≤${ADVISOR_MAX_PATHS} paths, not sensitive · technical/environment: 1 retry, then park · questions up front: tests and manifest · humanOnly asks go to the Human)`}`)
  // A `proposed` product default the plan triggers is a question for the Human before any builder starts, never mid-run.
  // Shown, not a refusal: the seed's starter defaults are all `proposed`, and a proposed default changes no check.
  const unanswered = unansweredProposed(text, readContract(ROOT))
  lines.push(`defaults: ${unanswered.length ? unanswered.join(' · ') : 'ok'}`)
  // The look (docs/agent/mockups.md): never a problem of the plan; a waiting one is part of the run's one question.
  const mock = mockupState(ROOT, text)
  const mockWaits = ['missing', 'bad', 'waiting', 'changed'].includes(mock.state)
  lines.push(`mockups: ${mock.state}${mock.state === 'none' ? ` — ${mock.none}` : mock.problems.length ? ` — ${mock.problems.join('; ')}` : ''}`)
  for (const mode of ['deps', 'arch', 'tags']) {
    const r = node('scope-check.mjs', [`--${mode}`, `--plan=${path}`])
    const line = lastLine(r.out) || `exit ${r.status}`
    lines.push(`${mode}: ${line}`)
    if (r.status !== 0) problems.push(`scope-check --${mode}: ${line}`)
  }
  const branch = planBranch(path, nnn)
  const bp = planBranchProblem(branch)
  if (bp) problems.push(bp)
  const questions = openQuestions(text)
  for (const q of questions) problems.push(`open question (A: open): ${q}`)
  lines.push(`questions: ${questions.length ? questions.map((q) => `OPEN ${q}`).join(' | ') : 'none open'}`)
  // [auto] commands: an npx check becomes the package.json script that runs it; anything not allowed is dropped.
  const mapped = []
  const dropped = []
  const extra = []
  for (const c of autoCommands(text)) {
    let cmd = c
    if (/^npx /.test(c)) {
      const bodies = npmScripts()
      const name = Object.keys(bodies).find((n) => collapse(bodies[n]) === c.replace(/^npx /, '') || collapse(bodies[n]) === c)
      if (!name) {
        dropped.push(`${c}: no package.json script runs "${c.replace(/^npx /, '')}"`)
        continue
      }
      cmd = `${PM} run ${name}`
      mapped.push(`${c} → ${cmd}`)
    }
    const why = checkProblem(cmd, Object.keys(npmScripts()))
    if (why) dropped.push(why)
    else extra.push(cmd)
  }
  const files = [...new Set(extra.flatMap(checkFilesOf))]
  let missing = []
  if (files.length) {
    const cf = state('check-files', { plan: nnn, files: files.join(',') })
    missing = cf.ok ? cf.missing ?? [] : []
    if (!cf.ok) notes.push(`check-files: ${cf.error}`)
  }
  for (const f of missing) problems.push(`check file ${f} does not exist and the plan does not create it`)
  lines.push(`check files: ${files.length ? (missing.length ? `missing ${missing.join(', ')}` : `ok (${files.length})`) : 'none named'}`)
  if (mapped.length) lines.push(`npx: ${mapped.join('; ')}`)
  // A check the plan's author wrote that the runner cannot run is a readiness problem, never a dropped note: the plan
  // would merge without it.
  for (const d of dropped) problems.push(`check command the runner cannot run: ${d}`)
  // The plan branch an earlier run left: one not built on this run's base would be reused and fail at once.
  const base = git(ROOT, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${runBranch}`).status === 0 ? `origin/${runBranch}` : `origin/${MAIN}`
  const stale = staleBranchProblem({ root: ROOT, branch, base, run: runBranch.slice(RUN_PREFIX.length), nnn })
  // Not a refusal: the run renames it to park/stale-<NNN> at the plan's start and cuts a fresh branch (orch-state plan-info).
  if (stale) lines.push(stale)
  // The gate's test-file check, on what the builder will change: a check file the plan creates, and what an existing
  // plan branch already changed.
  const created = files.filter((f) => !existsSync(join(ROOT, f)) && !missing.includes(f))
  const onBranch = !stale && git(ROOT, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`).status === 0 ? git(ROOT, 'diff', '--name-only', '--no-renames', `${base}...${branch}`).out.split('\n').filter(Boolean) : []
  const gateFiles = [...new Set([...created, ...onBranch, ...plannedTestPaths(text)])].filter((f) => f !== path && !f.startsWith('.claude/sessions/'))
  // Questions up front: the tests and the manifest the plan will need and the QA login of a [ui] plan, asked once here
  // (docs/agent/orchestrator.md). `--approve-asks` is the Human's `approve`: the paths go into the plan's scope at the start.
  const ra = readinessAsks({ root: ROOT, planText: text, envText: existsSync(join(ROOT, '.env')) ? readFileSync(join(ROOT, '.env'), 'utf8') : null, reuseRegistry: "docs/brain/component-families.md" || null, debtBaseline: "docs/project/debt-baseline.json" || null })
  lines.push(...ra.lines)
  problems.push(...ra.problems)
  // The advisor answers the tests-and-manifest question itself (the same rule as a scope ask: named files, none
  // sensitive, at most ADVISOR_MAX_PATHS); the QA login stays a problem of this plan only (ra.problems).
  const advisorYes = !opts?.approveAsks && !opts?.noAdvisor && !advisorOff(text) && ra.paths.length > 0 && ra.paths.length <= ADVISOR_MAX_PATHS && ra.paths.every((p) => !scopePathProblem(p, { isSensitive }))
  const approved = Boolean(opts?.approveAsks) || advisorYes
  if (advisorYes) lines.push(`readiness asks: answered by the advisor — ${ra.paths.join(', ')} go into the scope at the start`)
  if (ra.paths.length && !approved) problems.push(`readiness question (${ra.question})`)
  const outOfScope = testsOutOfScope(text, gateFiles).filter((x) => !(approved && ra.paths.includes(x.file)))
  for (const r of outOfScope) problems.push(`test file gate: ${r.reason}; add this line to the scope block: ${r.file}`)
  // A scope line that is only a test's file name matches nothing the plan means (scope-check --tests says `bad`).
  for (const g of bareTestLines(extractScopeGlobs(text.replace(/\r\n/g, '\n')) ?? [])) problems.push(`scope line: ${bareLineReason(g)}`)
  lines.push(`test files: ${outOfScope.length ? `outside the scope ${outOfScope.map((r) => r.file).join(', ')}` : 'ok'}`)
  const hasManifest = existsSync(join(ROOT, 'scripts', 'kit-manifest-check.mjs')) && existsSync(join(ROOT, 'docs', 'workflow-kit', 'manifest.json'))
  const mirror = ciMirrorChecks(CI_MIRROR, Object.keys(npmScripts()), { manifest: hasManifest })
  const own = extra.filter((c) => !missing.some((f) => checkFilesOf(c).includes(f)))
  const gateOpts = { prepare: PREPARE, pm: PM, ...COMMANDS, kitRoot: ROOT, manifest: hasManifest, scope: { base: `origin/${runBranch}`, plan: path }, kitChecks: existsSync(join(ROOT, 'scripts', 'kit-checks.mjs')) }
  let checks = gateCommands({ ...gateOpts, ciMirror: mirror, extra: own })
  // `always` = what runs whatever the diff changed (the project checks and the plan's own [auto] commands); `mirror` = what the diff picks from.
  let always = [...gateCommands({ ...gateOpts, extra: own })]
  // The lite lane (lib/lite-lane.mjs): --lite and the plan's Lane: lite agree and the plan keeps the lite
  // limits; its gate runs the related tests instead of the project suites and the ciMirror (the final gate runs those).
  const liteWhy = liteProblems({ planText: text, lite: Boolean(opts?.lite), isSensitive })
  problems.push(...liteWhy)
  const lite = Boolean(opts?.lite)
  if (lite) {
    const drop = [scriptCommandOf('test'), scriptCommandOf('testCi')].filter((c) => c && !own.includes(c))
    const mirrorLines = mirror.map((e) => (e && typeof e === 'object' ? e.command : e)).filter((c) => !own.includes(c))
    const related = relatedMarker(TEST_RELATED)
    checks = liteChecks(checks, { drop, mirror: mirrorLines, related })
    always = liteChecks(always, { drop, mirror: mirrorLines, related })
    lines.push(`lane: lite${liteWhy.length ? ` — ${liteWhy.length} lite limit problem(s)` : ''} · gate: ${checks.join(' · ')} · ${LITE_FIX_ROUNDS} fix round, then ${PROMOTE}`)
  }
  return { nnn, path, mockups: { state: mock.state, waits: mockWaits, rows: mock.rows, covers: mock.covers }, asks: executionAsks(text), lite, askedPaths: approved ? ra.paths : [], readinessByAdvisor: advisorYes, mirror: lite ? [] : mirror, always, own, title: (/^#\s+(.*)$/m.exec(text)?.[1] ?? '').trim(), branch, lines, problems, notes, dropped, checks, scope: extractScopeGlobs(text.replace(/\r\n/g, '\n')) ?? [], start: startTier(text), ready: problems.length === 0 }
}

/**
 * A builder ESCALATE (or blocked) about the scope — a file outside the Read-Write Scope, an `approved:` path, a scope
 * extension: only a plan edit fixes it. A db-write ask is not one (it goes to the Human as a question).
 */
export function isScopeEscalation(result) {
  if (!result || !['ESCALATE', 'blocked'].includes(String(result.status ?? ''))) return false
  const text = `${result.blocker ?? ''} ${result.planChange?.why ?? ''}`
  if (/^\s*ESCALATE: db-write/i.test(String(result.blocker ?? ''))) return false
  return /\bapproved:\s*\S|outside (?:of )?(?:the |its |this plan's |the plan's )?(?:read-write )?scope|scope extended|SCOPE_GUARD|not in (?:the |its )?(?:read-write )?scope/i.test(text)
}

// ---- asks (docs/agent/orchestrator.md "Asks") -------------------------------------------------------------------
const PARK_OPTION = 'park: leave the plan parked for the Human to replan'
/**
 * The question in a builder's result: its kind (`ask.kind`, else an `ESCALATE: <kind>` blocker), the question, the
 * options and the recommendation (1-based). No kind stated: a scope escalation is kind `scope`, anything else
 * `unstated`, and both are Human-only. null for a result that is neither ESCALATE nor blocked.
 */
/** An option is cut at 300 characters, but an `approved:` option never mid-path: its paths list stays whole (up to 4000). */
export function cutOption(x) {
  return /^approved:/i.test(x) ? x.slice(0, 4000) : x.slice(0, 300)
}
export function builderAsk(result) {
  if (!result || !['ESCALATE', 'blocked'].includes(String(result.status ?? ''))) return null
  const a = result.ask && typeof result.ask === 'object' ? result.ask : {}
  const blocker = String(result.blocker ?? '').trim()
  const pre = /^ESCALATE:\s*([a-z-]+)\b/i.exec(blocker)
  const named = String(a.kind ?? (pre ? pre[1] : '')).toLowerCase()
  const stated = ASK_KINDS.includes(named)
  const kind = stated ? named : isScopeEscalation(result) ? 'scope' : 'unstated'
  const options = (Array.isArray(a.options) ? a.options : []).filter((x) => typeof x === 'string' && x.trim()).map((x) => cutOption(x.trim())).slice(0, 6)
  const rec = Number(a.recommendation)
  return {
    kind, stated, humanOnly: humanOnlyAsk(kind, stated), question: String(a.question ?? '').trim().slice(0, 600) || blocker.slice(0, 600) || 'the builder stopped without a question',
    options, recommendation: Number.isInteger(rec) && rec >= 1 && rec <= options.length ? rec : null,
  }
}
/**
 * The ask a file holds: the recommended option first (number 1) and a `park:` option always there. `recommendation`
 * is the 1-based number in `options`, else the kind's default: the park for the run's own code, the first option else.
 */
export function askOptions({ kind, options = [], recommendation = null, paths = [] }) {
  let opts = [...options]
  if (!opts.length && kind === 'scope' && paths.length) opts.push(`approved: ${paths.join(', ')}`)
  if (!opts.length && kind === 'review') opts.push('review again: the gate and the tester run again on the saved commits')
  if (kind === 'technical' && !options.length) opts.push('retry: a fresh judgment-tier builder with the hand-off and this answer')
  if (!opts.some((o) => /^park:/i.test(o))) opts.push(PARK_OPTION)
  const park = opts.find((o) => /^park:/i.test(o))
  const rec = recommendation ? opts[recommendation - 1] : kind === 'technical' ? park : options.length || ['scope', 'review'].includes(kind) ? opts[0] : park
  opts = [rec, ...opts.filter((o) => o !== rec)]
  return { options: opts, recommendation: 1 }
}
/**
 * A scope ask that would raise the debt baseline: the Human's alone (the advisor never answers it), with fixing the
 * code as the recommended option and the raise still offered. Any other ask is returned as it is.
 */
export function guardDebtAsk(q, paths) {
  if (!raisesDebtBaseline(paths)) return q
  const rest = (q.options ?? []).filter((o) => o !== DEBT_FIX_OPTION)
  return { ...q, humanOnly: true, options: [DEBT_FIX_OPTION, ...(rest.length ? rest : [`approved: ${paths.join(', ')}`])], recommendation: 1 }
}
/** The project paths an answer text names (`approved: a, b` or bare paths): a token with a `/` or a file extension. */
export function scopePaths(text) {
  return [...new Set(String(text ?? '').split(/[\s,;`'"()]+/).map((t) => t.replace(/[.:]+$/, '')).filter((t) => !/^[a-z]+:/i.test(t) && !t.includes('..') && /^[\w@.\-*]+(?:\/[\w@.\-*]+)+$|^[\w@\-]+\.[A-Za-z0-9]{1,8}$/.test(t)))]
}
/** The plan text with `paths` added at the end of its ```scope block (a path already there is left out): { text, added }. */
export function withScopeLines(planText, paths) {
  const lines = String(planText).split('\n')
  const at = lines.findIndex((l) => /^```scope\s*$/.test(l.trim()))
  const end = at < 0 ? -1 : lines.findIndex((l, i) => i > at && /^```\s*$/.test(l.trim()))
  if (end < 0) return { text: planText, added: [] }
  const have = new Set(lines.slice(at + 1, end).map((l) => l.trim()))
  const added = paths.filter((x) => !have.has(x))
  lines.splice(end, 0, ...added)
  return { text: lines.join('\n'), added }
}
/** The plan's goal line: the first line under `## Goals` (or the title). */
function goalLine(planText) {
  const lines = String(planText).replace(/\r\n/g, '\n').split('\n')
  const at = lines.findIndex((l) => /^##\s+Goals?\b/i.test(l))
  return (at >= 0 ? lines.slice(at + 1).find((l) => l.trim() && !/^#/.test(l)) : lines.find((l) => /^#\s/.test(l)))?.trim().slice(0, 300) ?? ''
}
/** The desktop notice of an ask: the plan, the ask id, the question (200 characters) and the reply line. */
export function askNotice(run, a) {
  return {
    title: `Run ${run}: plan ${a.plan} asks (${a.kind})`,
    text: `${a.id}: ${String(a.question ?? '').slice(0, 200)}${a.declined ? `\n${a.declined}` : ''}\nReply: node scripts/orch-state.mjs answer --run ${run} --id ${a.id} --choice <n>`,
  }
}
/** Writes asks/<NNN>-<n>.json in the run's folder (n: the plan's next ask) and returns the ask. */
export function writeAsk(runDir, { nnn, kind, humanOnly, question, options, recommendation, context }) {
  const dir = join(runDir, 'asks')
  mkdirSync(dir, { recursive: true })
  const n = 1 + Math.max(0, ...asksOf(runDir, nnn).map((id) => Number(id.split('-')[1])))
  const ask = { id: `${nnn}-${n}`, plan: nnn, kind, question, options, recommendation, humanOnly, context }
  writeFileSync(join(dir, `${ask.id}.json`), `${JSON.stringify(ask, null, 2)}\n`)
  return ask
}
/** The ask ids of one plan in a run's folder. */
function askKindOf(runDir, id) {
  try { return JSON.parse(readFileSync(join(runDir, 'asks', `${id}.json`), 'utf8')).kind } catch { return '' }
}
/**
 * The cards of a merged plan: what people see that it changed and no approved mockup covers, one per page, found from the
 * merge itself and not from the builder's word. `mockups` is lintPlan's (the approval as it was when the run started).
 */
export function designCards({ nnn, files, mockups, settings }) {
  return uncovered(files, mockups?.covers ?? [], settings).map(({ where, files: list }) => ({
    plan: nnn, kind: 'design', what: `${NO_MOCKUP} ${where} — changed: ${list.join(', ')}`.slice(0, 580),
    why: mockups?.state === 'approved' ? 'no approved mockup of the plan covers it' : mockups?.state === 'none' ? 'the plan says it needs no mockup' : 'the plan had no approved mockup when the run started',
    undo: `git checkout origin/${MAIN} -- ${list.join(' ')} on the run branch`.slice(0, 380),
  }))
}
function asksOf(runDir, nnn) {
  const dir = join(runDir, 'asks')
  return existsSync(dir) ? readdirSync(dir).map((f) => f.replace(/\.json$/, '')).filter((id) => ASK_ID_RE.test(id) && id.startsWith(`${nnn}-`)) : []
}
/**
 * The answer to an ask: null (none yet), { refused, by } (moved aside to <id>.refused-<time>.json: an answer not by the
 * Human on a Human-only ask, or an unreadable file — the ask stays open), or { by, choice, option, text }.
 */
export function readAnswer(runDir, ask) {
  const file = join(runDir, 'asks', `${ask.id}.answer.json`)
  if (!existsSync(file)) return null
  let a = null
  try {
    a = JSON.parse(readFileSync(file, 'utf8'))
  } catch { /* unreadable: refused below */ }
  const by = ['human', 'advisor'].includes(a?.by) ? a.by : null
  const answer = String(a?.option ?? a?.text ?? '').trim()
  if (!by || !answer || (ask.humanOnly && by !== 'human')) {
    renameSync(file, join(runDir, 'asks', `${ask.id}.refused-${Date.now()}.json`))
    return { refused: true, by: by ?? 'unknown', why: !by || !answer ? 'the answer file has no by: human|advisor or no answer' : `only the Human answers a ${ask.kind} question` }
  }
  return { by, choice: a.choice ?? null, option: a.option ?? null, text: a.text ?? null, answer: answer.slice(0, /^approved:/i.test(answer) ? 4000 : 2000) }
}

/**
 * The gate's test-file check (lib/plan-scope.mjs testFilesOutOfScope, the function `orch-state.mjs diff` runs) on the
 * files a plan will change: the test files no scope line naming a test location lists.
 */
export function testsOutOfScope(planText, files) {
  const picomatch = createRequire(import.meta.url)('picomatch')
  return testRefusals(files, extractScopeGlobs(String(planText).replace(/\r\n/g, '\n')) ?? [], (g) => picomatch(g, { dot: true }))
}

// Moved to lib/plan-scope.mjs (the save-plan lint runs it too); re-exported for callers of this module.
export { plannedTestPaths }
/**
 * A plan branch (local or on origin) an earlier run left that is not built on `base`: neither holds the other. The run
 * renames it to park/stale-<NNN> at the plan's start and cuts a fresh one (the line returned says WILL RENAME). A
 * relaunch of the same run (its status.json holds the plan) is not stale.
 */
export function staleBranchProblem({ root, branch, base, run, nnn }) {
  const statusFile = join(root, '.claude', 'orchestrator-runs', run, 'status.json')
  try {
    if (existsSync(statusFile) && JSON.parse(readFileSync(statusFile, 'utf8')).plans?.[nnn]) return null
  } catch { /* unreadable: checked as a new run */ }
  const anc = (a, b) => spawnSync('git', ['merge-base', '--is-ancestor', a, b], { cwd: root }).status === 0
  for (const ref of [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`]) {
    if (git(root, 'rev-parse', '--verify', '--quiet', ref).status !== 0) continue
    if (anc(base, ref) || anc(ref, base)) continue
    return `WILL RENAME ${ref.replace(/^refs\/(heads|remotes)\//, '')} → park/stale-${nnn}: an earlier run left it and it is not built on ${base}; a fresh ${branch} is cut at the plan's start`
  }
  return null
}

/** A stop that was the plan's own code: never resumed this way (it stays parked, as today). */
export const OWN_CODE_STOP_RE = /same reason twice|fix rounds used|replan needed|needs the Human/i
/** A stop that was not the plan's code: a death, a time limit, the environment, a rate limit, an answered question. */
export const OUTSIDE_STOP_RE = /process died|timed out|builder stopped|environment|rate[- ]limit|answered/i

/**
 * Does a relaunch continue this plan from its saved commits? `prev` is the plan's record in the run's status.json (the
 * stopped attempt), `hasPark` a park/<run>-<NNN> branch on origin, `hasBuilt` a feat/<NNN> based on the run branch that
 * holds commits the run branch does not. 'built': the next step is the gate on those commits; 'park': a plan branch is
 * cut from the park branch; null: start from round 0 as before.
 */
export function resumeKind({ prev, hasPark, hasBuilt, answered = false }) {
  if (!prev || prev.state === 'merged' || prev.state === 'skipped') return null
  // An answered ask: the plan continues from the work its ask saved, whatever stop raised the question.
  if (answered) return hasPark ? 'park' : null
  const reason = `${prev.reason ?? ''} ${prev.park?.reason ?? ''}`
  if (OWN_CODE_STOP_RE.test(reason)) return null
  const stopped = prev.state === 'parked' && OUTSIDE_STOP_RE.test(reason)
  if (hasBuilt && (stopped || ['gate', 'checking', 'merging'].includes(prev.state))) return 'built'
  if (stopped && hasPark) return 'park'
  return null
}

/**
 * The budget a plan carries into a new launch of the same run, from its status.json entry `prev`: its fix-round count
 * and its last failure fingerprint, so a stop and a relaunch never hand the plan a fresh budget, and the same failure
 * after the relaunch counts as the same reason twice. An answered ask (the Human's say) or a merged/skipped plan starts
 * clean. Returns { round, lastWhy }.
 */
export function carriedBudget(prev, { answered = false } = {}) {
  if (!prev || answered || prev.state === 'merged' || prev.state === 'skipped') return { round: 0, lastWhy: null }
  return { round: Number(prev.round) || 0, lastWhy: prev.lastFailure?.fp ?? null }
}

/**
 * The gate's same-tree cache for `folder` (RC9): { tree, commands } — the commands a gate of this run passed on the
 * folder's HEAD tree, read from the run's tree-passes file — or null when the folder has uncommitted work (its content
 * is not that tree) or nothing passed on it.
 */
export function gateCacheFor(folder, passesFile) {
  const st = spawnSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: folder, encoding: 'utf8' })
  if (st.status !== 0) return null
  const dirty = String(st.stdout ?? '').split(/\r?\n/).filter((l) => l.trim() && !/^\?\? (\.claude\/|\.worktree-)/.test(l))
  if (dirty.length) return null
  const tree = treeOf(folder)
  const commands = tree ? readTreePasses(passesFile)[tree]?.commands ?? [] : []
  return tree && commands.length ? { tree, commands } : null
}

/** The plan's entry in this run's status.json, or null. */
function prevPlanOf(root, run, nnn) {
  try {
    return JSON.parse(readFileSync(join(root, '.claude', 'orchestrator-runs', run, 'status.json'), 'utf8')).plans?.[nnn] ?? null
  } catch { return null }
}

/** The resume of a plan this run already knew (a relaunch under the same run name): { kind, prev, parkBranch } or null. */
function resumeOf({ root, run, runBranch, nnn, branch, answered = false }) {
  let prev = null
  try {
    prev = JSON.parse(readFileSync(join(root, '.claude', 'orchestrator-runs', run, 'status.json'), 'utf8')).plans?.[nnn] ?? null
  } catch { /* no status: a new run */ }
  if (!prev) return null
  git(root, 'fetch', '--quiet', 'origin')
  const parkBranch = `park/${run}-${nnn}`
  const has = (ref) => git(root, 'rev-parse', '--verify', '--quiet', ref).status === 0
  const base = `origin/${runBranch}`
  const feat = [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`].find(has)
  // This run's own plan branch (its status.json holds the plan): cut from this run branch, which may have moved on since
  // (merges, the report), so it need not contain the run branch's tip — it holds commits the run branch does not.
  const hasBuilt = Boolean(feat && has(base) && git(root, 'merge-base', base, feat).status === 0 && Number(git(root, 'rev-list', '--count', `${base}..${feat}`).out) > 0)
  const kind = resumeKind({ prev, hasPark: has(`refs/remotes/origin/${parkBranch}`), hasBuilt, answered })
  return kind ? { kind, prev, parkBranch } : null
}

/**
 * The builder call — the one code path the dry run prints and the real run makes (INV-1): the tier's model, why the
 * builder runs on that tier, and the options claudeArgs()/runAgent() build the argv from. Only the system-prompt file
 * (a temp file per call) differs between the two.
 */
export function builderCall({ agent, tier, reason, settings = null, models = MODELS }) {
  const t = tier === 'judgment' ? 'judgment' : 'build'
  const model = models[t]
  return { tier: t, model, reason, opts: { agent, model, allow: true, settings } }
}

// ---- the run ----------------------------------------------------------------------------------------------------
class RunStop extends Error {}

async function main() {
  const parsed = parseArgs(process.argv.slice(2))
  if (parsed.problem) {
    say(`RUN_PLANS: refused — ${parsed.problem}`)
    say('usage: node scripts/run-plans.mjs --run <name> --plans <NNN,NNN> [--concurrency 1|2|3] | --dry-run [--run <name>] --plans <NNN,NNN>')
    say(`RUN_PLANS_JSON ${JSON.stringify({ ok: false, refused: parsed.problem })}`)
    return 1
  }
  const o = parsed.opts
  const RUN = o.run
  const RUN_BRANCH = `${RUN_PREFIX}${RUN}`
  if (!o.dryRun) {
    // Under scripts/run-supervisor.mjs the run's stdout already goes to the console log (appended): one writer.
    CONSOLE_LOG = process.env.RUN_SUPERVISOR_LOG === '1' ? null : consoleLogPath(ROOT, RUN)
    // The console log's folder; under the supervisor CONSOLE_LOG is null and the supervisor writes that file.
    mkdirSync(dirname(consoleLogPath(ROOT, RUN)), { recursive: true })
    say(`RUN_PLANS: launch ${nowIso()} · ${process.argv.slice(2).join(' ')}`)
  }
  const agentsDir = join(ROOT, '.claude', 'agents')
  const builderAgent = readAgent(join(agentsDir, 'orch-builder.md'))
  const testerAgent = readAgent(join(agentsDir, 'run-tester.md'))

  const order = runOrder({ root: ROOT, plans: o.plans, runBranch: RUN_BRANCH })
  if (!order.ok) {
    say(`RUN_PLANS: refused — plan order: ${order.error}`)
    say(`RUN_PLANS_JSON ${JSON.stringify({ ok: false, refused: order.error })}`)
    return 1
  }
  if (order.warning) say(order.warning)
  // A scope overlap that lies wholly inside an append-only file never holds or skips a plan: it leaves the order.
  Object.assign(order, withoutAppendOnly(order, APPEND_ONLY))
  const all = order.waves.flat()
  RUN_SIZE = all.length
  say(`RUN_PLANS: ${o.dryRun ? 'dry run of' : 'run'} ${RUN} → ${RUN_BRANCH} · ${all.length} plan(s) in ${order.waves.length} wave(s) · concurrency ${o.concurrency ?? `auto (up to ${CONCURRENCY})`} · tester ${TESTER_MODEL}, once on the finished run`)
  order.waves.forEach((w, i) => say(`WAVE ${i + 1}: ${w.join(', ')}`))
  if (order.skipped.length) say(`DONE already (left out): ${order.skipped.join(', ')}`)
  // docs/brain/human-decisions.md is read once, never written; no file = every `default per D<n>` goes back to the Human.
  const decisionsFile = join(ROOT, 'docs', 'brain', 'human-decisions.md')
  const statuses = existsSync(decisionsFile) ? decisionStatuses(readFileSync(decisionsFile, 'utf8')) : null
  // The builder runs only with the project's guard hooks (claude-run allowedTools() throws without them).
  const guardFile = builderSettings(join(ROOT, '.claude', 'orchestrator-runs', RUN), { write: false })
  const unguarded = guardFile ? null : 'no PreToolUse hooks in .claude/settings.json — a builder never runs without guard hooks'
  const lint = {}
  for (const nnn of all) {
    const l = lintPlan(nnn, order.plans[nnn]?.path, RUN_BRANCH, { statuses, opts: o, runPlans: all })
    lint[nnn] = l
    say(`PLAN ${nnn} ${l.ready ? 'ready' : 'NOT READY'} — ${l.title} (${l.branch})`)
    for (const line of l.lines) say(`  ${line}`)
    for (const p of l.problems) say(`  PROBLEM ${p}`)
    if (o.dryRun) {
      say('  gate commands:')
      for (const c of l.checks) say(`    ${c}`)
      const show = (argv, cwd) => `claude ${argv.join(' ')}  (cwd ${cwd})`
      const call = builderCall({ agent: builderAgent, ...l.start, settings: guardFile })
      say(`  tier: ${call.tier} (${call.reason})`)
      if (guardFile) {
        const argv = claudeArgs({ ...call.opts, systemPromptFile: '<temp>/system.md', stream: true })
        l.builder = { tier: call.tier, model: call.model, reason: call.reason, argv }
        say(`  builder: ${show(argv, `<repo>-orch-${RUN}-${nnn}`)}`)
      } else say(`  builder: refused — ${unguarded}`)
      say(`  merge: git merge --no-ff origin/${l.branch} into ${RUN_BRANCH}, merge-verify, ${mergeChecksOf(l.checks).join(', ') || 'no check'}, git push origin ${RUN_BRANCH}`)
    }
  }
  // A relaunch with every plan already merged still owes the final gate and the test when the earlier attempt never
  // finished them (phase not finished, the final gate failed, or the tester could not run): it runs only those.
  let prevRun = null
  try {
    prevRun = JSON.parse(readFileSync(join(ROOT, '.claude', 'orchestrator-runs', RUN, 'status.json'), 'utf8'))
  } catch { /* a new run */ }
  const finalOnly = !all.length && order.skipped.length > 0 && prevRun !== null && (prevRun.phase !== 'finished' || prevRun.finalGate?.ok === false || Boolean(prevRun.tester?.final?.error))
  const pre = node('orch-preflight.mjs', ['--run', RUN, '--plans', all.length ? all.join(',') : o.plans.join(','), ...(o.db === 'remote' ? ['--db', 'remote'] : []), ...(o.dryRun ? ['--no-start'] : [])])
  const preJson = orchJson(pre.out) ?? { ok: pre.status === 0, problems: [lastLine(pre.out)] }
  for (const line of pre.out.split(/\r?\n/).filter((l) => /^(OK|FAIL|SKIP|WARN|PARK)\b/.test(l.trim()))) say(`PREFLIGHT ${line.trim()}`)
  const notReady = all.filter((n) => !lint[n].ready)
  // Mockups still waiting are one question, asked before the run starts. Once it has started (a relaunch, a plan added on
  // the way) nothing waits for a design: what no approved mockup covers is a card at the end.
  const lookWaits = all.filter((n) => lint[n].mockups.waits)
  const askLook = lookWaits.length > 0 && !o.noMockups && prevRun === null
  if (askLook) {
    say(`MOCKUPS WAITING: ${lookWaits.map((n) => `${n} (${lint[n].mockups.state})`).join(', ')}`)
    say(`  show them: node scripts/mockups.mjs show --plan ${lookWaits.map((n) => lint[n].path).join(',')}`)
    say('  the Human replies: designs ok | run without mockups (then start with --no-mockups: they are cards at the end)')
  } else if (lookWaits.length) say(`MOCKUPS: ${lookWaits.join(', ')} build without an approved mockup — each change people see is a card at the end`)
  const refusal = !all.length && !finalOnly ? null : finalOnly ? (preJson.ok !== true ? `preflight: ${(preJson.problems ?? []).join('; ')}` : null) : unguarded ? unguarded : notReady.length ? `plan(s) not ready: ${notReady.join(', ')}` : preJson.ok !== true ? `preflight: ${(preJson.problems ?? []).join('; ')}` : askLook ? `mockups wait for the Human: ${lookWaits.join(', ')}` : null
  if (o.dryRun) {
    // A plan that would park (not ready, or a preflight park): what that park would skip, and what still runs.
    const early = preJson.parkPlans && typeof preJson.parkPlans === 'object' ? preJson.parkPlans : {}
    const wouldPark = all.filter((n) => !lint[n].ready || (typeof early[n] === 'string' && early[n]))
    if (wouldPark.length) {
      const rest = all.filter((n) => !wouldPark.includes(n))
      const blocked = blockedBy(wouldPark, rest, order.edges ?? [], { shared: SHARED_BLOCKS })
      for (const n of rest) say(blocked.has(n) ? `WOULD SKIP: ${n} — ${blocked.get(n)}` : `WOULD RUN: ${n}`)
    }
    say(`WOULD START: ${refusal ? `no — ${refusal}` : all.length ? 'yes' : finalOnly ? 'yes — the final gate and the test only (every plan is merged; the last attempt did not finish them)' : 'no — nothing to build'}`)
    say(`RUN_PLANS_JSON ${JSON.stringify({ ok: true, dryRun: true, run: RUN, waves: order.waves, skipped: order.skipped, plans: Object.fromEntries(all.map((n) => [n, { ready: lint[n].ready, problems: lint[n].problems, checks: lint[n].checks, builder: lint[n].builder }])), preflight: { ok: preJson.ok === true, problems: preJson.problems ?? [] }, wouldStart: !refusal && (all.length > 0 || finalOnly), finalOnly, modelCalls: 0 })}`)
    return 0
  }
  if (refusal) {
    say(`RUN_PLANS: refused before the start — ${refusal}`)
    say(`RUN_PLANS_JSON ${JSON.stringify({ ok: false, refused: refusal, plans: Object.fromEntries(notReady.map((n) => [n, lint[n].problems])), preflight: preJson })}`)
    return 1
  }
  if (finalOnly) say(`RUN_PLANS: every plan is merged, but the last attempt did not finish (phase ${prevRun.phase}${prevRun.finalGate ? `, final gate ${prevRun.finalGate.ok ? 'ok' : 'failed'}` : ', no final gate'}${prevRun.tester?.final?.error ? ', not tested' : ''}) — running the final gate and the test only`)
  else if (!all.length) {
    say('RUN_PLANS: nothing to build — every plan is already done')
    say(`RUN_PLANS_JSON ${JSON.stringify({ ok: true, run: RUN, merged: [], parked: [], skipped: order.skipped })}`)
    return 0
  }

  // ---- start ----
  const init = state('init', { run: RUN })
  if (!init.ok) {
    say(`RUN_PLANS: refused — init: ${init.error}`)
    say(`RUN_PLANS_JSON ${JSON.stringify({ ok: false, refused: `init: ${init.error}` })}`)
    return 1
  }
  const mergeFolder = init.mergeFolder
  // The Human's `approve` of the readiness question (--approve-asks): its paths go into each plan's scope block on the
  // run branch (one commit per plan, like an answered scope ask) before any builder starts.
  // The advisor's answers (readinessByAdvisor) are recorded for "Decided without you" once the run's state exists, and
  // only when lines were added (a relaunch finds them listed already).
  const readinessDecided = []
  for (const nnn of all) {
    const paths = lint[nnn].askedPaths ?? []
    if (!paths.length) continue
    // B6: a plan saved on main after the run branch was cut is copied to the run branch first, so the lines can go in.
    const cp = copyPlanToRun({ mergeFolder, runBranch: RUN_BRANCH, planPath: lint[nnn].path, nnn, root: ROOT })
    if (!cp.ok) say(`RUN_PLANS: plan ${nnn} — plan file not copied from ${MAIN}: ${cp.error}`)
    else if (cp.copied) say(`RUN_PLANS: plan ${nnn} — ${lint[nnn].path} copied from ${MAIN} to ${RUN_BRANCH} before the readiness lines`)
    const s = extendScope({ mergeFolder, runBranch: RUN_BRANCH, planPath: lint[nnn].path, paths, id: `${nnn}-readiness`, run: RUN, nnn, root: ROOT })
    say(s.ok ? `RUN_PLANS: plan ${nnn} — scope extended by the readiness question: ${s.added.join(', ') || 'already listed'}` : `RUN_PLANS: plan ${nnn} — the readiness scope lines could not be written: ${s.error}`)
    if (s.ok && lint[nnn].readinessByAdvisor) readinessDecided.push({ nnn, added: s.added, paths })
    // The advisor's answer could not be written: the builder will raise the same files as a scope ask mid-run.
    if (!s.ok && lint[nnn].readinessByAdvisor) say(`RUN_PLANS: plan ${nnn} — the advisor's answer to the question up front could not be written; the plan asks for those files mid-run instead`)
  }
  const runDir = join(ROOT, '.claude', 'orchestrator-runs', RUN)
  const guardSettings = builderSettings(runDir)
  const csv = join(runDir, 'calls.csv')
  mkdirSync(runDir, { recursive: true })
  if (!existsSync(csv)) writeFileSync(csv, 'plan,stage,model,seconds,input_tokens,output_tokens,exit\n')
  const cell = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v))
  const csvRow = (plan, stage, model, seconds, input, output, exit) => appendFileSync(csv, `${[plan, stage, model, seconds, input, output, exit ?? ''].map(cell).join(',')}\n`)
  // The live view (lib/run-live.mjs): live-<NNN>.json for fleet's panel, and the builder's stream as builder-<NNN>.events.jsonl.
  const live = createLive(runDir)
  const builderStream = (nnn) => ({
    onEvent: (ev) => {
      try { appendFileSync(join(runDir, `builder-${nnn}.events.jsonl`), `${JSON.stringify(ev)}\n`) } catch { /* best-effort */ }
      live.builderEvent(nnn, ev)
    },
  })
  const LESSONS = state('context').kitLessons?.builder ?? []
  const pendingCalls = {}
  // The plans that have ended in this launch: the early test asks which others are still to come.
  const ended = new Set()
  const setPlan = (nnn, fields = {}) => {
    if (fields.state) ended[['merged', 'parked', 'skipped'].includes(fields.state) ? 'add' : 'delete'](nnn)
    const calls = pendingCalls[nnn] ?? []
    pendingCalls[nnn] = []
    const r = state('set', { run: RUN, plan: nnn, ...fields, ...(calls.length ? { 'calls-b64': b64(JSON.stringify(calls)) } : {}) })
    if (!r.ok) say(`RUN_PLANS: set ${nnn} failed — ${r.error}`)
    if (fields.state) live.step(nnn, fields.state)
    return r
  }
  const note = (text, nnn) => state('note', { run: RUN, plan: nnn, text: String(text).slice(0, 400) })
  // A limit a plan reached (orchestrator.limits): one run note and one `limit` row in the run's evidence, so the learning
  // loop can tune the numbers.
  const recordLimit = (nnn, row) => {
    note(`limit ${row.kind}: ${row.text ?? `${row.count} of ${row.limit}`}`.slice(0, 380), nnn)
    state('limit', { run: RUN, plan: nnn, kind: row.kind, count: row.count, limit: row.limit, ...(row.form ? { form: String(row.form).slice(0, 200) } : {}) })
  }
  // The limit rows the builder's shell hook wrote to its plan's state file since the last look: recorded once each.
  const drainLimits = (nnn, stateFile) => {
    const st = readBuilderState(stateFile)
    const fresh = st.limits.filter((x) => !x.recorded)
    for (const x of fresh) {
      x.text = x.kind === 'sameFailure' ? `the same command failed ${x.count} times in a row (limit ${x.limit}): ${String(x.form ?? '').slice(0, 120)}` : `${x.count} commands were cut at the shell time limit (limit ${x.limit})`
      recordLimit(nnn, x)
      x.recorded = true
    }
    if (fresh.length) writeBuilderState(stateFile, st)
    return fresh
  }
  // ensure-env: the packages a folder needs before code runs there (lib/orch-folders.mjs ensureEnv). `clean` (after an
  // environment failure) reinstalls the failing tree from scratch, at most once per folder and tree.
  const cleaned = new Set()
  const ensureIn = (folder, { nnn = null, clean = false, out = '' } = {}) => {
    let only = null
    let reinstall = clean
    const tree = clean ? failingTree(out, depFolders(folder, SERVER_ROOT)) : null
    // Not a package failure (network, port, database): no tree is deleted, only the plain ensure runs before the retry.
    if (clean && tree === null) reinstall = false
    else if (clean) {
      const key = `${folder}|${tree}`
      reinstall = !cleaned.has(key)
      cleaned.add(key)
      only = [tree]
    }
    const r = ensureEnv({ folder, serverRoot: SERVER_ROOT, pm: PM, clean: reinstall, only })
    for (const line of r.lines.filter((x) => !/nothing installed/.test(x))) say(`RUN_PLANS: ${nnn ? `plan ${nnn}: ` : ''}${line}`)
    if (r.installed.length) note(`the folder ${folder.replace(/\\/g, '/').split('/').pop()} was ${reinstall ? 'reinstalled' : 'installed'} (${r.installed.map((f) => (f === '.' ? 'root' : f)).join(', ')})`, nnn ?? undefined)
    return r
  }
  const decisions = []
  // What the plan gates left to the final gate: test files that only name a changed file or timed out in a gate, and the
  // whole suites a focused gate replaced (orchestrator.gateTests).
  const finalTests = new Set()
  const finalCommands = new Set()
  // What the run decided without the Human: written to status.json at once, so a crash keeps it; the report's
  // "## Decided without you". advisorUse: per plan, the paths the advisor granted and its technical answers.
  const advisorUse = new Map()
  const decided = (row) => {
    const r = state('self-decided', { run: RUN, b64: b64(JSON.stringify([row])) })
    if (!r.ok) say(`RUN_PLANS: could not record a decision for the report: ${r.error ?? ''}`)
    note(`decided without the Human: ${row.kind}: ${row.what}`.slice(0, 380), row.plan)
  }
  for (const r of readinessDecided) {
    // The paths granted up front count against the advisor's ADVISOR_MAX_PATHS for this plan, as a scope answer would.
    advisorUse.set(r.nnn, { granted: r.paths.length, technical: 0 })
    if (!r.added.length) continue
    decided({ plan: r.nnn, kind: 'advisor · readiness', what: `the question up front (tests and manifest the plan needs) answered: approved: ${r.added.join(', ')}`, why: `scope: ${r.added.length} named file(s), none sensitive — the same rule as a scope ask`, undo: `before merge it: on the run branch, drop those lines from the plan's scope block and git checkout origin/main -- ${r.added.join(' ')}` })
  }
  // ---- the visual check and the new-design pictures (lib/visual-check.mjs, lib/new-design-notice.mjs) ----
  // Every step is best-effort: a failure here is a note, never a park (only a rate-limit stop, RunStop, goes on up).
  const visualSaid = new Set()
  const designJobs = []
  const visualAgent = existsSync(join(ROOT, '.claude', 'agents', 'styleqa-reviewer.md')) ? readAgent(join(ROOT, '.claude', 'agents', 'styleqa-reviewer.md')) : null
  const visualLoad = (wt) => async () => {
    const settings = loadStyleSettings()
    const { map } = readPageMap(join(wt, PAGE_MAP))
    return { map, settings, routes: map ? await loadRoutes(wt, settings, { codeRoot: ROOT }) : [], breakpoints: breakpointsOf(wt, settings), registry: readRegistryFile(wt), isUi: uiFileMatcher(DESIGN_SETTINGS.componentFiles) }
  }
  const visualRun = async ({ nnn, ctx, l, wt, finalFix }) => {
    // Off (the Human, 2026-12-20): a plan's gate has no served app, and a look per plan costs 2-3 GB and minutes on a
    // full PC. The style check runs once per run after the final gate, in the cards slot (/orchestrate step 5).
    if (!PER_PLAN_VISUAL || finalFix || !visualAgent) return { failure: null }
    const out = join(runDir, `visual-${nnn}`)
    try {
      const files = git(wt, 'diff', '--name-only', `origin/${RUN_BRANCH}...HEAD`).out.split('\n').filter(Boolean)
      mkdirSync(out, { recursive: true })
      const call = (prompt) => modelCall(nnn, VISUAL_STAGE, () => runAgent({ agent: visualAgent, cwd: out, prompt, timeoutMs: VISUAL_TIMEOUT_MIN * 60_000, bin: o.claude, allow: true, trustCwdSettings: false }), { model: visualAgent.model })
      const r = await visualStep({
        nnn, ctx, lite: Boolean(l.lite), files, planText: readFileSync(join(ROOT, l.path), 'utf8'), load: visualLoad(wt), maxFixRounds: MAX_FIX_ROUNDS, out,
        driver: realVisualDriver({ root: wt, codeRoot: ROOT, out, nnn, call }), record: (stage, seconds, input, output) => csvRow(nnn, stage, '-', seconds, input, output, 0),
        say: (t) => { if (!visualSaid.has(t)) { visualSaid.add(t); say(`RUN_PLANS: plan ${nnn}: ${t}`); note(t, nnn) } }, note: (t) => note(t, nnn),
      })
      if (r.v?.ran && !r.failure) {
        const lo = await visualLoad(wt)()
        const layouts = showMissingLayouts({ nnn, run: RUN, missing: r.v.missingLayout, propose: proposeFor({ root: wt, registry: lo.registry, bps: lo.breakpoints }), notify: notifyHuman, decided })
        for (const t of layouts.lines) note(t, nnn)
        ctx.planRoute = r.v.pageRoutes?.[0] ?? ''
      }
      return r
    } catch (e) {
      if (e instanceof RunStop) throw e
      note(`visual check could not run: ${String(e?.message ?? e).slice(0, 200)}`, nnn)
      return { failure: null }
    }
  }
  /** What the plan's diff adds as a design piece; computed once, shown after the plan merges (never waited for). */
  const designItemsOf = (ctx, wt) => {
    if (ctx.newDesign) return ctx.newDesign
    try {
      const d = DESIGN_SETTINGS
      ctx.newDesign = newDesignItems({ items: addedItems({ root: wt, base: `origin/${RUN_BRANCH}`, tokenPrefixes: d.tokenPrefixes, enginePrefix: d.enginePrefix }), registry: readRegistryFile(wt), registryPath: REGISTRY_PATH, enginePrefix: d.enginePrefix, globalStylesheet: d.globalStylesheet, tokenPrefixes: d.tokenPrefixes })
    } catch { ctx.newDesign = [] }
    return ctx.newDesign
  }
  const showDesigns = (nnn, ctx, wt) => {
    const items = designItemsOf(ctx, wt)
    if (!items.length) return
    designJobs.push(showNewDesigns({ nnn, run: RUN, runDir, items, catalogRoute: UI_CATALOG, planRoute: ctx.planRoute ?? '', shoot: realShoot({ root: wt, codeRoot: ROOT }), notify: notifyHuman, decided })
      .then((r) => { for (const t of r.lines) note(t, nnn) }).catch(() => {}))
  }

  /**
   * The staged .claude files of a plan's folder put in place (lib/staged-claude.mjs), committed on the plan branch, and
   * recorded. Returns {} (done), { ask: { reason, q } } (a target outside the scope: a scope ask), or { failure }.
   */
  const applyStagedIn = (wt, nnn) => {
    const onBase = git(ROOT, 'show', `origin/${RUN_BRANCH}:${lint[nnn].path}`)
    const planText = onBase.status === 0 ? onBase.out : readFileSync(join(ROOT, lint[nnn].path), 'utf8')
    const picomatch = createRequire(import.meta.url)('picomatch')
    const globs = extractScopeGlobs(String(planText).replace(/\r\n/g, '\n')) ?? []
    const inScope = (t) => globs.some((g) => picomatch(g, { dot: true })(t))
    const r = applyStaged(wt, { inScope })
    for (const x of r.refused) note(`staged file not applied: ${x.target} — ${x.why}`, nnn)
    if (r.written.length) {
      // In the kit repo a staged core/ source is followed by the sync that renders its installed copy.
      const kitSource = r.written.some((t) => /^(core|packs|layers|templates)\//.test(t))
      if (kitSource && existsSync(join(wt, 'tools', 'sync.mjs'))) spawnSync(process.execPath, ['tools/sync.mjs', '--target', '.', '--apply'], { cwd: wt, encoding: 'utf8', windowsHide: true })
      // The stage folder is gone from disk: drop it from the index only when the builder committed it.
      git(wt, 'rm', '-r', '-q', '--cached', '--ignore-unmatch', '--', '.kit/staged-claude')
      const add = git(wt, 'add', '-A', '--', ...r.written, ...(kitSource ? ['.claude', '.kit/install.json'] : []))
      if (add.status !== 0) return { failure: { why: `staged .claude files could not be added: ${lastLine(add.err)}` } }
      const c = git(wt, 'commit', '-q', '-m', `chore(run): put staged .claude files in place (plan ${nnn}; the builder could not write them)`)
      if (c.status !== 0 && !/nothing to commit/i.test(`${c.out} ${c.err}`)) return { failure: { why: `staged .claude files could not be committed: ${lastLine(c.err)}` } }
      for (const t of r.written) decided({ plan: nnn, kind: 'written a different way', what: `${t} — Claude Code refused the builder this .claude/ file, so the run's script wrote the builder's staged copy (this run only)`, why: 'a headless builder may not edit .claude/ paths; no allow rule lifts it', undo: `permanent fix still open — make builders able to write .claude/ for every project; to drop this change: git checkout origin/main -- ${t} on the run branch before merge it` })
    }
    if (r.outOfScope.length) {
      const list = r.outOfScope.join(', ')
      return { ask: { reason: `replan needed: staged .claude file(s) outside the scope: ${list}`, q: { kind: 'scope', stated: true, humanOnly: true, question: `May plan ${nnn} write ${list}? The builder staged ${r.outOfScope.length === 1 ? 'it' : 'them'} because Claude Code refuses it .claude/ files.`, options: [`approved: ${list}`] } } }
    }
    return {}
  }
  const priorTop = Math.max(0, ...(init.priorDecisions ?? []).map((d) => Number(String(d.id).slice(1)) || 0))
  // The heartbeat: a builder may work for many minutes; `watch` must still read RUNNING.
  const beat = setInterval(() => state('touch', { run: RUN }), Math.max(15_000, Math.min(60_000, (STALE_MIN * 60_000) / 3)))
  let stopReason = null
  let mergeChain = Promise.resolve()
  const serial = (fn) => {
    const p = mergeChain.then(fn, fn)
    mergeChain = p.then(() => undefined, () => undefined)
    return p
  }

  /** The plan's ask when status.json still says it is asking (a relaunch of the same run), else null. */
  const pendingAsk = (nnn) => {
    let prev = null
    try {
      prev = JSON.parse(readFileSync(join(runDir, 'status.json'), 'utf8')).plans?.[nnn] ?? null
    } catch { /* no status */ }
    if (prev?.state !== 'asking') return null
    const id = asksOf(runDir, nnn).sort((a, b) => Number(a.split('-')[1]) - Number(b.split('-')[1])).at(-1)
    try {
      return id ? JSON.parse(readFileSync(join(runDir, 'asks', `${id}.json`), 'utf8')) : null
    } catch {
      return null
    }
  }

  /** One model call with the rate-limit pause: { r } or throws RunStop on a second limit. `nnn` 'final' = the whole run's. */
  const modelCall = async (nnn, stage, fn, { model: planned = null, tier = null } = {}) => {
    for (let attempt = 1; ; attempt++) {
      if (stopReason) throw new RunStop(stopReason)
      // status.json says which model this call runs on while it runs: plans.<NNN>.models.<stage>.
      const own = nnn !== 'final'
      if (planned && own) setPlan(nnn, { role: stage, model: planned, ...(tier ? { 'model-tier': tier } : {}) })
      const r = await fn()
      // The model passed after --model on this call, never one the answer names.
      const model = passedModel(r.argv, r.model ?? '')
      if (own) pendingCalls[nnn] = [...(pendingCalls[nnn] ?? []), { stage, model, seconds: r.seconds, input: r.tokens?.input ?? 0, output: r.tokens?.output ?? 0, exit: r.exit, ...(r.error ? { error: r.error } : {}) }]
      csvRow(nnn, stage, model, r.seconds, r.tokens?.input ?? 0, r.tokens?.output ?? 0, r.exit)
      if (!r.rateLimited) return r
      if (attempt >= 2) {
        stopReason = stopReason ?? `rate-limit: ${String(r.error ?? '').slice(0, 200)}`
        throw new RunStop(stopReason)
      }
      if (own) setPlan(nnn, { state: 'env-paused', reason: `rate limit — waiting ${RATE_LIMIT_WAIT_MIN} min, then one retry: ${String(r.error ?? '').slice(0, 200)}` })
      say(`RUN_PLANS: plan ${nnn} ${stage}: rate limit — waiting ${RATE_LIMIT_WAIT_MIN} min, then one retry`)
      await sleep(RATE_LIMIT_WAIT_MIN * 60_000)
    }
  }

  // ---- the tester (lib/run-test.mjs; docs/agent/orchestrator.md "The tester") ----
  // status.json `tester`: { early: { <NNN>: record }, final: record }; kept over a relaunch, so nothing is tried twice.
  const tester = { early: {}, ...(prevRun?.tester ?? {}) }
  const saveTester = () => {
    mkdirSync(join(runDir, 'tester'), { recursive: true })
    writeFileSync(join(runDir, 'tester', 'record.json'), `${JSON.stringify(tester, null, 2)}\n`)
    const r = state('tester', { run: RUN })
    if (!r.ok) say(`RUN_PLANS: could not record the tester's result: ${r.error ?? ''}`)
  }
  const planTextOf = (nnn, path) => {
    const onRun = git(ROOT, 'show', `origin/${RUN_BRANCH}:${path}`)
    return onRun.status === 0 ? onRun.out : readFileSync(join(ROOT, path), 'utf8')
  }
  /** The folder ready to use the app in: at `head`, with its packages and the QA login of the main folder's .env. */
  const readyFolder = (folder, head, nnn) => {
    ensureIn(folder, { nnn })
    const login = DEV_COMMAND && copyQaLogin(ROOT, folder)
    const clean = (f) => {
      cleanFolder(f)
      git(f, 'checkout', '--quiet', '--force', '--detach', head)
    }
    const app = !DEV_COMMAND ? [] : [`start it with \`npm run ${DEV_COMMAND}\` on a free port and stop it when you are done`, ...(login.ok ? [`sign in with ${login.keys.join(' and ')} from the .env of your folder`] : [])]
    return { clean, app }
  }
  /** One test: the call (once more when it gave no usable answer), then each fault repeated without the model. */
  const testWork = async (name, { base, head, plans, early = false }) => {
    const nnn = early ? name : null
    const files = git(ROOT, 'diff', '--name-only', '--no-renames', base, head).out.split('\n').map((f) => f.trim()).filter(Boolean)
    const items = plans.flatMap((p) => handChecks(p.nnn, humanItems(p.text)))
    const rec = { at: nowIso(), tree: treeOf(ROOT, head), plans: plans.map((p) => p.nnn), checked: [], found: [], minor: [], dropped: [], settled: [] }
    say(`RUN_PLANS: ${early ? `plan ${name}` : `run ${RUN}`}: the tester tries the work (${TESTER_MODEL})`)
    try {
      await inTestFolder({ run: RUN, name, head, fn: async (folder) => {
        const { clean, app } = readyFolder(folder, head, nnn)
        const prompt = testPrompt({ run: RUN, base, head: head.slice(0, 12), plans, files, app, items, early })
        for (let n = 1; ; n++) {
          const r = await modelCall(name, 'tester', () => runAgent({ agent: testerAgent, model: TESTER_MODEL, cwd: folder, prompt, timeoutMs: TESTER_TIMEOUT_MIN * 60_000, bin: o.claude, allow: true, runs: true, settings: guardSettings, trustCwdSettings: false }), { model: TESTER_MODEL })
          rec.tokens = { calls: (rec.tokens?.calls ?? 0) + 1, input: (rec.tokens?.input ?? 0) + (r.tokens?.input ?? 0), output: (rec.tokens?.output ?? 0) + (r.tokens?.output ?? 0) }
          const t = r.ok ? readTest(r.text) : { ok: false, errors: [String(r.error ?? 'the call failed')] }
          if (t.ok) {
            const { proved, small, dropped } = await proveFaults({ folder, problems: t.problems, keepDir: join(runDir, 'tester', name), clean })
            Object.assign(rec, { checked: t.checked, found: proved, minor: small, dropped, settled: settled(items, t.checked) })
            return
          }
          rec.error = t.errors.join('; ').slice(0, 300)
          rec.refused = r.refused === true
          // A refused call and one that used up its time are not paid for twice.
          if (n >= 2 || r.refused || r.timedOut) return
          clean(folder)
        }
      } })
      if (rec.checked.length) delete rec.error
    } catch (e) {
      if (e instanceof RunStop) throw e
      rec.error = String(e?.message ?? e).slice(0, 300)
    }
    const line = rec.error ? `the tester could not try the work: ${rec.error}` : `the tester tried ${rec.checked.length} thing(s): ${rec.found.length} fault(s) proved${rec.dropped.length ? `, ${rec.dropped.length} dropped (not shown again)` : ''}`
    say(`RUN_PLANS: ${early ? `plan ${name}: ` : ''}${line}`)
    note(line, nnn ?? undefined)
    return rec
  }
  /** The kept scripts of a test on commit `head`, no model call: each fault is fixed only when its script prints OK. */
  const repeatTest = async (name, rec, head) => {
    if (!rec.found.length) return
    await inTestFolder({ run: RUN, name, head, fn: async (folder) => {
      const { clean } = readyFolder(folder, head, name === 'final' ? null : name)
      for (const f of [...rec.found, ...rec.minor.filter((x) => x.script)]) {
        const r = await repeatOn({ folder, script: f.script, clean })
        f.fixed = r.state === 'ok'
        if (!f.fixed) f.shown = r.line
      }
    } })
    note(`the tester's ${rec.found.length} fault script(s) run again: ${rec.found.filter((f) => f.fixed).length} fixed`, name === 'final' ? undefined : name)
  }
  const openFaults = (rec) => rec.found.filter((f) => !f.fixed)
  /** The faults as a builder's findings, with its own copy of the scripts (the kept ones judge the fix). `small`: the open small ones that go along. */
  const toFix = (name, faults, small = []) => findingsFor([...faults, ...small.filter((f) => f.script && !f.fixed)], join(runDir, 'faults-to-fix', name))
  /**
   * A plan tried alone before its merge, when others build on it or it touches a dangerous part: its failure, or null. A
   * branch that brings its own local settings is `refused`; a sensitive plan nobody could try is `untried` (an ask).
   */
  const testEarly = async ({ nnn, files, head }) => {
    let rec = tester.early[nnn]
    const sensitive = files.some((x) => isSensitive(x))
    if (rec?.error && !rec.refused && !sensitive) return null // the test of the finished run covers it
    if (rec && !rec.error) await repeatTest(nnn, rec, head)
    else {
      const why = rec?.why ?? earlyTestWhy({ nnn, files, open: all.filter((n) => n !== nnn && !ended.has(n)), edges: order.edges ?? [], isSensitive })
      if (!why) return null
      note(`tested before its merge: ${why}`, nnn)
      const base = git(ROOT, 'merge-base', `origin/${RUN_BRANCH}`, head).out
      rec = await testWork(nnn, { base, head, early: true, plans: [{ nnn, text: planTextOf(nnn, lint[nnn].path) }] })
      tester.early[nnn] = Object.assign(rec, { why })
    }
    rec.tree = treeOf(ROOT, head)
    saveTester()
    if (rec.error) return rec.refused ? { refused: rec.error } : sensitive ? { untried: rec.error } : null
    const left = openFaults(rec)
    if (!left.length) return null
    const why = `tester: ${left.map((f) => f.rule).join('; ')}`.slice(0, 300)
    return { why, fingerprint: `tester: ${left.map((f) => f.id).sort().join(',')}`, findings: toFix(nnn, left, rec.minor), check: 'tester', tail: left.map((f) => f.shown).join('\n') }
  }

  const runPlan = async (nnn, { answer = null, finalFix = null } = {}) => {
    const l = lint[nnn]
    // A relaunch finds the plan still waiting on its ask: it waits again, nothing is built.
    if (!answer && !finalFix) {
      const waiting = pendingAsk(nnn)
      if (waiting) return { nnn, state: 'asking', ask: waiting, reason: String(waiting.context?.reason ?? '') }
    }
    // A plan saved on main after the run branch was cut: copied onto the run branch before its folder is made.
    if (!finalFix && !o.noAdvisor) {
      const cp = await serial(() => copyPlanToRun({ mergeFolder, runBranch: RUN_BRANCH, planPath: l.path, nnn, root: ROOT }))
      if (!cp.ok) note(`plan file not copied from ${MAIN}: ${cp.error}`, nnn)
      else if (cp.copied) decided({ plan: nnn, kind: 'plan file copied', what: `${l.path} was on ${MAIN} but not on ${RUN_BRANCH}: the run copied it there (one commit) instead of asking`, why: 'the plan was saved after the run branch was cut', undo: 'nothing to undo: the same file as on main' })
    }
    // A relaunch continues a plan that stopped for a reason that was not its own code (or an answered ask): from the
    // saved work. Not a final-gate fix round: that one starts from the merged plan's branch.
    const resume = finalFix ? null : resumeOf({ root: ROOT, run: RUN, runBranch: RUN_BRANCH, nnn, branch: l.branch, answered: Boolean(answer) })
    const info = state('plan-info', { run: RUN, plan: nnn, 'with-worktree': 'yes', 'from-branch': resume?.kind === 'park' ? resume.parkBranch : undefined })
    if (!info.ok) return { nnn, state: 'parked', reason: `plan-info: ${info.error}` }
    // A plan built again from nothing is tested again.
    if (!resume && !answer && !finalFix) delete tester.early[nnn]
    const ctx = { nnn, info, wt: info.wt, tier: l.start.tier, tierReason: l.start.reason, round: 0, escalated: false, findings: [], lastWhy: null, mode: 'first', builderCalls: 0, builderSeconds: 0 }
    // A relaunch carries the plan's round count and last failure (RC5): the budget is per plan, not per launch.
    if (!finalFix) {
      const carried = carriedBudget(prevPlanOf(ROOT, RUN, nnn), { answered: Boolean(answer) })
      if (carried.round || carried.lastWhy) {
        ctx.round = carried.round
        ctx.lastWhy = carried.lastWhy
        note(`relaunch: fix rounds used so far ${carried.round} of ${MAX_FIX_ROUNDS}${carried.lastWhy ? `; last failure: ${carried.lastWhy.slice(0, 160)}` : ''} — carried from the earlier launch`, nnn)
      }
    }
    if (finalFix) {
      // A merged plan's fix round (the final gate or the tester): its own tier, the next round of its maxFixRounds, the findings.
      ctx.round = finalFix.round
      ctx.tier = finalFix.tier
      ctx.tierReason = `fix round after ${finalFix.from}, on the tier the plan merged on`
      ctx.escalated = finalFix.tier === 'judgment'
      ctx.findings = finalFix.findings
      ctx.lastWhy = null
      ctx.mode = 'fix'
    }
    if (resume) {
      // The round counter and the tier continue where the stopped attempt left them.
      ctx.round = Number(resume.prev.round) || 0
      if (resume.prev.tier === 'judgment') {
        ctx.tier = 'judgment'
        ctx.tierReason = 'resumed on the tier the stopped attempt ran on'
        ctx.escalated = ctx.round > 0
      }
      ctx.mode = resume.kind === 'park' ? 'resume' : 'first'
      ctx.skipBuild = resume.kind === 'built'
    }
    if (answer) {
      ctx.answer = { id: answer.ask.id, kind: answer.ask.kind, question: answer.ask.question, answer: answer.answer, by: answer.by }
      // `continue` on a limit ask: one more builder call and up to 60 more builder minutes, and the hook's counts start again.
      if (answer.ask.context?.limit && /^continue/i.test(answer.answer)) {
        ctx.builderCalls = Math.max(0, LIMITS.builderCalls - 2)
        ctx.builderSeconds = Math.max(0, (LIMITS.builderMinutes - 60) * 60)
        try { rmSync(join(runDir, `builder-state-${nnn}.json`), { force: true }) } catch { /* the counts then carry on */ }
      }
      // "review again": the saved commits go back through the gate and the tester, no builder.
      if (resume?.kind === 'park' && /^review again:/i.test(answer.answer)) ctx.skipBuild = true
      // "retry:" on a technical ask is what its option says: a fresh builder on the judgment tier, with the hand-off.
      if (answer.ask.kind === 'technical' && /^retry:/i.test(answer.answer) && ctx.tier !== 'judgment') {
        ctx.tier = 'judgment'
        ctx.tierReason = `the answer to ${answer.ask.id}: retry on the judgment tier`
      }
    }
    // The plan file the builder starts from (the run branch's commit that last changed it): a later change is recorded.
    let planStart = null
    const park = (reason, { teardown = true, quiet = false } = {}) => {
      setPlan(nnn, { state: 'parked', round: ctx.round, tier: ctx.tier, reason: String(reason).slice(0, 380) })
      // The park runs the folder's own scripts (the save, the teardown): they need their packages.
      if (teardown && ctx.wt?.ok && ctx.wt.path) ensureIn(ctx.wt.path, { nnn })
      if (teardown && ctx.wt?.ok) {
        const s = state('park', { run: RUN, plan: nnn, 'reason-b64': b64(String(reason).slice(0, 2000)) })
        const saved = (s.steps ?? []).find((x) => x?.step === 'save')
        if (saved) note(`parked: ${String(saved.what ?? '').slice(0, 200)}`, nnn)
        else if (!s.ok) note(`park teardown not done: ${String(s.error ?? '').slice(0, 300)}`, nnn)
      }
      if (!quiet) say(`RUN_PLANS: plan ${nnn} parked — ${reason}`)
      return { nnn, state: 'parked', reason, round: ctx.round }
    }
    /**
     * A question only this plan waits on: the park's teardown (the work saved on park/<run>-<NNN>, the folder freed),
     * then one ask file and the state `asking`; the run goes on with the rest. `q` is builderAsk()'s shape or the
     * run's own { kind, question, options? }.
     */
    const ask = (reason, q, extra = {}) => {
      // A design never parks a plan: its questions, which the run answers itself, do not count here. A builder that only
      // repeats one is stuck, and that is a technical stop.
      const kinds = asksOf(runDir, nnn).map((id) => askKindOf(runDir, id))
      if (kinds.filter((k) => k !== 'design').length >= ASK_MAX || kinds.length >= 2 * ASK_MAX) return park(`${reason} (asked ${ASK_MAX} times in this run)`)
      const files = info?.branch ? git(ROOT, 'diff', '--name-only', `origin/${RUN_BRANCH}...${info.branch}`).out.split('\n').filter(Boolean).slice(0, 30) : []
      park(reason, { quiet: true })
      const stated = q.stated !== false
      const askPaths = q.kind === 'scope' ? scopePaths(`${q.question} ${reason}`) : []
      q = guardDebtAsk(q, askPaths)
      const o = askOptions({ kind: q.kind, options: q.options ?? [], recommendation: q.recommendation ?? null, paths: askPaths })
      // tier/escalated: the advisor never retries a plan whose judgment-tier builder already failed (INV-1).
      const context = { reason: String(reason).slice(0, 600), at: nowIso(), goal: goalLine(readFileSync(join(ROOT, l.path), 'utf8')), files, tier: ctx.tier, escalated: Boolean(ctx.escalated), ...extra }
      const a = writeAsk(runDir, { nnn, kind: q.kind, humanOnly: q.humanOnly ?? humanOnlyAsk(q.kind, stated), question: q.question, ...o, context })
      setPlan(nnn, { state: 'asking', round: ctx.round, tier: ctx.tier, reason: `asking ${a.id}: ${reason}`.slice(0, 380) })
      note(`ask ${a.id} (${a.kind}, ${a.humanOnly ? 'only the Human answers' : 'the Human or the advisor answers'}): ${a.question}`, nnn)
      say(`RUN_PLANS: plan ${nnn} asks ${a.id} — it waits; the run goes on with the plans it does not block`)
      for (const line of askCard(a, RUN)) say(line)
      // The advisor's turn now (its answer file; the plan still resumes at the end of its wave): only a question that
      // really waits for the Human reaches the desktop and the phone, the moment it is asked.
      if (!adviseNow(nnn, a) && !existsSync(join(runDir, 'asks', `${a.id}.answer.json`))) notifyHuman(askNotice(RUN, a))
      return { nnn, state: 'asking', ask: a, reason, round: ctx.round }
    }
    // A plan that hit one of its limits (orchestrator.limits): parked with its work kept, and one question for the Human —
    // continue (one more round) or park. Only the Human answers; the run goes on with the other plans meanwhile.
    const limitAsk = (over, { minutes = 0 } = {}) => {
      const last = over.last ? ` Last output: ${String(over.last).replace(/\s+/g, ' ').slice(0, 500)}` : ''
      return ask(`limit ${over.kind}: ${over.text}`, {
        kind: 'technical', humanOnly: true,
        question: `Plan ${nnn} stopped at a limit: ${over.text}.${last} Builder minutes spent: ${minutes}. continue gives it one more round; park keeps it parked.`,
        options: ['continue: one more builder round (up to 60 more builder minutes) with the same builder tier', PARK_OPTION],
      }, { limit: { kind: over.kind, count: over.count, limit: over.limit, minutes } })
    }
    if (!ctx.wt?.ok) {
      if (ctx.wt?.envFailure) {
        const env = node('orch-preflight.mjs', ['--env-only', '--run', RUN])
        if (env.status === 0) ctx.wt = state('worktree', { run: RUN, plan: nnn })
      }
      if (!ctx.wt?.ok) return park(`worktree: ${ctx.wt?.error ?? 'no folder'}`, { teardown: false })
    }
    const wt = ctx.wt.path
    planStart = git(ROOT, 'log', '-1', '--format=%H', `origin/${RUN_BRANCH}`, '--', l.path).out || null
    if (resume) {
      const rel = `.claude/sessions/orch-${RUN}/handoff-${nnn}.md`
      if (existsSync(join(ROOT, rel))) ctx.handoff = rel
      else {
        const h = state('handoff', { run: RUN, plan: nnn, step: `resumed after: ${String(resume.prev.reason ?? '').slice(0, 150)}`, tried: `${resume.prev.tier ?? 'build'} builder, round ${ctx.round}`, replan: 'no' })
        if (h.ok) ctx.handoff = h.path
      }
      note(resume.kind === 'park' ? `resumed from ${resume.parkBranch}: round ${ctx.round}, tier ${ctx.tier}, after: ${String(resume.prev.reason ?? '').slice(0, 160)}` : `resumed from the built ${info.branch}: the gate runs on its existing commits (round ${ctx.round}, tier ${ctx.tier})`, nnn)
    }
    if (ctx.tier === 'judgment') note(`starts on the judgment tier: ${ctx.tierReason}`, nnn)
    for (;;) {
      if (stopReason) return park(`stopped: ${stopReason}`, { teardown: false })
      // ---- builder ----
      const stage = ctx.mode === 'first' || ctx.mode === 'resume' ? 'builder' : ctx.mode === 'handoff' ? 'judgment builder' : 'builder fix'
      let b = { ok: true, text: '' }
      let result = null
      ensureIn(wt, { nnn })
      if (ctx.skipBuild) {
        // The run died after the build: the branch has its commits, so the next step is the gate on them, no new builder.
        ctx.skipBuild = false
        say(`RUN_PLANS: plan ${nnn} resumes at the gate on the existing commits of ${info.branch} (round ${ctx.round})`)
      } else {
        // The plan's builder limits (orchestrator.limits): the 5th builder call, or 120 builder minutes, parks the plan and asks.
        const over = finalFix ? null : limitCheck({ calls: ctx.builderCalls, seconds: ctx.builderSeconds, limits: LIMITS })
        if (over) {
          recordLimit(nnn, over)
          return limitAsk(over, { minutes: Math.round(ctx.builderSeconds / 60) })
        }
        setPlan(nnn, { state: ctx.round ? 'fixing' : 'building', round: ctx.round, tier: ctx.tier })
        const call = builderCall({ agent: builderAgent, tier: ctx.tier, reason: ctx.tierReason, settings: guardSettings })
        const hook = builderHookEnv({ runDir, nnn, l, planText: readFileSync(join(ROOT, l.path), 'utf8'), runBranch: RUN_BRANCH })
        const ui = { planText: readFileSync(join(ROOT, l.path), 'utf8'), files: git(wt, 'diff', '--name-only', `origin/${RUN_BRANCH}...HEAD`).out.split('\n').filter(Boolean) }
        const registry = readRegistryFile(ROOT)
        const layout = layoutLinesFor(registry, familiesOnPlan({ planText: ui.planText, registry, files: [] }))
        const design = designTask({ root: ROOT, planText: ui.planText, files: ui.files, scope: l.scope ?? [] })
        const prompt = builderPrompt({ RUN, RUN_BRANCH, ctx, l, LESSONS, gateRows: gateRows(), ui, layout, design })
        say(`RUN_PLANS: plan ${nnn} ${stage} (${call.model}, tier ${call.tier}: ${call.reason}, round ${ctx.round})`)
        // No wall clock for a builder: only the idle limit (BUILDER_IDLE_MIN) on its folder's file changes; a check it runs keeps it busy.
        b = await modelCall(nnn, stage, () => runAgent({ ...call.opts, cwd: wt, prompt, timeoutMs: 0, idleMs: BUILDER_IDLE_MS, watchDir: wt, pollMs: BUILDER_POLL_MS, bin: o.claude, env: hook.env, stream: builderStream(nnn) }), { model: call.model, tier: call.tier })
        live.flush(nnn)
        ctx.builderCalls += 1
        ctx.builderSeconds += Number(b.seconds) || 0
        try {
          result = b.ok ? parseResult(b.text) : null
        } catch { /* an unreadable receipt: the gate decides */ }
        // A limit the shell hook enforced in this call (the same failure again, shell time-outs): one run note and one
        // `limit` row each; a builder that stopped on one without finishing parks the plan and asks the Human.
        const hit = drainLimits(nnn, hook.stateFile)
        if (hit.length && !(b.ok && result?.status === 'built')) return limitAsk(hit[0], { minutes: Math.round(ctx.builderSeconds / 60) })
        for (const d of (Array.isArray(result?.decisions) ? result.decisions : []).filter((x) => typeof x === 'string' && /^(behaviour|seen|removes):/i.test(x.trim()))) decisions.push({ plan: nnn, text: d.trim().slice(0, 380) })
        if (Array.isArray(result?.notDone) && result.notDone.length) note(`builder left undone (round ${ctx.round}): ${result.notDone.slice(0, 5).join('; ').slice(0, 300)}`, nnn)
      }
      let failure = null
      // An idle stop parks with the work kept: the park saves it to park/<run>-<NNN> (never a reset to the base, never a
      // second builder on the same problem).
      if (!b.ok && b.timedOut) return park(`builder stopped: ${b.error} — the work is kept on park/${RUN}-${nnn}`)
      // A question in the builder's result is an ask: a scope problem only a plan edit fixes (no
      // judgment-tier builder: it cannot widen the scope either), a db-write, a plan that cannot hold, any ESCALATE that
      // names its kind, and a judgment-tier ESCALATE. A build-tier ESCALATE with no kind still gets the judgment builder.
      const q = b.ok ? builderAsk(result) : null
      const proposal = result?.planChange?.why ? { proposal: String(result.planChange.why).slice(0, 600) } : {}
      // A lite plan that needs more than it holds (a file outside its scope, a database write, a plan change, any
      // question) never grows: it parks for the full lane.
      if (l.lite && b.ok && (q || result?.planChange?.needed === true)) return park(`${PROMOTE} — ${String(result?.blocker ?? result?.planChange?.why ?? 'the builder asked a question').slice(0, 300)}`)
      if (q && isScopeEscalation(result)) return ask(`replan needed: ${String(result.blocker ?? result.planChange?.why ?? '').slice(0, 300) || 'a file outside the scope'}`, q, proposal)
      if (!b.ok) failure = { why: `builder: ${b.error}`, escalate: true }
      else if (result && ctx.tier === 'judgment' && result.planChange?.needed === true) return ask(`replan needed: ${String(result.planChange.why ?? '').slice(0, 240) || '(no reason given)'}`, q ?? { kind: 'unstated', stated: false, question: String(result.planChange.why ?? 'the plan cannot hold as written') }, proposal)
      else if (q && q.kind === 'db-write') return ask(`ask: ${result.blocker}`, q, proposal)
      else if (q && (q.stated || (result.status === 'ESCALATE' && ctx.tier === 'judgment'))) return ask(`ESCALATE ${q.kind}: ${String(result.blocker ?? '').slice(0, 300)}`, q, proposal)
      else if (result && result.status && result.status !== 'built') failure = { why: `builder ${result.status}: ${String(result.blocker ?? '').slice(0, 300)}`, escalate: true }
      // A .claude/ file the builder could not write (Claude Code's sensitive-file refusal) and staged instead: the run's
      // own script puts it in place for this run only, and the report says it was done another way.
      if (!failure && stagedFiles(wt).length) {
        const st = applyStagedIn(wt, nnn)
        if (st.ask) return ask(st.ask.reason, st.ask.q)
        if (st.failure) failure = st.failure
      }
      if (!failure) failure = landBranch(wt, info.branch, RUN_BRANCH)
      // A new [ui] spec nobody ran goes back to the same builder once, before the gate. Not counted in maxFixRounds, so
      // it never moves a plan to a stronger builder; a second time the gate and the Human check it.
      if (!failure && result && UI_SPEC && !ctx.uiRunAsked) {
        const unrun = uiSpecNotRun({ nnn, added: git(wt, 'diff', '--name-only', '--diff-filter=A', `origin/${RUN_BRANCH}...HEAD`).out.split('\n').filter(Boolean), checksRun: result.checksRun })
        if (unrun) {
          ctx.uiRunAsked = true
          ctx.findings = unrun.findings
          ctx.mode = 'fix'
          setPlan(nnn, { round: ctx.round, 'round-cause': `round ${ctx.round + 1}: ${unrun.why.slice(0, 280)}` })
          note(`${unrun.why.slice(0, 240)}: back to the builder once (not counted in maxFixRounds)`, nnn)
          continue
        }
      }
      let checkedHead = null
      let receipt = null
      // ---- gate ----
      if (!failure) {
        setPlan(nnn, { state: 'gate', round: ctx.round, tier: ctx.tier, sha: git(wt, 'rev-parse', 'HEAD').out })
        const onResult = (row) => csvRow(nnn, `gate: ${row.command}`, '-', row.seconds, 0, 0, row.exit)
        // The scope check runs here, from this folder's code, on the plan text as the run branch holds it.
        const base = `origin/${RUN_BRANCH}`
        const onBase = git(ROOT, 'show', `${base}:${l.path}`)
        const planText = onBase.status === 0 ? onBase.out : readFileSync(join(ROOT, l.path), 'utf8')
        const builtins = { [scopeMarker(base, l.path)]: () => scopeCheck({ folder: wt, base, planText, planPath: l.path, hotspots: HOTSPOTS, upstream: UPSTREAM }) }
        // A lite plan's related tests: the changed source files against the run branch (slow: it runs after build and lint).
        if (l.lite) builtins[relatedMarker(TEST_RELATED)] = Object.assign(() => relatedTests({ folder: wt, base, pm: PM, script: TEST_RELATED, timeoutMs: GATE_TIMEOUT_MIN * 60_000 }), { slow: true })
        // A promised [auto] Done-when item the builder reports as not done never reaches the merge. A [ui] item it
        // reports as not done is a spec written but not run (its folder has no app and no QA login): a note and an
        // unchecked card for the Human, never a failure, a fix round or a tier change.
        const { fail: left, uiNotRun, leftToGate } = result ? undoneSplit(planText, result.notDone, suiteSettings()) : { fail: [], uiNotRun: [], leftToGate: [] }
        for (const x of leftToGate) note(`${x.item.slice(0, 160)}: a whole suite the builder does not run — the gate's result decides`, nnn)
        for (const x of uiNotRun) {
          note(`${x.item.slice(0, 160)}: written, not run — checked by the run's [ui] step / the Human`, nnn)
          const card = x.item.replace(/^\[ui\]\s*/, '').replace(/^[\s-]+/, '').slice(0, 160)
          if (card) setPlan(nnn, { card, 'card-status': 'unchecked', via: 'none' })
        }
        if (left.length) {
          const first = left[0]
          const servers = serversNamed(first.reason)
          let started = ''
          if (servers) {
            // The reason names a backend, database or dev server: the main folder's servers are started the way the
            // preflight starts them (scripts/slot-serve.mjs --main), then the fix round runs.
            const s = node('slot-serve.mjs', ['--main', '--servers', servers, '--db', o.db])
            started = s.status === 0 ? `; the main folder's ${servers === 'be' ? 'backend' : 'dev server'} was started` : `; starting the main folder's ${servers === 'be' ? 'backend' : 'dev server'} failed (${lastLine(s.out)})`
            note(`${first.item.slice(0, 120)}: ${started.slice(2)}`, nnn)
          }
          const why = `Done-when item left undone: ${first.item}`
          failure = { why, fingerprint: undoneFingerprint(left), check: 'done-when', tail: `${first.reason}${started}`,
            findings: left.map((x, i) => ({ id: `undone-${i + 1}`, file: x.item.slice(0, 80), line: 1, rule: 'Done-when item left undone', reasoning: `You reported it not done: ${x.reason}.${started} Do it, run its check, and report it done.`, severity: 'blocker' })) }
        } else {
        ensureIn(wt, { nnn })
        // A check that ends with an environment failure repairs the environment (a clean reinstall of the failing tree)
        // before its one retry, instead of running the same command again.
        const beforeRetry = (command, r) => {
          ensureIn(wt, { nnn, clean: true, out: r?.out })
        }
        const onStart = (s) => live.gate(nnn, s)
        const sel = selectedChecks(l, wt, RUN, RUN_BRANCH)
        for (const line of sel.lines) { say(`  ${line}`); note(line, nnn) }
        // The seconds-long checks first; one that fails sends the plan back before the slow ones (once per round).
        // An environment failure stops the gate at once (stopOnEnv); a command that already passed on this exact tree
        // (a clean folder whose HEAD tree a gate of this run passed it on) is not run again (RC9).
        const gateOrder = { cheapFirst: true, stopOnCheap: !ctx.bounced, stopOnEnv: true }
        const cached = gateCacheFor(wt, join(runDir, TREE_PASSES_FILE))
        let g = await runGate({ folder: wt, commands: sel.checks, timeoutMin: GATE_TIMEOUT_MIN, onResult, onStart, builtins, beforeRetry, cached, ...gateOrder })
        const hits = g.results.filter((x) => x.cached).map((x) => x.command)
        if (hits.length) { const line = `GATE: passed before on this tree (${cached.tree.slice(0, 7)}) — not run again: ${hits.join(', ')}`; say(`  ${line}`); note(line, nnn) }
        if (g.status === 'env') {
          setPlan(nnn, { state: 'env-paused', round: ctx.round, reason: `gate env-fail: ${g.failed.join(', ')}` })
          // A command that failed the same way before and after the environment repair, on this same tree, fails a third
          // time too: the plan parks at once, with no builder session and no second gate.
          const { rerun, same } = envRerunPlan(g)
          if (same.length) {
            const line = `GATE: environment — ${same.map((x) => `${x.command} failed the same way twice on an unchanged tree ("${x.envLine}")`).join('; ')}; not run a third time, no builder`
            say(`  ${line}`)
            note(line, nnn)
            return park(`environment, the same failure twice: ${same.map((x) => `${x.command} — ${x.envLine}`).join('; ')}`.slice(0, 380))
          }
          const env = node('orch-preflight.mjs', ['--env-only', '--run', RUN, '--probe-dir', wt, ...g.failed.flatMap((c) => ['--probe', c])])
          if (env.status !== 0) return park(`environment: ${(orchJson(env.out)?.problems ?? [lastLine(env.out)]).join('; ')}`)
          // Only the commands that ended env-fail run again; the ones that passed keep their result (same tree).
          note(`environment failure (gate env-fail: ${g.failed.join(', ')}); the environment check passed, only ${rerun.join(', ')} run${rerun.length === 1 ? 's' : ''} once more, without a fix round`, nnn)
          ensureIn(wt, { nnn })
          const again = await runGate({ folder: wt, commands: rerun, timeoutMin: GATE_TIMEOUT_MIN, onResult, onStart, builtins, beforeRetry })
          g = mergeGateRows(g, again, { folder: wt })
          if (g.status === 'env') return park(`environment, again after one retry: gate env-fail: ${g.failed.join(', ')}`)
        }
        // A check that failed on a known environment pattern and passed on its one rerun is a machine stall, not a failure.
        for (const s of g.stalls ?? []) {
          const line = `GATE: machine stall — ${s.command} failed on "${s.reason}" and passed on the rerun; no fix round, no failure`
          say(`  ${line}`)
          note(line, nnn)
        }
        // A gate step the slow tests timed out in is not run again and costs no fix round: its tests run in the final gate.
        const slowStep = deferTimedOut(g, sel.deferrable ?? [], { folder: wt })
        if (slowStep.deferred.length) {
          g = slowStep.g
          for (const c of slowStep.deferred) {
            const line = `GATE: ${c} timed out after ${GATE_TIMEOUT_MIN} min — not run again, no fix round; its tests run in the final gate`
            say(`  ${line}`)
            note(line, nnn)
            if (c === sel.releaseCommand) for (const f of sel.releaseFiles ?? []) finalTests.add(f)
          }
        }
        for (const f of sel.finalTests ?? []) finalTests.add(f)
        for (const c of sel.finalWhole ?? []) finalCommands.add(c)
        // A unit-test gate that failed (timing under load) runs once more, alone, under the heavy lock; only a second
        // failure counts. Both exit codes go in one GATE: line. A gate that timed out is never run again.
        const testCmd = testCommandOf()
        const firstTest = g.status === 'fail' && testCmd ? g.results.find((x) => x.command === testCmd && x.status === 'fail' && !x.timedOut) : null
        if (firstTest) {
          const again = await runGate({ folder: wt, commands: [testCmd], timeoutMin: GATE_TIMEOUT_MIN, receipt: false, exclusive: true, onResult, onStart, beforeRetry, lockLabel: `unit-test retry of plan ${nnn}` })
          const second = again.results[0]
          const line = `GATE: ${testCmd} failed (exit ${firstTest.exit}); run once more alone under the heavy lock: exit ${second?.exit ?? 'none'} (${second?.status ?? again.status})`
          say(`  ${line}`)
          note(line, nnn)
          if (second?.status === 'pass') {
            g.results = g.results.map((x) => (x === firstTest ? second : x))
            g.flaky = [...g.flaky, testCmd]
            g.failed = g.failed.filter((c) => c !== testCmd)
            g.status = g.results.some((x) => x.status === 'fail') ? 'fail' : g.results.some((x) => x.status === 'env-fail') ? 'env' : 'pass'
            g.exit = g.status === 'pass' ? 0 : g.status === 'env' ? 2 : 1
            try { writeFileSync(join(wt, RECEIPT_REL), `${JSON.stringify({ at: nowIso(), ...g }, null, 2)}\n`) } catch { /* the in-memory receipt still holds it */ }
            if (g.status === 'env') return park(`environment, after the unit-test retry: gate env-fail: ${g.failed.join(', ')}`)
          } else if (second?.status === 'fail' && second.failures) {
            // Failed twice: the same command on the run branch tip, without the plan, in the merge folder (between merges).
            // When the tip fails the same tests, they are not this plan's: no fix round could fix them, so none is spent.
            const tip = await serial(async () => {
              if (git(mergeFolder, 'fetch', '--quiet', 'origin').status !== 0) return null
              if (git(mergeFolder, 'merge', '--quiet', '--ff-only', `origin/${RUN_BRANCH}`).status !== 0) return null
              ensureIn(mergeFolder, { nnn })
              const t = await runGate({ folder: mergeFolder, commands: [testCmd], timeoutMin: GATE_TIMEOUT_MIN, receipt: false, exclusive: true, lockLabel: `run-branch tip test for plan ${nnn}`, onResult: (row) => csvRow(nnn, `run-branch tip: ${row.command}`, '-', row.seconds, 0, 0, row.exit) })
              return { row: t.results[0], sha: git(mergeFolder, 'rev-parse', 'HEAD').out.trim() }
            })
            const same = tip?.row?.status === 'fail' && sameBaseFailures(second.failures, tip.row.failures)
            const verdict = !tip?.row ? 'could not run — the failure counts as this plan\'s'
              : same ? 'fails the same way — not this plan\'s change; no fix round'
                : tip.row.status === 'pass' ? 'passes — the failure is this plan\'s' : 'fails on other tests — the failure is this plan\'s'
            const tipLine = `GATE: ${testCmd} on the run branch tip (${tip?.sha ? tip.sha.slice(0, 7) : 'not run'}): ${verdict}`
            say(`  ${tipLine}`)
            note(tipLine, nnn)
            if (same) {
              g.results = g.results.map((x) => (x === firstTest ? { ...second, status: 'deferred', baseBroken: true, tail: `${second.tail ?? ''}\nthe run branch tip fails the same tests: not this plan's`.trim() } : x))
              g.failed = g.failed.filter((c) => c !== testCmd)
              g.status = g.results.some((x) => x.status === 'fail') ? 'fail' : g.results.some((x) => x.status === 'env-fail') ? 'env' : 'pass'
              g.exit = g.status === 'pass' ? 0 : g.status === 'env' ? 2 : 1
              try { writeFileSync(join(wt, RECEIPT_REL), `${JSON.stringify({ at: nowIso(), ...g }, null, 2)}\n`) } catch { /* the in-memory receipt still holds it */ }
              const names = [...failureKeys(second.failures)]
              decided({ plan: nnn, kind: 'test already failing on the run branch', what: `${testCmd}: ${names.slice(0, 3).join('; ').slice(0, 240)}${names.length > 3 ? ` (+${names.length - 3})` : ''}`, why: `the run branch tip (${tip.sha.slice(0, 7)}) fails the same tests without this plan; a fix round could not fix them`, undo: 'fix those tests on main; the final gate runs the whole suite again' })
              if (g.status === 'env') return park(`environment, after the run-branch tip test: gate env-fail: ${g.failed.join(', ')}`)
            }
          }
        }
        const passedNow = g.results.filter((x) => x.status === 'pass').map((x) => x.command)
        writeCache(cacheFileOf(ROOT, RUN), { keys: sel.keys, passed: passedNow, plan: nnn })
        recordTreePasses(join(runDir, TREE_PASSES_FILE), { tree: treeOf(wt, g.head), plan: nnn, passed: passedNow })
        for (const c of g.flaky) state('flake', { run: RUN, plan: nnn, command: c, round: ctx.round, via: 'rerun', where: 'gate', sha: g.head ?? undefined })
        receipt = g
        if (g.status === 'fail') {
          const bad = g.results.filter((x) => x.status !== 'pass' && x.status !== 'not-run' && x.status !== 'deferred')
          const why = `gate: ${bad.map((x) => x.command).join(', ') || 'no check ran'}`
          const left = g.notRun ?? []
          for (const c of left) { const line = `GATE: not run — ${bad[0]?.command} failed first; runs after the fix: ${c}`; say(`  ${line}`); note(line, nnn) }
          failure = { why, fingerprint: `${why} :: ${lastLine(bad[0]?.tail)}`, check: bad[0]?.command, tail: bad[0]?.tail, bounce: left.length > 0,
            findings: bad.map((x, i) => ({ id: `gate-${i + 1}`, file: x.command, line: 1, rule: 'check fails', reasoning: String(x.tail ?? '').split('\n').slice(-20).join('\n'), severity: 'blocker' })) }
        } else {
          checkedHead = g.head
          // D18: the plan's [ui] specs against seeded data, only when the project configures both commands.
          const ui = uiSpecGate({
            folder: wt, nnn, planText, seedCommand: UI_SEED, specCommand: UI_SPEC,
            files: git(wt, 'diff', '--name-only', `${base}...HEAD`).out.split('\n').filter(Boolean),
            exec: (command, cwd) => {
              const r = spawnSync(command, { cwd, shell: true, encoding: 'utf8', timeout: GATE_TIMEOUT_MIN * 60_000, maxBuffer: 64 * 1024 * 1024 })
              return { status: r.status ?? 1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` }
            },
          })
          if (ui) {
            const line = `GATE: ${ui.ok ? `ui specs passed (${ui.files.join(', ')})` : `${ui.why} failed`}`
            say(`  ${line}`)
            note(line, nnn)
            if (!ui.ok) {
              failure = { why: ui.why, fingerprint: `${ui.why} :: ${lastLine(ui.tail)}`, check: ui.check, tail: ui.tail,
                findings: [{ id: 'ui-1', file: ui.check.slice(0, 120), line: 1, rule: 'a [ui] spec fails', reasoning: ui.tail, severity: 'blocker' }] }
            }
          }
        }
        }
      }
      // ---- the diff, and for some plans the tester ----
      if (!failure) {
        setPlan(nnn, { state: 'checking', round: ctx.round })
        const diff = state('diff', { run: RUN, plan: nnn })
        if (!diff.ok) failure = { why: `diff: ${diff.error}` }
        else if (diff.head !== checkedHead) failure = { why: `origin/${info.branch} is at ${String(diff.head).slice(0, 7)}, not the commit the gate ran on (${String(checkedHead).slice(0, 7)})` }
        else if (Array.isArray(diff.testsOutOfScope) && diff.testsOutOfScope.length) {
          const findings = diff.testsOutOfScope.map((f, i) => ({ id: `scope-${i + 1}`, severity: 'blocker', file: f, line: 1, rule: 'no scope line names a test location', reasoning: `${f} is a test file no line of the plan's Read-Write Scope names; revert it or ask the Human for approved: ${f}` }))
          failure = { why: `scope: ${diff.testsOutOfScope.join(', ')}`, fingerprint: `scope: ${diff.testsOutOfScope.join(',')}`, findings }
        } else if (!finalFix) {
          const t = await testEarly({ nnn, files: diff.files ?? [], head: checkedHead })
          if (t?.refused) return park(`the tester's call was ${t.refused}`)
          if (t?.untried) return ask(`the tester could not try it: ${t.untried}`, { kind: 'review', question: `Plan ${nnn} touches sign-in or permissions and the tester could not try it twice (${t.untried.slice(0, 200)}). Try again, or leave the plan parked?` }, { check: 'tester', tail: t.untried })
          failure = t
        }
      }
      // ---- visual check: once per page-changing plan, after the gate; one fix round at most, then notes ----
      if (!failure) {
        const vs = await visualRun({ nnn, ctx, l, wt, finalFix })
        if (vs.failure) failure = vs.failure
        else designItemsOf(ctx, wt)
      }
      // ---- merge ----
      if (!failure) {
        setPlan(nnn, { state: 'merging', round: ctx.round, 'checked-head': checkedHead })
        const m = await serial(() => mergePlan({ root: ROOT, run: RUN, nnn, branch: info.branch, runBranch: RUN_BRANCH, mergeFolder, checks: mergeChecksOf(l.checks), timeoutMin: GATE_TIMEOUT_MIN, plan: { path: l.path, startCommit: planStart }, appendOnly: APPEND_ONLY, ensure: (clean, command, r) => ensureIn(mergeFolder, { nnn, clean, out: r?.out }), onResult: (row) => csvRow(nnn, `merge check: ${row.command}`, '-', row.seconds, 0, 0, row.exit) }))
        if (m.merged) {
          // The records, written from git by the merge step: the plan-file conflicts it resolved, and a plan changed during the run.
          if (m.checkSkipped) note(`merge check: skipped — ${m.checkSkipped}`, nnn)
          for (const f of m.planFiles ?? []) note(`merge: ${f} conflicted — the run branch's copy was taken`, nnn)
          for (const f of m.unionFiles ?? []) note(`merge: ${f} conflicted — an append-only file: both sides' additions kept`, nnn)
          if (m.planChange) {
            const c = m.planChange.commits[0]
            state('plan-changed', { run: RUN, plan: nnn, commit: c.sha, author: c.author, subject: c.subject, 'diff-b64': b64(m.planChange.diff), ...(m.planChange.warnings.length ? { 'warning-b64': b64(m.planChange.warnings.join('\n')) } : {}) })
          }
          setPlan(nnn, { state: 'merged', round: ctx.round, tier: ctx.tier, sha: m.sha })
          say(`RUN_PLANS: plan ${nnn} merged into ${RUN_BRANCH} (${m.sha.slice(0, 7)})`)
          // An existing test the plan made weaker (fewer checks, or an added skip/only/todo): listed for the Human.
          for (const f of git(mergeFolder, 'diff', '--name-only', '--diff-filter=M', `${m.sha}^1`, m.sha).out.split('\n').map((x) => x.trim()).filter((x) => /(\.|_)(test|spec)\.[cm]?[jt]sx?$|__tests__\//.test(x))) {
            const before = git(mergeFolder, 'show', `${m.sha}^1:${f}`)
            const after = git(mergeFolder, 'show', `${m.sha}:${f}`)
            const w = before.status === 0 && after.status === 0 ? weakenedTest(before.out, after.out) : null
            if (w) decided({ plan: nnn, kind: 'test changed — fewer checks?', what: `${f}: ${w.before} → ${w.after} checks${w.added ? `, ${w.added} skip/only/todo added` : ''}`, why: 'an existing test the plan changed now checks less; it may be right (an old check removed on purpose) or a test bent to pass', undo: `read the diff: git diff ${m.sha.slice(0, 8)}^1 ${m.sha.slice(0, 8)} -- ${f}` })
          }
          showDesigns(nnn, ctx, mergeFolder)
          // -z: a name with letters outside ASCII comes as it is, not quoted.
          const changed = git(mergeFolder, 'diff', '--name-only', '--no-renames', '-z', `${m.sha}^1`, m.sha)
          if (changed.status === 0) for (const card of designCards({ nnn, files: changed.out.split('\0').filter(Boolean), mockups: l.mockups })) decided(card)
          else if (l.mockups.state !== 'off') decided({ plan: nnn, kind: 'design', what: `${NO_MOCKUP} the files plan ${nnn} changed could not be listed — look at its pages`, why: 'git diff failed', undo: '' })
          return { nnn, state: 'merged', sha: m.sha, round: ctx.round, tier: ctx.tier }
        }
        if (m.pin) return park(m.why)
        if (m.env) return park(`environment: ${m.why}`)
        failure = { why: m.why, findings: [{ id: 'merge-1', file: RUN_BRANCH, line: 1, rule: 'merge into the run branch', reasoning: `${m.why} — merge origin/${RUN_BRANCH} into your branch, resolve, rerun the checks`, severity: 'blocker' }] }
      }
      // ---- a cheap check failed before the slow ones: back to the builder once, not counted as a fix round ----
      if (failure.bounce && !ctx.bounced) {
        ctx.bounced = true
        // roundCauses keeps every reason the plan went back to a builder; `round` does not move (a bounce is not counted).
        setPlan(nnn, { round: ctx.round, 'round-cause': `round ${ctx.round + 1}: ${String(failure.why).slice(0, 280)}` })
        ctx.findings = failure.findings ?? []
        ctx.mode = 'fix'
        ctx.fixBase = receipt?.head ?? null
        note(`${failure.check} failed before the slow checks: back to the builder (a bounce, not counted in maxFixRounds); the next gate runs every check`, nnn)
        continue
      }
      // ---- a failure: a fix round, the judgment builder, or a park ----
      const why = String(failure.fingerprint ?? failure.why).trim().slice(0, 240)
      // The head the fix starts from: the fix round runs only the tests of the files it changes after it (RC7).
      ctx.fixBase = receipt?.head ?? null
      const failTree = treeOf(wt)
      setPlan(nnn, { round: ctx.round, 'round-cause': `round ${ctx.round + 1}: ${String(failure.why).slice(0, 280)}`, 'last-failure': why, ...(failTree ? { 'last-failure-tree': failTree } : {}) })
      // The run's own technical questions: the park is recommended, a retry is the other option.
      const evidence = { check: String(failure.check ?? failure.why).slice(0, 200), tail: String(failure.tail ?? failure.why).split(/\r?\n/).slice(-20).join('\n').slice(0, 2000), ...(result?.planChange?.why ? { proposal: String(result.planChange.why).slice(0, 600) } : {}) }
      // A lite plan: its one fix round on the same tier, then a park for the full lane — never the judgment builder (INV-1
      // holds: no fresh builder runs below models.judgment, because none runs).
      if (l.lite) {
        if (liteAfterFailure({ round: ctx.round }) === 'park') return park(`${PROMOTE} — still failing after ${LITE_FIX_ROUNDS} fix round: ${String(failure.why).slice(0, 300)}`)
        ctx.lastWhy = why
        ctx.round += 1
        ctx.bounced = false
        ctx.findings = failure.findings ?? []
        ctx.mode = 'fix'
        note(`lite lane: fix round ${ctx.round} of ${LITE_FIX_ROUNDS}: ${String(failure.why).slice(0, 200)}`, nnn)
        continue
      }
      if (why === ctx.lastWhy) return ask(`same reason twice: ${String(failure.why).slice(0, 300)}`, { kind: 'technical', question: `Plan ${nnn} failed twice for the same reason (${String(failure.why).slice(0, 200)}). Leave it parked, or retry it?` }, evidence)
      ctx.lastWhy = why
      if (ctx.escalated || ctx.round + 1 > MAX_FIX_ROUNDS) return ask(`${failure.why} (fix rounds used: ${ctx.round} of ${MAX_FIX_ROUNDS}) — needs the Human`, { kind: 'technical', question: `Plan ${nnn} used its fix rounds (${ctx.round} of ${MAX_FIX_ROUNDS}) and still fails: ${String(failure.why).slice(0, 200)}. Leave it parked, or retry it?` }, evidence)
      ctx.round += 1
      ctx.bounced = false
      ctx.findings = failure.findings ?? []
      if (failure.escalate || (ctx.round >= 2 && !failure.visual)) {
        const h = state('handoff', {
          run: RUN, plan: nnn, ...(failure.check === 'done-when' ? {} : { 'reset-base': true }), step: `round ${ctx.round}`, check: String(failure.check ?? failure.why).slice(0, 200),
          tail: failingLines(failure.tail ?? failure.why, { last: 5 }).join(' / ').slice(0, 390), tried: `${ctx.tier} builder, mode ${ctx.mode}`,
          failed: [`${failure.check ?? failure.why}`, ...ctx.findings.slice(0, 10).map((f) => `${f.id} ${f.file}:${f.line ?? '?'} ${f.rule ?? ''}`)].join(' | ').slice(0, 390),
          replan: result?.planChange?.needed === true ? 'yes' : 'no', 'replan-why': String(result?.planChange?.why ?? 'the builder gave no planChange').slice(0, 240),
        })
        if (!h.ok) return park(`hand-off file: ${h.error}`)
        ctx.handoff = h.path
        ctx.tier = 'judgment'
        ctx.tierReason = `escalated after round ${ctx.round}`
        ctx.escalated = true
        ctx.mode = 'handoff'
        ctx.keptWork = failure.check === 'done-when'
        note(`escalated to a fresh judgment-tier builder (round ${ctx.round}): ${failure.why}`, nnn)
      } else ctx.mode = 'fix'
    }
  }

  // ---- waves ----
  const outcomes = []
  const early = preJson.parkPlans && typeof preJson.parkPlans === 'object' ? preJson.parkPlans : {}
  let waves = order.waves.map((w) => [...w])
  const parkedRoots = []
  for (const nnn of all.filter((p) => typeof early[p] === 'string' && early[p])) {
    setPlan(nnn, { state: 'parked', reason: `preflight: ${early[nnn]}`.slice(0, 380) })
    outcomes.push({ nnn, state: 'parked', reason: `preflight: ${early[nnn]}` })
    parkedRoots.push(nnn)
  }
  const skip = (blocked) => {
    for (const [nnn, reason] of blocked) {
      setPlan(nnn, { state: 'skipped', reason })
      outcomes.push({ nnn, state: 'skipped', reason })
      say(`RUN_PLANS: plan ${nnn} skipped — ${reason}`)
    }
  }
  if (parkedRoots.length) {
    waves = waves.map((w) => w.filter((p) => !parkedRoots.includes(p)))
    const a = afterPark({ parked: parkedRoots, laterWaves: waves, edges: order.edges, onPark: ON_PARK })
    skip(a.blocked)
    waves = a.waves
  }
  // ---- asks: an asking plan blocks exactly what a park would, but holds those plans instead of skipping them ----
  const asking = new Map() // nnn → { ask, reason, deadline }
  const held = new Map() // nnn → Map(root → the skip reason should the root park)
  let wavesDone = false // set when the last wave has ended: a plan freed after that runs at once (runFreed)
  const rank = (n) => all.indexOf(n)
  const hold = (nnn, root, reason) => {
    if (!held.has(nnn)) held.set(nnn, new Map())
    held.get(nnn).set(root, reason)
    setPlan(nnn, { state: 'queued', reason: `waits on the answer to ask ${asking.get(root)?.ask.id ?? `of plan ${root}`}` })
  }
  /** A root ended: parked → the plans it held are skipped; merged → the ones it alone held are returned to run. */
  const release = (root, merged) => {
    const freed = []
    for (const [n, by] of [...held]) {
      if (!by.has(root)) continue
      // onPark "depends-on": a plan held only because it shares files with the root is freed by a park as by a merge.
      if (!merged && !(!SHARED_BLOCKS && /^shares files with/.test(String(by.get(root) ?? '')))) {
        held.delete(n)
        skip(new Map([[n, by.get(root)]]))
        continue
      }
      by.delete(root)
      if (!by.size) {
        held.delete(n)
        freed.push(n)
      }
    }
    return freed.sort((a, b) => rank(a) - rank(b))
  }
  /**
   * The advisor's answer to a plan's new ask, written as `<id>.answer.json` with `by: advisor` and recorded for the
   * report, or null (the Human answers it). Off with --no-advisor or a plan's `Advisor: off` line.
   */
  const adviseNow = (nnn, ask) => {
    // An answer already there (the Human's, given while the run was down, or the advisor's before a crash) stands.
    if (existsSync(join(runDir, 'asks', `${ask.id}.answer.json`))) return null
    const planText = (() => { try { return readFileSync(join(ROOT, lint[nnn].path), 'utf8') } catch { return '' } })()
    const use = advisorUse.get(nnn) ?? { granted: 0, technical: 0 }
    // The paths come only from the ask's own `approved: …` option, else the question's backticked paths — never prose.
    const approved = (Array.isArray(ask.options) ? ask.options : []).find((x) => /^approved:/i.test(String(x)))
    const paths = ask.kind !== 'scope' ? [] : approved ? scopePaths(String(approved).replace(/^approved:/i, '')) : scopePaths([...String(ask.question ?? '').matchAll(/`([^`]+)`/g)].map((m) => m[1]).join(' '))
    const off = o.noAdvisor || advisorOff(planText)
    const adv = { paths, granted: use.granted, used: use, off, isSensitive, scope: extractScopeGlobs(planText.replace(/\r\n/g, '\n')) ?? [] }
    const advice = adviseAsk(ask, adv)
    if (!advice) {
      // Say why in one line: on the card, in the run notes, and in the notice the Human gets.
      // Off (--no-advisor, an `Advisor: off` line) is not a decline: the advisor was never asked.
      const why = off ? null : declineReason(ask, adv)
      if (why && ask.declined !== why) {
        ask.declined = why
        writeFileSync(join(runDir, 'asks', `${ask.id}.json`), `${JSON.stringify(ask, null, 2)}\n`)
        note(`ask ${ask.id}: ${why}`, nnn)
        say(`RUN_PLANS: plan ${nnn} ask ${ask.id} — ${why}`)
      }
      return null
    }
    writeFileSync(join(runDir, 'asks', `${ask.id}.answer.json`), `${JSON.stringify({ by: 'advisor', option: advice.option, at: nowIso() }, null, 2)}\n`)
    if (ask.kind === 'scope') use.granted += paths.length
    else if (ask.kind === 'design') { /* never counted: a design does not use up the plan's answers */ }
    else use[ask.kind] = (use[ask.kind] ?? 0) + 1
    advisorUse.set(nnn, use)
    const undo = /^park:/i.test(advice.option) ? `${advice.undo} — the work is kept on park/${RUN}-${nnn}` : /^retry:/i.test(advice.option) ? `${advice.undo}; the first attempt is kept on park/${RUN}-${nnn}` : advice.undo
    decided({ plan: nnn, kind: `advisor · ${ask.kind}`, what: `ask ${ask.id} ("${String(ask.question ?? '').slice(0, 160)}") answered: ${advice.option}`, why: advice.why, undo })
    const ans = readAnswer(runDir, ask)
    return ans && !ans.refused ? ans : null
  }
  /** A plan's result: asking waits, held waits on its root, anything else is an outcome (and ends what it held). */
  const settle = async (x) => {
    if (x.state === 'asking') {
      // The advisor writes its answer file now; the plan waits like any asking plan (so what it holds is
      // registered first) and the answer poll (or the end of this wave) resumes it, through a Human answer's path.
      // An ask raised before a relaunch gets the advisor's turn here (a new one had it in ask()); no second notice.
      adviseNow(x.nnn, x.ask)
      return void asking.set(x.nnn, { ask: x.ask, reason: x.reason, deadline: null })
    }
    if (x.state === 'held') return hold(x.nnn, x.by, x.reason)
    outcomes.push(x)
    if (x.state === 'parked') parkedRoots.push(x.nnn)
    if (x.state !== 'parked' && x.state !== 'merged') return
    for (const n of release(x.nnn, x.state === 'merged')) await runFreed(n)
  }
  /**
   * One plan, and once more when it parks for the PC's reason (parkClass `infra`, an environment failure, a folder that
   * could not be made, a git lock file, a killed child) — before what it holds is held or skipped. A plan reason (a
   * failing check, a proved fault, an ask) and a stopped run never relaunch; a second environment park stands.
   */
  const runOne = async (nnn, opts) => {
    const res = await runOneTry(nnn, opts)
    if (res?.state !== 'parked' || res.ask || stopReason || envRelaunched.has(nnn) || !isEnvPark(res.reason)) return res
    envRelaunched.add(nnn)
    const line = `parked for the environment (${String(res.reason).slice(0, 160)}) — run once more before anything it holds is held or skipped`
    note(line, nnn)
    say(`RUN_PLANS: plan ${nnn} ${line}`)
    return runOneTry(nnn, opts)
  }
  const envRelaunched = new Set()
  // The builder pool (lib/pc-room.mjs): which plan may start now. A forced --concurrency skips the room check and, as
  // before, does not count a plan an answer resumed beside the building ones.
  const forced = o.concurrency !== null
  const pool = createPool({
    cap: o.concurrency ?? CONCURRENCY,
    mayBeside: (a, b) => mayRunBeside({ nnn: a, asks: lint[a].asks }, { nnn: b, asks: lint[b].asks }, order.edges ?? []),
    room: forced ? null : async () => {
      // A reading that cannot be parsed (a file caught mid-write) is not a crash: no room until the next check.
      let reading
      try { reading = ROOM_FILE ? JSON.parse(readFileSync(ROOM_FILE, 'utf8')) : await measureRoom() } catch { return 'the room reading is not readable yet' }
      return roomProblem(reading, { builderMemGb: BUILDER_MEM_GB, maxCpuPct: MAX_CPU_PCT })
    },
    pollMs: ROOM_POLL,
    countOutside: !forced,
    onWait: (nnn, why) => {
      note(`waited for room: ${why}`, nnn)
      say(`RUN_PLANS: plan ${nnn} waited for room: ${why}`)
    },
  })
  // How many plans were in flight at most, for the report.
  let inFlight = 0
  let peak = 0
  const building = new Set()
  /**
   * A plan never starts while a plan it depends on (same run) is not merged: a parked one skips it, an asking one holds
   * it, one still building is waited for. Returns null (start it) or the plan's outcome ({ state: 'held' | 'skipped' }).
   */
  const gateDeps = async (nnn) => {
    for (;;) {
      const g = depGate({
        nnn, edges: order.edges ?? [], all,
        merged: new Set(outcomes.filter((x) => x.state === 'merged').map((x) => x.nnn)),
        parked: new Set([...parkedRoots, ...outcomes.filter((x) => x.state === 'parked' || x.state === 'skipped').map((x) => x.nnn)]),
        asking: new Set(asking.keys()), held: new Set(held.keys()), building,
      })
      if (g.go) return null
      if (g.skip) {
        note(`plan ${nnn} not started: ${g.skip}`, nnn)
        setPlan(nnn, { state: 'skipped', reason: g.skip })
        return { nnn, state: 'skipped', reason: g.skip }
      }
      if (g.hold) {
        note(`plan ${nnn} not started: ${g.reason}`, nnn)
        return { nnn, state: 'held', by: g.hold, reason: g.reason }
      }
      if (stopReason) return null
      setPlan(nnn, { state: 'queued', reason: `waits for ${g.wait} to merge` })
      await sleep(1000)
    }
  }
  const runOneTry = async (nnn, opts) => {
    let res
    peak = Math.max(peak, ++inFlight)
    building.add(nnn)
    try {
      res = await runPlan(nnn, opts)
    } catch (e) {
      const why = e instanceof RunStop ? `stopped: ${e.message}` : `the plan stopped with an error: ${String(e?.message ?? e).slice(0, 300)}`
      setPlan(nnn, { state: 'parked', reason: why.slice(0, 380) })
      res = { nnn, state: 'parked', reason: why }
    }
    state('release', { run: RUN, plan: nnn })
    building.delete(nnn)
    inFlight--
    return res
  }
  /** A plan its root's merge freed: a park or another ask may still block it. */
  const runFreed = async (nnn) => {
    for (const root of parkedRoots) {
      const why = blockedBy([root], [nnn], order.edges ?? [], { shared: SHARED_BLOCKS }).get(nnn)
      if (why) return skip(new Map([[nnn, why]]))
    }
    for (const root of asking.keys()) {
      const why = blockedBy([root], [nnn], order.edges ?? [], { shared: SHARED_BLOCKS }).get(nnn)
      if (why) return hold(nnn, root, why)
    }
    if (stopReason) return skip(new Map([[nnn, `not started: ${stopReason}`]]))
    // A plan it depends on (or shares files with) has not ended yet — it is still queued or runs in this wave (an answer
    // the poll picked up mid-wave): the plan goes to the wave after that one, where a park of it skips this plan.
    // Once the waves are over (the answer came while the run waited for answers) no wave is left to go to: the freed
    // plans run here, one at a time in run order, so a dependency or a plan sharing its files always ends first.
    const waitOn = wavesDone ? [] : all.filter((p) => p !== nnn && !outcomes.some((x) => x.nnn === p) && !asking.has(p) && !held.has(p) && waves.some((w) => w.includes(p)) && blockedBy([p], [nnn], order.edges ?? []).has(nnn))
    if (waitOn.length) {
      const at = Math.max(...waitOn.map((p) => waves.findIndex((w) => w.includes(p)))) + 1
      while (waves.length <= at) waves.push([])
      if (!waves[at].includes(nnn)) waves[at].push(nnn)
      setPlan(nnn, { state: 'queued', reason: `waits for ${waitOn.join(', ')} to end` })
      return note(`plan ${nnn} freed, but ${waitOn.join(', ')} has not ended: it runs in wave ${at + 1}`, nnn)
    }
    const dep = await gateDeps(nnn)
    if (dep?.state === 'held') return hold(nnn, dep.by, dep.reason)
    if (dep) return void outcomes.push(dep)
    await settle(await pool.outside(nnn, () => runOne(nnn)))
  }
  /** An ask that ends without a resume: the plan parks with its question in the run notes (and so the report). */
  const endAsk = async (nnn, a, how) => {
    const reason = `${a.reason} — ask ${a.ask.id} ${how}`
    setPlan(nnn, { state: 'parked', reason: reason.slice(0, 380) })
    note(`ask ${a.ask.id} ${how} — plan ${nnn} parked; the question was: ${a.ask.question}`, nnn)
    say(`RUN_PLANS: plan ${nnn} parked — ${reason}`)
    await settle({ nnn, state: 'parked', reason, ask: a.ask.id })
  }
  /** One answer: a park option parks; a scope answer that names paths adds them to the plan's scope first; else resume. */
  const answered = async (nnn, a, ans) => {
    note(`ask ${a.ask.id} answered by the ${ans.by}: ${ans.answer}`.slice(0, 400), nnn)
    say(`RUN_PLANS: plan ${nnn} — ask ${a.ask.id} answered by the ${ans.by}: ${ans.answer}`)
    if (/^park:/i.test(ans.answer)) return endAsk(nnn, a, `answered: park (by the ${ans.by})`)
    const s = await applyScopeAnswer(nnn, a.ask, ans)
    if (!s.ok) return endAsk(nnn, a, `answered, but the scope could not be extended: ${s.error}`)
    await settle(await pool.outside(nnn, () => runOne(nnn, { answer: { ...ans, ask: a.ask } })))
  }
  /** A scope answer's paths added to the plan's scope on the run branch and on main. Returns { ok, error? }. */
  const applyScopeAnswer = async (nnn, ask, ans) => {
    // A decision about the plan's content becomes an amendment in the plan (run branch and main), so the builder and the
    // tester read the answer as part of the plan instead of a contradiction (a "replan needed" park).
    if (amendsPlan(ask, ans)) {
      const a = { id: ask.id, by: ans.by, question: ask.question, answer: ans.answer }
      const edit = (t) => withAmendment(t, a)
      const subject = () => `plan(${nnn}): amendment — the answer to ask ${ask.id} of run ${RUN}`
      const s = await serial(() => extendScope({ mergeFolder, runBranch: RUN_BRANCH, planPath: lint[nnn].path, paths: [], id: ask.id, run: RUN, nnn, root: ROOT, edit, subject }))
      // Not written: the plan still resumes with the answer in its task (ANSWER), as before.
      if (!s.ok) { note(`amendment not written to the plan on ${RUN_BRANCH}: ${s.error}`, nnn); return { ok: true } }
      if (s.added.length) note(`plan ${nnn}: the answer to ${ask.id} written into the plan on ${RUN_BRANCH} as an amendment`, nnn)
      const m = await serial(() => extendScopeOnMain({ root: ROOT, planPath: lint[nnn].path, paths: [], id: ask.id, run: RUN, nnn, edit, subject }))
      if (!m.ok) note(`amendment not written to the plan on ${MAIN}: ${m.error}`, nnn)
      return { ok: true }
    }
    const paths = ask.kind === 'scope' ? scopePaths(ans.answer) : []
    if (!paths.length) return { ok: true }
    // The scope lines, plus the Architecture Impact rows of any invariant the new paths touch (item 7), in one commit.
    let registryText = ''
    try { registryText = readFileSync(join(ROOT, 'docs', 'brain', 'invariants.md'), 'utf8') } catch { /* no registry: no rows */ }
    const scopeEdit = (t) => {
      const a = withScopeLines(t, paths)
      const b = withInvRows(a.text, { paths, registryText, id: ask.id })
      return { text: b.text, added: [...a.added, ...b.added.map((r) => r.split(':')[0].replace(/^- /, ''))] }
    }
    const s = await serial(() => extendScope({ mergeFolder, runBranch: RUN_BRANCH, planPath: lint[nnn].path, paths, id: ask.id, run: RUN, nnn, root: ROOT, edit: scopeEdit }))
    if (!s.ok) return { ok: false, error: s.error }
    if (s.added.length) note(`scope of plan ${nnn} extended on ${RUN_BRANCH} by the answer to ${ask.id}: ${s.added.join(', ')}`, nnn)
    // B5: the next launch's readiness check reads the plan on main, so the line goes there too (a failure is a note).
    const m = await serial(() => extendScopeOnMain({ root: ROOT, planPath: lint[nnn].path, paths, id: ask.id, run: RUN, nnn, edit: scopeEdit }))
    if (!m.ok) note(`scope line(s) not written to the plan on ${MAIN}: ${m.error}`, nnn)
    else if (m.added.length) note(`scope of plan ${nnn} extended on ${MAIN} too: ${m.added.join(', ')}`, nnn)
    return { ok: true }
  }
  /**
   * The answer to an ask raised in a merged plan's fix round (KIT-FIXES item 6): the advisor's, written at once, or the
   * Human's within ASK_WAIT_MS (polled). null when none came (or it was refused).
   */
  const finalFixAnswer = async (nnn, ask, from) => {
    const until = Date.now() + ASK_WAIT_MS
    let told = false
    while (!stopReason) {
      const ans = existsSync(join(runDir, 'asks', `${ask.id}.answer.json`)) ? readAnswer(runDir, ask) : null
      if (ans?.refused) refusedNote(nnn, { ask }, ans)
      if (ans && !ans.refused) return ans
      if (Date.now() >= until) return null
      if (!told) { note(`ask ${ask.id} raised in ${from}'s fix round: the run waits for its answer (up to ${Math.round(ASK_WAIT_MS / 60_000)} min)`, nnn); told = true }
      await sleep(ASK_POLL_MS)
    }
    return null
  }
  /** The run note of a refused answer (readAnswer has moved the file aside, so only this read sees it). */
  const refusedNote = (nnn, a, ans) => note(`ask ${a.ask.id}: an answer by the ${ans.by} was refused: ${ans.why}; the ask stays open`, nnn)
  /** Every asking plan whose answer is already written (the advisor's): resumed now, one at a time, as waitForAnswers does. */
  const drainAnswered = async () => {
    for (let moved = true; moved && !stopReason;) {
      moved = false
      for (const [nnn, a] of [...asking]) {
        if (!existsSync(join(runDir, 'asks', `${a.ask.id}.answer.json`))) continue
        const ans = readAnswer(runDir, a.ask)
        // A refused answer is moved aside by readAnswer: whichever read finds it first writes the note.
        if (ans?.refused) refusedNote(nnn, a, ans)
        if (!ans || ans.refused) continue
        asking.delete(nnn)
        await answered(nnn, a, ans)
        moved = true
        break
      }
    }
  }
  /**
   * One drain at a time. While plans build, a poll every ASK_POLL_MS starts one when a plan asks, so an
   * answer resumes its plan within a poll, beside the plan that is building; the end of a wave and the wait for answers
   * wait for a drain in flight first.
   */
  let draining = null
  const drain = () => (draining ??= drainAnswered().catch((e) => note(`answer poll: ${String(e?.message ?? e).slice(0, 300)}`)).finally(() => { draining = null }))
  const answerPoll = setInterval(() => { if (asking.size && !stopReason && !draining) drain() }, ASK_POLL_MS)
  /** Once every other plan has ended: poll the answers every ASK_POLL_MS; an ask past ASK_WAIT_MS stays open (one note,
   * then at most one an hour); only one past ASK_PARK_MS parks. */
  const waitForAnswers = async () => {
    clearInterval(answerPoll)
    await draining
    if (asking.size) say(`RUN_PLANS: waiting for ${asking.size} answer(s) — node scripts/orch-state.mjs watch --run ${RUN} prints them`)
    while (asking.size && !stopReason) {
      let moved = false
      for (const [nnn, a] of [...asking]) {
        a.since ??= Date.now()
        a.deadline ??= a.since + ASK_WAIT_MS
        const ans = readAnswer(runDir, a.ask)
        if (ans?.refused) refusedNote(nnn, a, ans)
        if (!ans || ans.refused) continue
        asking.delete(nnn)
        await answered(nnn, a, ans)
        moved = true
        break
      }
      if (moved) continue
      for (const [nnn, a] of [...asking]) {
        if (Date.now() < a.deadline) continue
        if (Date.now() >= a.since + ASK_PARK_MS) {
          asking.delete(nnn)
          await endAsk(nnn, a, `not answered in ${Math.round(ASK_PARK_MS / 60000)} min`)
          continue
        }
        if (a.noted && Date.now() - a.noted < ASK_NOTE_EVERY_MS) continue
        a.noted = Date.now()
        const line = `ask ${a.ask.id} still open after ${Math.round((a.noted - a.since) / 60000)} min — still waiting`
        note(line, nnn)
        say(`RUN_PLANS: plan ${nnn} — ${line}`)
      }
      if (asking.size) await sleep(ASK_POLL_MS)
    }
    for (const [nnn, a] of [...asking]) {
      asking.delete(nnn)
      await endAsk(nnn, a, `not answered: the run stopped (${stopReason})`)
    }
  }

  let finalGate = null
  try {
    for (let w = 0; w < waves.length; w++) {
      const wave = waves[w]
      if (!wave.length) continue
      if (stopReason) break
      say(`RUN_PLANS: wave ${w + 1}: ${wave.join(', ')}`)
      const units = unitsOf(wave, order.waveLocks?.[w])
      const done = new Array(units.length).fill(undefined)
      await Promise.all(units.map(async (unit, i) => {
        const out = []
        for (const nnn of unit) {
          const before = out.find((x) => (SHARED_BLOCKS && x.state === 'parked') || x.state === 'asking' || x.state === 'held')
          if (before) {
            const root = before.state === 'held' ? before.by : before.nnn
            // After an asking plan (or one it holds) the rest of its lock group waits on the same answer.
            if (before.state !== 'parked') out.push({ nnn, state: 'held', by: root, reason: `shares files with parked ${root}` })
            else {
              setPlan(nnn, { state: 'skipped', reason: `shares files with parked ${before.nnn}` })
              out.push({ nnn, state: 'skipped', reason: `shares files with parked ${before.nnn}` })
            }
            continue
          }
          const depStop = await gateDeps(nnn)
          if (depStop) {
            out.push(depStop)
            continue
          }
          await pool.admit(nnn, i)
          const res = await runOne(nnn).finally(() => pool.done(nnn))
          // An asking plan is registered at once (the answer poll may resume it before this wave ends); what it holds
          // in its lock group is registered in this same turn, before any poll can run.
          if (res?.state === 'asking') {
            await settle(res)
            res.settled = true
          }
          out.push(res)
        }
        for (const x of out) {
          if (x.state !== 'held' || !asking.has(x.by)) continue
          await settle(x)
          x.settled = true
        }
        done[i] = out
      }))
      // A plan the poll resumed may still run: this wave's outcome waits for it.
      await draining
      const flat = done.flat().filter(Boolean)
      for (const x of flat) {
        if (x.settled) continue
        if (['asking', 'held'].includes(x.state)) await settle(x)
        else outcomes.push(x)
      }
      // An ask the poll already answered: its plan ended (or asks again) in this wave.
      const endedParked = flat.filter((x) => x.state === 'asking' && !asking.has(x.nnn) && parkedRoots.includes(x.nnn)).map((x) => x.nnn)
      const parked = [...flat.filter((x) => x.state === 'parked').map((x) => x.nnn), ...endedParked]
      const askedNow = flat.filter((x) => x.state === 'asking' && asking.has(x.nnn)).map((x) => x.nnn)
      const later = waves.slice(w + 1)
      if (stopReason) {
        skip(new Map(later.flat().map((p) => [p, `not started: ${stopReason}`])))
        break
      }
      // Every park is a root, also when no later wave is left: a plan an ask holds is checked against it when freed.
      if (parked.length) parkedRoots.push(...parked.filter((n) => !parkedRoots.includes(n)))
      if (parked.length && later.flat().length) {
        const a = afterPark({ parked: parkedRoots, laterWaves: later, edges: order.edges, onPark: ON_PARK, why: `wave ${w + 1} parked ${parked.join(', ')}` })
        skip(a.blocked)
        for (let k = 0; k < later.length; k++) waves[w + 1 + k] = a.waves[k]
        const goOn = a.waves.flat().length
        note(`wave ${w + 1} parked ${parked.join(', ')} — skipped ${[...a.blocked.keys()].join(', ') || 'none'}; ${goOn} later plan(s) go on`)
      }
      // An asking plan holds what a park would skip; the rest of the later waves go on.
      for (const root of askedNow) {
        const rest = waves.slice(w + 1)
        if (!rest.flat().length) break
        const a = afterPark({ parked: [root], laterWaves: rest, edges: order.edges, onPark: ON_PARK, why: `plan ${root} asks ${asking.get(root)?.ask.id}` })
        for (const [n, why] of a.blocked) hold(n, root, why)
        for (let k = 0; k < rest.length; k++) waves[w + 1 + k] = a.waves[k]
        if (a.blocked.size) note(`plan ${root} asks ${asking.get(root)?.ask.id} — ${[...a.blocked.keys()].join(', ')} wait on the answer; the rest go on`)
      }
      // The asks answered in this wave (the advisor's, or a Human's the poll has not seen yet): resumed now, with what
      // they hold already registered.
      await drain()
    }
    // ---- the answers: once every other plan has ended ----
    wavesDone = true
    await waitForAnswers()
    // The new-design pictures were never waited for; they finish here, before the report is made.
    await Promise.allSettled(designJobs)
    // ---- the final gate on the run branch ----
    // One fix round for a merged plan, in its own folder (its tier, counted against maxFixRounds), and its merge again. A
    // question it raises gets its answer (the advisor's at once, or the Human's within the ask wait) and the same round goes
    // on with it, at most ASK_MAX times; unanswered (or answered park), the plan parks with its question. `from`: who found it.
    const fixRound = async (nnn, prior, { findings, why, from }) => {
      const finalFix = { round: (Number(prior.round) || 0) + 1, tier: prior.tier === 'judgment' ? 'judgment' : 'build', findings, why, from }
      let out
      try {
        lint[nnn] ??= lintPlan(nnn, prior.path, RUN_BRANCH, { statuses, opts: o, runPlans: all })
        out = await runPlan(nnn, { finalFix })
        for (let n = 0; out.state === 'asking' && out.ask && n < ASK_MAX && !stopReason; n++) {
          const ans = await finalFixAnswer(nnn, out.ask, from)
          if (!ans || /^park:/i.test(ans.answer)) break
          note(`ask ${out.ask.id} answered by the ${ans.by}: ${ans.answer}`.slice(0, 400), nnn)
          say(`RUN_PLANS: plan ${nnn} — ask ${out.ask.id} answered by the ${ans.by}: ${ans.answer}; ${from}'s fix round goes on`)
          const s = await applyScopeAnswer(nnn, out.ask, ans)
          if (!s.ok) break
          out = await runPlan(nnn, { finalFix, answer: { ...ans, ask: out.ask } })
        }
      } catch (e) {
        out = { nnn, state: 'parked', reason: e instanceof RunStop ? `stopped: ${e.message}` : String(e?.message ?? e).slice(0, 300) }
      }
      if (out.state === 'asking' || out.state === 'held') {
        const id = out.ask?.id ?? 'of the fix round'
        const reason = `${out.reason ?? 'a question'} — ask ${id} not answered: ${from}'s fix round ends the run`
        setPlan(nnn, { state: 'parked', reason: reason.slice(0, 380) })
        note(`ask ${id} raised in ${from}'s fix round — plan ${nnn} parked; the question was: ${out.ask?.question ?? '(none)'}`, nnn)
        say(`RUN_PLANS: plan ${nnn} parked — ${reason}`)
        out = { nnn, state: 'parked', reason, ...(out.ask?.id ? { ask: out.ask.id } : {}) }
      }
      state('release', { run: RUN, plan: nnn })
      const at = outcomes.findIndex((x) => x.nnn === nnn && x.state === 'merged')
      if (at >= 0) outcomes.splice(at, 1)
      outcomes.push(out)
      return out
    }
    const roundLeft = (prior) => (Number(prior.round) || 0) + 1 <= MAX_FIX_ROUNDS
    const finalBase = gateCommands({ prepare: PREPARE, pm: PM, ...COMMANDS, manifest: init.kitManifest === true })
    const finalMirror = (Array.isArray(CI_MIRROR) ? CI_MIRROR : []).map(entryOf).filter((e) => e && !checkProblem(e.command, init.npmScripts ?? null)).map((e) => (e.touches ? e : e.command))
    const finalLeft = [affectedCommand([...finalTests].sort()), ...finalCommands].filter(Boolean)
    const finalChecks = [...new Set([...finalBase, ...finalMirror.map((e) => entryOf(e).command), ...finalLeft])]
    // The whole final gate, its one fix round included; sets finalGate, and stopReason when it still fails.
    const gateRun = async () => {
      const runFinal = async () => {
        say(`RUN_PLANS: final gate on ${RUN_BRANCH} (${finalChecks.length} command(s))`)
        git(mergeFolder, 'fetch', '--quiet', 'origin')
        git(mergeFolder, 'merge', '--quiet', '--ff-only', `origin/${RUN_BRANCH}`)
        ensureIn(mergeFolder)
        live.step('final', 'final-gate')
        let commands = finalChecks
        let sel = null
        if (FINAL_GATE === 'ci') {
          // The full set runs in CI on the pull request; here only the suites the run changed and that have not passed on this tree.
          const changed = git(mergeFolder, 'diff', '--name-only', '--no-renames', `origin/${MAIN}...HEAD`).out.split('\n').map((f) => f.trim()).filter(Boolean)
          sel = selectGate({ commands: finalMirror, changed, ownCommands: finalBase, testScript: testScriptBody(), cache: readCache(cacheFileOf(ROOT, RUN)), root: mergeFolder, suites: SUITES, testCommand: testCommandOf() })
          const left = new Set(sel.skipped)
          commands = [...new Set([...finalBase.filter((c) => !left.has(c)), ...sel.run, ...finalLeft])]
          for (const line of sel.lines) say(`  ${line}`)
          say('FINAL: ci — the full set runs in CI on the pull request')
          note('FINAL: ci — the full set runs in CI on the pull request')
        }
        // A command that passed in a plan's gate on exactly this tree (same content) is not run again; the rest run.
        // ORCH_FINAL_SAME_TREE=off runs the whole list (the kit's own tests of final-gate-only failures use it).
        const sameOff = String(process.env.ORCH_FINAL_SAME_TREE ?? '').toLowerCase() === 'off'
        const same = sameOff ? { run: commands, line: '' } : sameTreeSplit(commands, treeOf(mergeFolder), readTreePasses(join(runDir, TREE_PASSES_FILE)))
        if (same.line) { say(`  ${same.line}`); note(same.line) }
        commands = same.run
        if (!commands.length) return { ok: true }
        const g = await runGate({ folder: mergeFolder, commands, timeoutMin: GATE_TIMEOUT_MIN, receipt: false, exclusive: true, onStart: (s) => live.gate('final', s), onResult: (row) => csvRow('final', `final gate: ${row.command}`, '-', row.seconds, 0, 0, row.exit), beforeRetry: (command, r) => { ensureIn(mergeFolder, { clean: true, out: r?.out }) } })
        if (sel) writeCache(cacheFileOf(ROOT, RUN), { keys: sel.keys, passed: g.results.filter((x) => x.status === 'pass').map((x) => x.command), plan: 'final' })
        const bad = g.results.find((x) => x.status !== 'pass')
        // The failures (with their stack, which names the test file) go first: the tail alone is the totals line.
        return g.status === 'pass' ? { ok: true } : { ok: false, command: bad?.command ?? '', tail: [bad?.failures, bad?.tail].filter(Boolean).join('\n'), exit: bad?.exit }
      }
      // { nnn: [files the plan changed] } of every plan merged into the run branch now
      const changedByPlan = () => Object.fromEntries(outcomes.filter((x) => x.state === 'merged' && x.sha).map((x) => [x.nnn, git(mergeFolder, 'diff', '--name-only', '--no-renames', `${x.sha}^1`, x.sha).out.split('\n').map((f) => f.trim()).filter(Boolean)]))
      finalGate = await runFinal()
      // A failing command runs once more, alone under the heavy lock, before any blame or bisect: a whole suite on a busy PC
      // fails a test now and then (an installed project: 1 of 5608 failed, the same tree passed 10 min later).
      if (!finalGate.ok && finalGate.command) {
        const again = await runGate({ folder: mergeFolder, commands: [finalGate.command], timeoutMin: GATE_TIMEOUT_MIN, receipt: false, exclusive: true, lockLabel: `final-gate retry of run ${RUN}`, onResult: (row) => csvRow('final', `final gate retry: ${row.command}`, '-', row.seconds, 0, 0, row.exit) })
        const second = again.results[0]
        const line = `FINAL: ${finalGate.command} failed (exit ${finalGate.exit ?? 1}); run once more alone under the heavy lock: ${second?.status ?? again.status}${second?.status === 'pass' ? ' — a machine stall, the run goes on' : ''}`
        say(`  ${line}`)
        note(line)
        if (second?.status === 'pass') finalGate = { ok: true, stall: finalGate.command }
      }
      // A failing command whose output names a file that exactly one merged plan changed: that plan gets one fix round in
      // its own folder (its tier, counted against maxFixRounds), a re-merge and a second final gate.
      if (!finalGate.ok) {
        const changed = changedByPlan()
        let blamed = blameFinalGate({ output: `${finalGate.command}\n${finalGate.tail}`, merged: changed })
        // No file names the plan (a whole suite the plan gates left to this gate fails on its own test files): run only
        // the failing command at the run's base and at merge points (a binary search) to find the merge that broke it.
        if (!blamed && finalGate.command) {
          const order = git(mergeFolder, 'rev-list', '--reverse', '--first-parent', `origin/${RUN_BRANCH}`).out.split('\n').map((s) => s.trim()).filter(Boolean)
          const steps = outcomes.filter((x) => x.state === 'merged' && x.sha && order.includes(x.sha)).sort((a, b) => order.indexOf(a.sha) - order.indexOf(b.sha)).map((x) => ({ nnn: x.nnn, sha: x.sha }))
          // The run's base: the run branch just before the first merge of this run.
          const startSha = steps.length ? git(mergeFolder, 'rev-parse', `${steps[0].sha}^1`).out.trim() : ''
          const passesAt = async (sha) => {
            git(mergeFolder, 'checkout', '--quiet', '--force', '--detach', sha)
            ensureIn(mergeFolder, { clean: true })
            const r = await runGate({ folder: mergeFolder, commands: [finalGate.command], timeoutMin: GATE_TIMEOUT_MIN, receipt: false, exclusive: true, onResult: (row) => csvRow('final', `final bisect ${sha.slice(0, 7)}: ${row.command}`, '-', row.seconds, 0, 0, row.exit) })
            return r.status === 'pass'
          }
          try {
            blamed = await bisectFinalGate({ base: startSha, steps, passes: passesAt })
          } finally {
            git(mergeFolder, 'checkout', '--quiet', '--force', RUN_BRANCH)
            git(mergeFolder, 'merge', '--quiet', '--ff-only', `origin/${RUN_BRANCH}`)
            ensureIn(mergeFolder, { clean: true })
          }
          if (blamed) {
            note(`final gate: ${finalGate.command} passes before the merge of plan ${blamed} and fails after it`, blamed)
            say(`RUN_PLANS: final gate bisect — ${finalGate.command} first fails at the merge of plan ${blamed}`)
          }
        }
        const prior = blamed ? outcomes.find((x) => x.nnn === blamed && x.state === 'merged') : null
        if (prior && roundLeft(prior)) {
          finalGate.blamed = blamed
          note(`final gate failed on ${finalGate.command}: plan ${blamed} gets one fix round`, blamed)
          say(`RUN_PLANS: final gate failed on ${finalGate.command} — plan ${blamed} changed the file it names; one fix round for plan ${blamed}`)
          const why = `final gate: ${finalGate.command}`
          const findings = [{ id: 'final-1', file: finalGate.command, line: 1, rule: 'the final gate fails on the run branch', reasoning: `${String(finalGate.tail).split('\n').slice(0, 40).join('\n')}\nThe run branch (with the other merged plans) fails this check on a file your plan changed: merge origin/${RUN_BRANCH} into your branch, fix it, rerun the checks.`, severity: 'blocker' }]
          const out = await fixRound(blamed, prior, { findings, why, from: 'the final gate' })
          if (out.state === 'merged') {
            const blamedAt = finalGate.blamed
            finalGate = await runFinal()
            if (!finalGate.ok) finalGate.blamed = blamedAt
          }
        }
      }
      if (!finalGate.ok) {
        const changed = changedByPlan()
        if (!planFileNamed({ output: `${finalGate.command}\n${finalGate.tail}`, merged: changed })) finalGate.noPlanFile = true
        stopReason = finalGateStopReason({ command: finalGate.command, tail: finalGate.tail, merged: changed })
        state('stop', { run: RUN, reason: stopReason, 'keep-processes': true })
      }
    }
    // ---- the tester on the finished run ----
    // Every plan merged into the run branch, an earlier launch's too, in merge order, with the files it changed (all rounds).
    const touched = {}
    const mergedNow = () => {
      const inBranch = git(mergeFolder, 'rev-list', '--reverse', '--first-parent', `origin/${RUN_BRANCH}`).out.split('\n').map((x) => x.trim())
      let plans = {}
      try { plans = JSON.parse(readFileSync(join(runDir, 'status.json'), 'utf8')).plans ?? {} } catch { /* only this launch's */ }
      return Object.values(plans).filter((x) => x.state === 'merged' && inBranch.includes(x.sha))
        .sort((x, y) => inBranch.indexOf(x.sha) - inBranch.indexOf(y.sha))
        .map((x) => {
          touched[x.nnn] = [...new Set([...(touched[x.nnn] ?? []), ...git(mergeFolder, 'diff', '--name-only', '--no-renames', `${x.sha}^1`, x.sha).out.split('\n').map((f) => f.trim()).filter(Boolean)])]
          return { nnn: x.nnn, sha: x.sha, round: x.round, tier: x.tier, files: touched[x.nnn], path: lint[x.nnn]?.path ?? findOpenPlan(ROOT, x.nnn) }
        })
    }
    const testRun = async () => {
      git(mergeFolder, 'fetch', '--quiet', 'origin')
      git(mergeFolder, 'merge', '--quiet', '--ff-only', `origin/${RUN_BRANCH}`)
      const head = git(mergeFolder, 'rev-parse', 'HEAD').out
      const merged = mergedNow()
      const names = merged.map((x) => x.nnn)
      const prev = tester.final
      const alone = names.length === 1 ? tester.early[names[0]] : null
      live.step('final', 'tester')
      if (prev && !prev.error && names.every((n) => prev.plans.includes(n))) await repeatTest('final', prev, head)
      else if (alone && !alone.error && alone.tree === treeOf(mergeFolder)) return []
      else if (names.length) {
        tester.final = await testWork('final', { base: git(ROOT, 'merge-base', `origin/${MAIN}`, head).out, head, plans: merged.map((x) => ({ nnn: x.nnn, text: planTextOf(x.nnn, x.path), tested: Boolean(tester.early[x.nnn] && !tester.early[x.nnn].error) })) })
      } else return []
      saveTester()
      return openFaults(tester.final)
    }
    // The gate, the test, the fix rounds, and again: the gate, then only the kept scripts, while faults and rounds are left.
    const givenUp = new Set()
    while ((outcomes.some((x) => x.state === 'merged') || order.skipped.length) && !stopReason) {
      if (finalChecks.length) await gateRun()
      if (stopReason) break
      const left = await testRun()
      if (!left.length) break
      const merged = mergedNow()
      const byPlan = {}
      for (const f of left) (byPlan[givenUp.has(f.plan) ? f.plan : planOfFault(f, merged)] ??= []).push(f)
      let sent = 0
      for (const [nnn, faults] of Object.entries(byPlan)) {
        const prior = merged.find((x) => x.nnn === nnn)
        if (!prior || givenUp.has(nnn) || !roundLeft(prior) || stopReason) continue
        say(`RUN_PLANS: the tester's ${faults.length} proved fault(s) go back to plan ${nnn}: one fix round`)
        note(`the tester sends back: ${faults.map((f) => f.rule).join('; ')}`, nnn)
        const out = await fixRound(nnn, prior, { findings: toFix('final', faults, tester.final?.minor.filter((f) => planOfFault(f, merged) === nnn)), why: `tester: ${faults[0].rule}`, from: 'the tester' })
        if (out.state === 'merged') sent++
        else givenUp.add(nnn)
      }
      if (!sent) stopReason = stopReason ?? `tester: ${left[0].rule}${left.length > 1 ? ` (and ${left.length - 1} more)` : ''}`
    }
  } catch (e) {
    stopReason = stopReason ?? `run stopped with an error: ${String(e?.message ?? e).slice(0, 300)}`
  } finally {
    clearInterval(beat)
    clearInterval(answerPoll)
  }
  if (stopReason && !/^final gate failed/.test(stopReason)) state('stop', { run: RUN, reason: stopReason, 'keep-processes': true })
  // ---- decisions, then the report (orch-state.mjs finish writes it, unchanged) ----
  if (peak) note(`builders at once: at most ${peak}`)
  const rows = decisions.map((d, i) => ({ plan: d.plan, id: `D${priorTop + i + 1}`, text: d.text }))
  if (rows.length) state('decisions', { run: RUN, b64: b64(JSON.stringify(rows)) })
  // Behaviours the builders kept deciding the same way: a suggestion in the run notes for later plans (this run's
  // plans never change). Nothing is written to the main folder; the Human's `default yes` goes through the skill.
  for (const s of repeatedBehaviours(decisions.map((d) => d.text), (readContract(ROOT)?.entries ?? []).map((e) => e.id))) {
    const line = `make this a default? ${s.rule} (trigger: ${s.trigger}) — reply: default yes ${s.tag}`
    say(`  ${line}`)
    note(line)
  }
  const fin = state('finish', {
    run: RUN, 'final-gate': finalGate ? (finalGate.ok ? 'ok' : 'failed') : 'none',
    ...(finalGate && !finalGate.ok && finalGate.command ? { 'final-gate-command-b64': b64(finalGate.command), 'final-gate-tail-b64': b64([...failingLines(finalGate.tail), String(finalGate.tail).slice(-2000)].join('\n')), ...(finalGate.noPlanFile ? { 'final-gate-no-plan-file': 'yes' } : {}) } : {}),
  })
  const mergedList = outcomes.filter((x) => x.state === 'merged').map((x) => x.nnn)
  const parkedList = outcomes.filter((x) => x.state === 'parked').map((x) => x.nnn)
  const skippedList = outcomes.filter((x) => x.state === 'skipped').map((x) => x.nnn)
  say(`RUN_PLANS: ${stopReason ? `stopped (${stopReason})` : 'finished'} — merged ${mergedList.join(', ') || 'none'}; parked ${parkedList.join(', ') || 'none'}; skipped ${skippedList.join(', ') || 'none'}`)
  say(`RUN_PLANS: report ${fin.report ?? '(not committed)'} · local copy ${fin.local ?? '?'} · calls ${csv.replace(/\\/g, '/')}`)
  // A finished run nobody tried ends non-zero and says why: never taken for tried work.
  const untested = stopReason ? null : untestedLine(tester)
  if (untested) say(`RUN_PLANS: ${untested}`)
  // The end of a run reaches the desktop and the phone; a rate-limit stop does not (the supervisor relaunches it).
  if (!(stopReason && /^rate-limit/.test(stopReason))) {
    const waiting = [...asking.keys()]
    notifyHuman(endNotice({ run: RUN, merged: mergedList, parked: parkedList, skipped: skippedList, waiting, stopReason, untested }))
  }
  say(`RUN_PLANS_JSON ${JSON.stringify({ ok: !stopReason && !untested && !parkedList.length && !skippedList.length, run: RUN, branch: RUN_BRANCH, merged: mergedList, parked: parkedList, skipped: skippedList, outcomes, stopReason, ...(untested ? { untested: tester.final.error } : {}), ...(stopReason && /^rate-limit/.test(stopReason) ? { stopped: 'rate-limit' } : {}), finalGate, report: fin.report ?? null, local: fin.local ?? null, calls: csv.replace(/\\/g, '/') })}`)
  return all.every((n) => mergedList.includes(n)) && !stopReason && !untested ? 0 : 2
}

/** The desktop and phone notice at the end of a run. */
export const endNotice = ({ run, merged, parked, skipped, waiting = [], stopReason = null, untested = null }) => ({
  title: `Run ${run}: ${stopReason ? 'stopped' : untested ? 'finished, NOT TRIED' : 'finished'}`,
  text: `merged ${merged.length}, parked ${parked.length}, skipped ${skipped.length}${waiting.length ? `, waiting for you: ${waiting.join(', ')}` : ''}${stopReason || untested ? ` — ${String(stopReason ?? untested).slice(0, 160)}` : ''}`,
})

/**
 * The builder's guard hooks in headless mode: `--setting-sources local` loads no project settings, so the project's
 * PreToolUse hooks (branch guard, plan-write guard, scope guard, the write guard) come from a file the script writes
 * outside the builder's folder — the hooks block of this folder's `.claude/settings.json`, with `${CLAUDE_PROJECT_DIR}`
 * replaced by this folder's path (the same hooks, run from the same place, as the workflow's builder had). A guard that
 * judges a file in the builder's folder hands it to that folder's own guard (scripts/lib/guard.mjs, like any other
 * worktree); the gate's trusted scope check is the backstop. Returns the file, or null when there are no such hooks
 * (the run then refuses to start: a builder never runs unguarded). `write` false: the path only (the dry run).
 */
export function builderSettings(runDir, { write = true } = {}) {
  let s
  try {
    s = JSON.parse(readFileSync(join(ROOT, '.claude', 'settings.json'), 'utf8'))
  } catch {
    return null
  }
  const pre = s?.hooks?.PreToolUse
  if (!Array.isArray(pre) || !pre.length) return null
  const file = join(runDir, 'builder-settings.json')
  if (!write) return file
  const root = ROOT.replace(/\\/g, '/')
  const text = JSON.stringify(pre).split('${CLAUDE_PROJECT_DIR}').join(root).split('$CLAUDE_PROJECT_DIR').join(root)
  // The shell hook (lib/builder-tests.mjs): refuses a bare whole suite and a poll loop on a test log, applies the plan's
  // limits and puts heavy commands under the heavy lock. It reads its plan from KIT_BUILDER_HOOK (builderHookEnv).
  const shell = (phase) => ({ matcher: 'Bash', hooks: [{ type: 'command', command: `node "${root}/scripts/lib/builder-tests.mjs" hook ${phase}`, timeout: 30 }] })
  mkdirSync(runDir, { recursive: true })
  writeFileSync(file, `${JSON.stringify({ hooks: { PreToolUse: [...JSON.parse(text), shell('pre')], PostToolUse: [shell('post')], PostToolUseFailure: [shell('post')] } }, null, 2)}\n`)
  return file
}

/**
 * What the builder's shell hook reads for one plan: a config file in the run folder (the project's whole-suite commands,
 * the plan's Atomic Sub-tasks text, the run branch, the limits, the plan's state file) and the environment the builder
 * runs with — KIT_BUILDER_HOOK names the file, and KIT_HEAVY_LOCK_HELD is dropped: a builder is never a child of the gate
 * that holds the lock, so its own heavy commands wait their turn. Returns { env, stateFile }.
 */
export function builderHookEnv({ runDir, nnn, l, planText = '', runBranch = '', limits = LIMITS }) {
  const atomic = /^##\s+Atomic Sub-tasks[^\n]*\n([\s\S]*?)(?=^##\s|(?![\s\S]))/m.exec(String(planText).replace(/\r\n/g, '\n'))
  const stateFile = join(runDir, `builder-state-${nnn}.json`)
  const file = join(runDir, `builder-hook-${nnn}.json`)
  mkdirSync(runDir, { recursive: true })
  writeFileSync(file, `${JSON.stringify({ ...suiteSettings(), atomicText: atomic?.[1] ?? '', runBranch, root: ROOT.replace(/\\/g, '/'), limits, stateFile }, null, 2)}\n`)
  // The shell the builder's own Bash tool uses (hooks.shellPath): heavy-lock runs a wrapped command in it, never in cmd.exe.
  const env = { ...process.env, KIT_BUILDER_HOOK: file, KIT_BUILDER_SHELL: 'C:/Program Files/Git/bin/bash.exe' }
  delete env.KIT_HEAVY_LOCK_HELD
  return { env, stateFile }
}

/** What counts as a whole suite in this project: the test and lint scripts, the runners' own commands, the listed suites. */
export function suiteSettings(scripts = npmScripts()) {
  const testScripts = [...new Set([COMMANDS.test, COMMANDS.testCi, ...Object.keys(scripts).filter((k) => /^test(?::|$)/.test(k) && !/(?:lint|seed|fixture|data|watch)/.test(k))].filter((s) => typeof s === 'string' && s))]
  // The project's framework command lines: the first word of what its test, build and e2e scripts run (a word that is not a
  // package manager or a plain program), so `<runner> test` and `<runner> build` are known as heavy.
  const runners = [...new Set(Object.entries(scripts).filter(([k]) => /^(?:test|build|e2e)(?::|$)/.test(k)).map(([, body]) => String(body).trim().split(/\s+/)[0]).filter((w) => /^[a-z][\w.-]*$/i.test(w ?? '') && !['npm', 'pnpm', 'yarn', 'npx', 'node', 'sh', 'bash', 'cross-env', 'echo', 'rimraf', 'rm', 'cd', 'tsc'].includes(w)))]
  const suites = [...(Array.isArray(CI_MIRROR) ? CI_MIRROR : []).map((e) => entryOf(e)?.command), ...RELEASE_ONLY].filter(Boolean)
  return { testScripts, runners, lintScripts: [COMMANDS.lint].filter((s) => typeof s === 'string' && s), suites }
}

/** The body of the project's test script (what `npm run test` runs), or ''. */
// Park reasons that are the PC's beyond parkClass: the run's own environment and worktree parks, a git lock file, a
// killed child. Anything else (a check, a fault, an ask, the rounds used up) is the plan's.
const ENV_PARK_RE = /^environment\b|^worktree:|index\.lock|\.lock'?:? File exists|another git process|\b(killed|SIGKILL|SIGTERM)\b/i
/** True when a park reason is the environment's, not the plan's: a run that parks for it runs the plan once more. */
export function isEnvPark(reason) {
  const t = String(reason ?? '')
  return parkClass(t) === 'infra' || ENV_PARK_RE.test(t)
}
/** True when the overlap glob `g` lies wholly inside the append-only files (a literal one, or under a listed folder). */
export function appendOnlyGlob(g, appendOnly) {
  return Boolean(g) && scopeWithoutHotspots([g], appendOnly).length === 0
}
/**
 * The order without the overlaps that lie wholly in append-only files: such a lock edge (`scope overlap: <glob>`) is
 * dropped and the wave lock groups are made again from the edges left. A broad glob that only contains an append-only
 * file (`docs/**` next to the inventory) stays an overlap; so do the dependency edges.
 */
export function withoutAppendOnly(order, appendOnly) {
  const globOf = (e) => /^scope overlap: (.+)$/.exec(String(e?.reason ?? ''))?.[1] ?? null
  const edges = (order.edges ?? []).filter((e) => !(e.lock && appendOnlyGlob(globOf(e), appendOnly)))
  const waveLocks = (order.waves ?? []).map((wave) => {
    const parent = new Map(wave.map((n) => [n, n]))
    const root = (n) => (parent.get(n) === n ? n : root(parent.get(n)))
    const inWave = edges.filter((e) => e.lock && parent.has(e.from) && parent.has(e.to))
    for (const e of inWave) if (root(e.to) !== root(e.from)) parent.set(root(e.to), root(e.from))
    const groups = new Map()
    for (const e of inWave) {
      const r = root(e.from)
      if (!groups.has(r)) groups.set(r, { plans: new Set(), globs: new Set() })
      groups.get(r).plans.add(e.from).add(e.to)
      if (globOf(e)) groups.get(r).globs.add(globOf(e))
    }
    return [...groups.values()].map((x) => ({ plans: [...x.plans].sort(), globs: [...x.globs].sort() }))
  })
  return { edges, waveLocks }
}
function testScriptBody() {
  return String(npmScripts()[COMMANDS.testCi || COMMANDS.test] ?? '')
}
/** The gate's test command as gateCommands writes it (`<pm> run <testCi or test>`), or ''. */
function testCommandOf() {
  const s = COMMANDS.testCi || COMMANDS.test
  return typeof s === 'string' && s ? `${PM} run ${s}` : ''
}
/** The gate's command for a project script (`<pm> run <script>`), as gateCommands writes it, or ''. */
function scriptCommandOf(key) {
  const s = COMMANDS[key]
  return typeof s === 'string' && s ? `${PM} run ${s}` : ''
}
/**
 * A plan's gate list for the diff in `folder`: the project checks and the plan's own commands always, the ciMirror suites
 * its diff touches (a suite that npm run test already runs, or that passed on the same files earlier in this run, is
 * left out). Every decision is a `GATE:` line.
 */
function selectedChecks(l, folder, run, runBranch) {
  let r = selectedChecksAffected(l, folder, run, runBranch)
  // ORCH_WHOLE_SUITES=each keeps the whole suites in every plan gate (the kit's own toy runs of fix rounds use it).
  const deferWhole = RUN_SIZE >= 2 && !l.lite && String(process.env.ORCH_WHOLE_SUITES ?? '').toLowerCase() !== 'each'
  if (!RELEASE_ONLY.length && GATE_TESTS !== 'focused' && !deferWhole) return r
  const changed = git(folder, 'diff', '--name-only', '--no-renames', `origin/${runBranch}...HEAD`).out.split('\n').map((f) => f.trim()).filter(Boolean)
  // gateTests focused: each `focused` suite of orchestrator.suiteTouches runs only the test files the diff needs; the
  // final gate runs it whole (finalWhole). A command a timeout may move to the final gate is listed in `deferrable`.
  if (GATE_TESTS === 'focused') {
    const f = focusedChecks({ checks: r.checks, suites: SUITES, changed, root: folder, registries: REGISTRIES, broadFiles: BROAD_FILES })
    const swapped = r.checks.filter((c) => !f.checks.includes(c))
    r = { ...r, checks: f.checks, lines: [...r.lines, ...f.lines], deferrable: f.checks.filter((c) => !r.checks.includes(c)), finalWhole: swapped }
  }
  // A run of 2+ plans: a whole suite left in the list runs once, in the final gate, unless the diff touches a broad file.
  if (deferWhole) {
    const d = deferWholeSuites({ checks: r.checks, suites: SUITES, testCommand: testCommandOf(), buildCommand: scriptCommandOf('build'), lintCommand: scriptCommandOf('lint'), planOwn: l.own ?? [], changed, broadFiles: BROAD_FILES, runSize: RUN_SIZE })
    if (d.deferred.length || d.lines.length) r = { ...r, checks: d.checks, lines: [...r.lines, ...d.lines], finalWhole: [...(r.finalWhole ?? []), ...d.deferred] }
  }
  return RELEASE_ONLY.length ? withReleaseTests(r, { root: folder, releaseOnly: RELEASE_ONLY, changed }) : r
}
/**
 * The gate list `r` plus one `node --test <files>` of the release-only tests the change needs (lib/affected-tests.mjs
 * releaseTests: the changed tests, the tests beside a changed file, the tests that import it and the tests that run it as
 * a program), with its GATE: line; none needed = `r` and a line that says so. A test that only names a changed file is
 * left to the final gate (`finalTests`); `deferrable` lists the commands a timeout moves to the final gate.
 */
export function withReleaseTests(r, { root, releaseOnly, changed }) {
  const rel = releaseTests({ root, releaseOnly, changed })
  if (!releaseOnly.some((c) => /^node --test\b/.test(String(c).trim()))) return r
  const finalTests = [...new Set([...(r.finalTests ?? []), ...rel.mentionOnly])]
  const mention = rel.mentionOnly.length ? [`GATE: release-only tests — ${rel.mentionOnly.length} more file(s) only name a changed file: the final gate runs them`] : []
  if (!rel.command) return { ...r, finalTests, lines: [...r.lines, 'GATE: release-only tests — none touched by the change', ...mention] }
  if (r.checks.includes(rel.command)) return r
  return { ...r, checks: [...r.checks, rel.command], finalTests, releaseFiles: rel.files, releaseCommand: rel.command, deferrable: [...(r.deferrable ?? []), rel.command], lines: [...r.lines, `GATE: release-only tests — ${rel.files.length} file(s) the change touches: ${rel.command}`, ...mention] }
}
function selectedChecksAffected(l, folder, run, runBranch) {
  const r = selectedChecksFull(l, folder, run, runBranch)
  if (GATE_TESTS !== 'affected') return r
  // C13: the plan's gate runs only the tests its change affects; a test script it cannot narrow, or no affected test: the full suite.
  const testCmd = testCommandOf()
  if (!testCmd || !r.checks.includes(testCmd)) return r
  if (!usesNodeRunner(testScriptBody())) return { ...r, lines: [...r.lines, 'GATE: affected tests — the test script is not `node --test`, the full suite runs'] }
  const changed = git(folder, 'diff', '--name-only', '--no-renames', `origin/${runBranch}...HEAD`).out.split('\n').map((f) => f.trim()).filter(Boolean)
  const cmd = affectedCommand(affectedTests({ root: folder, changed }).files)
  if (!cmd) return { ...r, lines: [...r.lines, 'GATE: affected tests — none found for the changed files, the full suite runs'] }
  return { ...r, checks: r.checks.map((c) => (c === testCmd ? cmd : c)), lines: [...r.lines, `GATE: affected tests — ${cmd.split(' ').length - 2} test file(s) instead of ${testCmd}; the final gate runs the full suite`] }
}
function selectedChecksFull(l, folder, run, runBranch) {
  const mirror = Array.isArray(l.mirror) ? l.mirror : []
  if (!mirror.length && !SUITES.length) return { checks: l.checks, lines: [], keys: {} }
  const changed = git(folder, 'diff', '--name-only', '--no-renames', `origin/${runBranch}...HEAD`).out.split('\n').map((f) => f.trim()).filter(Boolean)
  const sel = selectGate({ commands: mirror, changed, ownCommands: l.always ?? [], testScript: testScriptBody(), cache: readCache(cacheFileOf(ROOT, run)), root: folder, suites: SUITES, testCommand: testCommandOf(), planOwn: l.own ?? [], buildCommand: scriptCommandOf('build'), lintCommand: scriptCommandOf('lint') })
  const drop = new Set(sel.skipped)
  return { checks: l.checks.filter((c) => !drop.has(c)), lines: sel.lines, keys: sel.keys }
}
/** The merge step's checks (orchestrator.mergeChecks): "build" = the build plus the scope check, "full" = the plan's gate. */
function mergeChecksOf(checks) {
  if (MERGE_CHECKS_MODE === 'full') return checks.filter((c) => !/kit-manifest-check|^scope-check \(kit copy\)/.test(c))
  const build = typeof COMMANDS.build === 'string' && COMMANDS.build ? `${PM} run ${COMMANDS.build}` : null
  return build ? [build] : []
}

const FF_RETRY_MS = 5000
/**
 * The merge folder as extendScope and copyPlanToRun use it. `repair` makes a folder git no longer lists again, on the
 * run branch (repairWorktree; nothing without `root`), and installs its packages. `fastForward` moves it to origin's run
 * branch; a git that failed to start, or failed without a word (a real refusal always prints), waits 5 s, repairs and
 * tries once more. `failure` is the sentence for a fast-forward that is still not ok.
 */
function mergeFolderSteps({ root, mergeFolder, runBranch, g, sleep }) {
  let broken = ''
  const repair = () => {
    const r = repairWorktree(root, mergeFolder, runBranch)
    broken = r.ok ? '' : ` — the merge folder could not be repaired: ${r.error}`
    if (!r.repaired) return
    say(`RUN_PLANS: ${r.line}`)
    for (const line of ensureEnv({ folder: mergeFolder, serverRoot: SERVER_ROOT, pm: PM }).lines) say(`RUN_PLANS: ${line}`)
  }
  const merge = () => g(mergeFolder, 'merge', '--quiet', '--ff-only', `origin/${runBranch}`)
  const fastForward = () => {
    const first = merge()
    if (first.status === 0 || (!first.startError && first.err)) return first
    sleep(FF_RETRY_MS)
    repair()
    g(mergeFolder, 'fetch', '--quiet', 'origin')
    return merge()
  }
  const failure = (ff) => {
    const why = `${lastLine(ff.err) || `git merge exit ${ff.status}, no error output`}${broken}`
    return ff.startError ? `git merge --ff-only origin/${runBranch} did not run in the merge folder: ${why}` : `the merge folder does not fast-forward to origin/${runBranch}: ${why}`
  }
  return { repair, fastForward, failure }
}

/**
 * An answer that settles something the plan text says otherwise (KIT-FIXES item 5: the answer raised a limit to 27 kB,
 * the plan still said 20 kB, and the plan parked as "replan needed"): written into the plan's Execution Notes as an
 * amendment that overrides the text above where they differ. Returns { text, added } (added [] when it is there).
 */
export function withAmendment(text, { id, by, question, answer, date = new Date().toISOString().slice(0, 10) }) {
  const flat = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()
  const line = `- Amendment (ask ${id}, answered by the ${by} ${date}): ${flat(question).slice(0, 300)} → ${flat(answer).slice(0, 600)}. This answer overrides the plan text above where they differ.`
  const src = String(text).replace(/\r\n/g, '\n')
  if (src.includes(`- Amendment (ask ${id},`)) return { text: src, added: [] }
  const m = /^## Execution Notes[^\n]*\n/m.exec(src)
  if (m) {
    const at = m.index + m[0].length
    return { text: `${src.slice(0, at)}\n${line}\n${src.slice(at).replace(/^\n/, '')}`, added: [line] }
  }
  return { text: `${src.trimEnd()}\n\n## Execution Notes\n\n${line}\n`, added: [line] }
}
/** True for an answer that is one of the run's own mechanical options, not a decision about the plan's content. */
export const mechanicalAnswer = (answer) => /^(?:approved|park|retry|review again|continue):/i.test(String(answer ?? '').trim())
/**
 * True when an answer is written into the plan as an amendment: a decision about the plan's content, given by the
 * Human. An advisor's answer is an option the builder itself wrote and recommended: as an amendment it would let the
 * builder change its own plan's criteria (the tester reads "this answer overrides the plan text above") with no Human,
 * so it goes only into the builder's task (ANSWER), as every answer did before.
 */
export const amendsPlan = (ask, ans) => ask?.kind !== 'scope' && ans?.by === 'human' && !mechanicalAnswer(ans?.answer)

const SCOPE_PUSH_TRIES = 3
/**
 * A scope answer's paths, added to the plan's ```scope block on the run branch before the plan resumes: one commit in
 * the merge folder, pushed (the gate reads the scope from the run branch; plan-info merges it into the plan branch).
 * One owner for the line (K8): a line origin already holds gets no commit of the run; a push that loses a race (the
 * Planner pushed meanwhile) drops the local commit and tries again on the new origin, up to SCOPE_PUSH_TRIES times; a
 * leftover local scope commit whose lines origin holds is dropped (dropScopeCommitsOnRef) instead of blocking.
 * With `root`, a merge folder git no longer lists is made again first (mergeFolderSteps). `exec` and `sleep` are
 * injectable for tests.
 */
export function extendScope({ mergeFolder, runBranch, planPath, paths, id, run, nnn, root = null, exec = spawnGit, sleep = sleepSync, edit = null, subject = null }) {
  // `edit(text)` → { text, added } and `subject(added)`: another plan change made the same way (an answer amendment).
  const change = edit ?? ((t) => withScopeLines(t, paths))
  const message = subject ?? ((added) => `plan(${nnn}): scope + ${added.join(', ')} — the answer to ask ${id} of run ${run}`)
  const git = gitWith(exec)
  const steps = mergeFolderSteps({ root, mergeFolder, runBranch, g: git, sleep })
  let error = ''
  for (let attempt = 1; attempt <= SCOPE_PUSH_TRIES; attempt++) {
    steps.repair()
    git(mergeFolder, 'fetch', '--quiet', 'origin')
    const ff = steps.fastForward()
    if (ff.status !== 0) {
      // A merge that never ran says nothing about the folder's commits.
      if (ff.startError) return { ok: false, error: steps.failure(ff) }
      const d = dropScopeCommitsOnRef(mergeFolder, `origin/${runBranch}`)
      if (!d.ok) return { ok: false, error: `${steps.failure(ff)} (${d.why})` }
    }
    const file = join(mergeFolder, planPath)
    if (!existsSync(file)) return { ok: false, error: `${planPath} is not on ${runBranch}` }
    const { text, added } = change(readFileSync(file, 'utf8'))
    if (!added.length) return { ok: true, added }
    writeFileSync(file, text)
    for (const step of [['add', '--', planPath], ['commit', '--quiet', '-m', message(added)]]) {
      const r = git(mergeFolder, ...step)
      if (r.status !== 0) return { ok: false, error: `git ${step[0]}: ${lastLine(r.err || r.out)}` }
    }
    const p = git(mergeFolder, 'push', '--quiet', 'origin', `HEAD:refs/heads/${runBranch}`)
    if (p.status === 0) return { ok: true, added }
    error = `git push: ${lastLine(p.err || p.out)}`
    // The push lost: the local commit goes, so the merge folder fast-forwards to the new origin on the next try.
    const back = git(mergeFolder, 'reset', '--quiet', '--keep', 'HEAD~1')
    if (back.status !== 0) return { ok: false, error: `${error}; git reset --keep HEAD~1: ${lastLine(back.err || back.out)}` }
  }
  return { ok: false, error: `${error} (${SCOPE_PUSH_TRIES} tries)` }
}

/**
 * A plan saved on main after the run branch was cut is copied onto the run branch (one commit through the merge folder)
 * instead of a builder asking for it; a plan main changed after the run branch's copy is refreshed from main (ticks
 * and notes kept). { ok, copied } — copied false when the run branch's copy is up to date or main has no plan.
 */
export function copyPlanToRun({ mergeFolder, runBranch, planPath, main = MAIN, nnn, root = null, exec = spawnGit, sleep = sleepSync }) {
  const git = gitWith(exec)
  const steps = mergeFolderSteps({ root, mergeFolder, runBranch, g: git, sleep })
  steps.repair()
  git(mergeFolder, 'fetch', '--quiet', 'origin')
  const onMain = git(mergeFolder, 'show', `origin/${main}:${planPath}`)
  if (onMain.status !== 0) return { ok: true, copied: false }
  let text = `${onMain.out}\n`
  let subject = `plan(${nnn}): copied from ${main} — saved after the run branch was cut`
  const onRun = git(mergeFolder, 'show', `origin/${runBranch}:${planPath}`)
  if (onRun.status === 0) {
    // The run branch has the plan: a plan fixed on main since (a later commit there) follows main — main's text with the
    // run branch's ticks and Execution Notes lines put back (mergePlanFile), as merge-main resolves a plan file.
    const when = (ref) => Number(git(mergeFolder, 'log', '-1', '--format=%ct', ref, '--', planPath).out) || 0
    if (when(`origin/${main}`) < when(`origin/${runBranch}`)) return { ok: true, copied: false }
    const flat = (s) => String(s).replace(/\r\n/g, '\n').trimEnd()
    text = `${flat(mergePlanFile({ ours: onRun.out, theirs: onMain.out }))}\n`
    if (flat(text) === flat(onRun.out)) return { ok: true, copied: false }
    subject = `plan(${nnn}): refreshed from ${main} — changed there after the run branch's copy (ticks and notes kept)`
  }
  const ff = steps.fastForward()
  if (ff.status !== 0) return { ok: false, error: steps.failure(ff) }
  const file = join(mergeFolder, planPath)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
  for (const step of [['add', '--', planPath], ['commit', '--quiet', '-m', subject]]) {
    const r = git(mergeFolder, ...step)
    if (r.status !== 0) return { ok: false, error: `git ${step[0]}: ${lastLine(r.err || r.out)}` }
  }
  const p = git(mergeFolder, 'push', '--quiet', 'origin', `HEAD:refs/heads/${runBranch}`)
  if (p.status !== 0) {
    git(mergeFolder, 'reset', '--quiet', '--keep', 'HEAD~1')
    return { ok: false, error: `git push: ${lastLine(p.err || p.out)}` }
  }
  return { ok: true, copied: true }
}

/**
 * B5: the scope lines of an answered ask, written to the plan on origin/<main> too (one commit made with git plumbing,
 * so the checkout of main is never touched), because the next launch's readiness check reads the plan on main. A line
 * main already holds gets no commit; a push that loses a race is tried again on the new origin. When the checkout of
 * main is the current branch and clean it is fast-forwarded, so the readiness check sees the line. { ok, added }.
 */
export function extendScopeOnMain({ root, planPath, paths, id, run, nnn, main = MAIN, sleep = sleepSync, edit = null, subject = null }) {
  const change = edit ?? ((t) => withScopeLines(t, paths))
  const message = subject ?? ((added) => `plan(${nnn}): scope + ${added.join(', ')} — the answer to ask ${id} of run ${run}`)
  const g = (args, extra = {}) => {
    const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', env: { ...process.env, ...extra.env }, input: extra.input, maxBuffer: 64 * 1024 * 1024 })
    return { status: r.status ?? 1, out: String(r.stdout ?? '').trim(), err: String(r.stderr ?? '').trim() }
  }
  let error = ''
  for (let attempt = 1; attempt <= SCOPE_PUSH_TRIES; attempt++) {
    const f = g(['fetch', '--quiet', 'origin'])
    if (f.status !== 0) return { ok: false, error: `git fetch: ${lastLine(f.err)}` }
    const onMain = g(['show', `origin/${main}:${planPath}`])
    if (onMain.status !== 0) return { ok: true, added: [] }
    const { text, added } = change(`${onMain.out}\n`)
    if (!added.length) return { ok: true, added }
    const blob = g(['hash-object', '-w', '--stdin'], { input: text })
    const index = join(tmpdir(), `orch-main-scope-${process.pid}.index`)
    const idx = { env: { GIT_INDEX_FILE: index } }
    let commit = ''
    try {
      const steps = [['read-tree', `origin/${main}`], ['update-index', '--cacheinfo', `100644,${blob.out},${planPath}`]]
      for (const s of steps) {
        const r = g(s, idx)
        if (r.status !== 0) return { ok: false, error: `git ${s[0]}: ${lastLine(r.err)}` }
      }
      const tree = g(['write-tree'], idx)
      const c = g(['commit-tree', tree.out, '-p', `origin/${main}`, '-m', message(added)])
      if (tree.status !== 0 || c.status !== 0) return { ok: false, error: `git commit-tree: ${lastLine(c.err || tree.err)}` }
      commit = c.out
    } finally {
      rmSync(index, { force: true })
    }
    const p = g(['push', '--quiet', 'origin', `${commit}:refs/heads/${main}`])
    if (p.status === 0) {
      const cur = g(['rev-parse', '--abbrev-ref', 'HEAD']).out
      if (cur === main && !g(['status', '--porcelain', '--untracked-files=no']).out) g(['merge', '--quiet', '--ff-only', `origin/${main}`])
      return { ok: true, added }
    }
    error = `git push: ${lastLine(p.err)}`
    sleep(1000)
  }
  return { ok: false, error: `${error} (${SCOPE_PUSH_TRIES} tries)` }
}

/** After the builder: no uncommitted file, at least one commit beyond the run branch, and the branch on origin. */
function landBranch(wt, branch, runBranch) {
  // The tester's proof scripts a fix round copied in: never part of the work.
  if (!git(wt, 'ls-files', '--', TEST_DIR).out) rmSync(join(wt, TEST_DIR), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  const dirty = git(wt, 'status', '--porcelain').out.split('\n').filter((l) => l && !/^\?\? \.worktree-/.test(l) && !l.endsWith('.claude/gate-receipt.json'))
  if (dirty.length) return { why: `builder left uncommitted files: ${dirty.map((l) => l.slice(3)).slice(0, 5).join(', ')}`, findings: [{ id: 'commit-1', file: dirty[0].slice(3), line: 1, rule: 'uncommitted work', reasoning: 'commit the files you changed (named paths) or remove them', severity: 'blocker' }] }
  const ahead = Number(git(wt, 'rev-list', '--count', `origin/${runBranch}..HEAD`).out) || 0
  if (!ahead) return { why: 'builder committed nothing', escalate: true }
  const p = git(wt, 'push', '--quiet', '-u', 'origin', branch)
  if (p.status !== 0) return { why: `git push -u origin ${branch} failed: ${lastLine(p.err)}` }
  return null
}

/**
 * The checks of `checks` the builder leaves to the gate — one named in `releaseOnly`, or one a plan or
 * final gate took over `limitSec` (`rows`: calls.csv rows, gateRows()). The plan's own [auto] commands (`own`) stay
 * with the builder. Commands compare with quotes and repeated spaces dropped.
 */
export function slowChecks(checks, { releaseOnly = [], rows = [], own = [], limitSec = SLOW_CHECK_SEC } = {}) {
  const key = (c) => collapse(String(c ?? '').replace(/["']/g, ''))
  const rel = new Set(releaseOnly.map(key))
  const secs = new Map()
  for (const r of rows) {
    const m = /^(?:final )?gate: (.+)$/.exec(String(r?.stage ?? ''))
    if (m) secs.set(key(m[1]), Math.max(secs.get(key(m[1])) ?? 0, Number(r.seconds) || 0))
  }
  const cmds = (Array.isArray(checks) ? checks : []).map((c) => (typeof c === 'string' ? c : c?.command)).filter(Boolean)
  return cmds.filter((c) => !own.includes(c) && (rel.has(key(c)) || (secs.get(key(c)) ?? 0) > limitSec))
}
/** Every gate row of the calls.csv of each run under `root`'s .claude/orchestrator-runs (an unreadable file is left out). */
export function gateRows(root = ROOT) {
  const dir = join(root, '.claude', 'orchestrator-runs')
  let runs = []
  try { runs = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) } catch { return [] }
  return runs.flatMap((r) => {
    try { return parseCalls(readFileSync(join(dir, r, 'calls.csv'), 'utf8')).filter((x) => /^(?:final )?gate: /.test(String(x.stage ?? ''))) } catch { return [] }
  })
}

/**
 * The builder's task, in the workflow's KEY: value shape, with the Human's two hard limits. LESSONS holds only the lines that
 * apply to this plan (lib/lesson-rules.mjs lessonsFor): the always-read ones and the scoped ones whose globs meet the plan's
 * Read-Write Scope; a legacy single-event line never.
 */
/**
 * The look and the page recipe of a plan that builds UI: { DESIGN, PAGE_RECIPE } for the builder's task, or {} when the
 * project names no design docs or the plan builds no UI (no `Page recipe:` line and no component path in its scope).
 * PAGE_RECIPE carries each named recipe's rule, pieces and states (lib/page-recipe.mjs) so a new panel or page is built
 * from them, not as a bare container.
 */
export function designTask({ root = ROOT, planText = '', scope = [], docs = DESIGN_DOCS, isUi = uiFileMatcher(DESIGN_SETTINGS.componentFiles) } = {}) {
  const read = (p) => { try { return p ? readFileSync(join(root, p), 'utf8') : null } catch { return null } }
  const docText = read(docs.recipes)
  const recipe = docText === null ? [] : recipeTaskLines({ planText, docText, docPath: docs.recipes })
  const uiScope = scope.some((g) => isUi(String(g).replace(/\*+/g, 'x')) || /\.(html|scss|css|vue|svelte|tsx|jsx)$/i.test(String(g)))
  if (!recipe.length && !uiScope) return {}
  return { DESIGN: docs.look && read(docs.look) !== null ? docs.look : undefined, PAGE_RECIPE: recipe.length ? recipe : undefined }
}

export function builderPrompt({ RUN, RUN_BRANCH, ctx, l, LESSONS, builderTests = BUILDER_TESTS, releaseOnly = RELEASE_ONLY, gateRows = [], ui = null, layout = [], design = {} }) {
  const lessons = lessonsFor(LESSONS ?? [], l.scope ?? [], { stage: 'build' })
  const task = (o) => Object.entries(o).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join('\n')
  // focused: the whole suites go to GATE_SUITES (the gate runs them after the builder); the gate's own list is unchanged.
  const split = splitBuilderChecks(l.checks, { mode: builderTests, testScripts: [COMMANDS.test, COMMANDS.testCi].filter(Boolean), lintScripts: [COMMANDS.lint].filter(Boolean) })
  // The slow checks (release-only, or over SLOW_CHECK_SEC in a gate) go to LEFT_TO_GATE: the gate runs them.
  const slow = slowChecks(split.checks, { releaseOnly, rows: gateRows, own: l.own ?? [] })
  const checks = split.checks.filter((c) => !slow.includes(typeof c === 'string' ? c : c?.command))
  // A fix round (RC7): only the findings, and only the tests of the files the fix touches, once; the gate runs the rest.
  const fixFocused = ctx.mode === 'fix' && /^[0-9a-f]{40}$/.test(String(ctx.fixBase ?? ''))
  return [
    `Build plan ${ctx.nnn} of orchestrator run ${RUN} (mode: ${ctx.mode}). Follow your instructions (.claude/agents/orch-builder.md) and docs/agent/agent-roles.md.`,
    task({
      PLAN: l.path, BRANCH: ctx.info.branch, WORKTREE: ctx.wt.path, RUN_BRANCH, MODE: ctx.mode, TIER: ctx.tier, ROUND: ctx.round, CHECKS: checks,
      LEFT_TO_GATE: slow.length ? slow : undefined,
      GATE_SUITES: split.suites.length ? split.suites : undefined,
      FOCUSED_TESTS: fixFocused ? `node scripts/lib/builder-tests.mjs --base ${ctx.fixBase}` : split.suites.length ? `node scripts/lib/builder-tests.mjs --base origin/${RUN_BRANCH}` : undefined,
      FINDINGS: ctx.mode === 'fix' && ctx.findings.length ? ctx.findings : undefined, HANDOFF: ctx.mode === 'handoff' || ctx.mode === 'resume' ? ctx.handoff : undefined, LESSONS: lessons.length ? lessons : undefined,
      ANSWER: ctx.answer ?? undefined,
      // The `layout:` lines (one per breakpoint) of the families the plan's Reuse Check names: how each must look at each width.
      LAYOUT: layout.length ? layout : undefined,
      // The project's look (reuse.designDoc) and the plan's page recipes with their pieces and states (reuse.pageRecipesDoc).
      DESIGN: design.DESIGN, PAGE_RECIPE: design.PAGE_RECIPE,
      // The approved mockups (docs/agent/mockups.md), read from the main folder: this one may not hold them.
      MOCKUPS: l.mockups?.state === 'approved' ? l.mockups.rows.map((r) => ({ page: r.page, file: join(ROOT, r.file).replace(/\\/g, '/'), covers: r.covers, does: r.does })) : undefined,
    }),
    ctx.answer ? `Your plan's question ${ctx.answer.id} was answered by the ${ctx.answer.by}: follow ANSWER.answer. It settles the stop that raised the question; the plan, its scope and the hard limits still hold.` : '',
    split.suites.length ? 'Never run a GATE_SUITES command (a whole test suite, lint): the shell hook refuses it and the gate runs it whole after you. Run only the tests of your own change (FOCUSED_TESTS lists them); list each GATE_SUITES entry in checksRun as not-run. A command that failed the same way three times is not run a fourth: return status "blocked" with its output.' : '',
    slow.length && !fixFocused ? `Run every CHECKS entry. Do not run the LEFT_TO_GATE checks (slow: release-only, or over ${SLOW_CHECK_SEC} s in a gate): the gate runs them after you; list each in checksRun as not-run.` : '',
    layout.length ? 'Follow every LAYOUT line: it says how that family must look at that breakpoint (phone, tablet, desktop …); a UI that breaks one is a failed check, not a style choice.' : '',
    design.DESIGN ? `Before you style anything, read DESIGN (${design.DESIGN}): its surfaces, engine classes and dialog rules are the look; where a later section of it overrides an earlier one, the later one holds.` : '',
    design.PAGE_RECIPE ? 'Build each page or panel the plan adds from its PAGE_RECIPE line: use the pieces it lists under "built from" (header, panels with their title row and actions, empty state) and give it every state it lists. A container with no title, content or actions is not a finished piece.' : '',
    l.mockups?.state === 'approved' ? 'MOCKUPS are what the Human approved: open each file and build that look and what its controls do, from the project\'s own pieces and tokens, never by pasting its markup. A shared piece it draws differently from the app stays as the app has it.' : '',
    l.mockups && l.mockups.state !== 'off' ? 'Never stop or ask for a design. When something people see has no approved mockup, or cannot be built as drawn, use the closest existing piece, go on, and say in decisions what you added and why (`behaviour: [design] …`): the Human sees it as a card at the end.' : '',
    ui ? uiSpecTask({ nnn: ctx.nnn, branch: ctx.info.branch, specCommand: UI_SPEC, seedCommand: UI_SEED, ...ui }) : '',
    `HARD LIMITS (the Human's; an open choice that would break one is a blocker, not a default): ${HARD_LIMITS.join(' ')}`,
    `Push with git push -u origin ${ctx.info.branch} — never a bare git push (the branch tracks its own remote branch, never the run branch).`,
    fixFocused ? `Fix exactly the FINDINGS and nothing else. Then run only the tests FOCUSED_TESTS lists (the test files of what your fix changed since ${String(ctx.fixBase).slice(0, 7)}), once — not the whole CHECKS list and not the same test again: the gate runs every check after you. Commit and push your branch at once; list the CHECKS you did not run in checksRun as not-run.`
      : ctx.mode === 'fix' ? 'Fix exactly the FINDINGS, rerun the checks, commit and push your branch.' : '',
    ctx.mode === 'handoff' && ctx.keptWork ? 'You are a fresh builder: the branch keeps the earlier commits. Read the HANDOFF file and the plan, and do only the Done-when items left undone.' : '',
    ctx.mode === 'handoff' && !ctx.keptWork ? 'You are a fresh builder: the folder is back at the plan branch\'s base. Read the HANDOFF file and the plan, rerun the failing check first, and re-implement the plan from the base.' : '',
    ctx.mode === 'resume' ? 'You continue an attempt that stopped (not for its own code): the branch holds its saved commits and the packages are installed. Read the HANDOFF file and git diff against the run branch, tick the plan\'s sub-tasks they finish, and continue from there.' : '',
    ctx.mode === 'first' && ctx.wt.resumed ? `The branch already has ${ctx.wt.resumed} commit(s) from an earlier attempt, and the packages are installed: read git diff against the run branch, tick the plan's sub-tasks they finish, and continue from there.` : '',
    'Return only your JSON result.',
  ].filter(Boolean).join('\n\n')
}

/**
 * A throwaway copy of commit `head` for the tester: `fn(folder)` runs in it and it is removed after. Removing it never
 * changes an outcome: on Windows a child may hold a handle for a moment, so the removal retries for about 5 s and then only
 * warns, and an old folder that cannot be removed at the start makes this one use a fresh name (-<n>).
 */
export async function inTestFolder({ run, name, head, fn }, { git: g = git, rm = rmSync, exists = existsSync, retry = { maxRetries: 10, retryDelay: 500 } } = {}) {
  const base = join(dirname(ROOT), `${ROOT.split(/[\\/]/).pop()}-orch-test-${run}-${name}`)
  const remove = (f) => {
    try {
      g(ROOT, 'worktree', 'remove', '--force', f)
      if (exists(f)) rm(f, { recursive: true, force: true, ...retry })
    } catch (e) { say(`RUN_PLANS: test folder left behind: ${f} (${e?.code ?? e?.message ?? e})`) }
  }
  if (exists(base)) remove(base)
  let folder = base
  for (let n = 1; exists(folder) && n < 100; n++) folder = `${base}-${n}`
  const add = g(ROOT, 'worktree', 'add', '--quiet', '--detach', folder, head)
  if (add.status !== 0) throw new Error(`test folder: git worktree add: ${lastLine(add.err)}`)
  try { return await fn(folder) } finally { remove(folder) }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  main().then((code) => process.exit(code), (e) => {
    console.error(`RUN_PLANS: crashed — ${e?.stack ?? e}`)
    process.exit(1)
  })
}
