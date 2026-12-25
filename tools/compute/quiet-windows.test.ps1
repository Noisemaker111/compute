# Runs quiet-windows.ps1 for real, apply then undo, with every Windows service and Defender call replaced by a fake
# machine and a scratch profile. Needs no admin and changes nothing. Exit 0 = the machine ends exactly as it began.
$ErrorActionPreference = 'Stop'
$scratch = Join-Path $env:TEMP "quiet-windows-test-$PID"
$global:fake = @{
    svc = @{ InventorySvc = @{ StartType = 'Automatic'; Status = 'Running' }; WSearch = @{ StartType = 'Automatic'; Status = 'Running' } }
    excluded = [Collections.ArrayList]@((Join-Path $scratch 'AppData\Local\kache'))
}
function global:Get-Service($Name) { New-Object PSObject -Property $global:fake.svc[$Name] }
function global:Set-Service($Name, $StartupType) { $global:fake.svc[$Name].StartType = $StartupType }
function global:Stop-Service($Name, [switch]$Force) { $global:fake.svc[$Name].Status = 'Stopped' }
function global:Start-Service($Name) { $global:fake.svc[$Name].Status = 'Running' }
function global:Get-MpPreference { New-Object PSObject -Property @{ ExclusionPath = @($global:fake.excluded) } }
function global:Add-MpPreference($ExclusionPath) { [void]$global:fake.excluded.Add($ExclusionPath) }
function global:Remove-MpPreference($ExclusionPath) { $global:fake.excluded.Remove($ExclusionPath) }
function show { ($global:fake.svc.Keys | Sort-Object | ForEach-Object { "$_=$($global:fake.svc[$_].StartType)/$($global:fake.svc[$_].Status)" }) -join ' ' ; "excluded=$(@($global:fake.excluded | ForEach-Object { Split-Path $_ -Leaf }) -join ',')" }
function check($ok, $what) { if (-not $ok) { Write-Host "FAIL $what"; Remove-Item -Recurse -Force $scratch; exit 1 }; Write-Host "ok   $what" }

$script = Join-Path $PSScriptRoot 'quiet-windows.ps1'
$start = (show) -join ' | '
try {
    & $script -ProfileDir $scratch -RecordSeconds 0 -Elevated
    check ($LASTEXITCODE -eq 0 -and ((show) -join ' | ') -eq 'InventorySvc=Disabled/Stopped WSearch=Disabled/Stopped | excluded=kache,blood') 'apply turns both services off and adds only the missing folder'
    & $script -ProfileDir $scratch -RecordSeconds 0 -Elevated
    check ($LASTEXITCODE -eq 0) 'a second apply is harmless'
    & $script -ProfileDir $scratch -RecordSeconds 0 -Elevated -Undo
    check ($LASTEXITCODE -eq 0 -and ((show) -join ' | ') -eq $start) "undo ends exactly as it began ($start)"
} finally { Remove-Item -Recurse -Force $scratch -ErrorAction SilentlyContinue }
exit 0
