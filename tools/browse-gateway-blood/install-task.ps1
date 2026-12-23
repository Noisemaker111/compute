<#
.SYNOPSIS
Installs or cuts over the Windows Scheduled Task ("Browse MCP gateway") to the native Blood `browse-gateway.exe` binary.

.DESCRIPTION
- Stages `browse-gateway.exe` into `%USERPROFILE%\.local\bin\browse-gateway.exe` (building if `-Build` is specified).
- Exports an instant rollback backup of any existing Scheduled Task to `<GatewayDir>\task.xml.bak` (first cutover only, never overwrites an existing `.bak`).
- Registers the task to launch `browse-gateway.exe` directly via `conhost.exe --headless` (eliminating both `powershell.exe` and `node.exe` resident RAM) with Windows Task Scheduler automatic restart on failure.
- Set `-Runtime node` (or env `BROWSE_GATEWAY_RUNTIME=node`) to roll back to the legacy PowerShell + Node launcher.
#>
[CmdletBinding()]
param(
  [string]$TaskName = "Browse MCP gateway",
  [string]$BinarySource = (Join-Path $PSScriptRoot "browse-gateway.exe"),
  [string]$InstallBin = (Join-Path $env:USERPROFILE ".local\bin\browse-gateway.exe"),
  [string]$GatewayDir = (Join-Path $env:USERPROFILE "browse-gateway"),
  [string]$TokenFile = (Join-Path $env:USERPROFILE ".config\browse-gateway\gateway-token"),
  [string]$TunnelConfig = "",
  [string]$HostAddr = "127.0.0.1",
  [int]$Port = 8940,
  [ValidateSet("blood", "node")]
  [string]$Runtime = $(if ($env:BROWSE_GATEWAY_RUNTIME -eq "node") { "node" } else { "blood" }),
  [switch]$Build,
  [switch]$NoStart
)

$ErrorActionPreference = "Stop"

function Stop-GatewayProcesses {
  param([string]$TunnelCfg, [bool]$IncludeNode)
  $pids = @(Get-CimInstance Win32_Process | Where-Object {
    ($_.Name -eq "browse-gateway.exe") -or
    ($IncludeNode -and $_.Name -eq "node.exe" -and $_.CommandLine -match "browse-gateway[\\/]gateway\.mjs") -or
    ($IncludeNode -and $_.Name -eq "powershell.exe" -and $_.CommandLine -match "browse-gateway[\\/]run-gateway\.ps1") -or
    ($_.Name -eq "cloudflared.exe" -and $_.CommandLine -match [regex]::Escape($TunnelCfg))
  } | Select-Object -ExpandProperty ProcessId)

  foreach ($id in $pids) {
    Stop-Process -Id $id -Force -ErrorAction SilentlyContinue
  }
  if ($pids.Count -gt 0) {
    Wait-Process -Id $pids -Timeout 5 -ErrorAction SilentlyContinue
  }
}

function Wait-GatewayHealth {
  param([string]$BindHost, [int]$BindPort, [int]$TimeoutSec = 10)
  $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSec)
  $url = "http://${BindHost}:${BindPort}/healthz"
  while ([DateTime]::UtcNow -lt $deadline) {
    try {
      $resp = Invoke-WebRequest -UseBasicParsing -Uri $url -TimeoutSec 2
      if ($resp.StatusCode -eq 200) { return $true }
    } catch {}
    [System.Threading.Thread]::Sleep(150)
  }
  return $false
}

if (-not $TunnelConfig) {
  if ($env:BROWSE_GATEWAY_TUNNEL_CONFIG) {
    $TunnelConfig = $env:BROWSE_GATEWAY_TUNNEL_CONFIG
  } else {
    $cloudflaredDir = Join-Path $env:USERPROFILE ".cloudflared"
    $found = Get-ChildItem -Path $cloudflaredDir -Filter "*browse*.yml" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($found) {
      $TunnelConfig = $found.FullName
    } else {
      $TunnelConfig = Join-Path $cloudflaredDir "browse-gateway.yml"
    }
  }
}

$logsDir = Join-Path $GatewayDir "logs"
New-Item -ItemType Directory -Force -Path $logsDir | Out-Null

# Preserve instant rollback backup of existing Scheduled Task XML.
$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
$backupXml = Join-Path $GatewayDir "task.xml.bak"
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
  Stop-GatewayProcesses -TunnelCfg $TunnelConfig -IncludeNode $true

  Copy-Item -Force -Path $BinarySource -Destination $InstallBin
  $gwLog = Join-Path $logsDir "gateway.log"
  $tunLog = Join-Path $logsDir "cloudflared.log"

  $argList = @(
    "--headless",
    "`"$InstallBin`"",
    "--host", $HostAddr,
    "--port", "$Port",
    "--token-file", "`"$TokenFile`"",
    "--tunnel-config", "`"$TunnelConfig`"",
    "--tunnel-log", "`"$tunLog`"",
    "--log", "`"$gwLog`""
  ) -join " "

  $action = New-ScheduledTaskAction -Execute "conhost.exe" -Argument $argList -WorkingDirectory $GatewayDir
} else {
  if ($existing) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  }
  Stop-GatewayProcesses -TunnelCfg $TunnelConfig -IncludeNode $false

  $psLauncher = Join-Path $GatewayDir "run-gateway.ps1"
  $action = New-ScheduledTaskAction `
    -Execute "conhost.exe" `
    -Argument "--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$psLauncher`"" `
    -WorkingDirectory $GatewayDir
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
  -Description "Native Blood MCP Streamable HTTP gateway for browse.exe (127.0.0.1:$Port)" `
  -Force | Out-Null

if (-not $NoStart) {
  Start-ScheduledTask -TaskName $TaskName
  $healthy = Wait-GatewayHealth -BindHost $HostAddr -BindPort $Port -TimeoutSec 10
  $state = (Get-ScheduledTask -TaskName $TaskName).State
  Write-Host "Task '$TaskName' ($Runtime) state: $state | healthz: $healthy"
  if (-not $healthy) { throw "Gateway did not answer /healthz on ${HostAddr}:${Port} within 10s" }
}
