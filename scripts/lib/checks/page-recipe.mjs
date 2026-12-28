// A new component is part of a page, so the plan must say which page recipe it follows: a branch that adds a component
// file (reuse.componentFiles) needs a `Page recipe:` line in its plan that names a recipe of reuse.pageRecipesDoc (or
// `new — <why>`). `none` is only for a piece with no screen (`none — no screen: <why>`). Without it the builder builds
// a bare container from the token list and none of the pieces the page kind is made of (scripts/lib/page-recipe.mjs).
// Skipped when reuse.pageRecipesDoc is unset or missing, without a plan (CI), and for plans below the doc's
// `Enforced from plan: NNN` line.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { matcher } from '../diff-items.mjs'
import { planRecipes, recipeLineProblems, enforcedFrom } from '../page-recipe.mjs'

export const id = 'page-recipe'

const SETTINGS = {
  componentFiles: ["src/app/**/*.component.ts"],
  pageRecipesDoc: "" || '',
}

const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x) : [])
const isTest = (p) => /\.(spec|test)\.[a-z]+$/i.test(p)

export function run(ctx) {
  const s = { ...SETTINGS, ...(ctx.config?.reuse ?? {}) }
  if (!s.pageRecipesDoc || !list(s.componentFiles).length) return []
  let doc
  try { doc = readFileSync(join(ctx.root, s.pageRecipesDoc), 'utf8') } catch { return [] }
  if (ctx.planText == null) {
    ctx.note('page-recipe skipped — no --plan')
    return []
  }
  const nnn = Number(/(?:^|[\\/])(\d{1,4})-[^\\/]*\.plan\.md$/.exec(String(ctx.plan ?? ''))?.[1] ?? /^# Plan (\d{1,4})\b/m.exec(ctx.planText)?.[1] ?? NaN)
  const from = enforcedFrom(doc)
  if (from && !(nnn >= from)) return []
  const isComponent = matcher(list(s.componentFiles))
  const added = (ctx.items?.files ?? []).filter((f) => f.status === 'added' && !isTest(f.path) && isComponent(f.path))
  if (!added.length) return []
  const where = ctx.plan || 'the plan'
  const findings = recipeLineProblems({ planText: ctx.planText, docText: doc, docPath: s.pageRecipesDoc }).map((hint) => ({ rule: 'page-recipe-bad', file: where, line: 1, hint }))
  if (!planRecipes(ctx.planText).length) {
    findings.push({ rule: 'page-recipe-missing', file: added[0].path, line: 1, hint: `the branch adds ${added.length} component(s) (${added.map((f) => f.path.split('/').pop()).join(', ')}): add "Page recipe: <id> — <page>" under ## UI/UX Notes of ${where}, naming the recipe of ${s.pageRecipesDoc} for the page they sit on, and build them from its pieces` })
  }
  return findings
}
