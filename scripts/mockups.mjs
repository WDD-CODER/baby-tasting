/**
 * The mockups of a plan: show them, and record the Human's yes (docs/agent/mockups.md).
 *
 *   node scripts/mockups.mjs show --plan <plan file>[,<plan file>]   one sheet with every mockup at every width of the project
 *   node scripts/mockups.mjs check --plan <plan file>                the same line save-plan prints; exit 1 when it blocks a save
 *   node scripts/mockups.mjs hear                                    the Human's message on stdin (the message hook runs it)
 *
 * The Human's words, each on a line of its own: `designs ok` (everything on the last sheet) · `design ok: 201, 202` ·
 * `no mockup needed` (opens the page files until the next message). `hear` is the only writer of `Mockups-approved:`, and
 * only for a plan whose mockups are still what the sheet showed. An agent without message hooks pipes the Human's own
 * message into `hear` word for word; it never makes one up.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { builderMarker } from './lib/db-write.mjs'
import { mockupState, setPass, withApproval, SETTINGS, SHOWN } from './lib/mockups.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const WIDTHS = [].concat(["375x812","620x900","768x1024","1024x768","1366x768"]).filter(Boolean)
const SHEET = '.claude/sessions/mockups-sheet.html'
const numberOf = (plan) => /(\d{1,4})(?:-[^\\/]*)?\.plan\.md$/.exec(plan)?.[1] ?? basename(plan)
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])

/** What the check says of one plan: { ok, line }. */
export function checkLine(root, plan, { settings = SETTINGS, files = null } = {}) {
  const s = mockupState(root, readFileSync(join(root, plan), 'utf8'), { settings, files })
  const say = {
    off: 'skipped (this project names no UI files, or ui.mockups is false)',
    'not-needed': 'skipped (the scope changes nothing people see)',
    missing: `missing — the scope can change what people see (${(s.visible ?? []).slice(0, 5).join(', ')}): add ## Mockups with a mockup, or - none — <why>`,
    bad: `bad — ${s.problems.join('; ')}`,
    none: `ok (none — ${s.none})`,
    waiting: `waiting for the Human — node scripts/mockups.mjs show --plan ${plan}, then the reply: designs ok`,
    changed: `waiting for the Human — changed since the approval; show it again: node scripts/mockups.mjs show --plan ${plan}`,
    approved: `ok (approved: ${s.rows.map((r) => r.id).join(', ')})`,
  }
  return { ...s, ok: !['missing', 'bad', 'waiting', 'changed'].includes(s.state), line: `MOCKUPS: ${say[s.state]}` }
}

/** The sheet: every mockup at every width, side by side, with what each control does. Frames, so no browser run is needed. */
export function sheetHtml(root, plans, widths = WIDTHS) {
  const sizes = (widths.length ? widths : ['390x844', '820x1180', '1366x768']).map((w) => String(w).split('x').map(Number)).filter(([w, h]) => w && h)
  const parts = plans.map(({ plan, rows }) => `<h1>Plan ${esc(numberOf(plan))}</h1>${rows.map((r) => {
    const src = pathToFileURL(join(root, r.file)).href
    return `<section><h2>${esc(r.id)} <small>${esc(r.kind)} · ${esc(r.page)}</small></h2><p>${esc(r.does)}</p><div class="row">${sizes.map(([w, h]) => `<figure><figcaption>${w} px — <a href="${src}">open</a></figcaption><iframe src="${src}" width="${w}" height="${h}" title="${esc(r.id)} at ${w} px" sandbox="allow-same-origin"></iframe></figure>`).join('')}</div></section>`
  }).join('')}`).join('')
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>Mockups to approve</title><style>body{margin:24px;background:#e9e9e9;color:#111;font:16px/1.5 system-ui,sans-serif}.row{display:flex;gap:20px;overflow-x:auto;align-items:flex-start}figure{margin:0}iframe{border:1px solid #999;background:#fff}small{font-weight:400}</style><p>Reply in the terminal: <b>designs ok</b>, or <b>change: &lt;id&gt; &lt;what&gt;</b>.</p>${parts}</html>\n`
}

export function show(root, plans, { settings = SETTINGS, widths } = {}) {
  const states = plans.map((plan) => ({ plan, ...checkLine(root, plan, { settings }) }))
  const waiting = states.filter((s) => s.state === 'waiting' || s.state === 'changed')
  const lines = states.filter((s) => !waiting.includes(s)).map((s) => `${s.plan} ${s.line}`)
  if (!waiting.length) return { lines, waiting: 0 }
  mkdirSync(dirname(join(root, SHEET)), { recursive: true })
  writeFileSync(join(root, SHEET), sheetHtml(root, waiting, widths))
  writeFileSync(join(root, SHOWN), `${JSON.stringify(Object.fromEntries(waiting.map((s) => [s.plan, s.print])), null, 2)}\n`)
  for (const s of waiting) for (const r of s.rows) lines.push(`${numberOf(s.plan)} ${r.id} (${r.kind}, ${r.page}): ${r.does}`)
  lines.push(`MOCKUPS_SHEET: ${pathToFileURL(join(root, SHEET)).href}`, `Reply: designs ok | ${waiting.length > 1 ? `design ok: ${numberOf(waiting[0].plan)} | ` : ''}change: <id> <what>`)
  return { lines, waiting: waiting.length }
}

/** The Human's message. Returns what to tell the session, '' when it says nothing about mockups. */
export function hear(root, message, { settings = SETTINGS, today = new Date() } = {}) {
  // The prompt of a run's builder and a notice of the harness are not the Human.
  if (builderMarker(root) || /^\s*<(?!pasted_content)/.test(message)) return ''
  const said = message.replace(/<pasted_content[\s\S]*?(<\/pasted_content[^>]*>|$)/g, '').replace(/```[\s\S]*?(```|$)/g, '')
  const small = /(?:^|[\s,.;:])no mockup needed\s*[.!]?\s*$/im.test(said)
  setPass(root, small)
  const out = small ? ['The Human said no mockup is needed: page files are open until their next message, for the change they describe.'] : []
  const all = /^\s*designs ok\s*[.!]?\s*$/im.test(said)
  const named = [...said.matchAll(/^\s*design ok:\s*(\d{1,4}(?:\s*,\s*\d{1,4})*)\s*[.!]?\s*$/gim)].flatMap((m) => m[1].split(',').map((n) => Number(n)))
  if (!all && !named.length) return out.join('\n')
  let shown = {}
  try { shown = JSON.parse(readFileSync(join(root, SHOWN), 'utf8')) } catch { /* nothing was shown */ }
  const plans = Object.keys(shown).filter((plan) => all || named.includes(Number(numberOf(plan))))
  if (!plans.length) out.push('No shown mockup matches this reply: run node scripts/mockups.mjs show --plan <plan file> first.')
  const date = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
  for (const plan of plans) {
    if (!existsSync(join(root, plan))) { out.push(`${plan}: NOT approved, the plan file is gone.`); continue }
    const text = readFileSync(join(root, plan), 'utf8')
    const s = mockupState(root, text, { settings, files: [] })
    if (s.state === 'approved') { out.push(`${plan}: already approved.`); continue }
    if (s.print !== shown[plan]) { out.push(`${plan}: NOT approved, its mockups changed since they were shown. Show them again.`); continue }
    writeFileSync(join(root, plan), withApproval(text, s.print, date))
    out.push(`${plan}: mockups approved by the Human (${s.rows.map((r) => r.id).join(', ')}). Commit the plan with its mockup files.`)
  }
  return out.join('\n')
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const [command, ...rest] = process.argv.slice(2)
  const at = rest.findIndex((a) => a === '--plan' || a.startsWith('--plan='))
  const value = at < 0 ? '' : rest[at].includes('=') ? rest[at].slice(7) : rest[at + 1] ?? ''
  const plans = value.split(',').map((p) => p.trim()).filter(Boolean).map((p) => relative(ROOT, resolve(ROOT, p)).replace(/\\/g, '/'))
  const missing = plans.find((p) => !existsSync(join(ROOT, p)))
  if (command === 'hear') {
    const text = hear(ROOT, readFileSync(0, 'utf8'))
    if (text) console.log(text)
  } else if (!['show', 'check'].includes(command) || !plans.length || missing) {
    console.error(missing ? `MOCKUPS: no plan file ${missing}` : 'usage: node scripts/mockups.mjs show|check --plan <plan file> | hear')
    process.exitCode = 2
  } else if (command === 'show') for (const line of show(ROOT, plans).lines) console.log(line)
  else for (const plan of plans) {
    const r = checkLine(ROOT, plan)
    console.log(r.line)
    if (['missing', 'bad'].includes(r.state)) process.exitCode = 1
  }
}
