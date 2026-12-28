/**
 * The processes of one orchestrator run — its supervisor and its runner — found in the process table by script and
 * `--run <name>`, so a run is stopped, or known to be dead, by what really runs and not by what status.json says.
 *
 *   import { runProcesses, stopRunProcesses } from './lib/run-procs.mjs'
 */
import { resolve, sep } from 'node:path'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { processTable, subtree, selfLine } from './slot-procs.mjs'

const isWin = process.platform === 'win32'
const norm = (p) => (isWin ? String(p).replace(/\//g, '\\').toLowerCase() : String(p))
// `node <path>/run-plans.mjs …`: the script is node's own first argument. A shell, an editor or a chat whose text only
// mentions the script never matches.
const SCRIPT_RE = /^(?:"[^"]*node(?:\.exe)?"|\S*node(?:\.exe)?|[^"]*[\\/]node(?:\.exe)?)\s+(?:"([^"]*[\\/](run-supervisor|run-plans)\.mjs)"|([^"]*?[\\/](run-supervisor|run-plans)\.mjs))(?=\s|$)(.*)$/i

/** { kind: 'supervisor'|'runner', script, run } of one command line, or null. */
export function runCommand(cmd) {
  const m = SCRIPT_RE.exec(String(cmd ?? '').trim())
  if (!m) return null
  const run = /(?:^|\s)"?--run(?:=|"?\s+"?)([^\s"]+)/.exec(m[5] ?? '')?.[1]
  return run ? { kind: /supervisor/i.test(m[2] ?? m[4]) ? 'supervisor' : 'runner', script: m[1] ?? m[3], run } : null
}

/**
 * The live processes of `run` in the project `root`: [{ pid, kind }], the supervisor first (it would start the runner
 * again). Never this process or one it was started from. A script given by a relative path cannot be tied to a project,
 * so it counts as `unsure: true`. null when the process table cannot be read.
 */
export function runProcesses(root, run, table = processTable()) {
  if (!table.size) return null
  const self = selfLine(table)
  const home = norm(resolve(root)) + sep
  const out = []
  for (const p of table.values()) {
    if (self.has(p.pid)) continue
    const c = runCommand(p.cmd)
    if (!c || c.run !== run) continue
    const absolute = /^(?:[a-z]:[\\/]|\/)/i.test(c.script)
    if (absolute && !norm(c.script).startsWith(home)) continue
    out.push({ pid: p.pid, kind: c.kind, ...(absolute ? {} : { unsure: true }) })
  }
  return out.sort((a, b) => (a.kind === b.kind ? a.pid - b.pid : a.kind === 'supervisor' ? -1 : 1))
}

const alive = (pid) => {
  try {
    process.kill(pid, 0)
  } catch (e) {
    return e?.code === 'EPERM'
  }
  // Linux keeps an ended process as a zombie (state Z) until its parent looks: it is gone all the same.
  try {
    return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8'))
  } catch {
    return true
  }
}
const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

/**
 * Ends the run's supervisor, then its runner, each with everything it started (builders, checks). Files are never
 * touched: a builder's uncommitted work stays in its folder. Returns one line per process.
 */
export function stopRunProcesses(root, run) {
  const table = processTable()
  const procs = runProcesses(root, run, table)
  if (!procs) return ['the process list could not be read: end the run\'s supervisor and runner by hand']
  const lines = []
  for (const p of procs) {
    const name = `the ${p.kind} (pid ${p.pid})`
    if (p.unsure) {
      lines.push(`left ${name} running: it was started by a relative path, so it may be another project's run ${run} — end it by hand`)
      continue
    }
    const tree = subtree(table, p.pid)
    if (alive(p.pid)) {
      if (isWin) spawnSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      else for (const pid of tree) try { process.kill(pid, 'SIGKILL') } catch { /* gone already */ }
    }
    for (let i = 0; i < 50 && alive(p.pid); i++) nap(100)
    lines.push(alive(p.pid) ? `could not stop ${name}: end it by hand` : `stopped ${name}${tree.length > 1 ? ` and the ${tree.length - 1} process(es) it started` : ''}`)
  }
  return lines
}
