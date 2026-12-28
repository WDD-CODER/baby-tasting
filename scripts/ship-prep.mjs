/**
 * Ship prep — lane classification, the build gate and the baseline check for /ship, shared by Claude Code and Cursor.
 * Source of truth for .claude/commands/ship.md Phase 0 (classify), Phase 1 (--gate) and Phase 3 (--check-baseline).
 *
 * Usage:
 *   node scripts/ship-prep.mjs [--mode auto|regular] [--json]
 *   node scripts/ship-prep.mjs --gate [--lane FAST|ULTRA-TRIVIAL|REGULAR]
 *   node scripts/ship-prep.mjs --check-baseline [--json]
 *   node scripts/ship-prep.mjs --score [--review-min <m>] [--transcript <session .jsonl>] [--base <ref>]
 *
 * Exit: 0 for the lane and the baseline (advisory — the calling command decides on the printed lane / status);
 * --gate exits 1 on the first failing command (a hard stop) and 0 when every command passed.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from 'fs'
import { execFileSync, spawnSync } from 'child_process'
import { resolve, dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { isSlot, listSlots, scopedPlanPath } from './lib/slot.mjs'
import { isOpenPlanPath } from './lib/plan-paths.mjs'
import { holdHeavyLockSync } from './lib/heavy-lock.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(__dirname, '..')
const BASELINE_PATH = join(repoRoot, '.claude', '.ship-baseline')

// Sensitive paths (a FAST lane is never taken over one). kit.config.json security.sensitivePaths: a regex
// string replaces this default, a list of globs (`**` any depth, `*` within a folder) is added to it.
const DEFAULT_SENSITIVE_RE = /auth|crypto|guard|interceptor|security|payment|migration|schema|\.env|server\/routes|package(-lock)?\.json|\.github\/workflows|\.claude\/(settings|commands\/ship)\./
const SENSITIVE_CFG = ["src/app/core/guards/**","src/app/core/interceptors/**","server/middleware/**","server/routes/auth.js"]
const globRe = (g) => new RegExp(`^${g.split('**').map((part) => part.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')).join('.*')}$`)
function sensitiveTests() {
  if (Array.isArray(SENSITIVE_CFG)) return [DEFAULT_SENSITIVE_RE, ...SENSITIVE_CFG.filter(Boolean).map(globRe)]
  if (typeof SENSITIVE_CFG !== 'string' || !SENSITIVE_CFG) return [DEFAULT_SENSITIVE_RE]
  try {
    return [new RegExp(SENSITIVE_CFG)]
  } catch {
    console.log('ship-prep: warning - security.sensitivePaths is not a valid regex; using the built-in sensitive paths')
    return [DEFAULT_SENSITIVE_RE]
  }
}
const SENSITIVE_TESTS = sensitiveTests()
const isSensitive = (f) => SENSITIVE_TESTS.some((re) => re.test(f))
// Exported: scripts/run-plans.mjs has a plan with a sensitive diff tested before its merge, by this same check.
export { isSensitive }
// Build and CI files take the REGULAR lane whatever security.sensitivePaths says: a project regex replaces the default
// list above, and one that left these out once sent a 22-file package-manager move down the FAST lane.
export const BUILD_RE = /(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|kit\.config\.json)$|^\.github\/workflows\//
const isBuildFile = (f) => BUILD_RE.test(f)
const ULTRA_TRIVIAL_RE = /\.claude\/todo\.md|CHANGELOG\.md|docs\/.*\.md/
const SECRET_PATH_RE = /(^|\/)\.env|\.pem$|\.key$|secret/i
// Planner admin-bypass shape — a diff entirely inside this is
// always ULTRA-TRIVIAL, evaluated before the sensitive paths so a plan named
// e.g. "…-migration-spec.plan.md" doesn't get bumped to REGULAR.
const isPlanOnly = f => isOpenPlanPath(f) || f === '.claude/todo.md'

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg.startsWith('--')) {
      const key = arg.slice(2)
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('--')) {
        out[key] = next
        i++
      } else {
        out[key] = true
      }
    }
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
const asJson = Boolean(args.json)
const checkBaseline = Boolean(args['check-baseline'])
const scoreMode = Boolean(args.score)
const mode = args.mode === 'regular' ? 'regular' : 'auto'

function git(cmdArgs) {
  try {
    // Trim only trailing newlines — a leading space is significant on the
    // first line of `git status --short` (" M path" for unstaged-modified).
    return execFileSync('git', cmdArgs, { cwd: repoRoot, encoding: 'utf8' }).replace(/\r?\n+$/, '')
  } catch {
    return ''
  }
}

function currentBranch() {
  return git(['branch', '--show-current'])
}

function currentHead() {
  return git(['rev-parse', 'HEAD'])
}

function worktreeCount() {
  const out = git(['worktree', 'list'])
  return out ? out.split('\n').filter(Boolean).length : 1
}

function readBaseline() {
  if (!existsSync(BASELINE_PATH)) return null
  try {
    return JSON.parse(readFileSync(BASELINE_PATH, 'utf8'))
  } catch {
    return null
  }
}

function writeBaseline(branch, head) {
  mkdirSync(dirname(BASELINE_PATH), { recursive: true })
  writeFileSync(BASELINE_PATH, JSON.stringify({ branch, head }, null, 2), 'utf8')
}

function getManifestFiles(branch) {
  const manifestPath = join(repoRoot, '.claude', 'sessions', branch, 'manifest.txt')
  if (!existsSync(manifestPath)) return null
  const lines = readFileSync(manifestPath, 'utf8').split(/\r?\n/).filter(Boolean)
  return new Set(lines)
}

// The first interpreter that actually runs: on Windows `python3` is often the Store stub, which fails.
const PYTHONS = ['python3', 'python', 'py']
function findPython() {
  for (const py of PYTHONS) {
    try {
      execFileSync(py, ['-c', 'import sys'], { stdio: 'ignore' })
      return py
    } catch { /* try the next one */ }
  }
  return null
}

function getManifestOverlaps(branch) {
  const py = findPython()
  if (!py) {
    console.error(`WARNING: no working Python (tried ${PYTHONS.join(', ')}); session manifest skipped, using the full dirty-file list`)
    return { no_manifest: true, files: [], overlaps: [] }
  }
  try {
    const out = execFileSync(py, ['scripts/session-manifest-ship.py', branch], {
      cwd: repoRoot,
      encoding: 'utf8'
    })
    return JSON.parse(out)
  } catch (e) {
    console.error(`WARNING: scripts/session-manifest-ship.py failed under ${py} (${String(e.message).split(/\r?\n/)[0]}); using the full dirty-file list`)
    return { no_manifest: true, files: [], overlaps: [] }
  }
}

function hasActiveSiblingSlot() {
  return listSlots().some(s => !s.detached)
}

function scopeDiffReport() {
  try {
    execFileSync('node', ['scripts/scope-check.mjs', '--diff=origin/main'], { cwd: repoRoot, encoding: 'utf8' })
    return { scope: 'ok', files: [] }
  } catch (e) {
    const out = String(e.stdout || '')
    const files = out.split(/\r?\n/).map(l => l.trim()).filter(l => l && l !== 'SCOPE: out')
    return { scope: 'out', files }
  }
}

// Architecture-invariant warnings (`scope-check.mjs --arch --diff`): advisory, never blocks.
function archDiffReport() {
  try {
    const out = execFileSync('node', ['scripts/scope-check.mjs', '--arch', '--diff=origin/main'], { cwd: repoRoot, encoding: 'utf8' })
    return out.split(/\r?\n/).map(l => l.trim()).filter(l => l.startsWith('ARCH: warn'))
  } catch {
    return []
  }
}

function parseStatusPaths() {
  // --untracked-files=all: don't collapse a brand-new directory into one
  // "?? dir/" line — list each untracked file individually (e.g. a new
  // scripts/lib/ with one file inside would otherwise report as 1 "file").
  const out = git(['status', '--short', '--untracked-files=all'])
  if (!out) return []
  return out.split('\n').map(line => {
    const rest = line.slice(3)
    const arrowIdx = rest.indexOf(' -> ')
    return (arrowIdx >= 0 ? rest.slice(arrowIdx + 4) : rest).trim()
  }).filter(Boolean)
}

function parseNumstat(cmdArgs) {
  const out = git(cmdArgs)
  const map = new Map()
  if (!out) return map
  for (const line of out.split('\n')) {
    if (!line) continue
    const parts = line.split('\t')
    if (parts.length < 3) continue
    const [add, del, ...pathParts] = parts
    let path = pathParts.join('\t')
    const arrowIdx = path.indexOf(' => ')
    if (arrowIdx >= 0) path = path.slice(arrowIdx + 4).replace(/[{}]/g, '')
    const a = Number(add)
    const d = Number(del)
    map.set(path, (map.get(path) || 0) + (Number.isFinite(a) ? a : 0) + (Number.isFinite(d) ? d : 0))
  }
  return map
}

function untrackedLineCount(relPath) {
  try {
    const text = readFileSync(join(repoRoot, relPath), 'utf8')
    return text.length ? text.split(/\r?\n/).length : 0
  } catch {
    return 0
  }
}

/**
 * The lane for a set of changed files. Plan/todo files only → ULTRA-TRIVIAL; a sensitive, build or CI file → REGULAR;
 * one small doc-shaped file → ULTRA-TRIVIAL; up to 3 files / 40 lines → FAST; else REGULAR. Exported for the tests.
 */
export function laneFor({ mode = 'auto', files, totalLines, sensitiveMatches = files.filter(isSensitive), buildMatches = files.filter(isBuildFile) }) {
  const fileCount = files.length
  if (mode === 'regular') return { lane: 'REGULAR', laneReason: 'forced via --mode regular' }
  if (fileCount > 0 && files.every(isPlanOnly)) return { lane: 'ULTRA-TRIVIAL', laneReason: `${fileCount} file(s), plan/todo only` }
  if (sensitiveMatches.length) return { lane: 'REGULAR', laneReason: `touches ${sensitiveMatches[0]}` }
  if (buildMatches.length) return { lane: 'REGULAR', laneReason: `touches ${buildMatches[0]} (build or CI file)` }
  if (fileCount === 1 && totalLines <= 10 && ULTRA_TRIVIAL_RE.test(files[0])) return { lane: 'ULTRA-TRIVIAL', laneReason: `${fileCount} file, ${totalLines} lines` }
  if (fileCount <= 3 && totalLines <= 40) return { lane: 'FAST', laneReason: `${fileCount} files, ${totalLines} lines, no sensitive paths` }
  return {
    lane: 'REGULAR',
    laneReason: fileCount > 3 || totalLines > 40 ? `${fileCount} files, ${totalLines} lines` : 'does not clearly qualify for a faster lane',
  }
}

// ---- Phase 1: the build gate (--gate) — run by code, no runner agent ------------------------------------------------
const GATE_PM = "pnpm" === 'pnpm' ? 'pnpm' : 'npm'
const GATE_SCRIPTS = { build: "build", lint: "lint", test: "test", testCi: "" }
const LEDGER_CMD = 'node scripts/plan-ledger-check.mjs'
// The diff checks and the debt ratchet: scripts, no tokens — every lane runs them.
const KIT_CHECKS_CMD = 'node scripts/kit-checks.mjs --base origin/main'
const GATE_TAIL = 20

/**
 * The gate's commands for a lane: build, lint, the test script (commands.testCi wins over commands.test) on REGULAR
 * only, then the diff checks (every lane), the plan ledger and the override check. An unset script is left out.
 * Exported for the tests.
 */
export function shipGateCommands({ lane, pm = GATE_PM, build = GATE_SCRIPTS.build, lint = GATE_SCRIPTS.lint, test = GATE_SCRIPTS.test, testCi = GATE_SCRIPTS.testCi, kitChecks = KIT_CHECKS_CMD }) {
  const run = (s) => (typeof s === 'string' && s !== '' ? `${pm} run ${s}` : null)
  return [run(build), run(lint), lane === 'REGULAR' ? run(testCi || test) : null, kitChecks, LEDGER_CMD, 'node scripts/override-check.mjs'].filter(Boolean)
}

/** One gate command by spawnSync: `node …` with this node, `npm|pnpm run <script>` (through the shell on Windows). */
function spawnGateCommand(cmd, cwd = repoRoot) {
  const w = cmd.split(/\s+/)
  const argv = w[0] === 'node' ? { file: process.execPath, args: w.slice(1), shell: false }
    : process.platform === 'win32' ? { file: cmd, args: [], shell: true } : { file: w[0], args: w.slice(1), shell: false }
  const r = spawnSync(argv.file, argv.args, { cwd, shell: argv.shell, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true })
  return { exit: r.status ?? 1, out: `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? `\n${r.error.message}` : ''}` }
}

/**
 * Run the gate in order: one `GATE: <cmd> → exit <n>` line per command; the ledger's output is printed even on exit 0
 * (its warnings are advisory); the first failure prints its last lines and `GATE: FAIL — <cmd>` and stops (exit 1).
 * `run` (tests) replaces spawnSync. Returns { exit, results: [{ command, status, exit, tail }] } — the gate receipt.
 */
export function runShipGate({ commands, run = spawnGateCommand, log = console.log, lock = run === spawnGateCommand }) {
  // One heavy job on this PC at a time (lib/heavy-lock.mjs): the gate waits its turn behind another session's gate or CI.
  const release = lock ? holdHeavyLockSync(`ship gate in ${process.cwd().split(/[\\/]/).pop()}`, { say: log }) : () => {}
  try { return runShipCommands({ commands, run, log }) } finally { release() }
}

function runShipCommands({ commands, run, log }) {
  const results = []
  for (const command of commands) {
    const r = run(command)
    const lines = String(r.out ?? '').split(/\r?\n/).filter((l) => l.trim() !== '')
    const tail = lines.slice(-GATE_TAIL).join('\n')
    log(`GATE: ${command} → exit ${r.exit}`)
    results.push({ command, status: r.exit === 0 ? 'pass' : 'fail', exit: r.exit, tail })
    if (r.exit !== 0) {
      for (const l of lines.slice(-GATE_TAIL)) log(`  | ${l}`)
      log(`GATE: FAIL — ${command}`)
      return { exit: 1, results }
    }
    if (command === LEDGER_CMD) for (const l of lines) log(`  | ${l}`)
  }
  log(`GATE: PASS — ${results.length} command(s)`)
  return { exit: 0, results }
}

/**
 * After a passing gate: its passing commands, recorded under the tree the commit will have (HEAD, the tracked changes,
 * the `extra` new files — the session manifest) in `<git common dir>/kit-gate-trees.json`, which local CI reads. A
 * failing gate records nothing. Returns { tree, passed } or null.
 */
export async function recordShipGatePasses({ root = repoRoot, gate, extra = [] }) {
  if (!gate || gate.exit !== 0) return null
  const { worktreeCommitTree, recordTreePasses } = await import('./lib/plan-gate.mjs')
  const { shipTreePassesPath } = await import('./lib/local-ci.mjs')
  const tree = worktreeCommitTree(root, extra)
  if (!tree) return null
  const passed = gate.results.filter((r) => r.status === 'pass').map((r) => r.command)
  if (!passed.length) return null
  recordTreePasses(shipTreePassesPath(root), { tree, plan: 'the ship gate', passed })
  return { tree, passed }
}

// ---- Phase 2 end: the job's minutes line (--score) — written by code, never by the model ---------------------------
const GATE_SECONDS_PATH = join(repoRoot, '.claude', 'sessions', '.ship-gate-seconds')

/** Token total of a session transcript (.jsonl, one JSON entry per line): input (cached input
 * included) + output of every message, each message once — a message is written on one line per content block. '?' when
 * unreadable. */
export function transcriptTokens(path) {
  try {
    if (!path || path === true) return '?'
    const messages = new Map()
    for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue
      let e
      try { e = JSON.parse(line) } catch { continue }
      const u = e?.message?.usage ?? e?.usage
      if (!u || typeof u !== 'object') continue
      const n = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens'].reduce((sum, k) => sum + (Number(u[k]) || 0), 0)
      const id = e.message?.id ?? e.uuid ?? messages.size
      if (n > 0) messages.set(id, Math.max(n, messages.get(id) ?? 0))
    }
    return messages.size ? [...messages.values()].reduce((a, b) => a + b, 0) : '?'
  } catch {
    return '?'
  }
}

/** Unix seconds of the first commit on the branch (after `base`), or null. */
export function firstBranchCommitSeconds(cwd, base) {
  try {
    const out = execFileSync('git', ['log', '--reverse', '--format=%ct', `${base}..HEAD`], { cwd, encoding: 'utf8' })
    const first = out.split(/\r?\n/).find((l) => l.trim() !== '')
    return first ? Number(first) : null
  } catch {
    return null
  }
}

/** `- ship: minutes <wall> (first commit → ship) gate <s>s review <m>min tokens <n|?>` — same units as orch-run's scorecard. */
export function shipScoreLine({ wallMinutes, gateSeconds, reviewMin, tokens }) {
  return `- ship: minutes ${wallMinutes ?? '?'} (first commit → ship) gate ${gateSeconds ?? '?'}s review ${reviewMin ?? '?'}min tokens ${tokens ?? '?'}`
}

/** The plan file of branch feat|fix|chore/NNN-<slug>, or null (no plan: the line goes to the console only). */
export function planFileForBranch(cwd, branch) {
  const m = /^(?:feat|fix|chore)\/(\d+)-/.exec(branch || '')
  if (!m) return null
  const dir = join(cwd, 'plans')
  if (!existsSync(dir)) return null
  const hit = readdirSync(dir).find((f) => f.startsWith(`${m[1]}-`) && f.endsWith('.plan.md'))
  return hit ? join(dir, hit) : null
}

/** Append `line` at the end of the `## Execution Notes` section (replacing an `- (empty)` placeholder). True when written. */
export function appendExecutionNote(planPath, line) {
  const lines = readFileSync(planPath, 'utf8').split('\n')
  const at = lines.findIndex((l) => /^##\s+Execution Notes\s*$/.test(l.replace(/\r$/, '')))
  if (at < 0) return false
  let end = lines.findIndex((l, i) => i > at && /^##\s/.test(l))
  if (end < 0) end = lines.length
  let last = end - 1
  while (last > at && lines[last].trim() === '') last--
  if (lines[last].trim() === '- (empty)') lines.splice(last, 1, line)
  else lines.splice(last + 1, 0, line)
  writeFileSync(planPath, lines.join('\n'))
  return true
}

/** The score line for the branch in `cwd`; `now` (ms) and the inputs are injectable for the tests. */
export function shipScore({ cwd = repoRoot, base, now = Date.now(), gateSeconds = null, reviewMin = null, transcript = null, branch } = {}) {
  const first = firstBranchCommitSeconds(cwd, base)
  const wallMinutes = first === null ? null : Math.max(0, Math.round((now / 1000 - first) / 60))
  const line = shipScoreLine({ wallMinutes, gateSeconds, reviewMin, tokens: transcriptTokens(transcript) })
  return { line, planPath: planFileForBranch(cwd, branch) }
}

/**
 * A solo /ship's record for the kit brain (`--record solo`): wall minutes from the first branch commit, gate
 * seconds, review minutes, tokens only when a transcript was read (else null — never 0), the kit version. Pure but git.
 */
export function soloRecord({ cwd = repoRoot, base, now = Date.now(), gateSeconds = null, reviewMin = null, transcript = null, branch, lane = 'regular', kitVersion = null } = {}) {
  const first = firstBranchCommitSeconds(cwd, base)
  const tokens = transcriptTokens(transcript)
  const review = Number(reviewMin)
  let version = kitVersion
  if (!version) {
    try { version = String(JSON.parse(readFileSync(join(cwd, '.kit', 'install.json'), 'utf8')).kit?.version ?? 'unknown') } catch { version = 'unknown' }
  }
  return {
    kind: 'solo', lane: String(lane).toLowerCase() === 'fast' ? 'fast' : 'regular', plan: /^(?:feat|fix|chore)\/(\d+)-/.exec(branch || '')?.[1] ?? null, branch: branch || null,
    wallMinutes: first === null ? null : Math.max(0, Math.round((now / 1000 - first) / 60)),
    gateSeconds: Number.isFinite(gateSeconds) ? gateSeconds : null,
    reviewMinutes: reviewMin !== null && reviewMin !== '' && reviewMin !== true && Number.isFinite(review) ? review : null,
    tokens: typeof tokens === 'number' ? tokens : null,
    kitVersion: version,
  }
}

function classify({ write = true } = {}) {
  const branch = currentBranch()
  const head = currentHead()

  const allDirty = parseStatusPaths()
  const manifestFiles = getManifestFiles(branch)
  const noManifest = manifestFiles === null
  // On a plan branch every dirty file is the plan's work. The session manifest knows only Edit/Write, so shell edits,
  // `git rm` and generated lockfiles would be left out of the count; it still filters a shared main folder.
  const onPlanBranch = isSlot() || Boolean(scopedPlanPath(branch))
  const thisChatFiles = noManifest || onPlanBranch ? allDirty : allDirty.filter(f => manifestFiles.has(f))
  const offManifest = onPlanBranch && !noManifest ? allDirty.filter(f => !manifestFiles.has(f)) : []

  const unstagedLines = parseNumstat(['diff', '--numstat'])
  const stagedLines = parseNumstat(['diff', '--cached', '--numstat'])

  const linesByFile = new Map()
  for (const f of thisChatFiles) {
    let lines = (unstagedLines.get(f) || 0) + (stagedLines.get(f) || 0)
    if (lines === 0 && !unstagedLines.has(f) && !stagedLines.has(f)) {
      lines = untrackedLineCount(f)
    }
    linesByFile.set(f, lines)
  }

  const fileCount = thisChatFiles.length
  const totalLines = [...linesByFile.values()].reduce((a, b) => a + b, 0)
  const sensitiveMatches = thisChatFiles.filter(isSensitive)
  const buildMatches = thisChatFiles.filter(isBuildFile)
  const secretPaths = thisChatFiles.filter(f => SECRET_PATH_RE.test(f))

  const { lane, laneReason } = laneFor({ mode, files: thisChatFiles, totalLines, sensitiveMatches, buildMatches })

  const wtCount = worktreeCount()
  const inSlot = isSlot()
  // Outside a slot, a branch that names a plan (feat/NNN-<slug>, or a merge folder's .worktree-plan) is still held to
  // its plan's scope: the same rule the scope-guard hook uses (lib/slot.mjs scopedPlanPath).
  const scopeReport = inSlot || scopedPlanPath(branch) ? scopeDiffReport() : null
  const archWarnings = archDiffReport()
  const manifestOverlap = inSlot
    ? { no_manifest: noManifest, files: [...thisChatFiles], overlaps: [] }
    : hasActiveSiblingSlot()
      ? getManifestOverlaps(branch)
      : { no_manifest: noManifest, files: [...thisChatFiles], overlaps: [] }

  const branchPlanMatch = branch.match(/(\d{3,4})/)
  let planTodos = null
  if (branchPlanMatch) {
    try {
      const out = execFileSync('node', ['scripts/todo-query.mjs', 'open', '--plan', branchPlanMatch[1], '--json'], {
        cwd: repoRoot,
        encoding: 'utf8'
      })
      planTodos = { plan: branchPlanMatch[1], sections: JSON.parse(out) }
    } catch {
      planTodos = { plan: branchPlanMatch[1], sections: [] }
    }
  }

  if (write) writeBaseline(branch, head)

  return {
    branch,
    head,
    lane,
    laneReason,
    fileCount,
    totalLines,
    thisChatFiles,
    noManifest,
    offManifest,
    sensitiveMatches,
    buildMatches,
    secretPaths,
    worktreeCount: wtCount,
    overlaps: manifestOverlap.overlaps || [],
    pruned: manifestOverlap.pruned || [],
    scope: scopeReport ? scopeReport.scope : null,
    scopeFiles: scopeReport ? scopeReport.files : [],
    archWarnings,
    planTodos
  }
}

function checkBaselineReport() {
  const branch = currentBranch()
  const head = currentHead()
  const baseline = readBaseline()

  let status
  if (!baseline) {
    status = 'OK'
  } else if (baseline.branch !== branch) {
    status = 'BRANCH_CHANGED'
  } else if (baseline.head !== head) {
    status = 'HEAD_MOVED'
  } else {
    status = 'OK'
  }

  const wtCount = worktreeCount()
  const inSlot = isSlot()
  // Outside a slot, a branch that names a plan (feat/NNN-<slug>, or a merge folder's .worktree-plan) is still held to
  // its plan's scope: the same rule the scope-guard hook uses (lib/slot.mjs scopedPlanPath).
  const scopeReport = inSlot || scopedPlanPath(branch) ? scopeDiffReport() : null
  const archWarnings = archDiffReport()
  const manifestOverlap = inSlot
    ? { no_manifest: false, files: [], overlaps: [] }
    : hasActiveSiblingSlot()
      ? getManifestOverlaps(branch)
      : getManifestFiles(branch) === null
        ? { no_manifest: true, files: [], overlaps: [] }
        : { no_manifest: false, files: [...getManifestFiles(branch)], overlaps: [] }

  return {
    status,
    branch,
    head,
    scope: scopeReport ? scopeReport.scope : null,
    scopeFiles: scopeReport ? scopeReport.files : [],
    archWarnings,
    baselineBranch: baseline ? baseline.branch : null,
    baselineHead: baseline ? baseline.head : null,
    worktreeCount: wtCount,
    noManifest: manifestOverlap.no_manifest,
    overlaps: manifestOverlap.overlaps || [],
    pruned: manifestOverlap.pruned || []
  }
}

// Imported by the tests (laneFor, BUILD_RE): nothing below runs unless this file is the script node started.
const isMain = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (!isMain) {
  // imported, not run
} else if (args.gate) {
  const LANES = ['FAST', 'ULTRA-TRIVIAL', 'REGULAR']
  const given = typeof args.lane === 'string' ? args.lane.toUpperCase() : null
  if (given && !LANES.includes(given)) {
    console.log(`GATE: refused — --lane ${args.lane} is not one of ${LANES.join(', ')}`)
    process.exit(1)
  }
  const lane = given ?? (mode === 'regular' ? 'REGULAR' : classify({ write: false }).lane)
  console.log(`GATE: lane ${lane}`)
  const gateStart = Date.now()
  const gate = runShipGate({ commands: shipGateCommands({ lane }) })
  try {
    mkdirSync(dirname(GATE_SECONDS_PATH), { recursive: true })
    writeFileSync(GATE_SECONDS_PATH, String(Math.round((Date.now() - gateStart) / 1000)))
  } catch { /* the score line says "?" */ }
  // Local CI on the PR does not run these again when the pushed commit has exactly this tree.
  let branchNow = ''
  try { branchNow = execFileSync('git', ['branch', '--show-current'], { cwd: repoRoot, encoding: 'utf8' }).trim() } catch { /* detached */ }
  let rec = null
  try { rec = await recordShipGatePasses({ gate, extra: [...(getManifestFiles(branchNow) ?? [])] }) } catch { /* no record: local CI runs them */ }
  if (rec) console.log(`GATE_TREE: ${rec.passed.length} passing command(s) recorded for tree ${rec.tree.slice(0, 12)} (local CI reuses them on that exact tree)`)
  process.exitCode = gate.exit
} else if (args.record === 'solo') {
  // The solo record goes to the kit brain like a run's facts (brain.mjs send --ship): queued when offline, never a stop.
  let gateSeconds = null
  try { gateSeconds = Number(readFileSync(GATE_SECONDS_PATH, 'utf8')) } catch { /* not measured */ }
  const record = soloRecord({
    base: typeof args.base === 'string' ? args.base : 'origin/main',
    gateSeconds: Number.isFinite(gateSeconds) ? gateSeconds : null,
    reviewMin: typeof args['review-min'] === 'string' ? args['review-min'] : null,
    transcript: typeof args.transcript === 'string' ? args.transcript : null,
    branch: currentBranch(),
    lane: typeof args.lane === 'string' ? args.lane : 'regular',
  })
  console.log(`SOLO: ${JSON.stringify(record)}`)
  const file = join(repoRoot, '.claude', 'sessions', 'solo-record.json')
  let sent = 'BRAIN: not sent (scripts/brain.mjs is not installed)'
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(record))
    const brainScript = join(repoRoot, 'scripts', 'brain.mjs')
    if (existsSync(brainScript)) {
      const r = spawnSync(process.execPath, [brainScript, 'send', '--ship', file], { cwd: repoRoot, encoding: 'utf8', timeout: 20000, windowsHide: true })
      sent = (r.stdout ?? '').split(/\r?\n/).find((l) => l.startsWith('BRAIN:')) ?? `BRAIN: no answer (exit ${r.status})`
    }
  } catch (e) {
    sent = `BRAIN: not sent (${String(e.message).split('\n')[0]})`
  }
  console.log(sent)
} else if (scoreMode) {
  let gateSeconds = null
  try { gateSeconds = Number(readFileSync(GATE_SECONDS_PATH, 'utf8')) } catch { /* not measured */ }
  const rm = args['review-min']
  const { line, planPath } = shipScore({
    base: typeof args.base === 'string' ? args.base : 'origin/main',
    gateSeconds: Number.isFinite(gateSeconds) ? gateSeconds : null,
    reviewMin: typeof rm === 'string' && rm !== '' ? rm : null,
    transcript: args.transcript,
    branch: currentBranch(),
  })
  console.log(line)
  if (planPath && appendExecutionNote(planPath, line)) console.log(`SHIP_SCORE: appended to ${planPath.slice(repoRoot.length + 1).replace(/\\/g, '/')}`)
  else console.log('SHIP_SCORE: no plan on this branch — console only')
} else if (checkBaseline) {
  const report = checkBaselineReport()
  if (asJson) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(`SHIP_PREP: --check-baseline`)
    console.log(`  status: ${report.status}`)
    if (report.status !== 'OK') {
      console.log(`  baseline: ${report.baselineBranch}@${(report.baselineHead || '').slice(0, 8)}`)
      console.log(`  current:  ${report.branch}@${report.head.slice(0, 8)}`)
    }
    if (report.noManifest) console.log('  no_manifest: true')
    if (report.overlaps.length) {
      console.log(`  overlaps: ${report.overlaps.length}`)
      for (const o of report.overlaps) console.log(`    - ${o.branch}: ${o.files.join(', ')}`)
    }
    if (report.pruned && report.pruned.length) {
      console.log(`  pruned stale manifests (merged/deleted branch): ${report.pruned.join(', ')}`)
    }
    if (report.scope) {
      console.log(`  scope: ${report.scope}`)
      for (const f of report.scopeFiles) console.log(`    - ${f}`)
    }
    for (const w of report.archWarnings) console.log(`  ${w}`)
  }
} else {
  const report = classify()
  if (asJson) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(`Lane: ${report.lane} (${report.laneReason})`)
    if (report.noManifest) console.log('  no_manifest: true — using full dirty-file list')
    if (report.offManifest.length) console.log(`  ${report.offManifest.length} dirty file(s) not in the session manifest (shell edits, git rm, generated files) — counted: plan branch`)
    if (report.overlaps.length) {
      console.log(`  overlaps: ${report.overlaps.length}`)
      for (const o of report.overlaps) console.log(`    - ${o.branch}: ${o.files.join(', ')}`)
    }
    if (report.pruned && report.pruned.length) {
      console.log(`  pruned stale manifests (merged/deleted branch): ${report.pruned.join(', ')}`)
    }
    if (report.scope) {
      console.log(`  scope: ${report.scope}`)
      for (const f of report.scopeFiles) console.log(`    - ${f}`)
    }
    for (const w of report.archWarnings) console.log(`  ${w}`)
    if (report.secretPaths.length) {
      console.log(`  SECRET-SHAPED PATHS — do not stage: ${report.secretPaths.join(', ')}`)
    }
    if (report.planTodos) {
      console.log(`  plan ${report.planTodos.plan} open items:`)
      for (const s of report.planTodos.sections) {
        for (const item of s.items) console.log(`    ${item.line}: ${item.text}`)
      }
    }
  }
}
