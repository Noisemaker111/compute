# The Windows console fallback runs in the signed-in user's session only.
[CmdletBinding()]
param([switch]$Remove, [switch]$Status)
$ErrorActionPreference = 'Stop'
$name = 'ComputeConsoleGuard'
$dir = Join-Path $HOME '.local\share\compute'
$probe = Join-Path $dir 'pc-probe.exe'
$hostExe = "$env:SystemRoot\System32\conhost.exe"
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\conhost.exe" -Argument (
    '--headless "' + $probe + '" guard-consoles')
$task = Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction SilentlyContinue
if ($task -and ($task.Actions.Count -ne 1 -or $task.Actions[0].Execute -ne $hostExe -or
    $task.Actions[0].Arguments -ne $action.Arguments)) { throw "Unrelated task named $name" }
function Get-ComputeConsoleGuard {
    foreach ($p in Get-Process -Name 'pc-probe' -ErrorAction SilentlyContinue) {
        if ($p.Path -ne $probe) { continue }
        $ready = $null
        if ([Threading.EventWaitHandle]::TryOpenExisting("Local\ComputeConsoleGuard-$($p.Id)", [ref]$ready)) {
            $ready.Dispose()
            $p
        }
    }
}
function Stop-ComputeConsoleGuard {
    # Task Scheduler owns conhost. The child can survive the host stopping.
    if ($task) { Stop-ScheduledTask -InputObject $task }
    foreach ($guard in Get-ComputeConsoleGuard) {
        if (!$guard.HasExited) { $guard.Kill() }
        $guard.WaitForExit()
    }
}
if ($Remove) {
    Stop-ComputeConsoleGuard
    if ($task) { Unregister-ScheduledTask -InputObject $task -Confirm:$false }
    return
}
if ($Status) {
    $guards = @(Get-ComputeConsoleGuard)
    if ($guards.Count -ne 1) { throw "Expected one console guard listening in this session, found $($guards.Count)." }
    Write-Output "Console guard listening in session $($guards[0].SessionId) (PID $($guards[0].Id))"
    return
}
[IO.Directory]::CreateDirectory($dir) | Out-Null
& node (Join-Path $PSScriptRoot '..\native.mjs') build pc-probe --out $probe
if ($LASTEXITCODE) { throw 'Could not build the console guard.' }
Stop-ComputeConsoleGuard
if (!$task) {
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    $options = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
    Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $options -Description 'Hide newly created background console windows for this user.' | Out-Null
}
Start-ScheduledTask -TaskName $name -TaskPath '\'
