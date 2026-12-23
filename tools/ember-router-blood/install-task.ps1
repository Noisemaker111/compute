<#
.SYNOPSIS
Installs or cuts over the Windows Scheduled Task ("Ember Router") to the native Blood `ember-router.exe` binary.

.DESCRIPTION
- Stages `ember-router.exe` into `%USERPROFILE%\.local\bin\ember-router.exe` (building if `-Build` is specified).
- Exports an instant rollback backup of any existing Scheduled Task to `~/.local/share/ember-router/task.xml.bak` (first cutover only, never overwrites an existing `.bak`).
- Registers the task to launch `ember-router.exe` directly via `conhost.exe --headless` (eliminating both `powershell.exe` and `bun.exe` resident RAM) with Windows Task Scheduler automatic restart on failure.
- Set `-Runtime bun` (or env `EMBER_ROUTER_RUNTIME=bun`) to roll back to the legacy PowerShell + Bun launcher.
#>
[CmdletBinding()]
param(
  [string]$TaskName = "Ember Router",
  [string]$BinarySource = (Join-Path $PSScriptRoot "ember-router.exe"),
  [string]$InstallBin = (Join-Path $env:USERPROFILE ".local\bin\ember-router.exe"),
  [string]$DataDir = (Join-Path $env:USERPROFILE ".local\share\ember-router"),
  [string]$ConfigFile = (Join-Path $env:USERPROFILE ".config\ember-router\config.json"),
  [string]$HostAddr = "127.0.0.1",
  [int]$Port = 8319,
  [ValidateSet("blood", "bun")]
  [string]$Runtime = $(if ($env:EMBER_ROUTER_RUNTIME -eq "bun") { "bun" } else { "blood" }),
  [switch]$Build,
  [switch]$NoStart
)

$ErrorActionPreference = "Stop"

function Stop-EmberRouterProcesses {
  param([bool]$IncludeBun)
  $pids = @(Get-CimInstance Win32_Process | Where-Object {
    ($_.Name -eq "ember-router.exe") -or
    ($IncludeBun -and $_.Name -eq "bun.exe" -and $_.CommandLine -match "ember-router[\\/]server\.ts") -or
    ($IncludeBun -and $_.Name -eq "powershell.exe" -and $_.CommandLine -match "ember-router[\\/]run-ember-router\.ps1")
  } | Select-Object -ExpandProperty ProcessId)

  foreach ($id in $pids) {
    Stop-Process -Id $id -Force -ErrorAction SilentlyContinue
  }
  if ($pids.Count -gt 0) {
    Wait-Process -Id $pids -Timeout 5 -ErrorAction SilentlyContinue
  }
}

function Wait-RouterHealth {
  param([string]$BindHost, [int]$BindPort, [int]$TimeoutSec = 20)
  $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSec)
  $url = "http://${BindHost}:${BindPort}/health"
  while ([DateTime]::UtcNow -lt $deadline) {
    try {
      $resp = Invoke-WebRequest -UseBasicParsing -Uri $url -TimeoutSec 3
      if ($resp.StatusCode -eq 200) { return $true }
    } catch {}
    [System.Threading.Thread]::Sleep(200)
  }
  return $false
}

New-Item -ItemType Directory -Force -Path $DataDir | Out-Null

# Preserve instant rollback backup of existing Scheduled Task XML.
$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
$backupXml = Join-Path $DataDir "task.xml.bak"
if ($existing -and -not (Test-Path $backupXml)) {
  Export-ScheduledTask -TaskName $TaskName | Set-Content -Path $backupXml -Encoding Unicode
  Write-Host "Backed up existing task XML to $backupXml"
}

if ($Runtime -eq "blood") {
  if ($Build -or -not (Test-Path $BinarySource)) {
    Push-Location $PSScriptRoot
    try {
      blood build -o $BinarySource
      if ($LASTEXITCODE -ne 0) { throw "blood build failed with exit code $LASTEXITCODE" }
    } finally {
      Pop-Location
    }
  }
  $binDir = Split-Path -Parent $InstallBin
  New-Item -ItemType Directory -Force -Path $binDir | Out-Null

  if ($existing) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  }
  Stop-EmberRouterProcesses -IncludeBun $true

  Copy-Item -Force -Path $BinarySource -Destination $InstallBin
  $logPath = Join-Path $DataDir "ember-router.log"

  $argList = @(
    "--headless",
    "`"$InstallBin`"",
    "--config", "`"$ConfigFile`"",
    "--host", $HostAddr,
    "--port", "$Port",
    "--log", "`"$logPath`""
  ) -join " "

  $action = New-ScheduledTaskAction -Execute "conhost.exe" -Argument $argList -WorkingDirectory $DataDir
} else {
  if ($existing) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  }
  Stop-EmberRouterProcesses -IncludeBun $false

  $psLauncher = Join-Path $DataDir "run-ember-router.ps1"
  $action = New-ScheduledTaskAction `
    -Execute "conhost.exe" `
    -Argument "--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$psLauncher`"" `
    -WorkingDirectory $DataDir
}

$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -MultipleInstances IgnoreNew `
  -StartWhenAvailable `
  -RestartCount 999 `
  -RestartInterval (New-TimeSpan -Minutes 1)

$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited

Register-ScheduledTask `
  -TaskName $TaskName `
  -Action $action `
  -Trigger $trigger `
  -Settings $settings `
  -Principal $principal `
  -Description "Native Blood multi-backend OpenAI/Responses proxy (127.0.0.1:$Port)" `
  -Force | Out-Null

if (-not $NoStart) {
  Start-ScheduledTask -TaskName $TaskName
  $healthy = Wait-RouterHealth -BindHost $HostAddr -BindPort $Port -TimeoutSec 20
  $state = (Get-ScheduledTask -TaskName $TaskName).State
  Write-Host "Task '$TaskName' ($Runtime) state: $state | health: $healthy"
  if (-not $healthy) { throw "ember-router did not answer /health on ${HostAddr}:${Port} within 20s" }
}
