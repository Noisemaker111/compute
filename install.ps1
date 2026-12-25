<#
.SYNOPSIS
Zero-admin user-space installer for Compute on Windows.

.EXAMPLE
.\install.ps1 -From .
.EXAMPLE
.\install.ps1 -From . -Dir "$env:TEMP\compute-test" -BinDir "$env:TEMP\compute-bin"
#>
[CmdletBinding()]
param(
  [string]$From = "",
  [string]$Repo = $(if ($env:COMPUTE_REPO_URL) { $env:COMPUTE_REPO_URL } else { "https://github.com/Noisemaker111/compute.git" }),
  [string]$Dir = "",
  [string]$BinDir = "",
  [switch]$NoPath,
  [switch]$UpdatePath,
  [switch]$Help
)

$ErrorActionPreference = "Stop"

if ($Help) {
  Write-Host @"
Install Compute in user space on Windows (no administrator privileges required).

Options:
  -From <path>       Install from a local checkout directory or .tar.gz/.tgz/.zip archive (offline)
  -Repo <git-url>    Git repository URL to clone (default: `$env:COMPUTE_REPO_URL)
  -Dir <path>        Installation directory (default: %LOCALAPPDATA%\compute)
  -BinDir <path>     Launcher directory (default: %LOCALAPPDATA%\compute\bin)
  -NoPath            Do not modify your User PATH
  -UpdatePath        Add a custom -BinDir to your User PATH
  -Help              Show this help text
"@
  exit 0
}

function Fail([string]$Message) {
  Write-Error "compute installer error: $Message"
  exit 1
}

# 1. Verify Node.js >= 22.6.0
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Fail "Node.js 22.6+ is required but 'node' was not found in PATH. Install Node.js 22.6+ (https://nodejs.org) and retry."
}

$nodeVerRaw = (& $nodeCmd.Source -v 2>$null).Trim()
if ($nodeVerRaw -notmatch '^v(\d+)\.(\d+)\.(\d+)') {
  Fail "Could not parse Node.js version: $nodeVerRaw"
}
$nodeMajor = [int]$Matches[1]
$nodeMinor = [int]$Matches[2]
if ($nodeMajor -lt 22 -or ($nodeMajor -eq 22 -and $nodeMinor -lt 6)) {
  Fail "Node.js >= 22.6 is required (found $nodeVerRaw). Upgrade Node.js and retry."
}

# Node 22.6..22.17 needs --experimental-strip-types; Node 22.18+ and 23.6+/24+ strip types natively.
$nodeExtraFlags = if ($nodeMajor -eq 22 -and $nodeMinor -lt 18) { "--experimental-strip-types " } else { "" }

# 2. Resolve destination directories
$defaultDir = Join-Path $env:LOCALAPPDATA "compute"
$defaultBinDir = Join-Path $defaultDir "bin"
$customBin = [bool]$BinDir

$installDir = [System.IO.Path]::GetFullPath($(if ($Dir) { $Dir } else { $defaultDir }))
$binTarget = [System.IO.Path]::GetFullPath($(if ($BinDir) { $BinDir } else { $defaultBinDir }))

# Installing replaces what is in the folder, so one that holds anything but Compute is left alone.
if ((Test-Path -LiteralPath $installDir) -and -not (Test-Path -LiteralPath (Join-Path $installDir "tools\compute.mjs")) -and
    @(Get-ChildItem -LiteralPath $installDir -Force | Where-Object { $_.Name -ne "bin" }).Count -gt 0) {
  Fail "$installDir already holds other files. Pass -Dir with a new or empty folder."
}
New-Item -ItemType Directory -Force -Path $installDir | Out-Null
New-Item -ItemType Directory -Force -Path $binTarget | Out-Null

function Copy-FilteredTree([string]$Src, [string]$Dst) {
  foreach ($sub in @("tools", "scripts", "docs")) {
    $old = Join-Path $Dst $sub
    if (Test-Path -LiteralPath $old) {
      Remove-Item -LiteralPath $old -Recurse -Force
    }
  }
  $robocopy = Get-Command robocopy.exe -ErrorAction SilentlyContinue
  if ($robocopy) {
    $args = @(
      $Src, $Dst,
      "/E", "/NFL", "/NDL", "/NJH", "/NJS", "/NC", "/NS", "/NP",
      "/XD", ".git", "node_modules", "target", "dist", ".wrangler", ".alchemy", ".compute-worker", "bin"
    )
    & $robocopy.Source @args | Out-Null
    $rc = $LASTEXITCODE
    if ($rc -ge 8) {
      Fail "robocopy failed with exit code $rc copying '$Src' to '$Dst'"
    }
    return
  }

  $excludeNames = @(".git", "node_modules", "target", "dist", ".wrangler", ".alchemy", ".compute-worker", "bin")
  Get-ChildItem -LiteralPath $Src -Force | Where-Object { $excludeNames -notcontains $_.Name } | ForEach-Object {
    $destPath = Join-Path $Dst $_.Name
    if ($_.PSIsContainer) {
      Copy-Item -LiteralPath $_.FullName -Destination $destPath -Recurse -Force
    } else {
      Copy-Item -LiteralPath $_.FullName -Destination $destPath -Force
    }
  }
}

# 3. Populate install directory from local checkout/archive or git clone
if ($From) {
  $fromFull = [System.IO.Path]::GetFullPath($From)
  if (Test-Path -LiteralPath $fromFull -PathType Container) {
    $srcEntry = Join-Path $fromFull "tools\compute.mjs"
    if (-not (Test-Path -LiteralPath $srcEntry -PathType Leaf)) {
      Fail "'$From' does not contain tools\compute.mjs"
    }
    $normSrc = $fromFull.TrimEnd('\') + '\'
    $normDst = $installDir.TrimEnd('\') + '\'
    if ($normDst.StartsWith($normSrc, [System.StringComparison]::OrdinalIgnoreCase)) {
      Fail "-Dir ($installDir) cannot be inside -From ($fromFull)"
    }
    Write-Host "Installing Compute from local directory $fromFull -> $installDir"
    Copy-FilteredTree -Src $fromFull -Dst $installDir
  } elseif (Test-Path -LiteralPath $fromFull -PathType Leaf) {
    $tmpExtract = Join-Path ([System.IO.Path]::GetTempPath()) ("compute-install-" + [System.Guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Force -Path $tmpExtract | Out-Null
    try {
      Write-Host "Extracting Compute archive $fromFull -> $installDir"
      if ($fromFull -match '\.zip$') {
        Expand-Archive -LiteralPath $fromFull -DestinationPath $tmpExtract -Force
      } else {
        $tarCmd = Get-Command tar.exe -ErrorAction SilentlyContinue
        if (-not $tarCmd) { Fail "'tar.exe' is required to extract $fromFull" }
        & $tarCmd.Source -xzf $fromFull -C $tmpExtract
        if ($LASTEXITCODE -ne 0) { Fail "Failed to extract $fromFull" }
      }
      $extractRoot = $null
      if (Test-Path -LiteralPath (Join-Path $tmpExtract "tools\compute.mjs") -PathType Leaf) {
        $extractRoot = $tmpExtract
      } else {
        $found = Get-ChildItem -LiteralPath $tmpExtract -Directory | Where-Object {
          Test-Path -LiteralPath (Join-Path $_.FullName "tools\compute.mjs") -PathType Leaf
        } | Select-Object -First 1
        if ($found) { $extractRoot = $found.FullName }
      }
      if (-not $extractRoot) {
        Fail "Archive '$From' does not contain tools\compute.mjs"
      }
      Copy-FilteredTree -Src $extractRoot -Dst $installDir
    } finally {
      Remove-Item -LiteralPath $tmpExtract -Recurse -Force -ErrorAction SilentlyContinue
    }
  } else {
    Fail "-From path not found: $From"
  }
} else {
  $gitCmd = Get-Command git -ErrorAction SilentlyContinue
  if (-not $gitCmd) {
    Fail "'git' is required to clone $Repo. Install Git or pass -From <local-dir>."
  }
  if (Test-Path -LiteralPath (Join-Path $installDir ".git") -PathType Container) {
    Write-Host "Updating existing Compute checkout in $installDir"
    & $gitCmd.Source -C $installDir pull --ff-only
    if ($LASTEXITCODE -ne 0) {
      # the repository's history was rewritten (it was on 2026-12-21): a clean install follows the remote, and its old
      # tip stays on a branch, so nothing is lost
      $dirty = & $gitCmd.Source -C $installDir status --porcelain
      if ($dirty) { Fail "Can't fast-forward $installDir and it has local changes: commit or discard them, then rerun" }
      & $gitCmd.Source -C $installDir fetch origin
      if ($LASTEXITCODE -ne 0) { Fail "git fetch failed in $installDir" }
      $keep = "pre-update-" + (Get-Date -Format "yyyyMMddHHmmss")
      & $gitCmd.Source -C $installDir branch $keep HEAD
      if ($LASTEXITCODE -ne 0) { Fail "could not keep the old tip in $installDir" }
      & $gitCmd.Source -C $installDir reset --hard "@{upstream}"
      if ($LASTEXITCODE -ne 0) { Fail "could not move $installDir to the remote's history" }
      Write-Host "The remote history was rewritten: moved to it; the old tip stays on branch $keep"
    }
  } else {
    $tmpClone = Join-Path ([System.IO.Path]::GetTempPath()) ("compute-clone-" + [System.Guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Force -Path $tmpClone | Out-Null
    try {
      Write-Host "Cloning $Repo -> $installDir"
      & $gitCmd.Source clone --depth 1 $Repo (Join-Path $tmpClone "repo")
      if ($LASTEXITCODE -ne 0) { Fail "git clone failed for $Repo" }
      Copy-FilteredTree -Src (Join-Path $tmpClone "repo") -Dst $installDir
    } finally {
      Remove-Item -LiteralPath $tmpClone -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
}

$entry = Join-Path $installDir "tools\compute.mjs"
if (-not (Test-Path -LiteralPath $entry -PathType Leaf)) {
  Fail "Installation incomplete: $entry not found"
}

# 4. Native Windows entry point, compatibility .cmd and Git Bash shims
& (Join-Path $installDir "scripts\install-launcher.ps1") -BinDir $binTarget -Entry $entry -Node $nodeCmd.Source -StripTypes:([bool]$nodeExtraFlags)
$cmdShim = Join-Path $binTarget "compute.cmd"
$cmdContent = "@echo off`r`nnode $nodeExtraFlags`"$entry`" %*`r`n"
[System.IO.File]::WriteAllText($cmdShim, $cmdContent, [System.Text.UTF8Encoding]::new($false))

$shShim = Join-Path $binTarget "compute"
$entryPosix = $entry -replace '\\', '/'
$shContent = "#!/usr/bin/env bash`nexec node $nodeExtraFlags`"$entryPosix`" `"`$@`"`n"
[System.IO.File]::WriteAllText($shShim, $shContent, [System.Text.UTF8Encoding]::new($false))

Write-Host "Installed compute launcher: $binTarget\compute.exe (Node $nodeVerRaw)"

# 5. Add user PATH if using default bin dir (or -UpdatePath), unless -NoPath
$shouldEditPath = (-not $NoPath) -and ((-not $customBin) -or $UpdatePath)
if ($shouldEditPath) {
  $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
  $entries = @()
  if ($userPath) {
    # @(): one entry alone would be a string, and + would glue the new one onto it.
    $entries = @($userPath -split ';' | Where-Object { $_.Trim() -ne '' })
  }
  $alreadyPresent = $entries | Where-Object { $_.TrimEnd('\') -ieq $binTarget.TrimEnd('\') }
  if (-not $alreadyPresent) {
    $newUserPath = if ($entries.Count -gt 0) { ($entries + $binTarget) -join ';' } else { $binTarget }
    [Environment]::SetEnvironmentVariable("Path", $newUserPath, "User")
    Write-Host "Added $binTarget to your User PATH (restart your terminal to pick it up)."
  }
  if (($env:Path -split ';' | Where-Object { $_.TrimEnd('\') -ieq $binTarget.TrimEnd('\') }).Count -eq 0) {
    $env:Path = "$binTarget;$env:Path"
  }
} elseif (-not $NoPath) {
  if (($env:Path -split ';' | Where-Object { $_.TrimEnd('\') -ieq $binTarget.TrimEnd('\') }).Count -eq 0) {
    Write-Host ""
    Write-Host "Note: $binTarget is not in your PATH. Run directly via:"
    Write-Host "  $cmdShim --help"
  }
}

Write-Host ""
Write-Host "Next steps:"
Write-Host "  compute init     # Configure ~/.compute-fleet/config.json"
Write-Host "  compute doctor   # Verify runtimes, SSH, hub, and sandbox readiness"
