/**
 * Scope check — enforces a plan's Read-Write Scope for Workers. Shared by
 * scope-guard.sh (PreToolUse), ship-prep.mjs and take-plan.mjs.
 * See plans/326-planner-worker-workflow.plan.md.
 *
 * Usage:
 *   node scripts/scope-check.mjs --file=<path> [--plan=<path>]
 *   node scripts/scope-check.mjs --diff=<base> [--plan=<path>]
 *   node scripts/scope-check.mjs --overlap --plan=<path>
 *   node scripts/scope-check.mjs --drift [--plan=<path>]
 *   node scripts/scope-check.mjs --arch --plan=<path>                   (BLOCK)
 *   node scripts/scope-check.mjs --arch --diff=<base> [--plan=<path>]   (WARN, exit 0)
 *   node scripts/scope-check.mjs --deps --plan=<path>
 *   node scripts/scope-check.mjs --tags --plan=<path>
 *   node scripts/scope-check.mjs --tests --plan=<path>
 *   node scripts/scope-check.mjs --reuse --plan=<path> [--diff=<base>]   (REUSE: ok | missing | bad | skipped; exit 1 on missing or bad)
 *   node scripts/scope-check.mjs --adopt --plan=<path>                   (ADOPT: ok | missing | bad | skipped; exit 1 on missing or bad)
 *
 *   node scripts/scope-check.mjs --defaults --plan=<path>                (DEFAULTS: ok | missing | bad | card missing | skipped; exit 1 on a problem)
 *   node scripts/scope-check.mjs --caused-by --plan=<path>               (CAUSED_BY: ok | missing | bad | skipped; exit 1 on missing or bad)
 *   node scripts/scope-check.mjs --recipe --plan=<path>                  (RECIPE: ok | bad | skipped; exit 1 on bad)
 *
 *   node scripts/scope-check.mjs --mockups --plan=<path>                 (MOCKUPS: ok | waiting | missing | bad | skipped; exit 1 on missing and bad)
 * --recipe checks the plan's `Page recipe:` lines against reuse.pageRecipesDoc (scripts/lib/page-recipe.mjs): each id
 * is a recipe of the doc or `new`; `none` says `no screen: <why>`. A plan with no line passes here; the gate check
 * scripts/lib/checks/page-recipe.mjs asks for one when the branch adds a component.
 *
 * --diff also prints "SCOPE: test-out <path>" (exit 1) for a changed test file that no scope line naming a test
 * location lists (a broad folder glob such as tools/** does not list the tests under it).
 *
 * A path matching ownership.upstreamPaths (kit.config.json) is never in scope: --file prints "SCOPE: upstream <path>".
 *
 * --plan defaults to the active slot's .worktree-plan, else (outside a slot) the plan a numbered branch
 * names (feat/NNN-<slug>). Exit 1 on a missing
 * plan / scope block, on --file/--diff finding an out-of-scope file, on
 * --overlap finding a shared glob with another active plan, or on --drift
 * finding an in-scope commit since the plan's Snapshot (or, without one, since
 * the commit that added the plan).
 *
 * --deps checks the plan declares what it needs first: "DEPENDS_ON: ok" (exit 0) when it has a "Depends-on:" line
 * ("Depends-on: none" counts), "DEPENDS_ON: missing" (exit 1) when it has none — legacy prose prerequisites are still
 * read by plan-order and take-plan, but a new plan says it in the header (scripts/lib/plan-deps.mjs).
 *
 * --tags is the save-plan shape lint for Done-when tags (scripts/lib/done-when.mjs): "DONE_WHEN_TAGS: ok" (exit 0)
 * when every Done-when item starts with [auto], [ui] or [human]; else one line per bad item (no tag, an unclosed
 * "[ui", a wrong spelling such as "[UI]") and exit 1. An [auto] command the run may not run (run-plans.mjs
 * checkProblem: not a package.json script, node tools/… or scripts/…, node --test <files>) is a bad line too.
 *
 * --tests is the save-plan shape lint for test locations (scripts/lib/scope-tests-lint.mjs): when the scope names code
 * and no scope line names a test location it prints "SCOPE_TESTS: warn" and the code lines; "SCOPE_TESTS: ok" when a
 * test location is named; "SCOPE_TESTS: skipped (docs only)" / "(no scope)". A warning, never an error: always exit 0.
 *
 * --arch reads the architecture invariants registry (docs/brain/invariants.md; see
 * scripts/lib/invariants.mjs). With --plan: exit 1 when the plan's scope touches an
 * invariant that has no "## Architecture Impact" entry, or a deviation/changes entry
 * lacks "Arch-approved: Human" or a valid ADR; a plan numbered below "Enforced from plan:"
 * without the section prints "ARCH: skipped (grandfathered)". With --diff: print
 * "ARCH: warn …" lines for touched invariants the active plan doesn't cover and for
 * "Human decision" notes that name no INV-n / ADR; always exit 0. No registry file:
 * "ARCH: skipped (no registry)", exit 0. --registry=<path> overrides the file (tests).
 */
import { readFileSync, existsSync } from 'fs'
import { execFileSync } from 'child_process'
import { resolve, dirname, join, relative, isAbsolute } from 'path'
import { fileURLToPath } from 'url'
import picomatch from 'picomatch'
import { activePlanPath, branchPlanPath } from './lib/slot.mjs'
import { extractScopeGlobs, testRefusals, isSiblingTest, bareLineReason } from './lib/plan-scope.mjs'
import { listOpenPlans, OPEN_PLAN_DIRS } from './lib/plan-paths.mjs'
import { parseDependsOn, parseProsePrerequisites } from './lib/plan-deps.mjs'
import { causedByCheck } from './lib/caused-by.mjs'
import { planRecipes, recipeLineProblems } from './lib/page-recipe.mjs'
import { doneWhenTagProblems } from './lib/done-when.mjs'
import { scopeTestsLint } from './lib/scope-tests-lint.mjs'
import { runReuseCheck } from './lib/reuse-check.mjs'
import { runAdoptCheck } from './lib/adopt-check.mjs'
import { runDefaultsCheck } from './lib/product-defaults.mjs'
import { parseInvariants, checkPlanArch, diffArchWarnings, decisionWithoutAdr, parseAddedLines } from './lib/invariants.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(__dirname, '..')

// Append-only hotspots (Planner-Worker rules): every plan may touch
// these regardless of its own Read-Write Scope, but must never remove or
// rewrite an existing entry — only add to them.
// project.i18nFile may be one file, a glob (src/locales/**) or a folder (src/locales/ = everything under it).
const HOTSPOTS = [
  '',
  'src/styles.scss', 'src/app/app.routes.ts'
].filter(Boolean) // an unset key renders '' (a project with no i18n file or hotspots)
  .map((p) => (p.endsWith('/') ? `${p}**` : p))

// Regenerated by kit scripts (kit-sync --apply re-records .kit/install.json, kit-owned.mjs --write, the manifest
// tools): never a decision for the Human, and never outside a plan's scope.
const GENERATED = [
  '.kit/install.json',
  'docs/workflow-kit/kit-owned.json',
  'docs/workflow-kit/manifest.json',
  'docs/workflow-kit/manifest.md'
]

// Upstream-owned paths (ownership.upstreamPaths, the upstream-owned layer): another repo owns them, so no plan may
// write them, even one that lists them. A list of globs (a string = one glob); empty = none.
const UPSTREAM = [].concat([]).filter(Boolean)
  .map((p) => (p.endsWith('/') ? `${p}**` : p))
const isUpstream = UPSTREAM.length ? picomatch(UPSTREAM, { dot: true }) : () => false

// Shared files most plans append to: a commit there is not drift for this plan.
const DRIFT_NOISE = [...HOTSPOTS, ...GENERATED, 'AGENTS.md', 'CHANGELOG.md', 'docs/brain/index.md']

function fail(message) {
  console.error(`SCOPE_CHECK: ${message}`)
  process.exit(1)
}

function parseArgs(argv) {
  const out = {}
  for (const arg of argv) {
    if (!arg.startsWith('--')) continue
    const eq = arg.indexOf('=')
    if (eq >= 0) out[arg.slice(2, eq)] = arg.slice(eq + 1)
    else out[arg.slice(2)] = true
  }
  return out
}

function git(cmdArgs) {
  try {
    return execFileSync('git', cmdArgs, { cwd: repoRoot, encoding: 'utf8' }).replace(/\r?\n+$/, '')
  } catch {
    return ''
  }
}

function normalize(p) {
  return String(p).replace(/\\/g, '/')
}

function readPlanFile(planPath) {
  const abs = isAbsolute(planPath) ? planPath : join(repoRoot, planPath)
  if (!existsSync(abs)) fail(`plan not found: ${planPath}`)
  return readFileSync(abs, 'utf8')
}

function extractField(planText, name) {
  const m = planText.match(new RegExp(`^${name}:\\s*(\\S+)`, 'm'))
  return m ? m[1] : null
}

function resolvePlanPath(args) {
  if (args.plan) return normalize(args.plan)
  // A slot's .worktree-plan; outside a slot, the plan a numbered branch names (feat/NNN-<slug> -> plans/NNN-*.plan.md).
  const active = activePlanPath() ?? branchPlanPath(git(['branch', '--show-current']))
  if (!active) fail('no --plan given, no active plan for this slot (.worktree-plan missing) and no plan named by the branch')
  return normalize(active)
}

function buildMatcher(planPath) {
  const planText = readPlanFile(planPath)
  const scopeGlobs = extractScopeGlobs(planText)
  if (!scopeGlobs) fail(`${planPath} has no readable scope under "## Read-Write Scope" (need a \`\`\`scope block or a **Scope:** list of \`globs\`)`)

  const alwaysAllowed = [
    planPath,
    '.claude/sessions/**',
    '.worktree-*',
    'docs/brain/**', // the merge gate's brain capture appends here
    ...HOTSPOTS,
    ...GENERATED
  ]

  const allowed = [...alwaysAllowed, ...scopeGlobs]
  const inScope = picomatch(allowed, { dot: true })
  // A test file next to a file the scope covers is in scope; the test-file gate still checks it.
  const isMatch = (f) => inScope(f) || isSiblingTest(f, scopeGlobs, (g) => picomatch(g, { dot: true }))
  return { isMatch, planText, scopeGlobs }
}

function changedFiles(base) {
  // --no-renames: a moved-away file is listed under its old path too (a renamed test file is still a changed test file).
  const ranged = git(['diff', '--name-only', '--no-renames', `${base}...HEAD`])
  const staged = git(['diff', '--name-only', '--no-renames', '--cached'])
  const unstaged = git(['diff', '--name-only', '--no-renames'])
  const untracked = git(['ls-files', '--others', '--exclude-standard'])

  const all = new Set()
  for (const block of [ranged, staged, unstaged, untracked]) {
    for (const line of block.split('\n')) {
      const t = line.trim()
      if (t) all.add(normalize(t))
    }
  }
  return [...all]
}

function cmdFile(args) {
  const planPath = resolvePlanPath(args)
  const { isMatch } = buildMatcher(planPath)
  // Hooks pass absolute paths (C:\...\file); scope globs are repo-relative.
  const raw = normalize(args.file)
  const file = isAbsolute(raw) ? normalize(relative(repoRoot, raw)) : raw

  if (isUpstream(file)) {
    console.error(`SCOPE: upstream ${file}`)
    process.exit(1)
  }
  if (isMatch(file)) {
    console.log(`SCOPE: ok ${file}`)
    process.exit(0)
  }
  console.error(`SCOPE: out ${file}`)
  process.exit(1)
}

function cmdDiff(args) {
  const planPath = resolvePlanPath(args)
  const { isMatch, scopeGlobs } = buildMatcher(planPath)
  const files = changedFiles(args.diff)
  const out = files.filter(f => isUpstream(f) || !isMatch(f))
  // A test file inside the scope only through a broad glob: the scope must name a test location. The test lines are read
  // from the plan as the base ref holds it, never from the branch's own copy: a builder that adds a test glob to its
  // own scope block must not approve its own test edits. A plan not on the base falls back to the working copy.
  const onBase = git(['show', `${args.diff}:${planPath}`])
  const baseGlobs = (onBase && extractScopeGlobs(onBase)) || scopeGlobs
  const testOut = testRefusals(files.filter(f => !out.includes(f)), baseGlobs, (g) => picomatch(g, { dot: true }))

  if (!out.length && !testOut.length) {
    console.log('SCOPE: ok')
    return
  }
  if (out.length) {
    console.log('SCOPE: out')
    for (const f of out) console.log(`  ${f}${isUpstream(f) ? ' (upstream-owned: ownership.upstreamPaths)' : ''}`)
  }
  // The reason goes to stderr: ship-prep reads every stdout line as a path.
  for (const { file: f, reason } of testOut) {
    console.log(`SCOPE: test-out ${f}`)
    console.error(`SCOPE_CHECK: ${reason}`)
  }
  process.exit(1)
}

function cmdOverlap(args) {
  if (!args.plan) fail('--overlap requires --plan=<path>')
  const planPath = normalize(args.plan)
  const { scopeGlobs } = buildMatcher(planPath)

  const siblingFiles = listOpenPlans(repoRoot)

  const overlaps = []
  for (const other of siblingFiles) {
    if (other === planPath) continue
    const otherText = readFileSync(join(repoRoot, other), 'utf8')
    if (extractField(otherText, 'Status') !== 'active') continue
    const otherGlobs = extractScopeGlobs(otherText)
    if (!otherGlobs) continue
    const shared = scopeGlobs.filter(g => otherGlobs.includes(g))
    if (shared.length) overlaps.push({ plan: other, globs: shared })
  }

  if (!overlaps.length) {
    console.log('OVERLAP: none')
    return
  }
  console.log('OVERLAP:')
  for (const o of overlaps) console.log(`  ${o.plan}: ${o.globs.join(', ')}`)
  process.exit(1)
}

function cmdDrift(args) {
  const planPath = resolvePlanPath(args)
  const planText = readPlanFile(planPath)
  let snapshot = extractField(planText, 'Snapshot')
  if (!snapshot) {
    // No Snapshot line: the commit that added the plan on main is the next best baseline.
    snapshot = git(['log', '--diff-filter=A', '-1', '--format=%H', 'origin/main', '--', planPath])
    if (!snapshot) fail(`${planPath} has no "Snapshot:" line and is not on origin/main`)
    console.log(`SCOPE_CHECK: no "Snapshot:" line - checking drift since the commit that added the plan (${snapshot.slice(0, 8)})`)
  }

  const scopeGlobs = extractScopeGlobs(planText)
  if (!scopeGlobs) fail(`${planPath} has no readable scope under "## Read-Write Scope" (need a \`\`\`scope block or a **Scope:** list of \`globs\`)`)

  // Hotspots, generated files and shared append-only docs are touched by every plan — a commit
  // there from someone else's work isn't drift for this plan.
  const pathspecs = scopeGlobs.filter(g => !DRIFT_NOISE.includes(g)).map(g => `:(glob)${g}`)
  const out = pathspecs.length ? git(['log', '--oneline', `${snapshot}..origin/main`, '--', ...pathspecs]) : ''

  if (!out) {
    console.log('REALITY: clean')
    return
  }
  console.log('REALITY: drift')
  console.log(out)
  process.exit(1)
}

function readRegistry(args) {
  const path = normalize(args.registry || 'docs/brain/invariants.md')
  const abs = isAbsolute(path) ? path : join(repoRoot, path)
  if (!existsSync(abs)) {
    if (args.registry) fail(`invariants registry not found: ${path}`)
    console.log('ARCH: skipped (no registry)')
    process.exit(0)
  }
  return parseInvariants(readFileSync(abs, 'utf8'))
}

function cmdArchPlan(args) {
  const planPath = normalize(args.plan)
  const planText = readPlanFile(planPath)
  const registry = readRegistry(args)
  const scopeGlobs = extractScopeGlobs(planText)
  if (!scopeGlobs) fail(`${planPath} has no readable scope under "## Read-Write Scope" (need a \`\`\`scope block or a **Scope:** list of \`globs\`)`)
  const { ok, lines } = checkPlanArch({
    planPath,
    planText,
    scopeGlobs,
    registry,
    trackedFiles: git(['ls-files']).split('\n').filter(Boolean),
    adrExists: (p) => existsSync(join(repoRoot, p))
  })
  for (const l of lines) (ok ? console.log : console.error)(l)
  process.exit(ok ? 0 : 1)
}

// Added lines (with line numbers) in plan files since the merge base with <base>.
function addedDecisionLines(base) {
  const mergeBase = git(['merge-base', base, 'HEAD']) || base
  const specs = [...OPEN_PLAN_DIRS.map(d => `:(glob)${d}/*.plan.md`)]
  const added = parseAddedLines(git(['diff', '-U0', '--no-color', mergeBase, '--', ...specs]))
  const untracked = git(['ls-files', '--others', '--exclude-standard', '--', ...specs]).split('\n').filter(Boolean)
  for (const f of untracked) {
    readFileSync(join(repoRoot, f), 'utf8').split(/\r?\n/).forEach((text, i) => added.push({ file: normalize(f), line: i + 1, text }))
  }
  return added
}

function cmdArchDiff(args) {
  const registry = readRegistry(args)
  const planPath = args.plan ? normalize(args.plan) : activePlanPath()
  const planAbs = planPath ? join(repoRoot, planPath) : null
  const planText = planAbs && existsSync(planAbs) ? readFileSync(planAbs, 'utf8') : null
  const lines = [
    ...diffArchWarnings({ changedFiles: changedFiles(args.diff), registry, planText }),
    ...decisionWithoutAdr(addedDecisionLines(args.diff))
  ]
  console.log(lines.length ? lines.join('\n') : 'ARCH: ok (diff)')
}

function cmdDeps(args) {
  if (!args.plan || args.plan === true) fail('--deps requires --plan=<path>')
  const planPath = normalize(args.plan)
  const planText = readPlanFile(planPath)
  const deps = parseDependsOn(planText)
  if (deps === null) {
    const prose = parseProsePrerequisites(planText)
    console.log('DEPENDS_ON: missing')
    console.log(`  ${planPath} has no "Depends-on:" header line - add one under Status: (e.g. "Depends-on: 007, 012" or "Depends-on: none")${prose.length ? `; its prose names plan(s) ${prose.join(', ')}` : ''}`)
    process.exit(1)
  }
  console.log(`DEPENDS_ON: ok${deps.length ? ` (${deps.join(', ')})` : ' (none)'}`)
}

// A fix plan names the plan whose merge caused its bug (scripts/lib/caused-by.mjs); finish counts it as a Checker miss.
function cmdCausedBy(args) {
  if (!args.plan || args.plan === true) fail('--caused-by requires --plan=<path>')
  const planPath = normalize(args.plan)
  const planText = readPlanFile(planPath)
  const nnn = /(?:^|[\\/])(\d{1,4})-[^\\/]*\.plan\.md$/.exec(planPath)?.[1] ?? /^# Plan (\d{1,4})\b/m.exec(planText)?.[1] ?? ''
  const r = causedByCheck(planText, nnn)
  console.log(r.line)
  if (r.status === 'missing' || r.status === 'bad') process.exit(1)
}

// The plan's `Page recipe:` lines name real recipes (scripts/lib/page-recipe.mjs); the gate asks for a line when needed.
const PAGE_RECIPES_DOC = "" || ''
function cmdRecipe(args) {
  if (!args.plan || args.plan === true) fail('--recipe requires --plan=<path>')
  const planPath = normalize(args.plan)
  const doc = args.doc && args.doc !== true ? args.doc : PAGE_RECIPES_DOC
  const docAbs = doc && (isAbsolute(doc) ? doc : join(repoRoot, doc))
  if (!doc || !existsSync(docAbs)) {
    console.log('RECIPE: skipped (no page recipes doc: reuse.pageRecipesDoc)')
    return
  }
  const planText = readPlanFile(planPath)
  const problems = recipeLineProblems({ planText, docText: readFileSync(docAbs, 'utf8'), docPath: doc })
  if (problems.length) {
    console.log('RECIPE: bad')
    for (const p of problems) console.log(`  ${planPath} ${p}`)
    process.exit(1)
  }
  const ids = planRecipes(planText).map((r) => r.id)
  console.log(`RECIPE: ok${ids.length ? ` (${ids.join(', ')})` : ' (no Page recipe line)'}`)
}

// A plan that changes what people see brings its mockups (lib/mockups.mjs). Waiting for the Human's yes does not block the
// save: the approval line is written into the saved plan.
async function cmdMockups(args) {
  if (!args.plan || args.plan === true) fail('--mockups requires --plan=<path>')
  const { checkLine } = await import('./mockups.mjs')
  const r = checkLine(repoRoot, normalize(args.plan))
  console.log(r.line)
  if (r.state === 'missing' || r.state === 'bad') process.exit(1)
}

async function cmdTags(args) {
  if (!args.plan || args.plan === true) fail('--tags requires --plan=<path>')
  const planPath = normalize(args.plan)
  const text = readPlanFile(planPath)
  const problems = doneWhenTagProblems(text)
  // An [auto] check the run may not run is refused here, at save time, by the run's own rule (run-plans.mjs
  // checkProblem), not first at the dry run: an npx check maps to the package.json script that runs it.
  const { autoCommands, checkProblem, suiteSettings } = await import('./run-plans.mjs')
  const { isWholeSuite } = await import('./lib/builder-tests.mjs')
  let scripts = {}
  try { scripts = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).scripts ?? {} } catch { /* no package.json: no npm scripts */ }
  const flat = (s) => String(s ?? '').trim().replace(/\s+/g, ' ')
  for (const c of autoCommands(text)) {
    let cmd = c
    if (/^npx /.test(c)) {
      const name = Object.keys(scripts).find((n) => flat(scripts[n]) === c.replace(/^npx /, '') || flat(scripts[n]) === c)
      if (!name) { problems.push(`[auto] check the run cannot run: ${c}: no package.json script runs "${c.replace(/^npx /, '')}"`); continue }
      cmd = `npm run ${name}`
    }
    const why = checkProblem(cmd, Object.keys(scripts))
    if (why) problems.push(`[auto] check the run cannot run: ${why}`)
    else if (isWholeSuite(cmd, suiteSettings(scripts))) console.log(`DONE_WHEN_TAGS: note — ${cmd} is a whole suite; the gate runs it anyway, name a focused check`)
  }
  if (problems.length) {
    console.log('DONE_WHEN_TAGS: bad')
    for (const p of problems) console.log(`  ${planPath} ${p}`)
    process.exit(1)
  }
  console.log('DONE_WHEN_TAGS: ok')
}

function cmdTests(args) {
  if (!args.plan || args.plan === true) fail('--tests requires --plan=<path>')
  const planPath = normalize(args.plan)
  const r = scopeTestsLint(readPlanFile(planPath))
  if (r.status === 'bad') {
    // Exit 1: a bare line matches nothing the plan means, so save-plan fixes it before the save.
    console.log('SCOPE_TESTS: bad')
    for (const g of r.bare) console.log(`  ${bareLineReason(g)}`)
    process.exit(1)
  } else if (r.status === 'warn' && r.refused.length) {
    console.log('SCOPE_TESTS: warn')
    for (const x of r.refused) console.log(`  test file gate: ${x.reason}; add this line to the scope block: ${x.file}`)
  } else if (r.status === 'warn') {
    console.log('SCOPE_TESTS: warn')
    console.log(`  ${planPath} changes code (scope: ${r.codeGlobs.join(', ')}) but no scope line names a test location - add one (a tests folder glob or a single test file); a code-folder glob does not cover the tests under it`)
  } else if (r.status === 'docs-only') console.log('SCOPE_TESTS: skipped (docs only)')
  else if (r.status === 'no-scope') console.log('SCOPE_TESTS: skipped (no scope)')
  else console.log('SCOPE_TESTS: ok')
}

const args = parseArgs(process.argv.slice(2))
// A flag that takes a value but came without one (`--diff`, or `--plan <path>` with a space) stops here with one usage
// line, before git or a plan read could turn the word `true` into a verdict.
for (const flag of ['diff', 'plan', 'base']) {
  if (args[flag] === true || args[flag] === '') {
    console.error(`SCOPE_CHECK: --${flag} needs a value: --${flag}=<${flag === 'plan' ? 'path' : 'ref'}>`)
    process.exit(2)
  }
}

if (args.reuse) process.exit(runReuseCheck({ args, repoRoot }))
if (args.adopt) process.exit(runAdoptCheck({ args, repoRoot }))
if (args.defaults) process.exit(runDefaultsCheck({ args, repoRoot }))

if (args.arch && args.diff) cmdArchDiff(args)
else if (args.arch && args.plan) cmdArchPlan(args)
else if (args.arch) fail('--arch needs --plan=<p> or --diff=<base>')
else if (args.deps) cmdDeps(args)
else if (args['caused-by']) cmdCausedBy(args)
else if (args.recipe) cmdRecipe(args)
else if (args.tags) await cmdTags(args)
else if (args.mockups) await cmdMockups(args)
else if (args.tests) cmdTests(args)
else if (args.file) cmdFile(args)
else if (args.diff) cmdDiff(args)
else if (args.overlap) cmdOverlap(args)
else if (args.drift) cmdDrift(args)
else fail('usage: --file=<p> | --diff=<base> | --overlap --plan=<p> | --drift [--plan=<p>] | --arch --plan=<p> | --arch --diff=<base> | --deps --plan=<p> | --caused-by --plan=<p> | --recipe --plan=<p> | --tags --plan=<p> | --mockups --plan=<p> | --tests --plan=<p> | --reuse --plan=<p> | --adopt --plan=<p> | --defaults --plan=<p>')
