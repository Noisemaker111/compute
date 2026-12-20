# Loaded only by T3 agent shells. Run before user code so even a short-lived
# launcher and children which detach or clear their environment stay together.
param([switch]$Install, [switch]$Uninstall, [string]$ProfilePath = $PROFILE.CurrentUserCurrentHost)
if ($Install -or $Uninstall) {
    $line = 'if ($env:T3CODE_THREAD_ID -and $env:CODEX_THREAD_ID -and !$env:COMPUTE_RUN_JOB) { & ''' +
        $PSCommandPath.Replace("'", "''") + ''' } # compute-run-job'
    $original = if (Test-Path -LiteralPath $ProfilePath) { [IO.File]::ReadAllText($ProfilePath) } else { '' }
    $updated = $original -replace '(?m)^if \(\$env:T3CODE_THREAD_ID .* # compute-run-job\r?\n?', ''
    if ($Install) {
        if ($updated -and !$updated.EndsWith("`n")) { $updated += [Environment]::NewLine }
        $updated += $line + [Environment]::NewLine
    }
    if ($updated -cne $original) {
        $null = [IO.Directory]::CreateDirectory((Split-Path -Parent $ProfilePath))
        [IO.File]::WriteAllText($ProfilePath, $updated)
    }
    return
}
if (!$env:T3CODE_THREAD_ID -or !$env:CODEX_THREAD_ID -or $env:COMPUTE_RUN_JOB) { return }
if ((Get-Process -Id $PID).Parent.ProcessName -ne 'codex') { return }

# A running desktop backend predates profile changes. Pick up only Compute's
# installed preload in those shells without importing arbitrary user options.
if (!$env:BUN_OPTIONS) {
    $preload = Join-Path $HOME '.local\share\compute\bun-console.mjs'
    $option = '--preload=' + $preload.Replace('\', '/')
    if ([Environment]::GetEnvironmentVariable('BUN_OPTIONS', 'User') -ceq $option -and [IO.File]::Exists($preload)) {
        $env:BUN_OPTIONS = $option
    }
}

$client = $null
try {
    $client = [Net.Http.HttpClient]::new()
    $client.Timeout = [TimeSpan]::FromSeconds(2)
    $client.DefaultRequestHeaders.Add('X-T3-Thread', $env:T3CODE_THREAD_ID)
    $client.DefaultRequestHeaders.Add('X-Codex-Thread', $env:CODEX_THREAD_ID)
    $port = if ($env:COMPUTE_PC_DAEMON_PORT) { [int]$env:COMPUTE_PC_DAEMON_PORT } else { 3779 }
    $reply = $client.PostAsync("http://127.0.0.1:$port/run-job", $null).GetAwaiter().GetResult()
    if (!$reply.IsSuccessStatusCode) { return }
    $id, $scope = $reply.Content.ReadAsStringAsync().GetAwaiter().GetResult().Split(' ')
    $null = [Reflection.Assembly]::LoadFrom("$PSScriptRoot\pc-probe.exe")
    if (![ComputeRunJob]::Join([Guid]::ParseExact($id, 'N'))) { throw 'Windows refused run job membership' }
    $env:COMPUTE_RUN_JOB = $scope
} catch {
    # A missing meter must never break PowerShell startup.
    $env:COMPUTE_RUN_JOB_ERROR = $_.Exception.Message
} finally {
    if ($client) { $client.Dispose() }
}
