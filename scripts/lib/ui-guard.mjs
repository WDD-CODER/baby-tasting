/**
 * UI guard — a PreToolUse hook on Edit / Write / MultiEdit of the project's templates and component stylesheets. It
 * refuses, before the write lands, the mechanical style mistakes a script can be sure of, and tells the agent the fix:
 *
 *   ui-engine-unknown   a template uses an engine class (reuse.enginePrefix) that reuse.globalStylesheet does not define
 *   ui-engine-local     a component stylesheet defines an engine class (engines live in the global stylesheet only)
 *   ui-raw-color        a component stylesheet line adds a #hex / rgb() / hsl() colour instead of a token
 *   <project rule id>   a rule of reuse.uiGuardRules (JSON): { rules: [{ id, file: "template"|"style", match: [regex],
 *                       unless?: [regex], fix }] } — `match` must all hit one tag (template) or one line (style)
 *
 * Only what the write ADDS is judged (a line or tag that is already in the file, or in the Edit's old_string, is never
 * refused), so old debt never blocks an edit. The first template or stylesheet edit of a session also gets a one-time
 * reminder (additionalContext): read the page recipe (reuse.pageRecipesDoc) and the look (reuse.designDoc) first.
 *
 * Input: the hook's JSON on stdin ({ tool_name, tool_input, session_id, cwd }). Output: one JSON line, or nothing.
 * Never blocks on its own failure: a check that cannot run allows the write (the gate's kit-checks are the backstop).
 * Node built-ins only; one file read per edit plus the global stylesheet (cached per process).
 */
import { readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, relative, isAbsolute, resolve, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const SETTINGS = {
  enginePrefix: "c-" || '',
  globalStylesheet: "src/styles.scss" || '',
  designDoc: "" || '',
  pageRecipesDoc: "" || '',
  rulesFile: "" || '',
}

const TEMPLATE = /\.(html|vue|svelte)$/i
const STYLE = /\.(scss|css|less)$/i
const isTest = (p) => /\.(spec|test)\.[a-z]+$/i.test(p)
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Every engine class the global stylesheet defines, `&--x` / `&__x` nested under `.c-y` included. */
export function definedEngines(css, prefix) {
  const out = new Set()
  if (!prefix) return out
  const re = new RegExp(`\\.(${escRe(prefix)}[A-Za-z0-9_-]+)`, 'g')
  let parent = null
  for (const line of String(css).split(/\r?\n/)) {
    for (const m of line.matchAll(re)) out.add(m[1])
    const top = new RegExp(`^\\.(${escRe(prefix)}[A-Za-z0-9_-]+)`).exec(line)
    if (top) parent = top[1]
    const nest = /^\s*&((?:--|__|-)[A-Za-z0-9_-]+)/.exec(line)
    if (nest && parent) out.add(parent + nest[1])
  }
  return out
}

/** The engine classes a piece of template text uses: class="…", [class.x], [ngClass]/:class string literals. */
export function usedEngines(text, prefix) {
  const out = new Set()
  if (!prefix) return out
  const word = new RegExp(`(?:^|[\\s"'{,])(${escRe(prefix)}[A-Za-z0-9_-]+)(?=[\\s"'},:]|$)`, 'g')
  for (const m of String(text).matchAll(/\bclass\s*=\s*"([^"]*)"/g)) for (const w of m[1].matchAll(word)) out.add(w[1])
  for (const m of String(text).matchAll(new RegExp(`\\[class\\.(${escRe(prefix)}[A-Za-z0-9_-]+)\\]`, 'g'))) out.add(m[1])
  for (const m of String(text).matchAll(/\[(?:ngClass|class)\]\s*=\s*"([^"]*)"/g)) for (const w of m[1].matchAll(word)) out.add(w[1])
  return out
}

const tags = (text) => [...String(text).matchAll(/<[a-zA-Z][^>]*>/g)].map((m) => m[0])
const lines = (text) => String(text).split(/\r?\n/)
const compile = (list) => (Array.isArray(list) ? list : list ? [list] : []).map((r) => new RegExp(r))

/**
 * The problems the added text brings: [{ rule, fix }]. `before` is the text that was there (the file, or the Edit's
 * old_string); only tags / lines / classes that are new are judged.
 */
export function uiProblems({ file, before = '', after = '', defined = null, settings = SETTINGS, rules = [] }) {
  const out = []
  const s = settings
  if (TEMPLATE.test(file)) {
    if (s.enginePrefix && defined) {
      const had = usedEngines(before, s.enginePrefix)
      for (const c of usedEngines(after, s.enginePrefix)) {
        // A name built in code (`'c-chip--' + tone`) ends in - or _: its full name is not in the text, so it is not judged.
        if (/[-_]$/.test(c)) continue
        if (!had.has(c) && !defined.has(c)) out.push({ rule: 'ui-engine-unknown', fix: `.${c} is not an engine class of ${s.globalStylesheet} — use one that exists (docs/brain/inventory.md lists them) or the family's variant; never invent one in a template` })
      }
    }
    const oldTags = new Set(tags(before))
    for (const t of tags(after).filter((x) => !oldTags.has(x))) {
      for (const r of rules.filter((x) => x.file === 'template')) {
        if (r.match.every((re) => re.test(t)) && !r.unless.some((re) => re.test(t))) out.push({ rule: r.id, fix: `${r.fix} (in: ${t.slice(0, 120)})` })
      }
    }
  } else if (STYLE.test(file) && file !== s.globalStylesheet) {
    const oldLines = new Set(lines(before).map((l) => l.trim()))
    for (const l of lines(after).filter((x) => x.trim() && !oldLines.has(x.trim()))) {
      if (s.enginePrefix && new RegExp(`^\\s*\\.${escRe(s.enginePrefix)}[A-Za-z0-9_-]+`).test(l)) out.push({ rule: 'ui-engine-local', fix: `"${l.trim()}" defines an engine class in a component stylesheet — engines live in ${s.globalStylesheet} only; use the class in the template, or a component-local class name` })
      if (!/^\s*--[\w-]+\s*:/.test(l) && /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\(/.test(l.replace(/var\([^)]*\)/g, ''))) out.push({ rule: 'ui-raw-color', fix: `"${l.trim()}" adds a raw colour — use a var(--*) colour token` })
      for (const r of rules.filter((x) => x.file === 'style')) {
        if (r.match.every((re) => re.test(l)) && !r.unless.some((re) => re.test(l))) out.push({ rule: r.id, fix: `${r.fix} (in: ${l.trim().slice(0, 120)})` })
      }
    }
  }
  return out
}

/** The project rules file, compiled: [{ id, file, match: [RegExp], unless: [RegExp], fix }]. */
export function loadRules(root, file = SETTINGS.rulesFile) {
  if (!file) return []
  try {
    const j = JSON.parse(readFileSync(join(root, file), 'utf8'))
    return (j.rules ?? []).filter((r) => r && r.id && r.fix && r.match).map((r) => ({ id: r.id, file: r.file === 'style' ? 'style' : 'template', match: compile(r.match), unless: compile(r.unless), fix: r.fix }))
  } catch {
    return []
  }
}

/** What the tool will write: [{ before, after }] for the file. */
function writes(tool, input, current) {
  if (tool === 'Write') return [{ before: current, after: String(input.content ?? '') }]
  if (tool === 'Edit') return [{ before: String(input.old_string ?? ''), after: String(input.new_string ?? '') }]
  if (tool === 'MultiEdit') return (input.edits ?? []).map((e) => ({ before: String(e.old_string ?? ''), after: String(e.new_string ?? '') }))
  return []
}

/** The one-time reminder for this session (a marker file in the OS temp folder). */
function remindOnce(sessionId, s) {
  if (!sessionId || !(s.designDoc || s.pageRecipesDoc)) return ''
  const dir = join(tmpdir(), 'kit-ui-guard')
  const mark = join(dir, String(sessionId).replace(/[^\w-]/g, '_'))
  if (existsSync(mark)) return ''
  try { mkdirSync(dir, { recursive: true }); writeFileSync(mark, '1') } catch { return '' }
  const docs = [s.pageRecipesDoc && `the page recipe in ${s.pageRecipesDoc} (build the page or panel from its "built from" pieces and give it every listed state)`, s.designDoc && `the look in ${s.designDoc} (a later section overrides an earlier one)`].filter(Boolean)
  return `UI edit: before styling, read ${docs.join(' and ')}. Never a bare container with no title, content or actions.`
}

/** The worktree that holds `abs` (the nearest folder with a `.git` file or folder), so a builder folder is judged by its own files. */
export function worktreeOf(abs, fallback) {
  for (let d = dirname(abs); ; d = dirname(d)) {
    if (existsSync(join(d, '.git'))) return d
    if (dirname(d) === d) return fallback
  }
}

export function decide(event, { root: rootIn = process.cwd(), settings = SETTINGS, readFile = (p) => readFileSync(p, 'utf8') } = {}) {
  const input = event?.tool_input ?? {}
  const abs = input.file_path ? (isAbsolute(input.file_path) ? input.file_path : resolve(event.cwd ?? rootIn, input.file_path)) : ''
  if (!abs) return null
  const root = worktreeOf(abs, rootIn)
  const file = relative(root, abs).replace(/\\/g, '/')
  if (file.startsWith('..') || isTest(file) || !(TEMPLATE.test(file) || STYLE.test(file))) return null
  let current = ''
  try { current = readFile(abs) } catch { current = '' }
  let defined = null
  if (TEMPLATE.test(file) && settings.enginePrefix && settings.globalStylesheet) {
    try { defined = definedEngines(readFile(join(root, settings.globalStylesheet)), settings.enginePrefix) } catch { defined = null }
  }
  const rules = loadRules(root, settings.rulesFile)
  const problems = writes(event.tool_name, input, current).flatMap((w) => uiProblems({ file, before: w.before, after: w.after, defined, settings, rules }))
  if (problems.length) return { deny: `UI guard refused this write to ${file}:\n${problems.map((p) => `- ${p.rule}: ${p.fix}`).join('\n')}\nFix it and write again. (A rule that is wrong here: say so to the Human; do not work around it.)` }
  const note = remindOnce(event.session_id, settings)
  return note ? { note } : null
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  let raw = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (d) => { raw += d })
  process.stdin.on('end', () => {
    let out = null
    try {
      const ev = JSON.parse(raw || '{}')
      const root = process.env.CLAUDE_PROJECT_DIR || resolve(fileURLToPath(new URL('../..', import.meta.url)))
      out = decide(ev, { root })
    } catch { out = null }
    if (out?.deny) {
      const esc = JSON.stringify(out.deny)
      process.stdout.write(`{"permission":"deny","agent_message":${esc},"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":${esc}}}\n`)
    } else if (out?.note) {
      process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: out.note } })}\n`)
    }
    process.exit(0)
  })
}
