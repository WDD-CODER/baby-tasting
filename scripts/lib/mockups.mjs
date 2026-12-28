/**
 * Mockups in a plan — what a plan's `## Mockups` section says, whether the Human approved it, and which files change what
 * people see (docs/agent/mockups.md). File reads and `git ls-files` only; no model call.
 *
 *   ## Mockups
 *   - filter-bar — page: orders list — change — file: plans/mockups/201/filter-bar.html — covers: src/pages/Orders.tsx, src/index.css — does: a click filters the list; the cross clears it
 *   - none — <why no mockup is needed>
 *   Mockups-approved: Human 2026-01-31 — 1f0c…          (written by scripts/mockups.mjs, from the Human's own message)
 *
 * An approval holds for exactly what was shown: the rows, the mockup files and the stylesheets they load. A file the rows
 * cover themselves is left out of it, because the build changes that file. On when the project names its UI files
 * (reuse.componentFiles, reuse.componentStylesheets, reuse.globalStylesheet) and `ui.mockups` is not false.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, posix } from 'node:path'
import { spawnSync } from 'node:child_process'
import { extractScopeGlobs } from './plan-scope.mjs'

export const SETTINGS = {
  on: true !== false,
  componentFiles: [].concat(["src/app/**/*.component.ts"]).filter(Boolean),
  componentStylesheets: [].concat(["src/app/**/*.scss"]).filter(Boolean),
  globalStylesheet: "src/styles.scss" || '',
}
/** The Human's `no mockup needed`: open until their next message. */
export const PASS = '.claude/sessions/mockups-pass'
export const SHOWN = '.claude/sessions/mockups-shown.json'

const TEMPLATE = /\.(?:html|vue|svelte)$/i
const MARKUP = /\.[jt]sx$/i
const STYLE = /\.(?:s?css|sass|less)$/i
const isTest = (f) => /\.(?:spec|test|stories)\.[a-z]+$/i.test(f) || /(?:^|\/)(?:__tests__|e2e|tests?)\//i.test(f)
const slash = (f) => String(f).replace(/\\/g, '/').replace(/^\.\//, '')
// Loaded only when a pattern has to be matched: the edit guard reads this file on every write.
let picomatch = null
const matcher = (globs) => {
  if (!globs.length) return () => false
  picomatch ??= createRequire(import.meta.url)('picomatch')
  return picomatch(globs.map(slash), { dot: true })
}
const lf = (text) => String(text).replace(/\r\n/g, '\n')

export const isOn = (s = SETTINGS) => s.on && Boolean(s.componentFiles.length || s.componentStylesheets.length || s.globalStylesheet)

/** (file) => can this file change what people see? A page, a template or a stylesheet; never a test, a doc or a mockup. */
export function visibleFile(s = SETTINGS) {
  if (!isOn(s)) return () => false
  return (file) => {
    const f = slash(file)
    if (isTest(f) || /^(?:docs|plans|\.[^/]+|node_modules)\//.test(f)) return false
    if (TEMPLATE.test(f)) return true
    if (MARKUP.test(f)) return matcher(s.componentFiles)(f)
    return STYLE.test(f) && (f === s.globalStylesheet || matcher(s.componentStylesheets)(f))
  }
}

/** The section: { found, none, rows: [{ id, page, kind, file, covers, does }], problems, approved } */
export function parseMockups(planText) {
  const section = /^## Mockups[^\n]*\n([\s\S]*?)(?=^## |$(?![\s\S]))/m.exec(lf(planText))?.[1]
  const out = { found: section !== undefined, none: '', rows: [], problems: [], approved: null }
  if (section === undefined) return out
  const text = section.replace(/<!--[\s\S]*?-->/g, '')
  out.approved = /^Mockups-approved:\s*Human\s+\d{4}-\d{2}-\d{2}\s+—\s+([0-9a-f]{16})\s*$/m.exec(text)?.[1] ?? null
  for (const line of text.split('\n').filter((l) => /^\s*-\s+\S/.test(l))) {
    const parts = line.replace(/^\s*-\s+/, '').split(/\s+[—–]\s+/).map((p) => p.trim())
    if (/^none\b/i.test(parts[0])) {
      out.none = parts.slice(1).join(' — ')
      if (!out.none) out.problems.push('"- none" needs a reason: - none — <why no mockup is needed>')
      continue
    }
    const value = (key) => parts.find((p) => p.toLowerCase().startsWith(`${key}:`))?.slice(key.length + 1).trim().replace(/^`|`$/g, '') ?? ''
    const row = {
      id: parts[0], page: value('page'), kind: parts.find((p) => /^(?:new|change)$/i.test(p))?.toLowerCase() ?? '', file: slash(value('file')),
      covers: value('covers').split(',').map((c) => slash(c.trim().replace(/^`|`$/g, ''))).filter(Boolean), does: value('does'),
    }
    if (!/^[\w-]+$/.test(row.id)) out.problems.push(`"${row.id.slice(0, 40)}" is not a short id (letters, digits, dashes)`)
    for (const key of ['page', 'kind', 'file', 'does']) if (!row[key]) out.problems.push(`${row.id}: ${key === 'kind' ? 'say new or change' : `"${key}:" is missing`}`)
    if (!row.covers.length) out.problems.push(`${row.id}: "covers:" is missing (the files this mockup lets the builder change)`)
    if (row.file && !/^plans\/mockups\/[\w-]+\/[\w-]+\.html$/.test(row.file)) out.problems.push(`${row.id}: the file is plans/mockups/<plan number>/<id>.html`)
    out.rows.push(row)
  }
  if (out.none && out.rows.length) out.problems.push('"- none" and a mockup row exclude each other')
  if (!out.none && !out.rows.length && !out.problems.length) out.problems.push('the section is empty: one row per new or changed page, or - none — <why>')
  return out
}

/** The stylesheets a mockup loads from the repository, @import included. */
function stylesOf(root, file, seen = new Set()) {
  const text = existsSync(join(root, file)) ? readFileSync(join(root, file), 'utf8') : ''
  const links = [...text.matchAll(/<link\b[^>]*\bhref\s*=\s*["']([^"']+\.css)["']|@import\s+(?:url\(\s*)?["']?([^"')\s;]+\.css)/gi)].map((m) => m[1] ?? m[2])
  for (const link of links) {
    if (/^(?:[a-z]+:)?\/\//i.test(link)) continue
    const f = posix.normalize(posix.join(posix.dirname(file), link))
    if (f.startsWith('..') || seen.has(f)) continue
    seen.add(f)
    stylesOf(root, f, seen)
  }
  return seen
}

/**
 * Why a mockup is not a plain picture: an approval must cover everything it shows, and the sheet opens it in the Human's
 * browser. So no scripts, frames, remote addresses or pictures from files, and only stylesheets the approval can follow.
 */
export function contentProblems(html) {
  // Comments are judged like the rest: a browser ends some of them earlier than a pattern does.
  const text = String(html)
  const out = []
  if (/<(?:script|iframe|frame|object|embed|base|form|animate\w*|set)\b|<meta\b[^>]*http-equiv|[\s/"']on[a-z]+\s*=|j\s*a\s*v\s*a\s*s\s*c\s*r\s*i\s*p\s*t\s*:/i.test(text)) out.push('it holds a script, a frame, a form or an event handler')
  if (/(?:\b(?:src|srcset|href|poster|action)\s*=\s*["']?|url\(\s*["']?|@import\s+["']?)\s*(?:https?:)?\/\//i.test(text)) out.push('it loads something from another address')
  // An address is a plain path or #id, listed by its letters: nothing to decode, so nothing to hide in it.
  if ([...text.matchAll(/\bhref\s*=\s*/gi)].some((m) => !/^(?:"[\w./#-]*"|'[\w./#-]*')/.test(text.slice(m.index + m[0].length)))) out.push('a link is not a plain local path in quotes')
  if ([...text.matchAll(/<link\b[^>]*>/gi)].some((m) => !/\bhref\s*=\s*(?:"[^"?#]+\.css"|'[^'?#]+\.css')/i.test(m[0]))) out.push('a <link> is not a plain local stylesheet (href="….css")')
  if ([...text.matchAll(/\b(?:src|srcset|poster)\s*=\s*["']?|url\(\s*["']?/gi)].some((m) => !/^(?:data:|#)/i.test(text.slice(m.index + m[0].length)) && !/@import\s+$/i.test(text.slice(0, m.index)))) out.push('it shows a picture or a font from a file: draw it inline (svg or data:)')
  return out
}

/** What an approval holds for, or null when a mockup file is missing. */
export function printOf(root, rows) {
  if (!rows.length || rows.some((r) => !r.file || !existsSync(join(root, r.file)))) return null
  const own = matcher(rows.flatMap((r) => r.covers))
  const files = new Set(rows.flatMap((r) => [r.file, ...stylesOf(root, r.file)]).filter((f) => existsSync(join(root, f)) && !own(f)))
  const hash = (text) => createHash('sha256').update(text).digest('hex')
  return hash(JSON.stringify([rows, [...files].sort().map((f) => [f, hash(lf(readFileSync(join(root, f), 'utf8')))])])).slice(0, 16)
}

const tracked = (root) => {
  const r = spawnSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true })
  return r.status === 0 ? r.stdout.split('\0').filter(Boolean) : []
}

/** The visible files the plan's scope reaches: existing ones, and new ones it names. */
export function visibleInScope(root, planText, { settings = SETTINGS, files = null } = {}) {
  if (!isOn(settings)) return []
  const globs = (extractScopeGlobs(lf(planText)) ?? []).map(slash)
  if (!globs.length) return []
  const inScope = matcher(globs)
  const visible = visibleFile(settings)
  return [...new Set([...globs.filter((g) => !/[*?{}[\]]/.test(g)), ...(files ?? tracked(root)).filter((f) => inScope(f))])].filter(visible)
}

/**
 * One plan's state: off · not-needed (it changes nothing visible) · missing (no section) · bad · none (with its reason) ·
 * waiting · changed (approved, then edited) · approved. `covers` holds only what an approval covers.
 */
export function mockupState(root, planText, opts = {}) {
  const settings = opts.settings ?? SETTINGS
  const p = parseMockups(planText)
  const base = { rows: p.rows, none: p.none, problems: p.problems, covers: [], print: null }
  if (!isOn(settings)) return { ...base, state: 'off' }
  if (!p.found) {
    const visible = visibleInScope(root, planText, { ...opts, settings })
    return { ...base, visible, state: visible.length ? 'missing' : 'not-needed' }
  }
  if (p.problems.length) return { ...base, state: 'bad' }
  if (p.none) return { ...base, state: 'none' }
  const print = printOf(root, p.rows)
  // A stylesheet drawn for the mockups is judged like them; the project's own are the app's, and are judged there.
  const unsafe = print ? p.rows.flatMap((r) => [r.file, ...[...stylesOf(root, r.file)].filter((f) => f.startsWith('plans/') && existsSync(join(root, f)))].flatMap((f) => contentProblems(readFileSync(join(root, f), 'utf8')).map((why) => `${f}: ${why}`))) : []
  if (unsafe.length) return { ...base, state: 'bad', problems: unsafe }
  if (!print) return { ...base, state: 'bad', problems: p.rows.filter((r) => !existsSync(join(root, r.file))).map((r) => `${r.id}: ${r.file} does not exist`) }
  if (p.approved === print) return { ...base, print, state: 'approved', covers: p.rows.flatMap((r) => r.covers) }
  return { ...base, print, state: p.approved ? 'changed' : 'waiting' }
}

/** Visible files among `files` that no approved mockup covers, one group per folder: [{ where, files }]. */
export function uncovered(files, covers = [], settings = SETTINGS) {
  const visible = visibleFile(settings)
  const ok = matcher(covers)
  const groups = new Map()
  for (const f of files.map(slash).filter((x) => visible(x) && !ok(x))) {
    // A component's own folder is its page; files that share a folder (pages/Orders.tsx) are told apart by name.
    const name = basename(f).replace(/\..*$/, '')
    const where = STYLE.test(f) && f === settings.globalStylesheet ? f : `${dirname(f)}/${name}`
    groups.set(where, [...(groups.get(where) ?? []), f])
  }
  return [...groups].map(([where, list]) => ({ where, files: list }))
}

/** The plan text with the approval line written (an older one is replaced). */
export function withApproval(planText, print, date) {
  const eol = planText.includes('\r\n') ? '\r\n' : '\n'
  const text = lf(planText)
  const section = /^## Mockups[^\n]*\n[\s\S]*?(?=^## |$(?![\s\S]))/m.exec(text)
  if (!section) return planText
  const body = section[0].replace(/^Mockups-approved:.*\n?/gm, '').trimEnd()
  const next = `${body}\n\nMockups-approved: Human ${date} — ${print}\n\n`
  return (text.slice(0, section.index) + next + text.slice(section.index + section[0].length)).trimEnd().concat('\n').replace(/\n/g, eol)
}

/** Why a tool may not make this write: the Human's yes and its records are written by `mockups.mjs hear` alone.
 * `edits` are the tool's { old_string, new_string } or { content }; `command` is a shell command that writes the file. */
export function forgedApproval({ root, file, edits = [], command = null }) {
  const f = slash(file)
  if ([PASS, SHOWN].includes(f.toLowerCase())) return `MOCKUPS: ${f} is written only by scripts/mockups.mjs.`
  const lines = (text) => (lf(text).match(/^Mockups-approved:.*$/gm) ?? [])
  if (!/\.plan\.md$/i.test(f)) return null
  let now = ''
  try { now = lf(readFileSync(join(root, f), 'utf8')) } catch { /* a new plan */ }
  // The text the edits give, judged against the file on disk: an old_string proves nothing.
  let next = now
  for (const e of edits) next = e?.old_string ? next.split(lf(e.old_string)).join(lf(e.new_string ?? '')) : lf(e?.content ?? e?.new_string ?? '')
  const had = new Set(lines(now))
  const before = parseMockups(now).approved // as the check reads it, comments and all
  return (command !== null && /mockups-approved/i.test(command)) || [next, ...edits.map((e) => String(e?.new_string ?? ''))].some((t) => lines(t).some((l) => !had.has(l))) || (parseMockups(next).approved ?? before) !== before ? 'MOCKUPS: the "Mockups-approved:" line is written only from the Human\'s own message (reply: designs ok). Never write it yourself.' : null
}

/** Is this a kind of file the edit rule may concern? Asked when the rule itself cannot run. */
export const maybeVisible = (file, s = SETTINGS) => isOn(s) && (TEMPLATE.test(file) || MARKUP.test(file) || STYLE.test(file))

/** Why a session may not write this visible file now, or null. `plan` is the branch's plan file, when it has one. */
export function editProblem({ root, file, plan = null, settings = SETTINGS }) {
  const f = slash(file)
  if (!visibleFile(settings)(f) || existsSync(join(root, PASS))) return null
  let text = ''
  try { text = plan ? readFileSync(join(root, plan), 'utf8') : '' } catch { /* no plan file: judged as none */ }
  const s = text ? mockupState(root, text, { settings, files: [] }) : { state: 'no-plan', covers: [] }
  if (s.state === 'none' || (s.state === 'approved' && matcher(s.covers)(f))) return null
  const why = s.state === 'no-plan' ? 'this branch has no plan with an approved mockup' : s.state === 'approved' ? `the approved mockups of ${plan} do not cover it` : s.state === 'missing' || s.state === 'not-needed' ? `${plan} has no ## Mockups section` : `the mockups of ${plan} are ${s.state}`
  return `MOCKUPS: ${f} changes what people see, and ${why}. Draw a mockup and show it (docs/agent/mockups.md), or, for a change too small for one, ask the Human to reply "no mockup needed". Never write the approval yourself.`
}

/** The Human's `no mockup needed` lasts until their next message. */
export function setPass(root, on) {
  if (!on) return rmSync(join(root, PASS), { force: true })
  mkdirSync(dirname(join(root, PASS)), { recursive: true })
  writeFileSync(join(root, PASS), `${new Date().toISOString()}\n`)
}
