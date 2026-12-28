/**
 * run-restarter — brings back a run whose supervisor died without a session. No model call; it decides
 * nothing a plan's tiers decide (INV-1). It never kills or signals a process.
 *
 *   node scripts/run-restarter.mjs --once            one sweep of .claude/orchestrator-runs/, one line per run it looked at
 *   scripts/run-restarter-schedule.ps1 -Register    registers that task on Windows from the XML below (-Status, -Unregister, -PrintOnly)
 *   node scripts/run-restarter.mjs --print-schedule  the hidden Windows scheduled task (every 10 min, AC power only, a time
 *                                                    limit) as XML, and the equivalent cron line; nothing is registered
 *
 * A run is relaunched, through the supervisor's own launch (run-supervisor.mjs `--run … --plans …`, the args and `--then`
 * its supervisor.json holds), when all of these hold:
 *   - supervisor.json says `supervising` (a supervisor that ended on purpose says `done` / `gave-up`: its stop stands);
 *   - the run's status.json is not `finished`;
 *   - its heartbeat (heartbeat.json, else supervisor.json's updatedAt) is older than orchestrator.staleMin minutes (10);
 *   - the pid in supervisor.json is dead — a live pid with a stale heartbeat is reported (`STALE-LIVE`), never killed;
 *   - the live-run cap and the free-memory floor allow a start (startRefusal in run-supervisor.mjs).
 * `orchestrator.restarter: "off"` leaves every run alone (a paused restarter).
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { freemem, totalmem } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { freeMemGb } from './lib/orch-run.mjs'
import { launch, pidAlive, runsDir, startRefusal, heartbeatFile } from './run-supervisor.mjs'

const SELF = fileURLToPath(import.meta.url)
const ROOT = resolve(dirname(SELF), '..')
const RESTARTER = "on" === 'off' ? 'off' : 'on'
const STALE_MIN = Number(10) > 0 ? Number(10) : 10
export const TASK_EVERY_MIN = 10
export const TASK_LIMIT_MIN = 5

const readJson = (p) => {
  try {
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}

/**
 * One sweep. Everything outside the files is injectable: now (ms), freeMem and totalGb (GB), the launch.
 * Returns { lines, relaunched: [run], reported: [run] }.
 */
export function sweep({ root = ROOT, enabled = RESTARTER !== 'off', staleMin = STALE_MIN, now = Date.now(), freeGb = freeMemGb(freemem()), totalGb = freeMemGb(totalmem()), start = (argv) => launch({ root, argv }) } = {}) {
  const out = { lines: [], relaunched: [], reported: [] }
  if (!enabled) return { ...out, lines: ['RESTARTER: off (orchestrator.restarter) — every run left alone'] }
  let names = []
  try {
    names = readdirSync(runsDir(root), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()
  } catch { /* no runs */ }
  for (const run of names) {
    const dir = join(runsDir(root), run)
    const sup = readJson(join(dir, 'supervisor.json'))
    const status = readJson(join(dir, 'status.json'))
    if (!sup) continue
    if (status?.phase === 'finished') { out.lines.push(`RESTARTER: ${run} — finished, left alone`); continue }
    if (sup.phase !== 'supervising') { out.lines.push(`RESTARTER: ${run} — supervisor ${sup.phase}, its stop stands, left alone`); continue }
    const beat = readJson(heartbeatFile(root, run))
    const at = Date.parse(beat?.at ?? sup.updatedAt ?? sup.startedAt)
    const ageMin = Number.isFinite(at) ? (now - at) / 60_000 : Infinity
    if (ageMin < staleMin) { out.lines.push(`RESTARTER: ${run} — heartbeat ${Math.round(ageMin)} min old, fresh`); continue }
    const pid = beat?.pid ?? sup.pid
    if (pidAlive(pid)) {
      out.reported.push(run)
      out.lines.push(`RESTARTER: ${run} — STALE-LIVE: heartbeat ${Math.round(ageMin)} min old but pid ${pid} is alive; nothing killed, nothing relaunched`)
      continue
    }
    const why = startRefusal({ root, except: run, freeGb, totalGb })
    if (why) { out.lines.push(`RESTARTER: ${run} — stale (${Math.round(ageMin)} min), not relaunched: ${why}`); continue }
    const argv = [...(sup.args ?? []), ...(sup.then ? ['--then', sup.then] : [])]
    const newPid = start(argv)
    out.relaunched.push(run)
    out.lines.push(`RESTARTER: ${run} — heartbeat ${Math.round(ageMin)} min old, pid ${pid} gone: relaunched, supervisor pid ${newPid}`)
  }
  if (!out.lines.length) out.lines.push('RESTARTER: no runs')
  return out
}

/** The hidden task: every 10 min, AC power only, a time limit; NODE_EXE_PATH and PROJECT_FOLDER_PATH are filled when it is registered. */
export function scheduleXml() {
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <RegistrationInfo><Description>run-restarter: relaunch a run whose supervisor died</Description></RegistrationInfo>',
    `  <Triggers><TimeTrigger><StartBoundary>2026-01-01T00:00:00</StartBoundary><Enabled>true</Enabled><Repetition><Interval>PT${TASK_EVERY_MIN}M</Interval></Repetition></TimeTrigger></Triggers>`,
    '  <Principals><Principal id="Author"><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>',
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>true</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>true</StopIfGoingOnBatteries>',
    '    <StartWhenAvailable>false</StartWhenAvailable>',
    '    <Hidden>true</Hidden>',
    `    <ExecutionTimeLimit>PT${TASK_LIMIT_MIN}M</ExecutionTimeLimit>`,
    '    <Enabled>true</Enabled>',
    '  </Settings>',
    '  <Actions Context="Author"><Exec><Command>NODE_EXE_PATH</Command><Arguments>scripts/run-restarter.mjs --once</Arguments><WorkingDirectory>PROJECT_FOLDER_PATH</WorkingDirectory></Exec></Actions>',
    '</Task>',
  ].join('\n')
}
export const cronLine = () => `*/${TASK_EVERY_MIN} * * * * cd <project folder> && node scripts/run-restarter.mjs --once >> .claude/orchestrator-runs/restarter.log 2>&1`

const isMain = process.argv[1] && resolve(process.argv[1]) === SELF
if (isMain) {
  const argv = process.argv.slice(2)
  if (argv.includes('--print-schedule')) {
    console.log(['# Windows: register it with one command, in an administrator PowerShell (-PrintOnly first shows what it registers):', '#   .\\scripts\\run-restarter-schedule.ps1 -Register   (-Status, -Unregister)', scheduleXml(), '', '# cron (macOS, Linux):', cronLine()].join('\n'))
    process.exit(0)
  }
  if (argv.includes('--once')) {
    if (!existsSync(runsDir(ROOT))) console.log('RESTARTER: no runs')
    else for (const l of sweep({ root: ROOT }).lines) console.log(l)
    process.exit(0)
  }
  console.error('usage: node scripts/run-restarter.mjs --once | --print-schedule')
  process.exit(2)
}
