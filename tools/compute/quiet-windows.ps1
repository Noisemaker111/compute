# quiet-windows: turns off the Windows background work that answers every program and file an agent makes.
# It stops and disables the compatibility inventory (InventorySvc, ~0.9 cores while agents work) and Windows Search
# indexing (WSearch; Explorer file search gets slower), and stops Defender scanning the two Blood build caches.
# Before and after, it records 30 s of what Defender scans into the log, so what is left is measured, not guessed.
#
#   powershell -ExecutionPolicy Bypass -File quiet-windows.ps1          apply (asks for admin once)
#   powershell -ExecutionPolicy Bypass -File quiet-windows.ps1 -Undo    put back exactly what it changed
# Log: ~\.compute-fleet\quiet-windows.log. Exit: 0 ok, 1 something did not take, 2 admin refused.
[CmdletBinding()]
param(
    [switch] $Undo,
    # Passed to the elevated run, so an admin account other than yours still works on your folders.
    [string] $ProfileDir = $env:USERPROFILE,
    [ValidateRange(0, 120)] [int] $RecordSeconds = 30,
    # Set by the elevated relaunch (and by quiet-windows.test.ps1, which stands in for every Windows call).
    [switch] $Elevated
)
$ErrorActionPreference = 'Stop'
$dir = Join-Path $ProfileDir.TrimEnd('\') '.compute-fleet'
$log = Join-Path $dir 'quiet-windows.log'
$stateFile = Join-Path $dir 'quiet-windows.json'
$services = 'InventorySvc', 'WSearch'
$folders = 'AppData\Local\blood', 'AppData\Local\kache' | ForEach-Object { Join-Path $ProfileDir.TrimEnd('\') $_ }

function Say([string] $line) {
    Write-Host $line
    Add-Content -LiteralPath $log -Value $line -Encoding UTF8
}
function Exclusions { @((Get-MpPreference).ExclusionPath | Where-Object { $_ } | ForEach-Object { $_.TrimEnd('\') }) }
function Record([string] $label) {
    if (-not $RecordSeconds) { return }
    $etl = Join-Path $env:TEMP "quiet-windows-$label.etl"
    try {
        Say "recording what Defender scans for $RecordSeconds s ($label)..."
        New-MpPerformanceRecording -RecordTo $etl -Seconds $RecordSeconds
        Say (Get-MpPerformanceReport -Path $etl -TopProcesses 15 -TopPaths 20 -TopPathsDepth 5 -TopExtensions 8 | Out-String -Width 200)
    } catch { Say "no recording ($label): $_" }
}

if (-not $Elevated -and -not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole('Administrators')) {
    $argv = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"", '-ProfileDir', "`"$ProfileDir`"", '-RecordSeconds', $RecordSeconds, '-Elevated')
    if ($Undo) { $argv += '-Undo' }
    try { $p = Start-Process powershell.exe -Verb RunAs -ArgumentList $argv -Wait -PassThru }
    catch { Write-Host "Not elevated, nothing changed: $_"; exit 2 }
    if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log -Tail 12 }
    exit $p.ExitCode
}

New-Item -ItemType Directory -Force -Path $dir | Out-Null
# What this script changed, and only that: -Undo never removes an exclusion or enables a service it did not touch.
$state = @{ services = @{}; folders = @() }
if (Test-Path -LiteralPath $stateFile) {
    $old = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json
    foreach ($s in $old.services.PSObject.Properties) { $state.services[$s.Name] = $s.Value }
    $state.folders = @($old.folders)
}
function Save { $state | ConvertTo-Json | Set-Content -LiteralPath $stateFile -Encoding UTF8 }
$failed = 0

if ($Undo) {
    Say "== undo $(Get-Date -Format s)"
    foreach ($name in @($state.services.Keys)) {
        $was = $state.services[$name]
        try {
            Set-Service -Name $name -StartupType $was.start
            if ($was.running) { Start-Service -Name $name }
            $state.services.Remove($name)
            Say "$name back to $($was.start)"
        } catch { Say "FAIL $name not restored: $_"; $failed++ }
    }
    foreach ($p in @($state.folders)) {
        try { Remove-MpPreference -ExclusionPath $p; $state.folders = @($state.folders | Where-Object { $_ -ne $p }); Say "Defender scans $p again" }
        catch { Say "FAIL exclusion $p not removed: $_"; $failed++ }
    }
    Save
    exit [int][bool]$failed
}

Say "== apply $(Get-Date -Format s)"
Record 'before'
foreach ($name in $services) {
    try {
        $s = Get-Service -Name $name
        if ("$($s.StartType)" -eq 'Disabled') { Say "$name already off"; continue }
        # Saved before the change, so a run that dies half way can still be undone.
        $state.services[$name] = @{ start = "$($s.StartType)"; running = "$($s.Status)" -eq 'Running' }; Save
        Set-Service -Name $name -StartupType Disabled
        Stop-Service -Name $name -Force
        if ("$((Get-Service -Name $name).Status)" -ne 'Stopped') { throw 'still running' }
        Say "$name off"
    } catch { Say "FAIL $name : $_"; $failed++ }
}
foreach ($p in $folders) {
    try {
        if ((Exclusions) -contains $p) { Say "Defender already skips $p"; continue }
        $state.folders = @($state.folders) + $p; Save
        Add-MpPreference -ExclusionPath $p
        if ((Exclusions) -notcontains $p) { throw 'not listed after adding (tamper protection or policy)' }
        Say "Defender skips $p"
    } catch { Say "FAIL exclusion $p : $_"; $failed++ }
}
Record 'after'
Say "done, $failed failed. Undo: powershell -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Undo"
exit [int][bool]$failed
