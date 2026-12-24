# setup-dev-drive: a Windows 11 Dev Drive (ReFS, copy-on-write clones, Defender performance mode) in a growing .vhdx,
# mounted at every start, plus Defender exclusions for the dev build and cache folders only.
#
#   powershell -ExecutionPolicy Bypass -File setup-dev-drive.ps1            set up (asks for admin once) and verify
#   ... -DryRun     print what it would do; changes nothing, needs no admin
#   ... -Check      verify what is there; changes nothing
#   ... -Migrate    after setup: move worktrees and caches to the drive and leave junctions (only what nothing is using)
#   ... -Undo       remove the exclusions and the mount task (the drive and its files stay)
# Exit: 0 ok, 1 a check failed, 2 admin refused, 3 refused for safety, 69 this Windows cannot do it.
[CmdletBinding()]
param(
    [switch] $DryRun,
    [switch] $Check,
    [switch] $Migrate,
    [switch] $Undo,
    [string] $VhdPath = 'C:\DevDrive.vhdx',
    [ValidateRange(50, 300)] [int] $SizeGB = 300,
    [ValidatePattern('^[D-Zd-z]$')] [string] $Letter = 'V',
    # Passed to the elevated run, so an admin account other than yours still works on your folders.
    [string] $ProfileDir = $env:USERPROFILE,
    [string] $Log = ''
)
$ErrorActionPreference = 'Stop'
$Letter = $Letter.ToUpperInvariant()
$drive = "${Letter}:"
$task = 'DevDrive-Mount'
$profileDir_ = $ProfileDir.TrimEnd('\')

# The only folders Defender skips. Downloads, Desktop, browsers and Windows folders are never here.
$excluded = @('Projects', '.cache', '.door', 'AppData\Local\OpenARK-accept', '.t3\worktrees') | ForEach-Object { "$profileDir_\$_" }
# What -Migrate moves to the drive, at the same path relative to the profile.
$movable = @('.t3\worktrees', '.cache', '.bun\install\cache', 'AppData\Local\npm-cache')

function Say([string] $line) {
    Write-Host $line
    if ($Log) { Add-Content -LiteralPath $Log -Value $line -Encoding UTF8 }
}

function Test-Admin {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    (New-Object Security.Principal.WindowsPrincipal $id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Get-Exclusions {
    @((Get-MpPreference).ExclusionPath | Where-Object { $_ } | ForEach-Object { $_.TrimEnd('\') })
}

function Invoke-Native([string] $exe, [string[]] $argv) {
    $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    try { $out = (& $exe @argv 2>&1 | Out-String).Trim(); $code = $LASTEXITCODE } finally { $ErrorActionPreference = $old }
    New-Object PSObject -Property @{ Code = $code; Out = $out }
}

# One line per fact. Returns how many failed; a fact that needs admin to read is "unknown", not a pass.
function Test-Setup {
    $admin = Test-Admin
    $failed = 0
    $facts = @()
    $vol = Get-Volume -DriveLetter $Letter -ErrorAction SilentlyContinue
    $facts += , @("$drive is a ReFS volume", [bool]($vol -and $vol.FileSystemType -eq 'ReFS'))
    $facts += , @("$VhdPath exists", (Test-Path -LiteralPath $VhdPath))
    if ($admin) {
        $q = Invoke-Native 'fsutil.exe' @('devdrv', 'query', $drive)
        Say "  fsutil devdrv query $drive -> $($q.Out -replace '\s+', ' ')"
        $facts += , @("$drive is a trusted Dev Drive", ($q.Code -eq 0 -and $q.Out -match '(?i)trusted' -and $q.Out -notmatch '(?i)(not|un)[ -]?trusted'))
        $have = Get-Exclusions
        foreach ($p in $excluded) { $facts += , @("Defender skips $p", ($have -contains $p)) }
        $facts += , @("startup task $task", [bool](Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue))
    } else {
        Say '  unknown  trust, exclusions and the startup task (reading them needs an administrator)'
    }
    foreach ($f in $facts) {
        if ($f[1]) { Say "  PASS     $($f[0])" } else { Say "  FAIL     $($f[0])"; $failed++ }
    }
    return $failed
}

function Show-Plan {
    Say "Plan (nothing is changed by -DryRun):"
    Say "  1. $VhdPath : growing .vhdx, up to $SizeGB GB, formatted as a ReFS Dev Drive at $drive (only a new, empty disk is ever formatted)"
    Say "  2. fsutil devdrv trust $drive ; Defender performance mode on (scans asynchronously there)"
    Say "  3. task '$task' (as SYSTEM) mounts it at startup and at logon"
    Say '  4. Defender exclusions, these folders only:'
    foreach ($p in $excluded) { Say "       $p" }
    Say '  5. read everything back and report PASS/FAIL'
    if ($Migrate) { foreach ($m in $movable) { Say "  move   $profileDir_\$m -> $drive\$m (junction left behind; original kept as .pre-devdrive)" } }
}

if ($DryRun) { Show-Plan; exit 0 }
if ($Check) { Say "Checking $drive and Defender:"; if (Test-Setup) { exit 1 } else { exit 0 } }

$build = [Environment]::OSVersion.Version.Build
if ($build -lt 22621) { Say "Dev Drive needs Windows 11 22H2 (build 22621) or newer; this is $build."; exit 69 }

if (-not (Test-Admin)) {
    $logFile = Join-Path $env:TEMP "setup-dev-drive-$PID.log"
    $argv = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"", '-VhdPath', "`"$VhdPath`"",
        '-SizeGB', $SizeGB, '-Letter', $Letter, '-ProfileDir', "`"$profileDir_`"", '-Log', "`"$logFile`"")
    if ($Migrate) { $argv += '-Migrate' }
    if ($Undo) { $argv += '-Undo' }
    Say 'Asking for administrator rights (click Yes)...'
    try { $p = Start-Process powershell.exe -Verb RunAs -ArgumentList $argv -Wait -PassThru }
    catch { Say "Not elevated, nothing changed: $_"; exit 2 }
    if (Test-Path -LiteralPath $logFile) { Get-Content -LiteralPath $logFile | Write-Host }
    exit $p.ExitCode
}

try {
    if ($Undo) {
        foreach ($p in $excluded) { if ((Get-Exclusions) -contains $p) { Remove-MpPreference -ExclusionPath $p; Say "removed exclusion $p" } }
        if (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $task -Confirm:$false; Say "removed task $task" }
        Say "The drive $drive and $VhdPath are left as they are."
        exit 0
    }

    # 1. The disk. A letter already used by anything else is never touched.
    $image = $null
    if (Test-Path -LiteralPath $VhdPath) { $image = Get-DiskImage -ImagePath $VhdPath }
    $taken = Get-Partition -DriveLetter $Letter -ErrorAction SilentlyContinue
    if ($taken -and -not ($image -and $image.Attached -and $taken.DiskNumber -eq $image.Number)) {
        Say "$drive is already in use by another disk. Pass -Letter <X> to use a different letter."; exit 3
    }
    if (-not $image) {
        Say "creating $VhdPath (up to $SizeGB GB, grows as used)"
        $script = Join-Path $env:TEMP "devdrive-diskpart-$PID.txt"
        Set-Content -LiteralPath $script -Value "create vdisk file=`"$VhdPath`" maximum=$($SizeGB * 1024) type=expandable" -Encoding ASCII
        $r = Invoke-Native 'diskpart.exe' @('/s', $script)
        Remove-Item -LiteralPath $script -Force
        if ($r.Code -ne 0 -or -not (Test-Path -LiteralPath $VhdPath)) { throw "diskpart could not create the disk: $($r.Out)" }
        $image = Get-DiskImage -ImagePath $VhdPath
    }
    if (-not $image.Attached) { Mount-DiskImage -ImagePath $VhdPath | Out-Null; $image = Get-DiskImage -ImagePath $VhdPath }
    $disk = Get-Disk -Number $image.Number
    if ($disk.PartitionStyle -eq 'RAW') { Initialize-Disk -Number $disk.Number -PartitionStyle GPT | Out-Null }
    $part = @(Get-Partition -DiskNumber $disk.Number -ErrorAction SilentlyContinue | Where-Object { $_.Type -eq 'Basic' })[0]
    if (-not $part) { $part = New-Partition -DiskNumber $disk.Number -UseMaximumSize }
    $vol = $part | Get-Volume
    if (-not $vol.FileSystem -or $vol.FileSystem -eq 'RAW') {
        Say "formatting the new disk as a Dev Drive"
        $part | Format-Volume -DevDrive -NewFileSystemLabel 'DevDrive' -Confirm:$false -Force | Out-Null
    } elseif ($vol.FileSystem -ne 'ReFS') {
        Say "$VhdPath holds a $($vol.FileSystem) volume, not ReFS. It is left untouched."; exit 3
    }
    $part = Get-Partition -DiskNumber $disk.Number -PartitionNumber $part.PartitionNumber
    if ("$($part.DriveLetter)" -ne $Letter) { $part | Set-Partition -NewDriveLetter $Letter }

    # 2. Trust, so Defender uses performance mode there.
    $t = Invoke-Native 'fsutil.exe' @('devdrv', 'trust', $drive)
    Say "fsutil devdrv trust $drive -> $($t.Out -replace '\s+', ' ')"
    try { Set-MpPreference -PerformanceModeStatus Enabled } catch { Say "Defender performance mode could not be set: $_" }

    # 3. Mounted again after every restart.
    $mount = "Mount-DiskImage -ImagePath '$($VhdPath -replace "'", "''")'"
    $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -WindowStyle Hidden -Command `"$mount`""
    $triggers = @((New-ScheduledTaskTrigger -AtStartup), (New-ScheduledTaskTrigger -AtLogOn))
    $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
    Register-ScheduledTask -TaskName $task -Action $action -Trigger $triggers -Principal $principal -Settings $settings -Force | Out-Null

    # 4. Exclusions.
    $have = Get-Exclusions
    foreach ($p in $excluded) { if ($have -notcontains $p) { Add-MpPreference -ExclusionPath $p; Say "excluded $p" } }

    Say 'Verifying:'
    $failed = Test-Setup
    if ($failed) { Say "$failed check(s) FAILED."; exit 1 }

    # 5. Move folders, one at a time, only when nothing holds them.
    if ($Migrate) {
        $procs = @(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID })
        foreach ($rel in $movable) {
            $src = "$profileDir_\$rel"
            $dst = "$drive\$rel"
            $old = "$src.pre-devdrive"
            $item = Get-Item -LiteralPath $src -Force -ErrorAction SilentlyContinue
            if (-not $item) { Say "skip $src (not there)"; continue }
            if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { Say "skip $src (already a link)"; continue }
            if (Test-Path -LiteralPath $old) { Say "skip $src ($old is still there from an earlier move)"; continue }
            if ((Test-Path -LiteralPath $dst) -and @(Get-ChildItem -LiteralPath $dst -Force).Count) { Say "skip $src ($dst is not empty)"; continue }
            $user = @($procs | Where-Object { "$($_.CommandLine) $($_.ExecutablePath)".IndexOf("$src\", [StringComparison]::OrdinalIgnoreCase) -ge 0 })[0]
            if ($user) { Say "skip $src (in use by $($user.Name), pid $($user.ProcessId))"; continue }
            # Windows refuses the rename while anything inside is open, so this is also the lock on the folder.
            try { Rename-Item -LiteralPath $src -NewName (Split-Path $old -Leaf) } catch { Say "skip $src (in use: $($_.Exception.Message))"; continue }
            New-Item -ItemType Directory -Force -Path $dst | Out-Null
            # /SJ /SL copy junctions and symlinks as links, never what they point at.
            $r = Invoke-Native 'robocopy.exe' @($old, $dst, '/E', '/COPY:DAT', '/DCOPY:DAT', '/SJ', '/SL', '/R:0', '/W:0', '/MT:8', '/NFL', '/NDL', '/NP')
            if ($r.Code -ge 8) {
                Rename-Item -LiteralPath $old -NewName (Split-Path $src -Leaf)
                Say "skip $src (copy failed, original restored): $($r.Out)"; continue
            }
            New-Item -ItemType Junction -Path $src -Target $dst | Out-Null
            Say "moved $src -> $dst (original kept at $old; delete it once you are happy)"
        }
    }
    Say 'Done.'
    exit 0
} catch {
    Say "FAILED: $_"
    Say "$($_.ScriptStackTrace)"
    exit 1
}
