/**
 * Decision log — what a run or a Worker decided without the Human, as one numbered list with the way back; the outcome of
 * the Human's validation cards; the Human's design corrections (docs/agent/decision-review.md). Nothing here is
 * graded: a wrong decision the Human names is changed, not scored.
 *
 *   node scripts/decision-log.mjs list    --run <name> [--cap 15] [--status <status.json>] [--dir <folder>]
 *       the run's own decisions (status.json selfDecided, advisor answers included, ids S<n>) with their undo line, then the
 *       builders' decisions that remove something or touch a sensitive subject (D<n>); a `seen:` item never. Printed only.
 *   node scripts/decision-log.mjs list    --plan <plan file> [--cap 15] [--dir <folder>]
 *       the `- decision:` lines of the plan's `## Execution Notes`: removes first, then behaviour (/ship)
 *   node scripts/decision-log.mjs cards   --plan <plan file> --reply "ok: 1 2 · failed: 3 <what went wrong> · skipped: 4" [--run <name>]  [--slot <slot folder>]
 *       one row per named card (the plan's [human] / [ui] Done-when items, numbered) in docs/brain/card-outcomes.jsonl
 *   node scripts/decision-log.mjs note    --design --family <id> --text "<the Human's design correction>" [--plan NNN] [--run <name>]
 *       one row in docs/brain/remarks/design.jsonl. From the 2nd remark of a family (defaults.suggestAfter) it prints
 *       `DEFAULTS: suggest design-<family> …` and the line proposed for the family's `when:` guidance — shown only.
 *   node scripts/decision-log.mjs note    --design --family <id> --accept-when "<line>"
 *       after the Human's `default yes design-<family>` (the default is `on`): adds the line to the family's `when:`.
 *   node scripts/decision-log.mjs note    --layout --run <name> --ids S3,S4 --dir <merge folder> --status <the run's status.json in the main folder>
 *       the Human's ok on proposed layout lines (`[layout:<family>:<breakpoint>]` items of the list): written to the registry
 *       on the run branch; a folder on the main branch is refused
 *   node scripts/decision-log.mjs note    --layout --family <id> --breakpoint <name> --text "<the layout line>"
 *
 * Node built-ins only. Exit 0 = ok, 1 = a file problem, 2 = usage (malformed reply, bad flag).
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { decisionType, needsLook } from './lib/decision-type.mjs'

const DESIGN = 'docs/brain/remarks/design.jsonl'
// The settings of the design remarks; the CLI lays the project's own over them (paths and defaults.suggestAfter).
const DESIGN_SETTINGS = { contract: 'docs/project/product-defaults.md', registry: 'docs/brain/component-families.md', suggestAfter: 2 }
const USAGE = 'usage: decision-log.mjs list --run <name> | list --plan <plan file> | cards --plan <plan file> --reply "ok: 1 2 · failed: 3 <what went wrong>" | note --design … | note --layout …'

const squash = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()
const typeOf = (d) => (d?.type && d.type !== 'other' ? d.type : decisionType(d?.text))

/** The `- decision:` items under `## Execution Notes` of a plan's text, without that prefix (an indented line continues one). */
export function planDecisions(planText) {
  const out = []
  let inNotes = false
  let open = false
  for (const l of String(planText ?? '').split(/\r?\n/)) {
    if (/^## /.test(l)) inNotes = /^## Execution Notes\s*$/.test(l)
    const m = inNotes && /^- decision:\s*(.*)$/.exec(l)
    if (m) out.push(m[1])
    else if (open && /^\s+\S/.test(l) && !/^\s*- /.test(l)) out[out.length - 1] += ` ${l.trim()}`
    else { open = false; continue }
    open = true
  }
  // A plan from an older kit may carry a grade mark at the end of the line.
  return out.map((t) => squash(squash(t).replace(/\s*\[graded D\d+ (?:ok|✗|unshown) \d{4}-\d{2}-\d{2}\]$/, '')))
}

export const LIST_CAP = 15
export const LIST_HEAD = 'DECIDED WITHOUT YOU — reply ok, or a number with what you want instead (3 use formatMoney · 7 keep the old field)'

/** The self-decided entries with an id each: `S<n>` kept where given, the others numbered on from the highest, in order. */
export function selfDecidedWithIds(list) {
  const rows = (Array.isArray(list) ? list : []).filter((d) => d && typeof d === 'object')
  let next = Math.max(0, ...rows.map((d) => Number(/^S(\d+)$/.exec(String(d.id ?? ''))?.[1] ?? 0))) + 1
  return rows.map((d) => (/^S\d+$/.test(String(d.id ?? '')) ? { ...d } : { ...d, id: `S${next++}` }))
}

/**
 * The items of a run's list, in order: the run's own decisions (selfDecided, advisor answers included) with their undo
 * line, then the builders' decisions the Human should see (needsLook: something removed, or a sensitive subject).
 */
export function listItems({ selfDecided = [], decisions = [] } = {}) {
  const own = selfDecidedWithIds(selfDecided).map((d) => {
    const advisor = /^advisor\b/i.test(String(d.kind ?? ''))
    const text = advisor || !String(d.kind ?? '').trim() ? squash(d.what) : `${squash(d.kind)}: ${squash(d.what)}`
    return { id: d.id, plan: String(d.plan ?? ''), text, line: `[${advisor ? 'advisor' : 'decided'}] ${String(d.plan ?? '')} ${text}${squash(d.undo) ? ` — undo: ${squash(d.undo)}` : ''}` }
  })
  const built = (Array.isArray(decisions) ? decisions : []).filter((d) => d && /^D\d+$/.test(String(d.id)) && typeOf(d) !== 'seen' && needsLook(d)).map((d) => {
    const text = squash(String(d.text ?? '').replace(/^\s*behaviour:\s*/i, ''))
    return { id: d.id, plan: String(d.plan ?? ''), text, line: `[builder] ${String(d.plan ?? '')} ${text}` }
  })
  return [...own, ...built]
}

/** The cards of a plan: its Done-when items that need the Human (`[human]`, `[ui]` or untagged), numbered 1… in order. */
export function planCards(planText) {
  const out = []
  let inSection = false
  for (const line of String(planText ?? '').replace(/\r\n/g, '\n').split('\n')) {
    if (/^#{1,6}\s/.test(line)) {
      inSection = /^#{1,6}\s+(Goals\s*&\s*Success Criteria|Success Criteria|Done when)\b/i.test(line)
      continue
    }
    if (!inSection) continue
    const m = /^[-*]\s+(?:\[[ xX]\]\s+)?(.*)$/.exec(line)
    if (!m) continue
    const tag = /^\[([a-z:]+)\]\s*/.exec(m[1])
    if (tag && /^auto/.test(tag[1])) continue
    out.push({ card: out.length + 1, kind: tag?.[1] === 'ui' ? '[ui]' : '[human]', text: squash(m[1].replace(/^\[[a-z:]+\]\s*/, '')) })
  }
  return out
}

/**
 * A card reply: `done` (all passed) or groups `ok: 1 2 · failed: 3 <what went wrong> · skipped: 4` (`passed:` = `ok:`).
 * Returns { items: [{ card, outcome: passed | failed | skipped, note }] } or { error }.
 */
export function parseCardReply(reply, count) {
  const text = String(reply ?? '').trim()
  if (/^(done|ok)\.?$/i.test(text)) return { items: Array.from({ length: count }, (_, i) => ({ card: i + 1, outcome: 'passed', note: '' })) }
  const items = []
  const add = (card, outcome, note = '') => {
    if (!(card >= 1 && card <= count)) return `card ${card} does not exist (the plan has ${count})`
    if (items.some((i) => i.card === card)) return `card ${card} is named twice`
    items.push({ card, outcome, note })
    return null
  }
  const parts = text.split(/\s*(?:·|;|\r?\n)\s*/).filter(Boolean)
  if (!parts.length) return { error: 'an empty reply' }
  for (const p of parts) {
    const m = /^(ok|passed|failed|skipped)\s*:\s*([\s\S]*)$/i.exec(p)
    if (!m) return { error: `"${p}" does not start with ok:, failed: or skipped:` }
    const outcome = { ok: 'passed', passed: 'passed', failed: 'failed', skipped: 'skipped' }[m[1].toLowerCase()]
    if (outcome === 'failed') {
      // `failed: 3 the total is wrong, 5 no hint` — a number, then its words up to the next `, <number>`.
      if (!/^\s*\d/.test(m[2])) return { error: 'failed: takes a card number, then what went wrong' }
      for (const f of m[2].split(/\s*,\s*(?=\d+\b)/).filter(Boolean)) {
        const g = /^(\d+)\b\s*([\s\S]*)$/.exec(f.trim())
        if (!g) return { error: `"${f}" does not start with a card number` }
        const e = add(Number(g[1]), 'failed', squash(g[2]))
        if (e) return { error: e }
      }
    } else {
      const nums = m[2].split(/[\s,]+/).filter(Boolean)
      if (!nums.length || nums.some((x) => !/^\d+$/.test(x))) return { error: `${m[1]}: takes card numbers only` }
      for (const x of nums) {
        const e = add(Number(x), outcome)
        if (e) return { error: e }
      }
    }
  }
  return { items: items.sort((a, b) => a.card - b.card) }
}

// ----
const oneLine = (s) => String(s ?? '').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim()
const today = () => new Date().toISOString().slice(0, 10)

/** The family of a design item (`[design:<family-id>]` in its text, or kind `design` with a family), else null. */
export function designFamily(item) {
  const m = /\[design[:\s]\s*([a-z0-9][a-z0-9-]*)\]/i.exec(String(item?.text ?? ''))
  if (m) return m[1].toLowerCase()
  return item?.kind === 'design' && /^[a-z0-9][a-z0-9-]*$/.test(String(item.family ?? '')) ? item.family : null
}

/** The proposed layout line a list item carries (`[layout:<family>:<breakpoint>] <line>`), else null. */
export function layoutOf(item) {
  const m = /\[layout:([a-z0-9][a-z0-9-]*):([a-z][\w-]*)\]\s*(\S.*)$/i.exec(String(item?.text ?? ''))
  return m ? { family: m[1].toLowerCase(), breakpoint: m[2].toLowerCase(), line: m[3].trim() } : null
}

/** The status of the default `id` in the contract text, or null when it has no such entry. */
function defaultStatus(text, id) {
  const part = String(text ?? '').split(/^###\s+/m).slice(1).find((p) => p.split(/\r?\n/)[0].trim() === id)
  return part === undefined ? null : /^[-*]\s+status\s*:\s*(\w+)/m.exec(part)?.[1] ?? ''
}

/** The registry text with `line` added to the family's `when:` guidance, or null when it has no such family. */
export function withWhen(text, family, line) {
  const lines = String(text).split(/(?<=\n)/)
  const head = lines.findIndex((l) => new RegExp(`^### ${family}\\s*[—-]`).test(l))
  if (head < 0) return null
  let end = head + 1
  while (end < lines.length && !/^#{1,3} /.test(lines[end])) end++
  const eol = String(text).includes('\r\n') ? '\r\n' : '\n'
  const at = lines.findIndex((l, i) => i > head && i < end && /^\s*[-*]\s+when\s*:/i.test(l))
  if (at < 0) lines.splice(head + 1, 0, `${eol}- when: ${line}${eol}`)
  else {
    const old = lines[at].replace(/^\s*[-*]\s+when\s*:\s*/i, '').trim()
    if (old.includes(line)) return String(text)
    lines[at] = `- when: ${!old || old === '(fill in)' ? line : `${old}; ${line}`}${eol}`
  }
  return lines.join('')
}

function main(argv, design = DESIGN_SETTINGS) {
  const cmd = argv[0]
  const flags = {}
  const usage = (why) => {
    process.stderr.write(`DECISION_LOG: ${why}\n${USAGE}\n`)
    process.exit(2)
  }
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) usage(`unexpected argument "${a}"`)
    const eq = a.indexOf('=')
    if (eq > 0) flags[a.slice(2, eq)] = a.slice(eq + 1)
    else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) flags[a.slice(2)] = argv[++i]
    else flags[a.slice(2)] = true
  }
  const dir = resolve(typeof flags.dir === 'string' ? flags.dir : process.cwd())
  const readJsonl = (file) => (existsSync(file) ? readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).flatMap((l) => {
    try {
      return [JSON.parse(l)]
    } catch {
      return []
    }
  }) : [])
  const kitVersion = () => {
    try {
      return String(JSON.parse(readFileSync(join(dir, '.kit', 'install.json'), 'utf8'))?.kit?.version ?? 'unknown')
    } catch {
      return 'unknown'
    }
  }

  // The registry changes with the run or the plan: a folder whose checkout is the main branch (origin/HEAD, else main)
  // is refused, naming the run's merge folder (<repo>-orch-merge-<run>, a worktree on the run branch).
  const refuseMain = () => {
    const g = (...a) => (spawnSync('git', a, { cwd: dir, encoding: 'utf8', windowsHide: true }).stdout ?? '').trim()
    const branch = g('rev-parse', '--abbrev-ref', 'HEAD')
    const main = g('symbolic-ref', '--short', 'refs/remotes/origin/HEAD').replace(/^origin\//, '') || 'main'
    if (!branch || branch !== main) return
    const slashed = (p) => p.replace(/\\/g, '/')
    const top = slashed(g('rev-parse', '--show-toplevel') || dir)
    const where = typeof flags.run === 'string'
      ? `--dir ${dirname(top)}/${top.split('/').pop()}-orch-merge-${flags.run} --status ${top}/.claude/orchestrator-runs/${flags.run}/status.json (the run's merge folder)`
      : '--dir <the folder of the plan branch>'
    usage(`note --layout writes ${design.registry} on the run branch, never on ${main}: ${slashed(dir)} is on ${main}. Run it with ${where}`)
  }
  const readOr = (file) => {
    if (!existsSync(file)) {
      process.stderr.write(`DECISION_LOG: no file ${file.replace(/\\/g, '/')}\n`)
      process.exit(1)
    }
    return readFileSync(file, 'utf8')
  }
  const runStatus = () => {
    if (typeof flags.run !== 'string' || !flags.run) usage('--run <name> or --plan <plan file> is required')
    const file = typeof flags.status === 'string' ? resolve(flags.status) : join(dir, '.claude', 'orchestrator-runs', flags.run, 'status.json')
    try {
      return JSON.parse(readOr(file))
    } catch (e) {
      process.stderr.write(`DECISION_LOG: cannot read ${file.replace(/\\/g, '/')}: ${e.message}\n`)
      process.exit(1)
    }
  }

  const listCmd = () => {
    const cap = flags.cap === undefined ? LIST_CAP : Number(flags.cap)
    if (!(Number.isInteger(cap) && cap >= 1)) usage('--cap takes a whole number of at least 1')
    let items
    if (typeof flags.plan === 'string') {
      const nnn = /(?:^|[\\/])(\d{3})-[^\\/]*\.plan\.md$/.exec(flags.plan)?.[1] ?? ''
      const all = planDecisions(readOr(resolve(dir, flags.plan)))
      items = [...all.filter((t) => decisionType(t) === 'removes'), ...all.filter((t) => !['removes', 'seen'].includes(decisionType(t)))]
        .map((t) => ({ line: `${nnn} ${t.replace(/^\s*behaviour:\s*/i, '')}`.trim() }))
    } else items = listItems(runStatus())
    if (items.length) process.stdout.write(`${LIST_HEAD}\n`)
    items.slice(0, cap).forEach((it, i) => process.stdout.write(`${i + 1}  ${it.id ? `${it.id} ` : ''}${it.line}\n`))
    process.stdout.write(`DECISIONS: ${Math.min(items.length, cap)} shown, ${Math.max(0, items.length - cap)} more${items.length > cap ? ` (--cap ${items.length} shows all)` : ''}\n`)
  }

  // Card outcomes per card kind ([human] | [ui]).
  const CARDS = 'docs/brain/card-outcomes.jsonl'
  const appendJsonl = (rel, rowsOut) => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    const old = existsSync(join(dir, rel)) ? readFileSync(join(dir, rel), 'utf8') : ''
    writeFileSync(join(dir, rel), `${old}${old && !old.endsWith('\n') ? '\n' : ''}${rowsOut.map((r) => JSON.stringify(r)).join('\n')}\n`)
  }
  const cardsCmd = () => {
    if (typeof flags.plan !== 'string') usage('--plan <plan file> is required')
    if (typeof flags.reply !== 'string') usage('--reply "ok: 1 2 · failed: 3 <what went wrong> · skipped: 4" is required')
    const planFile = resolve(dir, flags.plan)
    if (!existsSync(planFile)) {
      process.stderr.write(`DECISION_LOG: no plan file ${flags.plan}\n`)
      process.exit(1)
    }
    const text = readFileSync(planFile, 'utf8')
    const plan = /(?:^|[\\/])(\d{3})-[^\\/]*\.plan\.md$/.exec(planFile)?.[1] ?? /^# Plan (\d{1,4})\b/m.exec(text)?.[1] ?? ''
    const cards = planCards(text)
    const parsed = parseCardReply(flags.reply, cards.length)
    if (parsed.error) usage(parsed.error)
    const date = typeof flags.date === 'string' ? flags.date : today()
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) usage(`--date "${flags.date}" is not YYYY-MM-DD`)
    const run = typeof flags.run === 'string' ? flags.run : `ship-${plan}`
    const have = new Set(readJsonl(join(dir, CARDS)).filter((r) => r.run === run && r.plan === plan).map((r) => r.card))
    const version = kitVersion()
    const rowsOut = parsed.items.filter((i) => !have.has(i.card)).map((i) => ({ date, run, plan, card: i.card, kind: cards[i.card - 1].kind, outcome: i.outcome, note: i.note, text: cards[i.card - 1].text.slice(0, 400), kitVersion: version }))
    if (rowsOut.length) appendJsonl(CARDS, rowsOut)
    const n = (o) => rowsOut.filter((r) => r.outcome === o).length
    process.stdout.write(`CARDS: ${rowsOut.length} recorded (${n('passed')} passed, ${n('failed')} failed, ${n('skipped')} skipped) → ${CARDS}\n`)
    // --slot <folder>: the cards of that validating slot are answered (and any fix handed off): stop its server and end it.
    // Loaded only here: lib/slot-procs.mjs holds config placeholders, and the kit's tools import this file from core/
    // unrendered, so a top-level import broke every one of them (SyntaxError at slot-procs.mjs:45).
    if (typeof flags.slot === 'string') {
      import('./lib/slot-procs.mjs').then(({ endSlotValidation }) => {
        const ended = endSlotValidation(resolve(flags.slot))
        process.stdout.write(ended.branch ? `CARDS: slot ${flags.slot} stopped (validating ${ended.branch} ended, ${ended.lines.length} action(s))\n` : `CARDS: slot ${flags.slot} was not validating\n`)
      }, (e) => {
        process.stderr.write(`CARDS: slot ${flags.slot} not stopped: ${String(e?.message ?? e).split('\n')[0]}\n`)
        process.exitCode = 1
      })
    }
  }
  // One design correction per family. From the suggestAfter-th one the family's default and its `when:` line are
  // proposed — printed only; the Human's `default yes` writes them. A family that has a default is not asked again.
  function recordDesign({ family, text, date, source, run = '', plan = '' }) {
    const said = oneLine(text).slice(0, 400)
    // `tag` makes the row a product-defaults remark too (the same count, the same default id).
    appendJsonl(DESIGN, [{ date, tag: `design-${family}`, family, text: said, source, run, plan }])
    const rows = readJsonl(join(dir, DESIGN)).filter((r) => r.family === family)
    process.stdout.write(`DESIGN: recorded ${family} (${rows.length}) → ${DESIGN}\n`)
    if (rows.length < design.suggestAfter) return
    const id = `design-${family}`
    const contract = join(dir, design.contract)
    const status = existsSync(contract) ? defaultStatus(readFileSync(contract, 'utf8'), id) : null
    if (status !== null) {
      process.stdout.write(`DEFAULTS: noted ${id} — already a default (${status}); not asked again\n`)
      return
    }
    process.stdout.write(`DEFAULTS: suggest ${id} — ${rows.length} times — reply: default yes ${id} | default no ${id}\n`)
    process.stdout.write(`REGISTRY: proposed for the ${family} when: line — "${said}" (not written; only after default yes ${id})\n`)
  }

  // The Human's `ok` on a proposed layout line: it becomes the family's `layout:` line for that breakpoint.
  function writeLayout({ family, breakpoint, line }) {
    const registry = join(dir, design.registry)
    const next = existsSync(registry) && design.withLayout ? design.withLayout(readFileSync(registry, 'utf8'), family, breakpoint, oneLine(line)) : null
    if (next === null) {
      process.stdout.write(`REGISTRY: layout ${breakpoint} not written — no "### ${family}" family in ${design.registry}\n`)
      return
    }
    writeFileSync(registry, next)
    process.stdout.write(`REGISTRY: layout ${breakpoint} written to the ${family} family → ${design.registry}\n`)
  }

  const noteCmd = () => {
    const date = typeof flags.date === 'string' ? flags.date : today()
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) usage(`--date "${flags.date}" is not YYYY-MM-DD`)
    if (flags.layout === true) {
      refuseMain()
      if (typeof flags.ids === 'string') {
        const items = listItems(runStatus())
        for (const id of flags.ids.split(',').map((x) => x.trim().toUpperCase()).filter(Boolean)) {
          const lay = layoutOf(items.find((i) => i.id === id))
          if (lay) writeLayout(lay)
          else process.stdout.write(`REGISTRY: ${id} carries no proposed layout line — nothing written\n`)
        }
        return
      }
      if (!/^[a-z0-9][a-z0-9-]*$/.test(String(flags.family ?? '')) || !/^[a-z][\w-]*$/.test(String(flags.breakpoint ?? '')) || typeof flags.text !== 'string' || !flags.text.trim()) usage('note --layout needs --family <family-id> --breakpoint <name> --text "<the layout line>"')
      writeLayout({ family: flags.family, breakpoint: String(flags.breakpoint).toLowerCase(), line: flags.text })
      return
    }
    if (flags.design !== true) usage('note takes --design or --layout')
    const family = String(flags.family ?? '')
    if (!/^[a-z0-9][a-z0-9-]*$/.test(family)) usage('note --design needs --family <family-id>')
    if (typeof flags['accept-when'] === 'string') {
      const contract = join(dir, design.contract)
      const fail = (why) => {
        process.stderr.write(`DECISION_LOG: ${why}\n`)
        process.exit(1)
      }
      if (!existsSync(contract) || defaultStatus(readFileSync(contract, 'utf8'), `design-${family}`) !== 'on') fail(`design-${family} is not an on default — the when: line is written only after the Human's default yes design-${family}`)
      const registry = join(dir, design.registry)
      const next = existsSync(registry) ? withWhen(readFileSync(registry, 'utf8'), family, oneLine(flags['accept-when'])) : null
      if (next === null) fail(`no "### ${family}" family in ${design.registry}`)
      writeFileSync(registry, next)
      process.stdout.write(`REGISTRY: added to the ${family} when: line → ${design.registry}\n`)
      return
    }
    if (typeof flags.text !== 'string' || !flags.text.trim()) usage('--text "<the Human\'s words>" is required')
    recordDesign({ family, text: flags.text, date, source: 'chat', run: typeof flags.run === 'string' ? flags.run : '', plan: typeof flags.plan === 'string' ? flags.plan : '' })
  }

  if (cmd === 'list') listCmd()
  else if (cmd === 'cards') cardsCmd()
  else if (cmd === 'note') noteCmd()
  else usage(cmd ? `unknown command "${cmd}"` : 'a command is required')
}

/** The project's own paths and threshold, where the installed libs load; the kit's defaults otherwise. */
async function designSettings() {
  const out = { ...DESIGN_SETTINGS }
  try {
    const r = await import('./lib/registry.mjs')
    Object.assign(out, { registry: r.REGISTRY_PATH, withLayout: r.withLayout })
    const d = await import('./lib/product-defaults.mjs')
    Object.assign(out, { contract: d.CONTRACT_PATH, suggestAfter: d.SUGGEST_AFTER })
  } catch { /* scripts/node_modules not installed: the defaults */ }
  return out
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2), await designSettings())
