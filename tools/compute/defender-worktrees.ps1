# Runs elevated, started by tools/compute-pool/defender-worktrees.mjs: adds or removes Defender path exclusions for agent
# worktree roots only, then writes the full exclusion lists to -Out as JSON. -Mode dump only writes the lists.
# apply first removes every -RemoveFile entry (exact match; removing can only narrow what Defender skips), then adds each
# -PathsFile entry that is an existing folder shaped ~\.t3\worktrees or <dir>\.claude\worktrees, and refuses anything else,
# so an elevated run cannot widen scope. undo removes the -PathsFile entries.
[CmdletBinding()]
param(
    [Parameter(Mandatory)] [ValidateSet('apply', 'undo', 'dump')] [string] $Mode,
    [string] $PathsFile = '',
    [string] $RemoveFile = '',
    [Parameter(Mandatory)] [string] $Out
)
$ErrorActionPreference = 'Stop'
$result = @{ mode = $Mode; at = (Get-Date).ToUniversalTime().ToString('o'); changed = @(); removed = @(); refused = @(); error = $null }
# Windows PowerShell 5.1 emits a JSON array as ONE object; `foreach` enumerates it (a cast to [string] would join it with spaces).
function Read-List($file) {
    if (-not $file) { return @() }
    $raw = Get-Content -Raw -LiteralPath $file | ConvertFrom-Json
    $out = @(); foreach ($x in $raw) { $out += [string]$x }; return $out
}
function Remove-Exact($q) {
    $have = @((Get-MpPreference).ExclusionPath | Where-Object { $_ -and $_.TrimEnd('\') -ieq $q.TrimEnd('\') })
    foreach ($h in $have) { Remove-MpPreference -ExclusionPath $h; $script:result.removed += $h }
}
try {
    $t3 = (Join-Path $env:USERPROFILE '.t3\worktrees').TrimEnd('\')
    if ($Mode -eq 'apply') { foreach ($r in (Read-List $RemoveFile)) { Remove-Exact $r } }
    foreach ($p in (Read-List $PathsFile)) {
        $q = $p.TrimEnd('\')
        if ($Mode -eq 'undo') { Remove-Exact $q; continue }
        if ($Mode -ne 'apply') { continue }
        $shape = ($q -ieq $t3) -or ($q -match '^[A-Za-z]:\\[^*?:]+\\\.claude\\worktrees$')
        if (-not $shape -or -not (Test-Path -LiteralPath $q -PathType Container)) { $result.refused += $q; continue }
        Add-MpPreference -ExclusionPath $q; $result.changed += $q
    }
} catch { $result.error = "$_" }
try {
    $pref = Get-MpPreference
    $result.ExclusionPath = @($pref.ExclusionPath | Where-Object { $_ })
    $result.ExclusionProcess = @($pref.ExclusionProcess | Where-Object { $_ })
    $result.ExclusionExtension = @($pref.ExclusionExtension | Where-Object { $_ })
} catch { if (-not $result.error) { $result.error = "Get-MpPreference: $_" } }
$result | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $Out -Encoding UTF8
if ($result.error -or $result.refused.Count) { exit 1 }
exit 0
