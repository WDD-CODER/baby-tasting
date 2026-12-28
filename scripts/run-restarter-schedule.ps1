<#
.SYNOPSIS
  Register or remove the hidden run-restarter task of this project (Windows PowerShell 5).
.DESCRIPTION
  scripts/run-restarter.mjs --once brings back a run whose supervisor died (docs/agent/orchestrator.md, C11). This
  script registers it as one hidden scheduled task: every 10 minutes, AC power only, a time limit. The task XML comes
  from `node scripts/run-restarter.mjs --print-schedule`; this script only fills in node and this project folder (the
  folder above $PSScriptRoot). To pause it without unregistering: "restarter": "off" under orchestrator in the kit config.

  -Register   registers the task (Windows may ask for an administrator PowerShell: the script says so).
  -Unregister removes it.
  -Status     prints the task's state, last run and next run.
  -PrintOnly  print what would be registered and change nothing (alone or with -Register).
  Registering changes the machine: run -PrintOnly first and register only on purpose.
.EXAMPLE
  .\scripts\run-restarter-schedule.ps1 -Register -PrintOnly
  .\scripts\run-restarter-schedule.ps1 -Register
  .\scripts\run-restarter-schedule.ps1 -Status
  .\scripts\run-restarter-schedule.ps1 -Unregister
#>
[CmdletBinding()]
param(
  [switch]$Register,
  [switch]$Unregister,
  [switch]$Status,
  [switch]$PrintOnly
)
$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot
$name = 'run-restarter ' + (Split-Path -Leaf $project)
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { Write-Error 'node is required (Node 18+).'; exit 1 }
$cli = Join-Path $PSScriptRoot 'run-restarter.mjs'

if ($Status) {
  $task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
  if (-not $task) { Write-Host "$name : not registered"; exit 0 }
  $info = Get-ScheduledTaskInfo -TaskName $name
  Write-Host "$name : $($task.State), last run $($info.LastRunTime) (result $($info.LastTaskResult)), next run $($info.NextRunTime)"
  exit 0
}
if ($Unregister) {
  if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $name -Confirm:$false
    Write-Host "Removed '$name'."
  } else {
    Write-Host "$name : not registered"
  }
  exit 0
}
if ($Register -or $PrintOnly) {
  Push-Location $project
  try {
    $printed = & $node.Source $cli --print-schedule
    if ($LASTEXITCODE -ne 0) { Write-Error 'node scripts/run-restarter.mjs --print-schedule failed.'; exit 1 }
    # The XML is the block from the <?xml line to </Task>; the comment and cron lines around it are left out.
    $from = [array]::FindIndex([string[]]$printed, [Predicate[string]] { param($l) $l.StartsWith('<?xml') })
    $to = [array]::FindIndex([string[]]$printed, [Predicate[string]] { param($l) $l.Trim() -eq '</Task>' })
    if ($from -lt 0 -or $to -lt $from) { Write-Error 'node scripts/run-restarter.mjs --print-schedule printed no task XML.'; exit 1 }
    $esc = [System.Security.SecurityElement]
    $xml = ($printed[$from..$to] -join "`r`n").Replace('NODE_EXE_PATH', $esc::Escape($node.Source)).Replace('PROJECT_FOLDER_PATH', $esc::Escape($project))
    if ($PrintOnly) {
      Write-Host "Would register '$name' (in $project, as $env:USERDOMAIN\$env:USERNAME):"
      $xml -split "`r`n" | ForEach-Object { Write-Host "  $_" }
      exit 0
    }
    $file = Join-Path $env:TEMP 'run-restarter.xml'
    $xml | Out-File -FilePath $file -Encoding Unicode
    # Keep what schtasks says: with 'Stop' a native stderr line would throw in PowerShell 5, so relax it for this call.
    $ErrorActionPreference = 'Continue'
    $out = schtasks /create /tn $name /xml $file /f 2>&1
    $code = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'
    Remove-Item $file -ErrorAction SilentlyContinue
    if ($code -ne 0) {
      # A blank stderr line comes back as an empty RemoteException record: keep only lines with text.
      $said = (($out | ForEach-Object { "$_".Trim() } | Where-Object { $_ -and $_ -ne 'System.Management.Automation.RemoteException' }) -join ' ')
      Write-Host "schtasks could not register '$name' (exit $code): $said"
      if ($said -match 'Access is denied') {
        Write-Host 'Windows allows registering this hidden task only to an administrator.'
        Write-Host 'Open PowerShell with Run as administrator, then run this script with -Register again.'
      }
      exit 1
    }
    Write-Host "Registered '$name'."
    Write-Host 'Check: .\scripts\run-restarter-schedule.ps1 -Status   Pause: "restarter": "off" under orchestrator in the kit config'
    exit 0
  } finally {
    Pop-Location
  }
}
Get-Help $MyInvocation.MyCommand.Path -Detailed
