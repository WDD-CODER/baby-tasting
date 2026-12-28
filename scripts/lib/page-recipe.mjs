/**
 * Page recipes: which shared pieces make a whole page of a given kind, and which states it shows. A project that sets
 * `reuse.pageRecipesDoc` keeps one `### <recipe id>` section per recipe there, with `- rule:`, `- built from:` and
 * `- states:` lines. A plan names the recipe of each page it adds or changes under `## UI/UX Notes`:
 *
 *   Page recipe: <recipe id> — <page>
 *   Page recipe: new — <why no recipe fits>          (the Human decides; a yes adds the recipe to the doc)
 *   Page recipe: none — no screen: <why>             (a print sheet, a redirect: nothing a person looks at)
 *
 * Used by run-plans.mjs (the builder's PAGE_RECIPE lines), scope-check.mjs --recipe (the save-plan shape check) and
 * scripts/lib/checks/page-recipe.mjs (the gate: a branch that adds a component needs a recipe that is not `none`).
 * A line `Enforced from plan: NNN` in the recipes doc leaves older plans unchecked. Node built-ins only.
 */

const LINE_RE = /^\s*(?:[-*]\s*)?Page recipe:\s*`?([A-Za-z0-9_-]+)`?\s*(?:(?:—|–|-{1,2}|:)\s*(.*))?$/i

/** Every `Page recipe:` line of a plan: [{ id, note }], id lower case (`none`, `new` or a recipe id). */
export function planRecipes(planText) {
  const out = []
  for (const l of String(planText ?? '').replace(/\r\n/g, '\n').split('\n')) {
    const m = LINE_RE.exec(l)
    if (m) out.push({ id: m[1].toLowerCase(), note: (m[2] ?? '').trim() })
  }
  return out
}

/** The `### <id>` recipe sections of a recipes doc: Map id → { kind, rule, builtFrom, states }. */
export function recipeSections(docText) {
  const map = new Map()
  let cur = null
  for (const l of String(docText ?? '').replace(/\r\n/g, '\n').split('\n')) {
    const h = /^###\s+`?([A-Za-z0-9_-]+)`?\s*$/.exec(l)
    if (h) {
      cur = { kind: '', rule: '', builtFrom: '', states: '' }
      map.set(h[1].toLowerCase(), cur)
      continue
    }
    if (/^#{1,2}\s/.test(l)) { cur = null; continue }
    if (!cur) continue
    const f = /^\s*-\s*(kind|rule|built from|states):\s*(.*)$/i.exec(l)
    if (f) cur[f[1].toLowerCase() === 'built from' ? 'builtFrom' : f[1].toLowerCase()] = f[2].trim()
  }
  // A doc that also holds other rules (`- kind: behaviour`) lends only its recipes; a section with no kind is a recipe.
  for (const [id, s] of map) if (s.kind && !/^recipe\b/i.test(s.kind)) map.delete(id)
  return map
}

/** The plan number below which plans are not checked (`Enforced from plan: NNN` in the doc), or 0. */
export function enforcedFrom(docText) {
  const m = /^\s*Enforced from plan:\s*(\d{1,4})\b/im.exec(String(docText ?? ''))
  return m ? Number(m[1]) : 0
}

/** A `none` line that says the piece has no screen of its own. */
export const isNoScreen = (r) => r.id === 'none' && /^no screen\b/i.test(r.note)

/**
 * The builder's PAGE_RECIPE lines: one per named recipe, with its rule, its pieces and its states, so the builder builds
 * the page from them instead of from an empty container. `new` and `none` lines are passed on as they are.
 */
export function recipeTaskLines({ planText, docText, docPath = 'the page recipes doc' }) {
  const sections = recipeSections(docText)
  return planRecipes(planText).map((r) => {
    if (r.id === 'none' || r.id === 'new') return `${r.id}${r.note ? ` — ${r.note}` : ''}`
    const s = sections.get(r.id)
    if (!s) return `${r.id}${r.note ? ` (${r.note})` : ''}: not a recipe of ${docPath} — ask, do not invent one`
    return [`${r.id}${r.note ? ` (${r.note})` : ''}`, s.rule && `rule: ${s.rule}`, s.builtFrom && `built from: ${s.builtFrom}`, s.states && `states: ${s.states}`].filter(Boolean).join(' · ')
  })
}

/**
 * The save-plan check of the plan's `Page recipe:` lines: [problem]. A line naming an id the doc does not have, or a
 * `none` that does not say `no screen: <why>`, is a problem. No line at all is not: the gate check
 * (checks/page-recipe.mjs) asks for one when the branch adds a component.
 */
export function recipeLineProblems({ planText, docText, docPath = 'the page recipes doc' }) {
  const sections = recipeSections(docText)
  const out = []
  for (const r of planRecipes(planText)) {
    if (r.id === 'new') continue
    if (r.id === 'none') {
      if (!isNoScreen(r)) out.push(`"Page recipe: none${r.note ? ` — ${r.note}` : ''}" — none is only for a piece with no screen: write "none — no screen: <why>", or name the recipe of the page the change sits on (a new panel, popup or section is part of that page)`)
      continue
    }
    if (!sections.has(r.id)) out.push(`"Page recipe: ${r.id}" — no "### ${r.id}" section in ${docPath}; name one of: ${[...sections.keys()].join(', ') || '(none yet)'}, or "new — <why>"`)
  }
  return out
}
