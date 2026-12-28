/**
 * The `Caused-by:` plan header: a fix plan names the plan whose merge caused its bug (`Caused-by: 123`, several as
 * `Caused-by: 123, 131`) or says it does not know (`Caused-by: unknown`). `finish` reads it from every merged plan and
 * counts a Checker miss against the run that merged the cause (orch-run.mjs fillMisses); `scope-check.mjs --caused-by`
 * requires it on a bug-sourced plan. Node built-ins only.
 */

/** Plans numbered below this are never checked: the header did not exist when they were written. */
export const CAUSED_BY_FROM = 160

/** A `Source:` line that names a bug, a QA report, a failure, a fix or a regression. */
export const BUG_SOURCE_RE = /\b(bugs?|qa|failures?|failed|failing|fix(?:es|ed)?|regressions?)\b/i

const headerLine = (text, name) => {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n')
  const end = lines.findIndex((l) => /^## /.test(l))
  const head = end < 0 ? lines : lines.slice(0, end)
  const re = new RegExp(`^${name}:\\s*(.*)$`, 'i')
  for (const l of head) {
    const m = re.exec(l.trim())
    if (m) return m[1].trim()
  }
  return null
}

/**
 * The `Caused-by:` header of a plan: { present, unknown, plans: ['123', …], bad: the raw value when it is neither
 * `unknown` nor a list of plan numbers, else null }.
 */
export function causedBy(planText) {
  const raw = headerLine(planText, 'Caused-by')
  if (raw === null) return { present: false, unknown: false, plans: [], bad: null }
  if (/^unknown\.?$/i.test(raw)) return { present: true, unknown: true, plans: [], bad: null }
  const parts = raw.split(/\s*,\s*/).filter(Boolean)
  if (parts.length && parts.every((p) => /^(?:plan\s+)?\d{1,4}$/i.test(p))) return { present: true, unknown: false, plans: parts.map((p) => String(Number(p.replace(/\D/g, '')))), bad: null }
  return { present: true, unknown: false, plans: [], bad: raw }
}

/** { status: ok | missing | skipped | bad, line } — the one line `scope-check.mjs --caused-by` prints. */
export function causedByCheck(planText, nnn) {
  const n = Number(nnn)
  const c = causedBy(planText)
  if (c.bad !== null) return { status: 'bad', line: `CAUSED_BY: bad — "Caused-by: ${c.bad}" must be a plan number (Caused-by: 123) or unknown` }
  if (c.present) return { status: 'ok', line: `CAUSED_BY: ok (${c.unknown ? 'unknown' : c.plans.join(', ')})` }
  const source = headerLine(planText, 'Source') ?? ''
  if (!(Number.isFinite(n) && n >= CAUSED_BY_FROM)) return { status: 'skipped', line: `CAUSED_BY: skipped — plans below ${CAUSED_BY_FROM} are not checked` }
  if (!BUG_SOURCE_RE.test(source)) return { status: 'skipped', line: 'CAUSED_BY: skipped — the Source: line names no bug, QA report, failure, fix or regression' }
  return { status: 'missing', line: 'CAUSED_BY: missing — the Source: line names a bug; add `Caused-by: <the plan whose merge caused it>` or `Caused-by: unknown` under the title' }
}
