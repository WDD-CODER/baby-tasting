/**
 * The workflow scripts' own packages (scripts/package.json, today only picomatch) in a fresh copy of the project.
 * A clone or a new `git worktree add` has no scripts/node_modules (it is never committed), so every script that loads
 * picomatch crashed there with ERR_MODULE_NOT_FOUND until someone ran `npm install` inside scripts/ by hand.
 * This module uses Node built-ins only, so a script can call it before it loads anything that needs the packages:
 *
 *   import { ensureScriptDeps } from './lib/script-deps.mjs'
 *   ensureScriptDeps(ROOT)                                     // installs once when missing
 *   const { gateCommands } = await import('./lib/plan-gate.mjs')  // then the modules that need picomatch
 *
 *   node scripts/lib/script-deps.mjs --ensure [--root <dir>]   → SCRIPT_DEPS: ok | installed | failed — <why>
 */
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** The packages scripts/package.json names that scripts/node_modules does not have ([] when none, or no package.json). */
export function missingScriptDeps(root) {
  const pkg = join(root, 'scripts', 'package.json')
  if (!existsSync(pkg)) return []
  let deps = {}
  try {
    deps = JSON.parse(readFileSync(pkg, 'utf8')).dependencies ?? {}
  } catch {
    return []
  }
  return Object.keys(deps).filter((name) => !existsSync(join(root, 'scripts', 'node_modules', ...name.split('/'), 'package.json')))
}

/**
 * Installs the scripts' packages when one is missing: `npm install` inside scripts/ (never `--prefix scripts`, which
 * runs the root package's lifecycle scripts). Returns { state: 'ok' | 'installed' | 'failed', missing, why }.
 * `run(cmd, cwd)` is injectable for tests.
 */
export function ensureScriptDeps(root, { run = (cmd, cwd) => spawnSync(cmd, { cwd, shell: true, encoding: 'utf8', windowsHide: true, timeout: 5 * 60_000 }) } = {}) {
  const missing = missingScriptDeps(root)
  if (!missing.length) return { state: 'ok', missing }
  const r = run('npm install --no-audit --no-fund --loglevel=error', join(root, 'scripts'))
  const still = missingScriptDeps(root)
  if (r.status === 0 && !still.length) return { state: 'installed', missing }
  const why = String(r.stderr || r.stdout || r.error?.message || `exit ${r.status}`).trim().split('\n').pop()
  return { state: 'failed', missing: still, why: `npm install in scripts/ did not install ${still.join(', ') || missing.join(', ')}: ${why}` }
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  const at = process.argv.indexOf('--root')
  const root = at > 0 ? resolve(process.argv[at + 1]) : resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
  const r = ensureScriptDeps(root)
  console.log(r.state === 'failed' ? `SCRIPT_DEPS: failed — ${r.why}` : `SCRIPT_DEPS: ${r.state}${r.missing.length ? ` (${r.missing.join(', ')})` : ''}`)
  process.exitCode = r.state === 'failed' ? 1 : 0
}
