# Defender coverage stays on outside agent worktrees (tools/compute-pool/defender-worktrees.mjs owns those exclusions; this
# script never touches them). Default: preview legacy cleanup. -Apply -Undo removes matching exclusions.
# -Mode devdrive previews the asynchronous scanning option. -Apply there only opens Settings.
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

# Include legacy entries even if a directory no longer exists.
$paths = @(
    "$home_\.t3", "$home_\AppData\Local\pnpm", "$home_\AppData\Local\uv", "$home_\.t3\scratch", "$home_\Projects",
    "$home_\.cargo", "$home_\.rustup", "$home_\AppData\Local\Mozilla\sccache", "$home_\.cache",
    "$home_\.bun\install\cache", "$home_\AppData\Local\npm-cache", "$home_\.gradle", "$home_\.m2"
) + $ExtraPath

# Legacy compiler exclusions to remove. Never exempt a compiler or an interpreter.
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
    $steps = @($paths | ForEach-Object { @{ action = 'check path'; target = $_ } }) +
             @($procs | ForEach-Object { @{ action = 'check process'; target = $_ } })
    $plan = @{ mode = 'exclusions'; apply = [bool]$Apply; admin = $admin; steps = $steps; note = $null }
    if (-not $Apply) {
        $plan.note = 'Dry run: nothing changed. These are candidates only. Use -Apply -Undo as administrator to remove matches, or -Mode devdrive to plan asynchronous scanning.'
        Out-Plan $plan
        exit 0
    }
    if (-not $Undo) {
        $plan.note = 'Creating exclusions is disabled. Use -Mode devdrive for build performance.'
        Out-Plan $plan
        exit 2
    }
    if (-not $admin) {
        $plan.note = 'Cleanup needs an administrator PowerShell. This script never asks for elevation itself.'
        Out-Plan $plan
        exit 2
    }
    $before = Get-MpPreference
    $dirs = @($before.ExclusionPath | Where-Object { $_ -and $paths -contains $_.TrimEnd('\') })
    $apps = @($before.ExclusionProcess | Where-Object { $_ -and $procs -contains $_ })
    if ($dirs.Count) { Remove-MpPreference -ExclusionPath $dirs }
    if ($apps.Count) { Remove-MpPreference -ExclusionProcess $apps }
    $now = Get-MpPreference
    $remaining = @($dirs | Where-Object { $now.ExclusionPath -contains $_ }) +
                 @($apps | Where-Object { $now.ExclusionProcess -contains $_ })
    $plan.note = "Matched $($dirs.Count) paths and $($apps.Count) processes. Remaining: $($remaining.Count)."
    Out-Plan $plan
    exit ([int]($remaining.Count -ne 0))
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
