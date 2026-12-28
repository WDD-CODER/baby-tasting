/**
 * The visual check of a page-changing plan: one bounded look at the pages the plan changed, after its gate and review
 * passed, that can cost at most one fix round. Everything that touches a browser or a model goes through a driver the
 * caller passes (run-plans.mjs builds the real one; the tests pass a stub), so this file holds the rules only.
 *
 *   import { visualCheck, visualNotes, builderFindings } from './lib/visual-check.mjs'
 *   const v = await visualCheck({ nnn, files, isUi, map, routes, settings, breakpoints, registry, families, driver, record })
 *
 * What runs (nothing, and no model call, when a step's condition is not met):
 *   - only when a changed file is a page or component template (isUi) and the project has a styleqa page map;
 *   - only the plan's pages (the routes its changed files map to), one screenshot per page at every width of
 *     styleqa.widths, the measured layer (no model) at every width;
 *   - the styleqa-reviewer (ONE call) looks at no more than MAX_REVIEW_PAGES pages x all widths; the other pages get
 *     the measured layer only, and the report says so;
 *   - breakpoints no configured width falls in are named in the report;
 *   - findings of severity `clear mismatch` (the reviewer's wrong family / unstyled control / colour or spacing off the
 *     theme / `wrong layout at <breakpoint>`, and the measured CLEAR_CHECKS) are the ones worth a fix round.
 * The caller starts at most one fix round and runs the check once more; what is left is `visual notes` (visualNotes).
 *
 * driver.measure({ pages, widths, breakpoints }) -> { findings: [{ page, width, check, message, severity?, selector? }],
 *     shots: [{ page, width, shot }], seconds, error? }
 * driver.review({ pages: [{ slug, title, entries: [{ shot, width, breakpoint, layout: [line], measured: [message] }] }] })
 *     -> { findings: [{ page, width, severity, confidence?, title, expected?, actual?, region?, shot? }], seconds, input,
 *     output, recorded?, error? }
 * record(stage, seconds, input, output) writes a calls.csv row (a driver that recorded its own call sets `recorded`).
 *
 * Node built-ins and the kit's own modules only.
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import { changedPages } from '../styleqa/pages.mjs'
import { parseWidths } from '../styleqa/config.mjs'
import { slugPart } from '../styleqa/queue.mjs'
import { sectionRows } from './plan-sections.mjs'
import { REUSE_COLUMNS } from './reuse-check.mjs'
import { bandOf, coverageGaps, bandLabel } from '../styleqa/breakpoints.mjs'
import { matcher } from './diff-items.mjs'

export const STAGE = 'visual check'
export const CLEAR = 'clear mismatch'
export const NOTE = 'note'
export const MAX_REVIEW_PAGES = 2
/** The measured checks that are a clear mismatch on their own: overflow, colour / font size / radius off the tokens, an unstyled control, the phone layout checks. */
export const CLEAR_CHECKS = ['L1', 'T1', 'T2', 'T3', 'U1', 'P1', 'P2']
const MIN_CONFIDENCE = 70

const TEMPLATE = /\.(html|vue|svelte|tsx|jsx)$/i
const isTest = (p) => /\.(spec|test)\.[a-z]+$/i.test(p)

/** A predicate for "a page or component template": the project's reuse.componentFiles globs, or any template file. */
export function uiFileMatcher(componentGlobs = []) {
  const globs = (Array.isArray(componentGlobs) ? componentGlobs : [componentGlobs]).filter((g) => typeof g === 'string' && g)
  const comp = matcher(globs)
  return (p) => {
    const f = String(p).replace(/\\/g, '/')
    return !isTest(f) && (TEMPLATE.test(f) || comp(f))
  }
}

const skip = (why, quiet = false) => ({ ran: false, skipped: why, quiet, findings: [], clear: [], missingLayout: [], uncovered: [], lines: [] })

/** The reviewer's findings and the measured ones as one list: { source, page, width, severity, text, shot }. */
function normalize({ measured, reviewed, bps }) {
  const out = []
  for (const f of measured) {
    const clear = f.severity === CLEAR || (f.severity === undefined && CLEAR_CHECKS.includes(f.check))
    out.push({ source: 'measured', check: f.check, page: f.page, width: f.width, breakpoint: bandOf(f.width, bps), severity: clear ? CLEAR : NOTE, text: `${f.check}: ${f.message}${f.selector ? ` (${f.selector})` : ''}`, shot: f.shot ?? '' })
  }
  for (const f of reviewed) {
    if (Number.isFinite(f.confidence) && f.confidence < MIN_CONFIDENCE) continue
    out.push({ source: 'reviewer', check: f.check ?? 'V', page: f.page, width: f.width, breakpoint: bandOf(f.width, bps), severity: f.severity === CLEAR ? CLEAR : NOTE, text: `${f.title ?? 'a visible defect'}${f.expected || f.actual ? ` — expected: ${f.expected || '?'}; actual: ${f.actual || '?'}` : ''}`, shot: f.shot ?? '' })
  }
  return out
}

/** The check: see the header. → { ran, skipped, quiet, pages, reviewed, measuredOnly, findings, clear, uncovered, missingLayout, lines }. */
export async function visualCheck({ nnn = '', files = [], isUi, map, routes = [], settings = {}, breakpoints = [], registry = null, families = [], driver, record = () => {}, maxReviewPages = MAX_REVIEW_PAGES } = {}) {
  if (!map?.pages?.length) return skip('no styleqa page map (docs/qa/styleqa-pages.json) — the visual check was skipped')
  if (!files.some((f) => isUi(f))) return skip('no page or component template changed', true)
  const pages = changedPages(map.pages, files, routes)
  if (!pages.length) return skip('the changed templates map to no page of the page map — the visual check was skipped')
  const widths = parseWidths(settings.widths)
  if (!widths.length) return skip('styleqa.widths names no viewport — the visual check was skipped')
  const lines = []
  const uncovered = coverageGaps(breakpoints, widths.map((w) => w.width))
  for (const b of uncovered) lines.push(`breakpoint ${bandLabel(b)} is not covered by styleqa.widths — no screenshot is taken in it`)

  const m = await driver.measure({ pages, widths, breakpoints })
  record(STAGE, m.seconds ?? 0, 0, 0)
  if (m.error) return { ...skip(`the sweep could not run (${String(m.error).slice(0, 200)}) — the visual check was skipped`), lines }
  const shotsOf = (slug) => (m.shots ?? []).filter((s) => s.page === slug)
  const withShots = pages.filter((p) => shotsOf(p.slug).length)
  const reviewedPages = withShots.slice(0, maxReviewPages)
  const measuredOnly = pages.filter((p) => !reviewedPages.includes(p))
  for (const p of measuredOnly) lines.push(`${p.slug}: measured layer only — the reviewer looks at ${maxReviewPages} pages at most`)

  const layouts = Object.fromEntries((registry?.families ?? []).filter((f) => families.includes(f.id)).map((f) => [f.id, f.layout ?? {}]))
  const missingLayout = []
  const seenMissing = new Set()
  const request = reviewedPages.map((p) => ({
    slug: p.slug,
    title: p.title ?? p.slug,
    entries: shotsOf(p.slug).sort((a, b) => a.width - b.width).map((s) => {
      const breakpoint = bandOf(s.width, breakpoints)
      const layout = []
      for (const id of families) {
        const line = layouts[id]?.[breakpoint]
        if (line) layout.push(`${id} ${breakpoint}: ${line}`)
        else if (breakpoint && !seenMissing.has(`${id}|${breakpoint}`)) {
          seenMissing.add(`${id}|${breakpoint}`)
          missingLayout.push({ family: id, breakpoint, page: p.slug, shot: s.shot, width: s.width })
        }
      }
      return { shot: s.shot, width: s.width, breakpoint, layout, measured: (m.findings ?? []).filter((f) => f.page === p.slug && f.width === s.width).map((f) => `${f.check}: ${f.message}`) }
    }),
  }))

  let reviewed = []
  if (request.length) {
    const r = await driver.review({ pages: request })
    if (!r.recorded) record(STAGE, r.seconds ?? 0, r.input ?? 0, r.output ?? 0)
    if (r.error) lines.push(`the reviewer could not run (${String(r.error).slice(0, 160)}) — the measured layer only`)
    else reviewed = r.findings ?? []
  }
  const findings = normalize({ measured: m.findings ?? [], reviewed, bps: breakpoints })
  return {
    ran: true, skipped: null, quiet: false, nnn,
    pages: pages.map((p) => p.slug), pageRoutes: pages.map((p) => p.routes.find((r) => !r.includes('?') && !r.includes(':'))).filter(Boolean), reviewed: reviewedPages.map((p) => p.slug), measuredOnly: measuredOnly.map((p) => p.slug),
    findings, clear: findings.filter((f) => f.severity === CLEAR), uncovered: uncovered.map((b) => b.name), missingLayout, lines,
  }
}

/** The `visual notes` of a finished check: every finding it leaves (all of them after the second run), as report lines. */
export function visualNotes(v) {
  if (!v?.ran) return []
  return [...v.lines, ...v.findings.map((f) => `visual notes: [${f.severity}] ${f.page}${f.breakpoint ? ` @${f.breakpoint}` : ''} ${f.width}px — ${f.text}`)]
}

/** The builder's FINDINGS for a fix round: one per clear mismatch. */
export function builderFindings(v) {
  return (v?.clear ?? []).slice(0, 12).map((f, i) => ({ id: `visual-${i + 1}`, file: f.page, line: 1, rule: `visual check: ${CLEAR}${f.breakpoint ? ` at ${f.breakpoint}` : ''}`, reasoning: `${f.text} (${f.width}px${f.shot ? `, screenshot ${f.shot}` : ''})`, severity: 'blocker' }))
}

/** A short one-line reason a fix round starts with. */
export const visualWhy = (v) => `visual check: ${v.clear.length} clear mismatch${v.clear.length === 1 ? '' : 'es'} (${[...new Set(v.clear.map((f) => f.page))].join(', ')})`

/** The report text of a plan's visual check: the runs in order, then what is left as notes. */
export function renderVisualReport({ nnn, runs = [], fixed = false }) {
  const out = [`# Visual check — plan ${nnn}`, '']
  runs.forEach((v, i) => {
    out.push(`## Run ${i + 1}${runs.length > 1 ? ` of ${runs.length}` : ''}`, '')
    if (!v.ran) { out.push(`Skipped: ${v.skipped}`, ''); return }
    out.push(`Pages: ${v.pages.join(', ')} · reviewed: ${v.reviewed.join(', ') || 'none'}${v.measuredOnly.length ? ` · measured only: ${v.measuredOnly.join(', ')}` : ''}`, '')
    for (const l of v.lines) out.push(`- ${l}`)
    for (const f of v.findings) out.push(`- [${f.severity}] ${f.page}${f.breakpoint ? ` @${f.breakpoint}` : ''} ${f.width}px (${f.source}) — ${f.text}`)
    out.push('')
  })
  const last = runs.at(-1)
  if (last?.ran) {
    const left = last.findings
    out.push('## Visual notes', '', left.length ? (fixed && runs.length > 1 ? 'Left after the one fix round (never a park, never a second round):' : 'Left as notes:') : 'None.', ...left.map((f) => `- ${f.page}${f.breakpoint ? ` @${f.breakpoint}` : ''} ${f.width}px — ${f.text}`), '')
  }
  return `${out.join('\n')}\n`
}

// ---- the step a run takes (run-plans.mjs): at most one fix round, then notes --------------------------------------------

/** The registry family ids a plan's Reuse Check names, plus the families whose `files:` hold a changed file. */
export function familiesOnPlan({ planText, registry, files = [] }) {
  const ids = new Set(sectionRows(planText ?? '', 'Reuse Check', REUSE_COLUMNS).rows.filter((r) => !r.none).map((r) => String(r.family).replace(/`/g, '').trim()))
  const known = new Set((registry?.families ?? []).map((f) => f.id))
  for (const f of registry?.families ?? []) if (files.some((p) => String(f.files).includes(p))) ids.add(f.id)
  return [...ids].filter((id) => known.has(id))
}

/**
 * The app's routes through the stack pack's reader, or [] (no reader, no routes file). The routes file is read from
 * `root` (the plan's folder); the reader module is imported from `codeRoot` (the trusted main folder), never from a
 * plan's folder: a builder can write there, and this import runs inside the orchestrator's own process.
 */
export async function loadRoutes(root, settings, { codeRoot } = {}) {
  try {
    if (!settings.routesReader || !settings.routesFile || !codeRoot) return []
    const reader = join(codeRoot, settings.routesReader)
    const file = join(root, settings.routesFile)
    if (!existsSync(reader) || !existsSync(file)) return []
    const mod = await import(pathToFileURL(reader).href)
    return mod.readRoutes ? mod.readRoutes(readFileSync(file, 'utf8'), settings.routesFile) : []
  } catch {
    return []
  }
}

/**
 * One visual step of a plan's loop. env: { nnn, ctx (the plan's loop state: gets `visual`), lite, files, planText, load,
 * driver, record, out (report folder), maxFixRounds, onFinal(v) }. `load()` gives { map, routes, settings, breakpoints,
 * registry, isUi }. → { failure, v }: a failure (the builder's fix round, with `visual: true`) only for the first run with
 * clear mismatches while a fix round is left; never a park. The notes go to env.note once the check is final.
 */
export async function visualStep(env) {
  const { ctx, nnn } = env
  const st = (ctx.visual ??= { runs: [], fixed: false })
  if (st.runs.length >= (st.fixed ? 2 : 1)) return { failure: null, v: null }
  const lo = await env.load()
  const v = await visualCheck({ nnn, files: env.files, isUi: lo.isUi, map: lo.map, routes: lo.routes, settings: lo.settings, breakpoints: lo.breakpoints, registry: lo.registry, families: familiesOnPlan({ planText: env.planText, registry: lo.registry, files: env.files }), driver: env.driver, record: env.record })
  st.runs.push(v)
  if (!v.ran) {
    if (!v.quiet) env.say?.(v.skipped)
    return { failure: null, v }
  }
  const canFix = v.clear.length > 0 && !st.fixed && !env.lite && !ctx.escalated && ctx.round + 1 <= env.maxFixRounds
  if (env.out) {
    mkdirSync(env.out, { recursive: true })
    writeFileSync(join(env.out, `visual-${nnn}.md`), renderVisualReport({ nnn, runs: st.runs, fixed: st.fixed || canFix }))
  }
  if (canFix) {
    st.fixed = true
    return { v, failure: { why: visualWhy(v), fingerprint: `visual: ${v.clear.map((f) => `${f.page}|${f.width}|${f.check}`).sort().join(',')}`, check: STAGE, tail: visualNotes(v).join('\n'), findings: builderFindings(v), visual: true } }
  }
  for (const l of visualNotes(v)) env.note?.(l)
  env.onFinal?.(v)
  return { failure: null, v }
}

// ---- the real driver: the styleqa engine and the styleqa-reviewer, in the plan's own folder -------------------------------

/**
 * The driver run-plans.mjs passes: measure = `scripts/styleqa/run.mjs --layers=sweep` for the plan's pages in `root`
 * (the plan's folder; the app must answer at the styleqa origin — when it does not, the check is skipped with the reason),
 * review = ONE styleqa-reviewer call through `call` (the run's modelCall, which writes the calls.csv row).
 * call(fn) -> the agent result; agent runs fn's runAgent arguments from `agentArgs(prompt, cwd)`.
 */
export function realVisualDriver({ root, codeRoot = root, out, nnn, call, agentArgs, node = process.execPath, timeoutMs = 10 * 60_000, exec = spawnSync }) {
  const pageShot = (file) => /^(.*)-default-(\d+)-1\.png$/.exec(file)
  return {
    async measure({ pages, widths }) {
      const started = Date.now()
      // The engine script comes from codeRoot (the trusted main folder); --root points it at the plan's folder.
      const args = [join(codeRoot, 'scripts', 'styleqa', 'run.mjs'), '--layers=sweep', `--pages=${pages.map((p) => p.slug).join(',')}`, '--states=default', `--widths=${widths.map((w) => w.width).join(',')}`, `--root=${root}`, `--out=${out}`]
      const r = exec(node, args, { cwd: root, encoding: 'utf8', timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 * 1024 })
      const seconds = Math.round((Date.now() - started) / 100) / 10
      const report = join(out, 'report.md')
      const failed = r.status === 2 || r.error || !existsSync(report) || /status:\s*failed/i.test(existsSync(report) ? readFileSync(report, 'utf8') : '')
      if (failed) return { findings: [], shots: [], seconds, error: String(r.error?.message ?? `${r.stdout ?? ''}${r.stderr ?? ''}`.trim().split(/\r?\n/).slice(-2).join(' | ') ?? 'the sweep failed') }
      const screens = join(out, 'screens')
      const files = existsSync(screens) ? readdirSync(screens) : []
      const shots = []
      for (const p of pages) {
        for (const f of files) {
          const m = pageShot(f)
          if (m && m[1] === slugPart(p.slug)) shots.push({ page: p.slug, width: Number(m[2]), shot: join(screens, f).replace(/\\/g, '/') })
        }
      }
      const store = existsSync(join(out, 'known.json')) ? JSON.parse(readFileSync(join(out, 'known.json'), 'utf8')).findings ?? {} : {}
      const slugs = new Set(pages.map((p) => p.slug))
      const findings = []
      for (const f of Object.values(store)) {
        if (!slugs.has(f.page) || f.status === 'gone' || f.layer !== 'sweep' || f.state !== 'default') continue
        for (const w of f.widths ?? []) findings.push({ page: f.page, width: w, check: f.check, message: f.message, selector: f.selector, shot: shots.find((s) => s.page === f.page && s.width === w)?.shot })
      }
      return { findings, shots, seconds }
    },
    async review({ pages }) {
      const reviewDir = join(out, 'review')
      mkdirSync(reviewDir, { recursive: true })
      const queueFile = join(reviewDir, 'queue-visual.json')
      const reviewFile = join(reviewDir, 'review-visual.json')
      const entries = pages.flatMap((p) => p.entries.map((e) => ({ ...e, page: p.slug, state: 'default', segment: 1 })))
      writeFileSync(queueFile, `${JSON.stringify({ mode: 'visual-check', page: pages.map((p) => p.slug).join(','), title: pages.map((p) => p.title).join(', '), reviewFile: reviewFile.replace(/\\/g, '/'), limit: entries.length, entries, skipped: [] }, null, 2)}\n`)
      const prompt = `Visual check of plan ${nnn}. Queue file: ${queueFile.replace(/\\/g, '/')}. Mode visual-check: severity is "clear mismatch" or "note"; every entry has its breakpoint and the layout lines to judge it by. Write ${reviewFile.replace(/\\/g, '/')} and return its one line.`
      const r = await call(prompt)
      if (r.error || r.ok === false) return { findings: [], error: r.error ?? 'the reviewer failed', recorded: true }
      let parsed = { findings: [] }
      try { parsed = JSON.parse(readFileSync(reviewFile, 'utf8')) } catch { /* no file: no findings */ }
      const byShot = new Map(entries.map((e) => [String(e.shot).replace(/\\/g, '/'), e]))
      const findings = (Array.isArray(parsed.findings) ? parsed.findings : []).map((f) => {
        const e = byShot.get(String(f.shot ?? '').replace(/\\/g, '/'))
        return e ? { ...f, page: e.page, width: e.width } : null
      }).filter(Boolean)
      return { findings, recorded: true }
    },
  }
}
