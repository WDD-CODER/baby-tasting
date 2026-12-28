/**
 * Layout draft — one proposed `layout:` block per component family, for the Human to approve once.
 *
 *   node scripts/styleqa/layout-draft.mjs [--dry-run] [--facts=<file>] [--registry=<path>] [--out=<file>]
 *                                         [--root=<folder>] [--settings=<file>] [--note]
 *
 * For each registry family that lacks a `layout:` line for a breakpoint of the project (the breakpoints are read from
 * styleqa.tokenFiles, breakpoints.mjs), it reads the family's stylesheets (the `files:` paths ending in a stylesheet
 * extension), takes the declarations inside `@media` rules, and says per breakpoint what changes there; the measured facts
 * of the family's three screenshots (--facts=<file>: { "<family>": { "<breakpoint>": { "tapMin": 44, "rowActions": 2,
 * "overflow": false } } }, written by a sweep) are added when given.
 *   --dry-run  prints the proposed blocks, writes nothing.
 *   (default)  writes them to <styleqa.outDir>/layout-proposal.md (or --out) for one approval; the registry is never written
 *              here — the Human's approval puts a line in with `node scripts/decision-log.mjs note --layout …`.
 *   --note     prints one `NOTE layout: <n> families have no layout lines — node scripts/styleqa/layout-draft.mjs` line (sync).
 * Exit 0 = printed or written; 1 = a bad argument or no registry. Node built-ins only besides the kit's own modules.
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { resolve, join, dirname, relative, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readRegistryFile } from '../lib/registry.mjs'
import { loadSettings } from './config.mjs'
import { breakpointsOf, bandOf } from './breakpoints.mjs'
import { parseStylesheet } from './static-checks.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const SHEET = /\.(?:s?css|less|sass)$/i
const TOKEN_REF = /(?:--|\$|@)(?:bp|breakpoints?)[-_]([\w-]+)/i
const WIDTH = /\(\s*(min|max)-width\s*:\s*(\d*\.?\d+)px\s*\)/i

/** The breakpoint name an @media prelude targets (a token reference, else a px width), or null. */
export function mediaBand(prelude, bps) {
  const t = TOKEN_REF.exec(prelude)
  if (t && bps.some((b) => b.name === t[1].toLowerCase())) return t[1].toLowerCase()
  const w = WIDTH.exec(prelude)
  if (w) return bandOf(w[1].toLowerCase() === 'max' ? Number(w[2]) - 1 : Number(w[2]), bps)
  return null
}

/** What changes at each breakpoint inside the @media rules of these stylesheet texts: { <breakpoint>: ["sel { prop: value }", …] }. */
export function mediaChanges(texts, bps) {
  const out = {}
  for (const text of texts) {
    for (const item of parseStylesheet(text)) {
      if (item.kind !== 'decl') continue
      const mi = item.stack.findIndex((s) => /^@media\b/i.test(s))
      if (mi < 0) continue
      const band = mediaBand(item.stack[mi], bps)
      if (!band) continue
      const sel = item.stack.slice(mi + 1).filter((s) => !s.startsWith('@')).join(' ') || '(root)'
      ;(out[band] ??= []).push(`${sel} { ${item.prop}: ${item.value} }`)
    }
  }
  return out
}

/** The proposed text of one breakpoint line, or '' when nothing is known about it. */
export function proposeLine({ changes = [], facts = null }) {
  const parts = []
  if (changes.length) parts.push(`the stylesheet changes ${[...new Set(changes)].slice(0, 4).join('; ')}`)
  if (facts) {
    const f = []
    if (Number.isFinite(facts.tapMin)) f.push(`smallest tap target ${facts.tapMin}px`)
    if (Number.isFinite(facts.rowActions)) f.push(`${facts.rowActions} action button${facts.rowActions === 1 ? '' : 's'} in the widest row`)
    if (facts.overflow === false) f.push('nothing wider than the screen')
    if (facts.overflow === true) f.push('content wider than the screen')
    if (f.length) parts.push(`measured: ${f.join(', ')}`)
  }
  return parts.join(' — ')
}

/** The proposals: [{ family, lines: [{ breakpoint, text }] }] for every family with a missing breakpoint line. */
export function draftLayouts({ root, registry, bps, facts = {}, read = (p) => (existsSync(join(root, p)) ? readFileSync(join(root, p), 'utf8') : '') }) {
  const out = []
  for (const f of registry.families) {
    const missing = bps.filter((b) => !f.layout?.[b.name])
    if (!missing.length) continue
    const sheets = [...String(f.files).matchAll(/`?([\w./@-]+\.(?:s?css|less|sass))`?/gi)].map((m) => m[1]).filter((p) => SHEET.test(p))
    const changes = mediaChanges(sheets.map(read), bps)
    const lines = missing.map((b) => {
      const text = proposeLine({ changes: changes[b.name] ?? [], facts: facts?.[f.id]?.[b.name] ?? null })
      return { breakpoint: b.name, text: text || 'no @media rule and no measured fact — the Human writes this line', known: Boolean(text) }
    })
    out.push({ family: f.id, lines })
  }
  return out
}

/** (family, breakpoint) → the proposed line from the stylesheet and the facts, or '' when nothing is known (never a placeholder). */
export function proposeFor({ root, registry, bps, facts = {} }) {
  return (family, breakpoint) => {
    const only = { families: (registry?.families ?? []).filter((f) => f.id === family) }
    return draftLayouts({ root, registry: only, bps, facts }).flatMap((d) => d.lines).find((l) => l.breakpoint === breakpoint && l.known)?.text ?? ''
  }
}

export const blockOf = (d) => [`### ${d.family}`, ...d.lines.map((l) => `- layout: ${l.breakpoint}: ${l.text}`)].join('\n')

function parseArgs(argv) {
  const a = {}
  for (const x of argv) {
    const m = /^--([a-z-]+)(?:=(.*))?$/.exec(x)
    if (!m || !['dry-run', 'facts', 'registry', 'out', 'root', 'settings', 'note'].includes(m[1])) throw new Error(`unknown argument ${x}`)
    a[m[1]] = m[2] ?? true
  }
  return a
}

export function main(argv, print = (l) => console.log(l)) {
  let a
  try { a = parseArgs(argv) } catch (e) { print(`LAYOUT_DRAFT: ${e.message}`); return 1 }
  const root = resolve(typeof a.root === 'string' ? a.root : join(HERE, '..', '..'))
  const settings = loadSettings(typeof a.settings === 'string' ? resolve(a.settings) : null)
  const registry = readRegistryFile(root, typeof a.registry === 'string' ? a.registry : undefined)
  if (!registry) {
    if (a.note) return 0
    print('LAYOUT_DRAFT: no family registry found')
    return 1
  }
  const bps = breakpointsOf(root, settings)
  if (!bps.length) {
    if (!a.note) print('LAYOUT_DRAFT: no breakpoint is defined in styleqa.tokenFiles (a token whose name holds bp or breakpoint, valued in px) — nothing to draft')
    return a.note ? 0 : 1
  }
  let facts = {}
  if (typeof a.facts === 'string') {
    try { facts = JSON.parse(readFileSync(resolve(root, a.facts), 'utf8')) } catch (e) { print(`LAYOUT_DRAFT: --facts unreadable: ${e.message}`); return 1 }
  }
  const drafts = draftLayouts({ root, registry, bps, facts })
  if (a.note) {
    if (drafts.length) print(`NOTE layout: ${drafts.length} famil${drafts.length === 1 ? 'y has' : 'ies have'} no layout lines — node scripts/styleqa/layout-draft.mjs`)
    return 0
  }
  for (const d of drafts) for (const l of blockOf(d).split('\n')) print(l)
  if (a['dry-run']) {
    print(`LAYOUT_DRAFT: ${drafts.length} famil${drafts.length === 1 ? 'y' : 'ies'} proposed (dry run — nothing written)`)
    return 0
  }
  const out = typeof a.out === 'string' ? resolve(root, a.out) : join(root, settings.outDir, 'layout-proposal.md')
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, `# Proposed layout lines\n\nOne block per family. Approve once (the Human); a line goes into the registry only through the Human's \`ok\`.\n\n${drafts.map(blockOf).join('\n\n')}\n`)
  print(`LAYOUT_DRAFT: ${drafts.length} famil${drafts.length === 1 ? 'y' : 'ies'} proposed → ${(isAbsolute(out) ? relative(root, out) : out).replace(/\\/g, '/')} (the registry is not changed)`)
  return 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))
