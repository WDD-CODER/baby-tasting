/**
 * The project's breakpoints, read from its token files (styleqa.tokenFiles): a definition whose name holds `bp` or
 * `breakpoint` and whose value is a px length is one breakpoint (`--bp-phone: 600px`, `$breakpoint-tablet: 1024px`); its
 * name is the rest of the token name (`phone`, `tablet`). A breakpoint starts at its width and lasts to the next one; the
 * smallest starts at 0.
 *
 *   import { breakpointsOf, bandOf, coverageGaps } from './breakpoints.mjs'
 *   breakpointsOf(root, settings)           // [{ name, min, max }] by min, max null for the last
 *   bandOf(375, bps)                        // → the breakpoint name a viewport width falls in
 *   coverageGaps(bps, [375, 1366])          // → the breakpoints no configured width falls in
 *
 * Node built-ins only; no placeholders (tools import it).
 */
import { readFileSync } from 'fs'
import { join } from 'path'
import { stylesheetFiles } from './static-checks.mjs'

const DEF = /^\s*(?:--|\$|@)([\w-]+)\s*:\s*(\d*\.?\d+)px\b/

/** The breakpoint definitions of the lines of one file: [{ name, width }]. */
export function breakpointDefs(text) {
  const out = []
  for (const line of String(text).split(/\r?\n/)) {
    const m = DEF.exec(line)
    if (!m || !/(?:^|[-_])(?:bp|breakpoints?)(?:$|[-_])/i.test(m[1])) continue
    const name = m[1].replace(/(?:^|[-_])(?:bp|breakpoints?)(?=$|[-_])/gi, '').replace(/^[-_]+|[-_]+$/g, '').toLowerCase()
    if (name) out.push({ name, width: Number(m[2]) })
  }
  return out
}

/** The breakpoints of the project, ascending: [{ name, min, max }]; [] when no token file defines one. */
export function breakpointsOf(root, settings) {
  if (!(settings.tokenFiles ?? []).length) return []
  const seen = new Map()
  let files = []
  try { files = stylesheetFiles(root, { ...settings, stylesheets: settings.tokenFiles }) } catch { files = [] }
  for (const f of files) {
    let text = ''
    try { text = readFileSync(join(root, f), 'utf8') } catch { continue }
    for (const d of breakpointDefs(text)) if (!seen.has(d.name)) seen.set(d.name, d.width)
  }
  const sorted = [...seen].map(([name, width]) => ({ name, width })).sort((a, b) => a.width - b.width)
  return sorted.map((b, i) => ({ name: b.name, min: i === 0 ? 0 : b.width, max: sorted[i + 1] ? sorted[i + 1].width : null }))
}

/** The breakpoint name a viewport width falls in, or null with no breakpoints. */
export function bandOf(width, bps) {
  return [...bps].reverse().find((b) => width >= b.min)?.name ?? bps[0]?.name ?? null
}

/** The breakpoints with no configured width inside them. */
export function coverageGaps(bps, widths) {
  return bps.filter((b) => !widths.some((w) => w >= b.min && (b.max === null || w < b.max)))
}

/** `phone (0–599 px)` — the wording of a report line. */
export const bandLabel = (b) => `${b.name} (${b.min}${b.max === null ? ' px and up' : `–${b.max - 1} px`})`
