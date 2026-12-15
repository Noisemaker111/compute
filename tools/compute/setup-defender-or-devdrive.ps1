# setup-defender-or-devdrive.ps1: one-time, Jon-run setup that stops Defender scanning every file agent builds touch.
# Defaults to a dry run that changes nothing. -Apply needs a PowerShell Jon opened as administrator himself;
# the script never elevates itself or works around UAC. -Undo removes exactly what -Apply added.
#   powershell -File tools\compute\setup-defender-or-devdrive.ps1                 # dry run: what would change
#   powershell -File tools\compute\setup-defender-or-devdrive.ps1 -Apply          # (admin) add the exclusions
#   powershell -File tools\compute\setup-defender-or-devdrive.ps1 -Apply -Undo    # (admin) remove them again
#   powershell -File tools\compute\setup-defender-or-devdrive.ps1 -Mode devdrive  # Dev Drive plan; -Apply opens Settings
# Exit codes: 0 done (or dry run), 2 needs an admin PowerShell, 69 Defender or Dev Drive not available here.
# Test: tools/compute-pool/v2-foundation.test.mjs (dry run and refusal without admin).
[CmdletBinding()]
param(
    [ValidateSet('exclusions', 'devdrive')] [string] $Mode = 'exclusions',
    [switch] $Apply,
    [switch] $Undo,
    [string[]] $ExtraPath = @(),
    [switch] $Json
)
$ErrorActionPreference = 'Stop'
$home_ = $env:USERPROFILE

# Folders agents build in, and the caches their tools fill. Only folders that exist are used.
$paths = @(
    "$home_\.t3\worktrees", "$home_\.t3\scratch", "$home_\Projects",
    "$home_\4thwall", "$home_\appforgutters", "$home_\jgengine", "$home_\btgwebsite",
    "$home_\.cargo", "$home_\.rustup", "$home_\AppData\Local\Mozilla\sccache", "$home_\.cache",
    "$home_\.bun\install\cache", "$home_\AppData\Local\npm-cache", "$home_\.gradle", "$home_\.m2"
) + $ExtraPath | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -Unique

# Compilers only. Interpreters and shells (node, bun, python, bash, powershell) run whatever they are handed,
# including downloaded code, so excluding them would blind Defender to everything; they stay scanned.
$procs = @('cargo.exe', 'rustc.exe', 'sccache.exe', 'kache.exe', 'link.exe', 'cl.exe', 'javac.exe', 'go.exe')

function Test-Admin {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    return (New-Object Security.Principal.WindowsPrincipal $id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}
$admin = Test-Admin

function Out-Plan($plan) {
    if ($Json) { $plan | ConvertTo-Json -Depth 4 -Compress; return }
    "mode: $($plan.mode)   apply: $($plan.apply)   admin: $($plan.admin)"
    foreach ($s in $plan.steps) { "  $($s.action)  $($s.target)" }
    if ($plan.note) { $plan.note }
}

if ($Mode -eq 'exclusions') {
    $status = $null
    try { $status = Get-MpComputerStatus } catch { }
    if (-not $status -or -not $status.AMServiceEnabled) {
        Write-Error 'Microsoft Defender is not the active antivirus here; nothing to exclude.'
        exit 69
    }
    $verb = if ($Undo) { 'remove' } else { 'add' }
    $steps = @($paths | ForEach-Object { @{ action = "$verb path"; target = $_ } }) +
             @($procs | ForEach-Object { @{ action = "$verb process"; target = $_ } })
    $plan = @{ mode = 'exclusions'; apply = [bool]$Apply; admin = $admin; steps = $steps; note = $null }
    if (-not $Apply) {
        $plan.note = 'Dry run: nothing changed. To apply, open PowerShell as administrator yourself and rerun with -Apply.'
        Out-Plan $plan
        exit 0
    }
    if (-not $admin) {
        $plan.note = "Needs an administrator PowerShell: right-click PowerShell, 'Run as administrator', then rerun this command with -Apply. This script never asks for elevation itself."
        Out-Plan $plan
        exit 2
    }
    if ($Undo) {
        Remove-MpPreference -ExclusionPath $paths -ExclusionProcess $procs
    } else {
        Add-MpPreference -ExclusionPath $paths -ExclusionProcess $procs
    }
    $now = Get-MpPreference
    $missing = if ($Undo) { @($paths + $procs | Where-Object { $now.ExclusionPath -contains $_ -or $now.ExclusionProcess -contains $_ }) }
               else { @($paths | Where-Object { $now.ExclusionPath -notcontains $_ }) + @($procs | Where-Object { $now.ExclusionProcess -notcontains $_ }) }
    $plan.note = if ($missing.Count -eq 0) { "Done: $verb $($paths.Count) folders and $($procs.Count) compilers, read back from Defender." }
                 else { "Defender did not take: $($missing -join ', ')" }
    Out-Plan $plan
    exit ([int]($missing.Count -ne 0))
}

# Dev Drive: a ReFS volume Defender scans in performance mode (asynchronously), for repos and package caches.
$build = [Environment]::OSVersion.Version.Build
if ($build -lt 22621) { Write-Error "Dev Drive needs Windows 11 22H2 (build 22621+); this is $build."; exit 69 }
$query = (& fsutil devdrv query 2>&1 | Out-String).Trim()
$existing = @(Get-Volume | Where-Object { $_.FileSystemType -eq 'ReFS' -and $_.DriveLetter } | ForEach-Object { "$($_.DriveLetter):" })
$steps = @(
    @{ action = 'check'; target = "fsutil devdrv query: $($query -replace '\s+', ' ')" },
    @{ action = 'existing ReFS volumes'; target = $(if ($existing) { $existing -join ' ' } else { 'none' }) },
    @{ action = 'create (you, in Settings)'; target = 'Settings > System > Storage > Disks & volumes > Create dev drive (VHDX, 100+ GB, dynamic)' },
    @{ action = 'then (admin)'; target = 'fsutil devdrv trust <X>:   (Defender then scans it in performance mode; scanning stays on)' },
    @{ action = 'then'; target = 'move repos / package caches there (CARGO_HOME, npm cache, bun cache) and rerun compute tests' }
)
$plan = @{ mode = 'devdrive'; apply = [bool]$Apply; admin = $admin; steps = $steps; note = $null }
if ($Apply) {
    Start-Process 'ms-settings:disksandvolumes'
    $plan.note = 'Opened Settings at Disks & volumes. Creating the drive and moving folders is yours to do; nothing was formatted.'
} else {
    $plan.note = 'Dry run: nothing changed. -Apply only opens the Settings page; it never creates, formats or moves anything.'
}
Out-Plan $plan
exit 0
