# One profile, no admin rights or desktop interception. Keep the preload outside
# the checkout so switching branches cannot strand every Bun command.
[CmdletBinding()]
param([switch]$Remove)
$ErrorActionPreference = 'Stop'
$dir = Join-Path $HOME '.local\share\compute'
$file = Join-Path $dir 'bun-console.mjs'
$option = '--preload=' + $file.Replace('\', '/')
$current = [string][Environment]::GetEnvironmentVariable('BUN_OPTIONS', 'User')
$pattern = '(?<!\S)' + [regex]::Escape($option) + '(?!\S)'
if ($Remove) {
    if ($current -cmatch $pattern) {
        [Environment]::SetEnvironmentVariable('BUN_OPTIONS', ($current -creplace $pattern, '').Trim(), 'User')
    }
    # Leave the file for already-running apps that still pass this path to Bun.
    return
}
if ($option -match '\s') { throw 'Bun requires a preload path without spaces.' }
if ([Environment]::GetEnvironmentVariable('BUN_OPTIONS', 'Machine')) { throw 'A machine BUN_OPTIONS setting already exists.' }
$next = if ($current -cmatch $pattern) { $current } else { "$option $current".Trim() }
[IO.Directory]::CreateDirectory($dir) | Out-Null
$stage = Join-Path $dir ("bun-console-" + [guid]::NewGuid() + ".mjs")
try {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'bun-console.mjs') -Destination $stage
    $saved = $env:BUN_OPTIONS
    $mode = $env:COMPUTE_BUN_CONSOLE
    try {
        $env:BUN_OPTIONS = $next.Replace($file.Replace('\', '/'), $stage.Replace('\', '/'))
        $env:COMPUTE_BUN_CONSOLE = 'verify'
        & bun.exe -e 'if (!process.execArgv.some(a => a.startsWith("--preload="))) process.exit(1)'
        if ($LASTEXITCODE) { throw 'This Bun or Windows version cannot load the windowless console helper.' }
    } finally {
        $env:BUN_OPTIONS = $saved
        $env:COMPUTE_BUN_CONSOLE = $mode
    }
    if (Test-Path -LiteralPath $file) { [IO.File]::Replace($stage, $file, [NullString]::Value) }
    else { [IO.File]::Move($stage, $file) }
    if ($next -cne $current) { [Environment]::SetEnvironmentVariable('BUN_OPTIONS', $next, 'User') }
} finally {
    if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage }
}
