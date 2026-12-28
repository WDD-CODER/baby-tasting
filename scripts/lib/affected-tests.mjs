/**
 * C13: the tests a plan's change can affect — what the per-plan gate runs when orchestrator.gateTests is "affected".
 * Pure file reading, no git: the caller passes the changed files.
 *
 *   affectedTests({ root, changed }) → { files: [test file], empty: boolean }
 *
 * A test is affected when it is itself changed (and still exists), sits beside a changed file (`x.test.mjs` / `x.spec.ts`
 * next to `x.mjs`, or any test in a `__tests__/` folder there), or imports a changed file (a relative import that
 * resolves to it, one level). Empty = the caller runs the full suite. Only node-runnable tests (.mjs/.js/.cjs/.ts) count.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, posix } from 'node:path'
import { globFiles, focusedTests, nodeTestGlobs } from './local-ci.mjs'

const TEST_RE = /(?:\.(?:test|spec)\.[cm]?[jt]s$)|(?:(?:^|\/)__tests__\/[^/]+\.[cm]?[jt]s$)/
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.claude', '.kit'])
const norm = (f) => String(f).replace(/\\/g, '/').replace(/^\.\//, '')
export const isTestFile = (f) => TEST_RE.test(norm(f))

/** Every test file under `root` (repo-relative, forward slashes). */
export function listTests(root, dir = '', out = []) {
  let names = []
  try {
    names = readdirSync(join(root, dir), { withFileTypes: true })
  } catch {
    return out
  }
  for (const d of names) {
    if (SKIP_DIRS.has(d.name)) continue
    const rel = dir ? `${dir}/${d.name}` : d.name
    if (d.isDirectory()) listTests(root, rel, out)
    else if (isTestFile(rel)) out.push(rel)
  }
  return out
}

const IMPORT_RE = /\b(?:from|import|require)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g
/** The repo-relative files the text of `test` imports by a relative path (as written, and with an extension tried). */
export function importsInText(text, test) {
  const out = []
  for (const m of String(text ?? '').matchAll(IMPORT_RE)) {
    const base = posix.normalize(posix.join(posix.dirname(test), m[1]))
    out.push(base)
    for (const ext of ['.mjs', '.js', '.cjs', '.ts', '/index.mjs', '/index.js']) out.push(base + ext)
  }
  return out
}
/** The repo-relative files a test imports by a relative path (as written, and with an extension tried). */
export function importsOf(root, test) {
  let text = ''
  try {
    text = readFileSync(join(root, test), 'utf8')
  } catch {
    return []
  }
  return importsInText(text, test)
}

// True when the test sits beside a changed file: `x.test.mjs` / `x.spec.ts` for `x.mjs`, or any test of a `__tests__`
// folder whose parent holds the change.
function besideAny(t, files) {
  const dir = posix.dirname(t)
  const stem = posix.basename(t).replace(/\.(?:test|spec)(\.[cm]?[jt]s)$/, '$1').replace(/\.[cm]?[jt]s$/, '')
  const base = /(?:^|\/)__tests__$/.test(dir) ? posix.dirname(dir) : dir
  return files.some((f) => !isTestFile(f) && posix.dirname(f) === base && (posix.basename(f).replace(/\.[cm]?[jt]sx?$/, '') === stem || /(?:^|\/)__tests__\//.test(t)))
}

// A test that starts a program: spawn / execFile / exec / fork, or `node <path>` in a command line.
const STARTS_PROGRAM = /\b(?:spawn(?:Sync)?|execFile(?:Sync)?|exec(?:Sync)?|fork)\s*\(|\bnode\s+["'`$]?[\w./\\-]/
/** True when the text of a test runs `file` as a program: it starts a program and names the file with its extension. */
export function runsAsProgram(text, file) {
  const name = posix.basename(norm(file))
  if (!/\.[A-Za-z0-9]+$/.test(name) || !STARTS_PROGRAM.test(String(text ?? ''))) return false
  return String(text).includes(norm(file)) || String(text).includes(name)
}

export function affectedTests({ root, changed = [] }) {
  const files = [...new Set(changed.map(norm))].filter(Boolean)
  const set = new Set(files)
  const tests = listTests(root)
  const hit = new Set()
  for (const t of tests) {
    if (set.has(t)) hit.add(t)
    if (besideAny(t, files)) hit.add(t)
    if (importsOf(root, t).some((i) => set.has(i))) hit.add(t)
  }
  const found = [...hit].filter((t) => existsSync(join(root, t)) && statSync(join(root, t)).isFile()).sort()
  return { files: found, empty: found.length === 0 }
}

/** The word list of the command an affected set runs: `node --test <files>` (a path with a shell character is left out). */
export function affectedCommand(files) {
  const safe = files.filter((f) => /^[\w./@+-]+$/.test(f) && !f.includes('..'))
  return safe.length ? `node --test ${safe.join(' ')}` : ''
}

/**
 * The tests of `tests` a plan's change needs (the strict pick): a changed test, a test beside a changed file, a test that
 * imports a changed file, and a test that runs a changed file as a program (spawn / execFile / `node <path>` naming it).
 * A test that only mentions a changed file's name is not picked: it is `mentionOnly` (focusedTests' looser rule, the one
 * `local-ci --pr` keeps) and is left to the final gate. `read(path)` returns a test's text.
 */
export function strictTests({ changed = [], tests = [], read }) {
  const files = [...new Set(changed.map(norm))].filter(Boolean)
  const set = new Set(files)
  const picked = new Set()
  for (const t of tests) {
    let text = ''
    try { text = read(t) } catch { continue }
    if (set.has(t) || besideAny(t, files) || importsInText(text, t).some((i) => set.has(i)) || files.some((f) => !isTestFile(f) && runsAsProgram(text, f))) picked.add(t)
  }
  const loose = focusedTests({ changed: files, files: tests, read })
  return { picked: [...picked].sort(), mentionOnly: loose.filter((t) => !picked.has(t)).sort() }
}

/**
 * The release-only tests a change needs: for each `node --test <globs>` command of `releaseOnly` (`ci.releaseOnly`), the
 * files its globs match under `root` that strictTests picks. Returns { files, command, mentionOnly } — command '' when none
 * is picked or no release-only command is a `node --test` glob; `mentionOnly` = the tests that only name a changed file
 * (the final gate runs them).
 */
export function releaseTests({ root, releaseOnly = [], changed = [] }) {
  const files = new Set()
  const mention = new Set()
  const norm2 = changed.map(norm).filter(Boolean)
  for (const c of Array.isArray(releaseOnly) ? releaseOnly : []) {
    const globs = nodeTestGlobs(c)
    if (!globs || !norm2.length) continue
    const all = [...new Set(globs.flatMap((g) => globFiles(root, g)))]
    const r = strictTests({ changed: norm2, tests: all, read: (p) => readFileSync(join(root, p), 'utf8') })
    for (const f of r.picked) if (existsSync(join(root, f))) files.add(f)
    for (const f of r.mentionOnly) if (existsSync(join(root, f))) mention.add(f)
  }
  const list = [...files].sort()
  return { files: list, command: affectedCommand(list), mentionOnly: [...mention].filter((f) => !files.has(f)).sort() }
}

/** True when the project's test script is the Node runner (`node --test …`): the only runner an affected set can be given to. */
export const usesNodeRunner = (scriptBody) => /(?:^|[\s&;|])node\s+(?:--[\w-]+\s+)*--test\b/.test(String(scriptBody ?? ''))
