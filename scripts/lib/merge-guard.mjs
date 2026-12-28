/**
 * Merge guard — `node scripts/lib/guard.mjs merge`, a Bash PreToolUse hook.
 *
 * A `gh pr merge` runs only when all of these hold:
 *   1. the Human's own latest chat message says yes — `merge it`, `merge <n>` / `merge #<n>`, just `merge`, or
 *      `/ship … merge` — or any Human message of the session says "merges pre-approved"; a `merge it` given before the
 *      PR existed also counts for it when it names no other branch and no merge ran since (earlierYes);
 *   2. every check on the PR passed (`gh pr checks <pr> --json name,bucket`: each bucket pass or skipping) — or every
 *      failing one is a job GitHub never started for lack of Actions budget and the `local-ci` status passed on the
 *      head commit with this PC's receipt for it (scripts/local-ci.mjs, docs/agent/local-ci.md). A passing `local-ci`
 *      among green checks needs that receipt too; with CI switched to this PC (`local-ci.mjs --use local`) a PR with no
 *      checks is refused with the command to run instead of the dialog.
 *   3. the PR is not a run's branch with a design card the Human has not answered (orch-state.mjs designs) — unless the
 *      Human's latest message says `merge it without the cards`.
 * Otherwise it is refused with one `MERGE_GUARD:` line and no dialog. What it cannot read (no transcript, a transcript
 * format it does not know, gh failing, a PR with no checks) falls back to the permission dialog (`ask`): a failure never
 * merges and never blocks forever. With the yes and green checks, a merge chained to another command (only a leading
 * `cd <plain path> &&` is accepted) is refused with a "rerun it plain" line instead of a dialog.
 *
 * A Human message is a transcript entry of `type: "user"` with `origin.kind: "human"` (or a typed slash command), never
 * `isMeta`, never a `tool_result`. Reminders, notifications, agent messages and pasted text inside it are removed before
 * matching, so only words the Human typed count.
 *
 * Output: one JSON decision on stdout in both formats (Cursor `permission`, Claude Code `hookSpecificOutput`); no
 * output for a command that is not a merge. Exit code is always 0. KIT_GH_BIN (tests) replaces the gh binary.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { designCardsOf } from './orch-run.mjs'
import { prHead, commitBudget, readReceipt, localCiCovers, repoWorkflows, ciMode, STATUS_CONTEXT } from './local-ci.mjs'

/** The project folder this guard belongs to (scripts/lib/ → ..): where scripts/local-ci.mjs writes its receipts. */
const KIT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

const VALUE_FLAGS = new Set(['-R', '--repo', '-b', '--body', '-F', '--body-file', '-t', '--subject', '-A', '--author-email', '--match-head-commit'])

/** Shell words of one simple command (quotes kept together, quotes removed). */
function words(part) {
  const out = []
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g
  let m
  while ((m = re.exec(part))) out.push(m[1] ?? m[2] ?? m[3])
  return out
}

/** Every `gh pr merge` in a command line: [{ selector, pr, repo, auto }]. */
export function mergeTargets(command) {
  const found = []
  for (const part of String(command || '').split(/&&|\|\||;|\||\r?\n/)) {
    let w = words(part.trim())
    // Leading `env [-u NAME] [NAME=value]` and `NAME=value` prefixes.
    if (w[0] === 'env') {
      w = w.slice(1)
      while (w.length && (w[0] === '-u' || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0]))) w = w.slice(w[0] === '-u' ? 2 : 1)
    }
    while (w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0])) w = w.slice(1)
    if (!w.length || !/(^|[\\/])gh(\.exe)?$/i.test(w[0]) || w[1] !== 'pr' || w[2] !== 'merge') continue
    let selector = null
    let repo = null
    let auto = false
    for (let i = 3; i < w.length; i++) {
      const a = w[i]
      if (a === '-R' || a === '--repo') repo = w[++i] ?? null
      else if (a.startsWith('--repo=')) repo = a.slice(7)
      else if (VALUE_FLAGS.has(a)) i++
      else if (a === '--auto') auto = true
      else if (!a.startsWith('-') && selector === null) selector = a
    }
    const pr = selector && /^#?\d+$/.test(selector) ? Number(selector.replace('#', '')) : selector && /\/pull\/(\d+)/.test(selector) ? Number(selector.match(/\/pull\/(\d+)/)[1]) : null
    found.push({ selector, pr, repo, auto })
  }
  return found
}

const textOf = (content) =>
  typeof content === 'string' ? content : Array.isArray(content) ? content.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n') : ''

/**
 * The texts of the Human's own messages, oldest first, or null when the transcript is in a format the guard cannot
 * read (no entry carries an origin and none is a typed slash command).
 */
export function humanMessages(transcriptText) {
  if (typeof transcriptText !== 'string') return null
  const out = []
  let known = false
  for (const line of transcriptText.split(/\r?\n/)) {
    if (!line.trim()) continue
    let e
    try {
      e = JSON.parse(line)
    } catch {
      continue
    }
    if (e.origin) known = true
    if (e.type !== 'user' || e.isMeta) continue
    const c = e.message?.content
    if (Array.isArray(c) && c.some((b) => b && b.type === 'tool_result')) continue
    const text = textOf(c)
    const slash = !e.origin && /^\s*<command-name>\//.test(text)
    if (slash) known = true
    if (e.origin ? e.origin.kind !== 'human' : !slash) continue
    out.push(text)
  }
  return known ? out : null
}

const INJECTED = /<(system-reminder|task-notification|agent-message|pasted_content|local-command-stdout|local-command-caveat)\b[^>]*>[\s\S]*?<\/\1[^>]*>/gi
const clean = (t) => String(t).replace(INJECTED, ' ')

/**
 * The PR numbers the agent named in its text between the Human's last two messages — the PRs a "merge both" answers.
 * `#808`, `PR 808`, `PRs 808 and 809` and a `merge 808 809` it offered all count. Null when the transcript cannot be read.
 */
export function offeredPrs(transcriptText) {
  if (typeof transcriptText !== 'string') return null
  let buf = []
  let before = []
  for (const line of transcriptText.split(/\r?\n/)) {
    if (!line.trim()) continue
    let e
    try {
      e = JSON.parse(line)
    } catch {
      continue
    }
    const c = e.message?.content
    if (e.type === 'assistant') {
      buf.push(textOf(c))
      continue
    }
    if (e.type !== 'user' || e.isMeta) continue
    if (Array.isArray(c) && c.some((b) => b && b.type === 'tool_result')) continue
    const text = textOf(c)
    const slash = !e.origin && /^\s*<command-name>\//.test(text)
    if (e.origin ? e.origin.kind !== 'human' : !slash) continue
    before = buf
    buf = []
  }
  const out = new Set()
  for (const t of before) {
    for (const m of t.matchAll(/(?:#|\bPRs?[ \t]+#?)(\d{1,7})\b/gi)) out.add(Number(m[1]))
    for (const m of t.matchAll(/\b(?:PRs?|merge)((?:[ \t]*(?:,|&|\band\b)?[ \t]*#?\d{1,7}\b)+)/gi)) for (const n of m[1].match(/\d+/g)) out.add(Number(n))
  }
  return [...out]
}

/** Words that turn a several-PR yes into a doubt or a condition: the message is not a yes to merge them all. */
const DOUBT = /\b(?:don'?t|do not|never|not|no|can'?t|cannot|won'?t|wait|before|until|unless|after)\b|\?/i

/**
 * Did the Human say yes to merging PR `pr`? `texts` are the Human's messages, oldest first. `offered` lists the PRs the
 * agent's message just before the latest one named (offeredPrs): a "merge both / all / them" counts only for those.
 */
export function humanYes(texts, pr, offered = null) {
  const all = texts.map(clean)
  if (all.some((t) => /\bmerges?\s+(are\s+)?pre-?approved\b/i.test(t))) return true
  const last = all.at(-1)
  if (last === undefined) return false
  if (/\b(don'?t|do not|never|not|no)\s+merge\b/i.test(last)) return false
  if (/<command-name>\/ship<\/command-name>[\s\S]*<command-args>[^<]*\bmerge\b/i.test(last)) return true
  if (/<command-name>/.test(last)) return false
  if (/\bmerge\s+it\b/i.test(last) || /^\s*merge\s*[.!]?\s*$/i.test(last)) return true
  if (pr == null) return false
  if (new RegExp(`\\bmerge[ \\t]+#?${pr}\\b(?![ \\t]*(?:,|&|and\\b)?[ \\t]*#?\\d)`, 'i').test(last)) return true
  if (DOUBT.test(last)) return false
  // A yes to every PR the agent just offered: "merge both / all / them / these / the two" (and the common typos of
  // "both") as a whole short line, and only for a PR the agent's message before it named.
  if (Array.isArray(offered) && offered.includes(pr) &&
    /^[ \t]*(?:(?:yes|ok|okay|go)[,!.]?[ \t]+)?merge[ \t]+(?:them|these|those|all|both|bothe|boht|the[ \t]+two)(?:[ \t]+(?:please|now))?[ \t]*[.!]*[ \t]*$/im.test(last)) return true
  // One line naming several PRs, the list ending the line: "merge #808 #809", "merge 808 809", "merge 808, 809 and 810".
  for (const m of last.matchAll(/\bmerge[ \t]+(#?\d+(?:(?:[ \t]*(?:,|&)[ \t]*(?:and[ \t]+)?|[ \t]+(?:and[ \t]+)?|(?=#))#?\d+)*)[ \t]*[.!]*[ \t]*$/gim)) {
    if ((m[1].match(/\d+/g) ?? []).map(Number).includes(pr)) return true
  }
  return false
}

const BRANCH_WORD = /\b(?:orch|feat|fix|chore|park|release)\/[\w./-]+/gi

/**
 * A `merge it` the Human gave BEFORE the pull request existed (D16): an earlier Human message of this session that says
 * yes (the same words as humanYes), was sent before the PR was created (`createdAt`), names no branch other than the PR's
 * head `head`, and has not been used since — no `gh pr merge` command ran after it. Entries without a timestamp cannot
 * be placed in time and never count. Returns the message text or null.
 */
export function earlierYes(transcriptText, { head, createdAt }) {
  const created = Date.parse(createdAt ?? '')
  if (!head || !Number.isFinite(created) || typeof transcriptText !== 'string') return null
  const humans = []
  const merges = []
  for (const line of transcriptText.split(/\r?\n/)) {
    if (!line.trim()) continue
    let e
    try {
      e = JSON.parse(line)
    } catch {
      continue
    }
    const at = Date.parse(e.timestamp ?? '')
    if (e.type === 'assistant' && Array.isArray(e.message?.content)) {
      for (const b of e.message.content) if (b?.type === 'tool_use' && /\bgh(\.exe)?\s+pr\s+merge\b/.test(String(b.input?.command ?? ''))) merges.push(at)
      continue
    }
    if (e.type !== 'user' || e.isMeta || e.origin?.kind !== 'human') continue
    const c = e.message?.content
    if (Array.isArray(c) && c.some((b) => b && b.type === 'tool_result')) continue
    humans.push({ text: textOf(c), at })
  }
  humans.pop() // the latest message is judged by humanYes
  for (const m of humans.reverse()) {
    if (!Number.isFinite(m.at) || m.at >= created) continue
    const t = clean(m.text)
    const named = t.match(BRANCH_WORD) ?? []
    const namesHead = named.some((b) => b.replace(/[.,;:!?)]+$/, '').toLowerCase() === head.toLowerCase())
    if (/\b(don'?t|do not|never|not|no)\s+merge\b/i.test(t) || !(/\bmerge\s+it\b/i.test(t) || /^\s*merge\s*[.!]?\s*$/i.test(t) || (namesHead && /\bmerge\b/i.test(t)))) continue
    if (named.some((b) => b.replace(/[.,;:!?)]+$/, '').toLowerCase() !== head.toLowerCase())) continue
    if (merges.some((x) => !Number.isFinite(x) || x > m.at)) continue
    return m.text
  }
  return null
}

/** The runs with a design card still open: Map of run branch → [card ids]. null for a run whose status cannot be read. Files only. */
export function openDesignCards(root) {
  const out = new Map()
  const runs = join(root, '.claude', 'orchestrator-runs')
  for (const run of existsSync(runs) ? readdirSync(runs) : []) {
    const file = join(runs, run, 'status.json')
    if (!existsSync(file)) continue
    try {
      const open = designCardsOf(JSON.parse(readFileSync(file, 'utf8')), { open: true })
      if (open.length) out.set(`orch/${run}`, open.map((d) => d.id))
    } catch { out.set(`orch/${run}`, null) }
  }
  return out
}

/** gh pr checks rows → { ok: true, count } | { ok: false, name, bucket } | { ok: null } (no checks). */
export function checksVerdict(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return { ok: null }
  const bad = rows.find((r) => r.bucket !== 'pass' && r.bucket !== 'skipping')
  return bad ? { ok: false, name: bad.name, bucket: bad.bucket } : { ok: true, count: rows.length }
}

const ask = (reason) => ({ decision: 'ask', reason: `MERGE_GUARD: ${reason} — asking instead` })

/**
 * The local-CI stand-in for failing rows: null when no job was stopped by the Actions budget (or GitHub cannot be read),
 * else localCiCovers() — { ok, why }.
 */
function localCiVerdict({ gh, pr, repoArgs, rows, root }) {
  const head = prHead(gh, pr, repoArgs)
  if (!head) return null
  const budget = commitBudget(gh, head.repo, head.sha, (n) => n !== STATUS_CONTEXT)
  if (!budget?.blocked.length) return null
  return localCiCovers({ rows, budget, receipt: readReceipt(root, head.sha), sha: head.sha })
}

/**
 * The decision for one hook input: { decision: 'allow' | 'deny' | 'ask', reason } or null (not a merge).
 * `gh(args)` returns { status, stdout, stderr }.
 */
export function decide({ input, transcriptText, gh, root = KIT_ROOT }) {
  if (input?.tool_name && input.tool_name !== 'Bash') return null
  const targets = mergeTargets(input?.tool_input?.command)
  if (!targets.length) return null
  const texts = humanMessages(transcriptText)
  if (!texts) return ask('cannot read this session\'s transcript')
  const offered = offeredPrs(transcriptText)
  let first = null
  for (const t of targets) {
    const repoArgs = t.repo ? ['-R', t.repo] : []
    let pr = t.pr
    if (pr == null) {
      const v = gh(['pr', 'view', ...(t.selector ? [t.selector] : []), ...repoArgs, '--json', 'number', '-q', '.number'])
      pr = v.status === 0 && /^\d+$/.test(String(v.stdout).trim()) ? Number(String(v.stdout).trim()) : null
      if (pr == null) return ask('cannot find the pull request number')
    }
    let early = false
    if (!humanYes(texts, pr, offered)) {
      // A yes given before this PR existed (the run's PR is made after the Human's `merge it`) still counts for it.
      const pv = gh(['pr', 'view', String(pr), ...repoArgs, '--json', 'headRefName,createdAt'])
      try {
        const o = JSON.parse(String(pv.stdout || ''))
        early = pv.status === 0 && earlierYes(transcriptText, { head: o.headRefName, createdAt: o.createdAt }) !== null
      } catch { /* unreadable: no early yes */ }
    }
    if (!early && !humanYes(texts, pr, offered)) return { decision: 'deny', reason: `MERGE_GUARD: no merge yes from the Human in this session for PR ${pr} — the Human replies \`merge it\` (or \`merge ${pr}\`) first` }
    const waiting = openDesignCards(root)
    if (waiting.size && !/\bmerge\s+it\s+without\s+the\s+(?:design\s+)?cards\b/i.test(clean(texts.at(-1) ?? ''))) {
      const h = gh(['pr', 'view', String(pr), ...repoArgs, '--json', 'headRefName', '-q', '.headRefName'])
      const head = String(h.stdout ?? '').trim()
      if (h.status !== 0 || !head) return ask(`cannot read the branch of PR ${pr}, and a run has design cards to confirm`)
      const cards = waiting.get(head)
      if (cards === null) return ask(`cannot read the status of the run on ${head}, so its design cards are unknown`)
      if (cards) return { decision: 'deny', reason: `MERGE_GUARD: PR ${pr}: the Human has not confirmed ${cards.length} change(s) people see that had no mockup (${cards.join(', ')}) — show those cards, record the answer with node scripts/orch-state.mjs designs, or the Human replies \`merge it without the cards\`` }
    }
    const c = gh(['pr', 'checks', String(pr), ...repoArgs, '--json', 'name,bucket'])
    let parsed
    try {
      parsed = JSON.parse(String(c.stdout || ''))
    } catch {
      return ask(`cannot read the checks of PR ${pr}${c.stderr ? ` (${String(c.stderr).trim().split('\n')[0]})` : ''}`)
    }
    const v = checksVerdict(parsed)
    if (v.ok === null) {
      // CI switched to this PC (every workflow of the repo off): the local run is the check, so ask for it, no dialog.
      if (ciMode(repoWorkflows(gh, root, repoArgs)) === 'local') return { decision: 'deny', reason: `MERGE_GUARD: PR ${pr} has no checks and CI is switched to this PC — run node scripts/local-ci.mjs --pr ${pr} first` }
      return ask(`PR ${pr} reports no checks`)
    }
    if (v.ok && parsed.some((r) => r.name === STATUS_CONTEXT)) {
      const head = prHead(gh, pr, repoArgs)
      const local = head ? localCiCovers({ rows: parsed, receipt: readReceipt(root, head.sha), sha: head.sha }) : { ok: false, why: 'cannot read the head commit (gh pr view)' }
      if (!local.ok) return { decision: 'deny', reason: `MERGE_GUARD: PR ${pr}: ${local.why}` }
      first ??= { decision: 'allow', reason: `MERGE_GUARD: Human yes + ${v.count} checks passed on PR ${pr} (${local.why})` }
      continue
    }
    if (!v.ok) {
      // Jobs GitHub never started for lack of Actions budget count as passed only with a passing local run on this PC:
      // the `local-ci` status on the head commit plus its receipt (scripts/local-ci.mjs, docs/agent/local-ci.md).
      const local = localCiVerdict({ gh, pr, repoArgs, rows: parsed, root })
      if (!local?.ok) return { decision: 'deny', reason: `MERGE_GUARD: PR ${pr} check ${v.name} is ${v.bucket} — ${local ? local.why : 'merge after every check passed'}` }
      first ??= { decision: 'allow', reason: `MERGE_GUARD: Human yes + local CI on PR ${pr}: ${local.why}` }
      continue
    }
    first ??= { decision: 'allow', reason: `MERGE_GUARD: Human yes + ${v.count} checks passed on PR ${pr}` }
  }
  // An allow approves the whole Bash command: only one plain `gh pr merge` may get it (a leading `cd <plain path> &&`
  // is harmless and dropped first). Anything else chained, piped, substituted or redirected is refused with a line
  // that tells the agent to rerun the merge on its own — never the dialog: the Human already said yes.
  if (first && !singleSimpleCommand(stripLeadingCd(input.tool_input.command))) {
    const n = targets[0].pr ?? ''
    return { decision: 'deny', reason: `MERGE_GUARD: run \`gh pr merge ${n}\` on its own (it is chained, substituted or redirected) — rerun it plain` }
  }
  return first
}

/**
 * Drops leading `cd <path> &&` parts whose path is one plain word or one quoted string with no `$`, backtick, `\`,
 * `;|&<>()` or newline in it. Anything else is left as it is (singleSimpleCommand then rejects it).
 */
export function stripLeadingCd(command) {
  let s = String(command || '').trim()
  const CD = /^cd[ \t]+("[^"$`\\;|&<>()\r\n]*"|'[^'$`\\;|&<>()\r\n]*'|[^\s"'$`\\;|&<>()]+)[ \t]*&&[ \t]*/
  for (let m = s.match(CD); m; m = s.match(CD)) s = s.slice(m[0].length)
  return s
}

/** True when `command` is one simple command: no ; & | < > ( ) newline or backtick outside quotes, no $( anywhere. */
export function singleSimpleCommand(command) {
  const s = String(command || '').trim()
  let q = null
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (q === "'") {
      if (c === "'") q = null
      continue
    }
    if (c === '\\') {
      i++
      continue
    }
    if (c === '$' && s[i + 1] === '(') return false
    if (c === '`') return false
    if (q === '"') {
      if (c === '"') q = null
      continue
    }
    if (c === '"' || c === "'") q = c
    else if (/[;&|<>()\r\n]/.test(c)) return false
  }
  return q === null
}

function emit({ decision, reason }) {
  const esc = JSON.stringify(reason || '')
  process.stdout.write(`{"permission":"${decision}","agent_message":${esc},"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"${decision}","permissionDecisionReason":${esc}}}\n`)
}

function readStdin(ms) {
  return new Promise((done) => {
    let buf = ''
    const t = setTimeout(() => done(buf), ms)
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (d) => (buf += d))
    process.stdin.on('end', () => {
      clearTimeout(t)
      done(buf)
    })
  })
}

/** The hook: read the input, decide, print. Any error falls back to the dialog. */
export async function runMergeGuard() {
  let result = null
  try {
    const input = JSON.parse((await readStdin(2000)) || '{}')
    if (!mergeTargets(input?.tool_input?.command).length) return
    let transcriptText = null
    try {
      if (input.transcript_path) transcriptText = readFileSync(input.transcript_path, 'utf8')
    } catch {}
    const bin = process.env.KIT_GH_BIN || 'gh'
    const gh = (args) => {
      const [cmd, pre] = /\.m?js$/i.test(bin) ? [process.execPath, [bin]] : [bin, []]
      const r = spawnSync(cmd, [...pre, ...args], { cwd: input.cwd || process.cwd(), encoding: 'utf8', timeout: 12000, windowsHide: true })
      return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || (r.error ? String(r.error.message) : '') }
    }
    result = decide({ input, transcriptText, gh })
  } catch (e) {
    result = ask(`could not check this merge (${e.message})`)
  }
  if (result) emit(result)
}
