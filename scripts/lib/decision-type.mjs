/**
 * What a decision line is (docs/agent/decision-review.md). Loads nothing: scripts/decision-log.mjs must run in a fresh
 * clone or worktree, where scripts/node_modules is missing; lib/orch-run.mjs passes these on to the run's scripts.
 */
// A decision that names one of these is shown first. `author` and
// `authorship` do not match (`auth` alone is a word); `price` does. scripts/orch-state.mjs carries a mirror copy of this rule (SENSITIVE_CODE_RE).
export const SENSITIVE_RE = /\b(auth|authn|authz|authentication|authori[sz]\w*|login|password\w*|permission\w*|roles?|tokens?|sessions?|secur\w*|secrets?|encrypt\w*|schema\w*|migrat\w*|columns?|data shape|payments?|pay|prices?|pricing|money|billing|invoices?|currenc\w*|refunds?)\b/i

/** `behaviour`, `seen`, `removes` — the type word a decision line starts with; `other` when it has none. */
export function decisionType(text) {
  const m = /^\s*(behaviour|seen|removes):/i.exec(String(text ?? ''))
  return m ? m[1].toLowerCase() : 'other'
}

/** A decision the Human should see before the others: it removes something, or names sign-in, data shape, money or security. */
export const needsLook = (d) => decisionType(d?.text) === 'removes' || SENSITIVE_RE.test(String(d?.text ?? ''))
