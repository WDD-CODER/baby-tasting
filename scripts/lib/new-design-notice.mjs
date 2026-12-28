/**
 * A new design piece is shown to the Human as a picture while the run goes on: when a plan's diff adds a registry family,
 * an engine class (`reuse.enginePrefix`, e.g. `.c-*`) or a design token, the piece is rendered on the project's catalog
 * page (`ui.catalogRoute`) or, without one, on the plan's own page; one screenshot is saved under the run folder and one
 * notice (desktop, and the phone with ORCH_PUSH_URL) names the piece, the plan, the nearest existing family and the image
 * path. Nothing here waits for an answer and nothing here fails a plan: the item goes on the run's list of decisions as
 * a `design` item (tag `[design:<family-id>]`), so a `✗` there becomes a design remark. A family on a page with no
 * `layout:` line for a breakpoint is shown the same way, with a proposed line the Human's `ok` writes.
 *
 *   import { newDesignItems, showNewDesigns, showMissingLayouts } from './lib/new-design-notice.mjs'
 *   const items = newDesignItems({ items: addedItems(...), registry, registryPath, enginePrefix, globalStylesheet, tokenPrefixes })
 *   await showNewDesigns({ nnn, run, runDir, items, catalogRoute, planRoute, shoot, notify, decided })
 *
 * shoot({ route, out, item }) -> { ok, path?, error? } is the caller's browser step; notify({ title, text }) is
 * notifyHuman; decided(row) records the entry of the run's list ({ plan, kind: 'design', what, why, undo }).
 */
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { nearest, nameTokens } from './reuse-check.mjs'

export const DESIGN_KIND = 'design'
/** The marker an item of the run's list carries for a proposed layout line (decision-log.mjs reads it on `ok`). */
export const layoutMarker = (family, breakpoint) => `[layout:${family}:${breakpoint}]`
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'piece'

/**
 * What the diff adds that is a new design piece: [{ kind: 'family' | 'engine class' | 'token', name, file, line, nearest }].
 * `items` is diff-items.mjs addedItems(); `nearest` is the id of the closest existing registry family, or null.
 */
export function newDesignItems({ items, registry, registryPath, enginePrefix = '', globalStylesheet = '', tokenPrefixes = [] }) {
  const out = []
  const existing = (registry?.families ?? []).map((f) => ({ label: f.id, tokens: nameTokens(`${f.id} ${f.title}`) }))
  const added = new Set()
  for (const l of items?.lines ?? []) {
    const h = l.file === registryPath ? /^### ([a-z0-9][a-z0-9-]*)\s*[—-]/.exec(l.text) : null
    if (h) {
      added.add(h[1])
      out.push({ kind: 'family', name: h[1], file: l.file, line: l.line, nearest: nearest(h[1], existing.filter((e) => e.label !== h[1])) ?? null })
    }
  }
  const seen = new Set()
  for (const s of items?.engineClasses ?? []) {
    if (globalStylesheet && s.file !== globalStylesheet) continue
    if (!enginePrefix || !s.name.startsWith(enginePrefix) || seen.has(s.name)) continue
    seen.add(s.name)
    out.push({ kind: 'engine class', name: `.${s.name}`, file: s.file, line: s.line, nearest: nearest(s.name, existing.filter((e) => !added.has(e.label))) ?? null })
  }
  const prefixes = (tokenPrefixes ?? []).filter(Boolean)
  for (const t of items?.tokens ?? []) {
    if (globalStylesheet && t.file !== globalStylesheet) continue
    if (prefixes.length && !prefixes.some((p) => t.name.startsWith(p))) continue
    if (seen.has(t.name)) continue
    seen.add(t.name)
    out.push({ kind: 'token', name: t.name, file: t.file, line: t.line, nearest: nearest(t.name, existing.filter((e) => !added.has(e.label))) ?? null })
  }
  return out
}

/** The real shoot: `scripts/styleqa/shot.mjs` of the trusted main folder (`codeRoot`) on the plan's folder, one route, one picture. */
export function realShoot({ root, codeRoot = root, run = spawnSync, node = process.execPath }) {
  return async ({ route, out }) => {
    const r = run(node, [join(codeRoot, 'scripts', 'styleqa', 'shot.mjs'), `--route=${route}`, `--out=${out}`, `--root=${root}`], { cwd: root, encoding: 'utf8', timeout: 120_000, windowsHide: true })
    return r.status === 0 ? { ok: true, path: out } : { ok: false, error: String(r.error?.message ?? `${r.stderr ?? ''}${r.stdout ?? ''}`).trim().split(/\r?\n/).pop() }
  }
}

/** The family id the item belongs to for a design remark: the family itself, else the nearest one, else null. */
const familyOf = (item) => (item.kind === 'family' ? item.name : item.nearest)

const noticeOf = ({ nnn, run, item, image }) => ({
  title: `Run ${run}: plan ${nnn} adds a new design — ${item.name}`.slice(0, 120),
  text: `New ${item.kind} ${item.name} (plan ${nnn}); nearest existing family: ${item.nearest ?? 'none'}; picture: ${image}. The run keeps going.`,
})

/** The text of the entry of the run's list of a new design piece. */
export const designWhat = ({ item, image }) => `${familyOf(item) ? `[design:${familyOf(item)}] ` : ''}new ${item.kind} ${item.name} (nearest family: ${item.nearest ?? 'none'}) — picture: ${image}`

/**
 * Shows every item: a screenshot, a notice, an entry of that list. Never throws, never waits for the Human.
 * → { shown: [{ item, image, route }], lines: [report lines] }.
 */
export async function showNewDesigns({ nnn, run, runDir, items = [], catalogRoute = '', planRoute = '', shoot, notify, decided }) {
  const shown = []
  const lines = []
  if (!items.length) return { shown, lines }
  const route = String(catalogRoute || planRoute || '').trim()
  if (!route) {
    lines.push(`new design pieces of plan ${nnn} not shown: no ui.catalogRoute is set and the plan has no page of its own to render them on`)
    for (const item of items) try { decided({ plan: nnn, kind: DESIGN_KIND, what: designWhat({ item, image: '(no picture: no catalog page set)' }), why: 'the plan added a design piece; no ui.catalogRoute is set, so no picture was taken', undo: '' }) } catch { /* the list is best-effort */ }
    return { shown, lines }
  }
  if (!catalogRoute) lines.push(`ui.catalogRoute is not set: the new design pieces of plan ${nnn} are shown on the plan's own page ${route}`)
  for (const item of items) {
    try {
      const out = join(runDir, 'new-design', `${nnn}-${slug(item.name)}.png`)
      const r = await shoot({ route, out, item })
      const image = r?.ok && r.path ? String(r.path).replace(/\\/g, '/') : ''
      if (!image) {
        lines.push(`new design ${item.name} (plan ${nnn}): no picture (${String(r?.error ?? 'the shot failed').slice(0, 160)})`)
        decided({ plan: nnn, kind: DESIGN_KIND, what: designWhat({ item, image: '(no picture: the shot failed)' }), why: 'the plan added a design piece; the picture could not be taken', undo: '' })
        continue
      }
      notify(noticeOf({ nnn, run, item, image }))
      decided({ plan: nnn, kind: DESIGN_KIND, what: designWhat({ item, image }), why: 'the plan added a design piece; shown as a picture, the run did not wait', undo: '' })
      shown.push({ item, image, route })
      lines.push(`new design ${item.name} (plan ${nnn}): picture ${image}, nearest family ${item.nearest ?? 'none'}`)
    } catch (e) {
      lines.push(`new design ${item.name} (plan ${nnn}): not shown (${String(e?.message ?? e).slice(0, 160)})`)
    }
  }
  return { shown, lines }
}

/**
 * A family on a page with no `layout:` line for a breakpoint: the screenshot of that breakpoint (already taken by the
 * visual check) is sent as a notice with a proposed line, and listed `design`. `propose(family, breakpoint)` gives the
 * line the Human's `ok` writes. → { shown, lines }.
 */
export function showMissingLayouts({ nnn, run, missing = [], propose, notify, decided }) {
  const shown = []
  const lines = []
  for (const m of missing) {
    try {
      const proposed = String(propose?.(m.family, m.breakpoint) ?? '').replace(/\s+/g, ' ').trim()
      const line = proposed || 'none — the Human writes it'
      const image = String(m.shot ?? '').replace(/\\/g, '/')
      const item = { kind: 'layout', name: `${m.family} at ${m.breakpoint}`, nearest: m.family }
      notify({ title: `Run ${run}: plan ${nnn} — ${m.family} has no ${m.breakpoint} layout`.slice(0, 120), text: `Family ${m.family} has no layout line for ${m.breakpoint} (plan ${nnn}); picture: ${image}; proposed: ${line}. The run keeps going.` })
      // The marker (and so the write on `ok`) exists only for a real proposal.
      decided({ plan: nnn, kind: DESIGN_KIND, what: `[design:${m.family}] ${m.family} has no ${m.breakpoint} layout line — picture: ${image}${proposed ? ` — ok writes the proposed line ${layoutMarker(m.family, m.breakpoint)} ${proposed}` : ' — no proposal (no @media rule, no measured fact)'}`, why: 'a family on a changed page has no layout line for this breakpoint; the line shown is a proposal', undo: '' })
      shown.push({ item, image, line })
      lines.push(`layout of ${m.family} at ${m.breakpoint}: proposed "${line}" (picture ${image})`)
    } catch (e) {
      lines.push(`layout of ${m.family} at ${m.breakpoint}: not shown (${String(e?.message ?? e).slice(0, 160)})`)
    }
  }
  return { shown, lines }
}
