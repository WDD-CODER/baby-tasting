// A page-local class that re-styles a shared control: a NEW component-stylesheet class whose name holds a word of a
// registry family's `matches:` line, or whose block gives an input / select / field / dropdown / container / wrapper
// selector its own border + padding + background → `style-local-control <file>:<line> — use <component> / <classes>`.
// A class the registry allows (a family's `local:` line, or `Allowed local classes:`) is never reported, nor an engine
// class. counts() = the debt `style-local-control` per file; an old class never blocks (see counts below).
// Run by kit-checks.mjs beside the style checks. No reuse.componentStylesheets = nothing runs.
// Settings: reuse.* (kit.config.json); a kit-checks `--config` JSON "reuse" object may lay over them (tests).
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { matcher, classNames, selectorPart } from './diff-items.mjs'
import { parseBlocks, fullSelectors } from './style-blocks.mjs'
import { readRegistryFile, REGISTRY_PATH } from './registry.mjs'
import { nameTokens } from './reuse-check.mjs'
import { readBaseline } from './debt-baseline.mjs'
import { projectFiles } from './checks/reuse-copies.mjs'

export const id = 'style-local-control'

const SETTINGS = {
  componentStylesheets: ["src/app/**/*.scss"],
  globalStylesheet: "src/styles.scss" || '',
  enginePrefix: "c-" || '',
}
const CONTROL_WORDS = ['input', 'select', 'field', 'dropdown', 'container', 'wrapper']

const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x) : [])
const settingsOf = (ctx) => ({ ...SETTINGS, ...(ctx?.config?.reuse ?? {}) })
const single = (w) => (w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w)
const wordsOf = (name) => nameTokens(name).map(single)
const names = (text) => String(text ?? '').split(/[,\s]+/).map((x) => x.replace(/[`.]/g, '').trim()).filter(Boolean)

function readText(root, file) {
  try { return readFileSync(join(root, file), 'utf8') } catch { return null }
}

/** The registry as this check reads it: the families with their match words, and the allowed local classes. */
function guidance(root) {
  const reg = readRegistryFile(root)
  const families = (reg?.families ?? []).map((f) => ({ ...f, words: names(f.matches).map((w) => single(w.toLowerCase())) }))
  const allowed = new Set([...(reg?.allowedLocal ?? []), ...families.map((f) => f.local)].flatMap(names))
  return { families, allowed }
}

/** Border, padding and background of its own: the block draws a control box. */
function drawsBox(decls) {
  const props = decls.map((d) => d.slice(0, d.indexOf(':')))
  const drawn = decls.some((d) => /^border(-(top|right|bottom|left|inline|block)(-(start|end))?)?(-(width|style|color))?:(?!\s*(0|none|unset|inherit|initial)\b)/.test(d))
  return drawn && props.some((p) => p.startsWith('padding')) && props.some((p) => p.startsWith('background'))
}

/** Map <class> → { line, word, family } of the classes in one stylesheet that look like a local control. */
export function localControls(text, { families = [], allowed = new Set(), enginePrefix = '' } = {}) {
  const out = new Map()
  const flag = (name, line, word, family) => {
    if (allowed.has(name) || (enginePrefix && name.startsWith(enginePrefix))) return
    const old = out.get(name)
    if (!old) out.set(name, { line, word, family })
    else if (!old.family && family) out.set(name, { ...old, word, family })
  }
  for (const b of parseBlocks(text)) {
    for (const sel of fullSelectors(b.stack)) {
      const parts = sel.split(/[\s>+~]+/).filter(Boolean)
      // By name: any class of the selector that holds a family's match word.
      for (const name of parts.flatMap(classNames)) {
        const mine = wordsOf(name)
        const family = families.find((f) => f.words.some((w) => mine.includes(w)))
        if (family) flag(name, b.line, family.words.find((w) => mine.includes(w)), family)
      }
      // By declarations: the styled element (the last part) or, for a bare element, its nearest class owns the box.
      if (!drawsBox(b.decls)) continue
      let at = parts.length - 1
      while (at >= 0 && !classNames(parts[at]).length) at--
      if (at < 0) continue
      const said = [...new Set([...wordsOf(parts[parts.length - 1]), ...wordsOf(parts[at])])]
      const word = CONTROL_WORDS.find((w) => said.includes(w))
      if (!word) continue
      const family = families.find((f) => f.words.includes(word)) ?? families.find((f) => wordsOf(`${f.id} ${f.title}`).includes(word))
      for (const name of classNames(parts[at])) flag(name, b.line, word, family)
    }
  }
  return out
}

/** What to use instead: the family's component and classes, else the engine classes that carry the word. */
function useOf({ family, word }, engine) {
  const selector = String(family?.selector ?? '').replace(/`/g, '').trim()
  const own = names(family?.classes).map((n) => `.${n}`)
  const shared = own.length ? own : engine.filter((n) => wordsOf(n).includes(word)).map((n) => `.${n}`)
  const use = [selector.startsWith('(') ? '' : selector, ...shared].filter(Boolean)
  if (use.length) return `use ${use.join(' / ')}${family ? ` (the ${family.id} family)` : ''}`
  return family ? `use the ${family.id} family (${REGISTRY_PATH})` : `use a shared ${word} piece (${REGISTRY_PATH})`
}

/** Every class a stylesheet text names. */
function classesIn(text) {
  const out = new Set(parseBlocks(text).flatMap((b) => fullSelectors(b.stack)).flatMap(classNames))
  for (const l of String(text).split(/\r?\n/)) {
    const sel = selectorPart(l)
    if (sel !== null) for (const n of classNames(sel)) out.add(n)
  }
  return out
}

function engineClasses(root, s) {
  const text = s.globalStylesheet && s.enginePrefix ? readText(root, s.globalStylesheet) : null
  return text === null ? [] : [...classesIn(text)].filter((n) => n.startsWith(s.enginePrefix))
}

const git = (root, args) => spawnSync('git', ['-c', 'core.quotepath=false', ...args], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true })

/** file → the classes it had at the merge base (a renamed file under its old name; a new file had none). */
function baseClasses(ctx) {
  const renamed = new Map()
  for (const l of String(git(ctx.root, ['diff', '--name-status', '-M', ctx.items.mergeBase]).stdout).split('\n')) {
    const f = l.trim().split('\t')
    if (f[0]?.startsWith('R')) renamed.set(f[2], f[1])
  }
  const cache = new Map()
  return (file) => {
    if (!cache.has(file)) {
      const r = git(ctx.root, ['show', `${ctx.items.mergeBase}:${renamed.get(file) ?? file}`])
      cache.set(file, r.status === 0 ? classesIn(r.stdout) : new Set())
    }
    return cache.get(file)
  }
}

const sheetTest = (s) => {
  const isSheet = matcher(list(s.componentStylesheets))
  return (f) => isSheet(f) && f !== s.globalStylesheet
}

export function run(ctx) {
  const s = settingsOf(ctx)
  if (!list(s.componentStylesheets).length) return []
  const isSheet = sheetTest(s)
  const changed = ctx.items.files.filter((f) => isSheet(f.path))
  if (!changed.length) return []
  const g = { ...guidance(ctx.root), enginePrefix: s.enginePrefix }
  const engine = engineClasses(ctx.root, s)
  const before = baseClasses(ctx)
  const findings = []
  for (const { path } of changed) {
    const text = readText(ctx.root, path)
    if (text === null) continue
    for (const [name, hit] of localControls(text, g)) {
      if (before(path).has(name)) continue
      findings.push({ rule: id, file: path, line: hit.line, hint: `.${name} re-styles a shared control — ${useOf(hit, engine)}` })
    }
  }
  return findings
}

/**
 * { 'style-local-control': { <file>: n } }. Only a class the branch adds can raise it: an old class counts at most what
 * the baseline already holds for its file, so a new check or a wider `matches:` line never blocks on old code. While the
 * baseline has no such kind, a count outside a branch (the first scan, --add-kind) is the whole tree.
 */
export function counts(ctx) {
  const s = settingsOf(ctx)
  if (!list(s.componentStylesheets).length) return {}
  const g = { ...guidance(ctx.root), enginePrefix: s.enginePrefix }
  const kind = readBaseline(ctx.root, ctx.config.debtBaseline).counts?.[id]
  const changed = new Set((ctx.items?.files ?? []).map((f) => f.path))
  const before = ctx.items ? baseClasses(ctx) : null
  const out = {}
  for (const file of projectFiles(ctx.root).filter(sheetTest(s))) {
    const text = readText(ctx.root, file)
    if (text === null) continue
    const found = [...localControls(text, g).keys()]
    const fresh = ctx.items && changed.has(file) ? found.filter((n) => !before(file).has(n)).length : 0
    const old = found.length - fresh
    const held = Number(kind?.files?.[file]) || 0
    const n = !ctx.items && !kind ? old : Math.min(old, held) + fresh
    if (n) out[file] = n
  }
  return { [id]: out }
}
