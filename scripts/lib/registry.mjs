/**
 * The family registry (path `paths.reuseRegistry`, default docs/brain/component-families.md): one
 * `### <family-id> — <title>` heading per family, bullet fields below it (`selector`, `when`, `files`, and for a control
 * family `matches` — class-name words, `classes` — its engine classes, `local` — local classes allowed to differ), one
 * header line `Reuse enforced from plan: NNN` and an optional line `Allowed local classes: .a, .b`. Every backticked repo
 * path in the file is a path that must exist.
 */
import { readFileSync, existsSync } from 'node:fs'
import { join, isAbsolute } from 'node:path'

export const REGISTRY_PATH = "docs/brain/component-families.md" || 'docs/brain/component-families.md'

const FIELD = /^\s*[-*]\s+(selector|when|files|matches|classes|local)\s*:\s*(.*)$/i
// `- layout: phone: row actions collapse into one ⋮ menu`; a bare `- layout:` opens nested `  - phone: …` lines.
const LAYOUT_LINE = /^\s*[-*]\s+layout\s*:\s*(?:([a-z][\w-]*)\s*:\s*(\S.*)|())$/i
const LAYOUT_NESTED = /^\s{2,}[-*]\s+([a-z][\w-]*)\s*:\s*(\S.*)$/i
const REPO_PATH_RE =/^[\w.@-]+(?:\/[\w.@-]+)+\/?$/

/** { enforcedFrom, families: [{ id, title, line, end (last line of its block), selector, when, files }], paths: [{ path, line }] } */
export function parseRegistry(text) {
  const enforced = String(text).match(/^(?:Reuse enforced|Enforced) from plan:\s*(\d+)/m)
  const families = []
  const paths = []
  let cur = null
  let field = null
  let last = null
  const all = String(text).split(/\r?\n/)
  all.forEach((l, i) => {
    if (/^#{1,6} /.test(l) && last) { last.end = i; last = null }
    const h = l.match(/^### ([a-z0-9][a-z0-9-]*)\s*[—-]\s*(.*)$/)
    if (h) {
      cur = { id: h[1], title: h[2].trim(), line: i + 1, end: all.length, selector: '', when: '', files: '', matches: '', classes: '', local: '', layout: {} }
      families.push(cur)
      last = cur
      field = null
    } else if (/^#{1,3} /.test(l)) {
      cur = null
      field = null
    } else if (cur && (LAYOUT_LINE.test(l) || (field === 'layout' && LAYOUT_NESTED.test(l)))) {
      // `- layout: phone: <text>` (one line per breakpoint), or `- layout:` with `  - phone: <text>` lines below it.
      const m = l.match(LAYOUT_LINE) ?? l.match(LAYOUT_NESTED)
      field = 'layout'
      if (m[2] !== undefined) cur.layout[m[1].toLowerCase()] = m[2].trim()
    } else if (cur) {
      const f = l.match(FIELD)
      if (f) {
        field = f[1].toLowerCase()
        cur[field] = f[2].trim()
      } else if (field && /^\s{2,}\S/.test(l)) cur[field] = `${cur[field]} ${l.trim()}`.trim()
      else if (!l.trim() || /^\s*[-*]\s/.test(l)) field = null
    }
    for (const m of l.matchAll(/`([^`]+)`/g)) if (REPO_PATH_RE.test(m[1])) paths.push({ path: m[1], line: i + 1 })
  })
  const allowedLocal = [...String(text).matchAll(/^Allowed local classes:[ \t]*(.*)$/gm)].map((m) => m[1])
  return { enforcedFrom: enforced ? Number(enforced[1]) : null, allowedLocal, families, paths }
}

/** The parsed registry of a repo, or null when the file is missing. `override` replaces the configured path (tests). */
export function readRegistryFile(root, override) {
  const path = String(override || REGISTRY_PATH).replace(/\\/g, '/')
  const abs = isAbsolute(path) ? path : join(root, path)
  if (!existsSync(abs)) return null
  return parseRegistry(readFileSync(abs, 'utf8'))
}

/**
 * `layout:` lines against the project's breakpoint names: one message per line that names a breakpoint the project does
 * not define (or per family, when the project defines none). [] = every layout line is allowed.
 */
export function layoutProblems(registry, names) {
  const known = new Set((names ?? []).map((n) => String(n).toLowerCase()))
  const out = []
  for (const f of registry?.families ?? []) {
    for (const bp of Object.keys(f.layout ?? {})) {
      if (!known.has(bp)) out.push(`REUSE: layout "${bp}" of family ${f.id} (${REGISTRY_PATH}:${f.line}) is not a breakpoint of this project${known.size ? ` — defined: ${[...known].join(', ')}` : ' — no breakpoint is defined in styleqa.tokenFiles'}`)
    }
  }
  return out
}

/** The `layout:` lines of the named families: ["<family> <breakpoint>: <line>", …] (families without one are left out). */
export function layoutLinesFor(registry, familyIds) {
  const want = new Set(familyIds ?? [])
  const out = []
  for (const f of registry?.families ?? []) {
    if (!want.has(f.id)) continue
    for (const [bp, line] of Object.entries(f.layout ?? {})) out.push(`${f.id} ${bp}: ${line}`)
  }
  return out
}

/** The registry text with `- layout: <breakpoint>: <line>` added under the family, or null when it has no such family. */
export function withLayout(text, family, breakpoint, line) {
  const lines = String(text).split(/(?<=\n)/)
  const head = lines.findIndex((l) => new RegExp(`^### ${family}\\s*[—-]`).test(l))
  if (head < 0) return null
  let end = head + 1
  while (end < lines.length && !/^#{1,3} /.test(lines[end])) end++
  const eol = String(text).includes('\r\n') ? '\r\n' : '\n'
  const mine = new RegExp(`^\\s*[-*]\\s+layout\\s*:\\s*${breakpoint}\\s*:`, 'i')
  const at = lines.findIndex((l, i) => i > head && i < end && mine.test(l))
  const next = `- layout: ${breakpoint}: ${String(line).replace(/\s+/g, ' ').trim()}${eol}`
  if (at >= 0) lines[at] = next
  else {
    // After the family's last bullet line.
    let pos = head + 1
    for (let i = head + 1; i < end; i++) if (/^\s*[-*]\s/.test(lines[i]) || /^\s{2,}\S/.test(lines[i])) pos = i + 1
    if (pos > 0 && !/\n$/.test(lines[pos - 1])) lines[pos - 1] += eol
    lines.splice(pos, 0, next)
  }
  return lines.join('')
}
