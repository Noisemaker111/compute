// The one-line scripts the hub serves: install (normal or one-session) and uninstall for Windows and Linux.
//
// Nothing is installed system-wide: when the machine has no Node.js, a portable Node goes inside the worker's own
// folder (no winget, no PATH change), and nothing registers to start with Windows. So removing the folder removes
// the worker. COMPUTE_EPHEMERAL=1 puts everything in a fresh temp folder that the worker (and this script's finally)
// deletes on Ctrl-C. uninstall.* stops the worker and its jobs, removes any startup entry an older or hand-made setup
// added, forgets the machine on the hub, deletes every worker folder, scrubs the join token from PowerShell history,
// and then checks that nothing is left, failing loudly if something is.

/** Matches the worker's processes in any install: the script, and the Windows Job Object helper. */
const PS_FIND_PROCS = `Get-CimInstance Win32_Process | Where-Object { ($_.CommandLine -match 'compute-worker\\.mjs') -or ($_.Name -eq 'worker-exec.exe') }`;

// Each PowerShell script is one script block: under "irm | iex" it runs in the caller's scope otherwise, where a
// variable the caller already has (even with a type) changes what it does, and its own variables (the token) linger.
export function renderInstallPs1(origin: string): string {
  return `& {
$ErrorActionPreference = 'Stop'
$hub = if ($env:COMPUTE_HUB) { $env:COMPUTE_HUB } else { '${origin}' }
$token = $env:COMPUTE_TOKEN
if (-not $token) {
  $token = Read-Host 'Enter fleet join token'
}
$ephemeral = $env:COMPUTE_EPHEMERAL -eq '1'
if (-not $env:TEMP -or -not $env:USERPROFILE) { throw 'TEMP or USERPROFILE is not set; nothing was installed' }
$dir = if ($ephemeral) { Join-Path $env:TEMP ('compute-worker-eph-' + [guid]::NewGuid().ToString('N').Substring(0, 8)) } else { Join-Path $env:USERPROFILE '.compute-worker' }
New-Item -ItemType Directory -Force -Path $dir | Out-Null

try {
  # Node.js: the machine's own if it has one, else a portable copy inside $dir (removed with it).
  $node = (Get-Command node -ErrorAction SilentlyContinue).Source
  if (-not $node) {
    $local = Get-ChildItem (Join-Path $dir 'node') -Filter node.exe -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($local) { $node = $local.FullName }
  }
  if (-not $node) {
    # Assigned first: Windows PowerShell 5.1 passes a JSON array down a pipe as one object.
    $index = Invoke-RestMethod -UseBasicParsing 'https://nodejs.org/dist/index.json'
    $ver = ($index | ForEach-Object { $_ } | Where-Object { $_.lts -and $_.version -like 'v24.*' } | Select-Object -First 1).version
    Write-Host "Node.js not found; downloading portable Node $ver into $dir (nothing installed system-wide)..."
    $zip = Join-Path $dir 'node.zip'
    Invoke-WebRequest -UseBasicParsing "https://nodejs.org/dist/$ver/node-$ver-win-x64.zip" -OutFile $zip
    Expand-Archive -Path $zip -DestinationPath (Join-Path $dir 'node') -Force
    Remove-Item $zip -Force
    $node = (Get-ChildItem (Join-Path $dir 'node') -Filter node.exe -Recurse | Select-Object -First 1).FullName
  }

  Invoke-WebRequest -UseBasicParsing "$hub/worker.mjs" -OutFile (Join-Path $dir 'compute-worker.mjs')
  Invoke-WebRequest -UseBasicParsing "$hub/worker-exec.cs" -OutFile (Join-Path $dir 'worker-exec.cs')

  Write-Host "compute-worker in $dir ($(if ($ephemeral) { 'one session: Ctrl-C removes it all' } else { 'remove later with: irm ' + $hub + '/uninstall.ps1 | iex' }))"
  Write-Host "Starting worker connected to $hub ..."
  $env:COMPUTE_WORKER_DIR = $dir
  $extra = @()
  if ($env:COMPUTE_NODE_NAME) { $extra += @('--name', $env:COMPUTE_NODE_NAME) }
  if ($ephemeral) { $extra += '--ephemeral' }
  & $node (Join-Path $dir 'compute-worker.mjs') --hub $hub --token $token @extra
} finally {
  if ($ephemeral) {
    Remove-Item Env:COMPUTE_WORKER_DIR -ErrorAction SilentlyContinue
    # Ctrl-C reaches the worker too: give it a moment to stop its jobs and leave the hub, then make sure.
    $mine = @(${PS_FIND_PROCS} | Where-Object { $_.CommandLine -like "*$dir*" })
    if ($mine.Count) { Wait-Process -Id ($mine | ForEach-Object { $_.ProcessId }) -Timeout 15 -ErrorAction SilentlyContinue }
    ${PS_FIND_PROCS} | Where-Object { $_.CommandLine -like "*$dir*" } | ForEach-Object { taskkill /pid $_.ProcessId /t /f 2>$null | Out-Null }
    Remove-Item -Recurse -Force $dir -ErrorAction SilentlyContinue
    if (Test-Path $dir) { Write-Warning "Could not delete $dir; run: irm $hub/uninstall.ps1 | iex" } else { Write-Host "Removed $dir; nothing of the worker is left." }
  }
}
}
`;
}

export function renderUninstallPs1(origin: string): string {
  const hostRe = (() => {
    try {
      return new URL(origin).hostname.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    } catch {
      return "";
    }
  })();
  const hostFilter = hostRe ? ` -and $_ -notmatch '${hostRe}'` : "";
  return `& {
$ErrorActionPreference = 'Continue'
$hub = if ($env:COMPUTE_HUB) { $env:COMPUTE_HUB } else { '${origin}' }
# Every folder is looked up only under a path that exists: Get-ChildItem '' lists the current directory instead.
function Under($base, $filter) { if ($base -and (Test-Path -LiteralPath $base -PathType Container)) { @(Get-ChildItem -LiteralPath $base -Filter $filter -ErrorAction SilentlyContinue) } else { @() } }
$dirs = @()
if ($env:USERPROFILE) { $dirs += Join-Path $env:USERPROFILE '.compute-worker' }
$dirs += @(Under $env:TEMP 'compute-worker-eph-*' | Where-Object { $_.PSIsContainer } | ForEach-Object { $_.FullName })

# 1. Forget this machine on the hub (its owner token is in the install's config).
foreach ($d in $dirs) {
  $cfgFile = Join-Path $d 'config.json'
  if (Test-Path $cfgFile) {
    try {
      $cfg = Get-Content $cfgFile -Raw | ConvertFrom-Json
      Invoke-RestMethod -UseBasicParsing -Method Delete -Uri "$($cfg.hubUrl)/api/owner/$([uri]::EscapeDataString($cfg.nodeId))" -Headers @{ Authorization = "Bearer $($cfg.ownerToken)" } | Out-Null
      Write-Host "Removed $($cfg.label) from the fleet"
    } catch { Write-Host "Could not reach the hub to remove this machine ($($_.Exception.Message)); it shows as offline there" }
  }
}

# 2. Stop the worker and every job it runs.
${PS_FIND_PROCS} | ForEach-Object { taskkill /pid $_.ProcessId /t /f 2>$null | Out-Null; Write-Host "Stopped $($_.Name) (pid $($_.ProcessId))" }

# 3. Startup entries an older or hand-made setup may have added.
Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { $_.TaskName -like 'compute-worker*' -or $_.TaskName -like 'compute-fleet*' } | ForEach-Object { Unregister-ScheduledTask -TaskName $_.TaskName -TaskPath $_.TaskPath -Confirm:$false; Write-Host "Removed scheduled task $($_.TaskName)" }
foreach ($k in 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce') {
  foreach ($n in 'compute-worker', 'compute-fleet') { if (Get-ItemProperty -Path $k -Name $n -ErrorAction SilentlyContinue) { Remove-ItemProperty -Path $k -Name $n; Write-Host "Removed startup entry $n" } }
}
Under ([Environment]::GetFolderPath('Startup')) 'compute-*.lnk' | ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force; Write-Host "Removed $($_.Name) from the Startup folder" }

# 4. Every worker folder (install, portable Node, job folders, one-session temp folders).
foreach ($d in $dirs) { if ($d -and (Test-Path -LiteralPath $d)) { Remove-Item -LiteralPath $d -Recurse -Force -ErrorAction SilentlyContinue; Write-Host "Deleted $d" } }

# 5. The join command (with its token) out of PowerShell's history.
# Only in a person's own shell: a -NonInteractive run (tests, scripts) leaves history alone.
$hist = if ([Environment]::GetCommandLineArgs() -match '^-NonI') { $null } else { try { (Get-PSReadLineOption).HistorySavePath } catch { $null } }
if ($hist -and (Test-Path $hist)) {
  $lines = Get-Content $hist
  $keep = $lines | Where-Object { $_ -notmatch 'COMPUTE_TOKEN' -and $_ -notmatch 'compute-fleet\\.'${hostFilter} }
  if ($keep.Count -ne $lines.Count) { Set-Content -Path $hist -Value $keep; Write-Host "Removed $($lines.Count - $keep.Count) compute line(s) from PowerShell history" }
}

# 6. Check nothing is left.
$left = @()
$left += @(${PS_FIND_PROCS} | ForEach-Object { "process $($_.Name) pid $($_.ProcessId)" })
$left += @(Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { $_.TaskName -like 'compute-worker*' -or $_.TaskName -like 'compute-fleet*' } | ForEach-Object { "scheduled task $($_.TaskName)" })
$left += @($dirs | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | ForEach-Object { "folder $_" })
$left += @(Under $env:TEMP 'compute-worker-eph-*' | ForEach-Object { "folder $($_.FullName)" })
# No exit here: under "irm | iex" it would close the owner's PowerShell window.
if ($left.Count) {
  Write-Warning ("compute-worker is NOT fully removed: " + ($left -join '; '))
} else {
  Write-Host 'compute-worker removed: no process, no startup entry, no folder left.'
}
}
`;
}

export function renderInstallSh(origin: string): string {
  return `#!/usr/bin/env bash
set -euo pipefail
HUB="\${COMPUTE_HUB:-${origin}}"
TOKEN="\${COMPUTE_TOKEN:-}"
if [ -z "$TOKEN" ]; then
  read -r -p "Enter fleet join token: " TOKEN
fi
if [ "\${COMPUTE_EPHEMERAL:-}" = "1" ]; then
  DIR="$(mktemp -d "\${TMPDIR:-/tmp}/compute-worker-eph-XXXXXXXX")"
  trap 'rm -rf "$DIR"' EXIT
else
  DIR="\${HOME}/.compute-worker"
  mkdir -p "$DIR"
fi

BLOOD_BIN=""
for cand in "\${COMPUTE_WORKER_BIN:-}" "$HOME/.cache/blood-bins/compute-worker" "$DIR/compute-worker"; do
  if [ -n "$cand" ] && [ -x "$cand" ] && "$cand" --version >/dev/null 2>&1; then
    BLOOD_BIN="$cand"
    break
  fi
done

if [ -z "$BLOOD_BIN" ] && ! command -v node >/dev/null 2>&1; then
  echo "Node.js 22+ is required (or a staged native Blood compute-worker binary in ~/.cache/blood-bins/compute-worker). Install Node.js first (e.g. curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs)." >&2
  exit 1
fi

if [ -z "$BLOOD_BIN" ]; then
  curl -fsSL "$HUB/worker.mjs" -o "$DIR/compute-worker.mjs"
  chmod +x "$DIR/compute-worker.mjs"
fi

ARGS=()
if [ -n "\${COMPUTE_NODE_NAME:-}" ]; then ARGS+=(--name "$COMPUTE_NODE_NAME"); fi
if [ "\${COMPUTE_EPHEMERAL:-}" = "1" ]; then ARGS+=(--ephemeral); fi
if [ "\${COMPUTE_DEDICATED:-}" = "1" ]; then ARGS+=(--dedicated); fi
export COMPUTE_WORKER_DIR="$DIR"

# One session (COMPUTE_EPHEMERAL=1) or a machine with no systemd user manager: run here, in the foreground.
if [ "\${COMPUTE_EPHEMERAL:-}" = "1" ] || ! systemctl --user show-environment >/dev/null 2>&1; then
  [ "\${COMPUTE_EPHEMERAL:-}" = "1" ] || echo "No systemd user manager here: the worker runs in this terminal and stops with it." >&2
  echo "compute-worker in $DIR"
  # Not exec: a one-session run's EXIT trap deletes $DIR when the worker stops.
  if [ -n "$BLOOD_BIN" ]; then
    "$BLOOD_BIN" --hub "$HUB" --token "$TOKEN" "\${ARGS[@]}"
  else
    node "$DIR/compute-worker.mjs" --hub "$HUB" --token "$TOKEN" "\${ARGS[@]}"
  fi
  exit $?
fi

# Otherwise a user service that survives logout and reboot: linger keeps this user's manager running with nobody logged in.
${renderLinuxService()}
`;
}

/**
 * The service half of install.sh: a systemd user unit (token in a 0600 env file, never on a command line), linger, any
 * other unit or stray process running compute-worker.mjs stopped first (two workers with one saved id fight over its
 * socket), then a wait for the worker's own "Connected to" line. Prints NODE_ID=<id> last for `compute node add`.
 */
export function renderLinuxService(): string {
  return `UNIT_DIR="\${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
mkdir -p "$UNIT_DIR"
for f in "$UNIT_DIR"/*.service; do
  [ -e "$f" ] || continue
  u="$(basename "$f")"
  if [ "$u" != compute-worker.service ] && grep -qE 'compute-worker\\.mjs|blood-bins/compute-worker' "$f"; then
    systemctl --user disable --now "$u" >/dev/null 2>&1 || true
    rm -f "$f"
    echo "Replaced older unit $u"
  fi
done
systemctl --user stop compute-worker.service >/dev/null 2>&1 || true
pkill -u "$(id -u)" -f 'compute-worker\\.mjs|blood-bins/compute-worker' >/dev/null 2>&1 && echo "Stopped a worker running outside the service" || true
umask 077
{
  printf 'COMPUTE_TOKEN=%s\n' "$TOKEN"
  printf 'COMPUTE_WORKER_DIR=%s\n' "$DIR"
} > "$DIR/worker.env"
umask 022
NODE_BIN="$(command -v node 2>/dev/null || true)"
EXTRA=""
for a in "\${ARGS[@]}"; do EXTRA="$EXTRA '$a'"; done
if [ -n "\${BLOOD_BIN:-}" ]; then
  EXEC_START="$BLOOD_BIN --hub $HUB$EXTRA"
else
  EXEC_START="$NODE_BIN $DIR/compute-worker.mjs --hub $HUB$EXTRA"
fi
UNIT_PATH="/usr/local/bin:/usr/bin:/bin"
if [ -n "$NODE_BIN" ]; then UNIT_PATH="$(dirname "$NODE_BIN"):$UNIT_PATH"; fi
cat > "$UNIT_DIR/compute-worker.service" <<UNIT
[Unit]
Description=compute-worker (Fleet Hub $HUB)
After=network-online.target

[Service]
EnvironmentFile=$DIR/worker.env
Environment=PATH=$UNIT_PATH
ExecStart=$EXEC_START
Restart=always
RestartSec=5
StandardOutput=append:$DIR/worker.log
StandardError=append:$DIR/worker.log

[Install]
WantedBy=default.target
UNIT
if [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null)" != yes ]; then
  loginctl enable-linger "$(id -un)" 2>/dev/null || sudo -n loginctl enable-linger "$(id -un)" 2>/dev/null || {
    echo "Could not turn on linger for $(id -un): the worker stops when you log out. As root: loginctl enable-linger $(id -un)" >&2
  }
fi
: > "$DIR/worker.log"
systemctl --user daemon-reload
systemctl --user enable --now compute-worker.service >/dev/null
# The worker says "Connected to <hub>" once its socket is up, or prints its usage line when it cannot start at all.
exec 3< <(timeout 120 tail -n +1 -F "$DIR/worker.log" 2>/dev/null)
WAIT_PID=$!
grep -m1 -qE '^Connected to |Invalid join token|^Usage: ' <&3 || true
kill "$WAIT_PID" 2>/dev/null || true
exec 3<&-
if ! grep -q '^Connected to ' "$DIR/worker.log"; then
  echo "compute-worker did not connect; its log:" >&2
  tail -n 20 "$DIR/worker.log" >&2
  exit 1
fi
grep -m1 '^Connected to ' "$DIR/worker.log"
echo "compute-worker runs as a user service (systemctl --user status compute-worker; log $DIR/worker.log)"
if [ -n "$NODE_BIN" ]; then
  NODE_ID="$("$NODE_BIN" -e 'process.stdout.write(require(process.argv[1]).nodeId)' "$DIR/config.json")"
else
  NODE_ID="$(sed -n 's/.*"nodeId"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' "$DIR/config.json" | head -n 1)"
fi
echo "NODE_ID=$NODE_ID"`;
}

export function renderUninstallSh(_origin: string): string {
  return `#!/usr/bin/env bash
set -uo pipefail
DIRS=("$HOME/.compute-worker")
for d in "\${TMPDIR:-/tmp}"/compute-worker-eph-*; do [ -d "$d" ] && DIRS+=("$d"); done
for d in "\${DIRS[@]}"; do
  if [ -f "$d/config.json" ]; then
    node -e 'const c=require(process.argv[1]); fetch(c.hubUrl+"/api/owner/"+encodeURIComponent(c.nodeId),{method:"DELETE",headers:{Authorization:"Bearer "+c.ownerToken}}).then(r=>console.log(r.ok?"Removed "+c.label+" from the fleet":"hub said "+r.status),e=>console.log("hub unreachable: "+e.message))' "$d/config.json" 2>/dev/null || true
  fi
done
pkill -f 'compute-worker\\.mjs' && echo "Stopped compute-worker" || true
pkill -f 'blood-bins/compute-worker' && echo "Stopped compute-worker (blood)" || true
for u in compute-worker compute-fleet; do
  if systemctl --user list-unit-files "$u.service" >/dev/null 2>&1 && systemctl --user cat "$u.service" >/dev/null 2>&1; then
    systemctl --user disable --now "$u.service" && rm -f "$HOME/.config/systemd/user/$u.service" && echo "Removed user service $u"
  fi
done
systemctl --user daemon-reload 2>/dev/null || true
crontab -l 2>/dev/null | grep -q compute-worker && { crontab -l | grep -v compute-worker | crontab -; echo "Removed crontab entry"; }
for d in "\${DIRS[@]}"; do [ -e "$d" ] && rm -rf "$d" && echo "Deleted $d"; done
LEFT=""
pgrep -f 'compute-worker\\.mjs' >/dev/null && LEFT="$LEFT process;"
pgrep -f 'blood-bins/compute-worker' >/dev/null && LEFT="$LEFT process;"
for d in "\${DIRS[@]}"; do [ -e "$d" ] && LEFT="$LEFT folder $d;"; done
if [ -n "$LEFT" ]; then echo "compute-worker is NOT fully removed:$LEFT" >&2; exit 1; fi
echo "compute-worker removed: no process, no startup entry, no folder left."
`;
}

/**
 * The Give launcher a guest downloads after typing the owner's code: one double-clickable Compute-Give.cmd whose lower half
 * is PowerShell. It carries only this machine's invite token (never the fleet join token), fetches the worker, its
 * Job Object helper, portable Node when missing and the Give app into %USERPROFILE%\.compute-worker, then starts the
 * worker hidden and opens the app (or runs the worker in this window when the app is not published yet).
 */
export function renderGiveCmd(origin: string, grant: { inviteToken: string; label: string }): string {
  const ps = `$ErrorActionPreference = 'Stop'
$hub = '${origin}'
$inviteToken = '${grant.inviteToken}'
$label = '${grant.label}'
$dir = Join-Path $env:USERPROFILE '.compute-worker'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
Write-Host "Setting up Compute Give in $dir ..."
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) {
  $local = Get-ChildItem (Join-Path $dir 'node') -Filter node.exe -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($local) { $node = $local.FullName }
}
if (-not $node) {
  $index = Invoke-RestMethod -UseBasicParsing 'https://nodejs.org/dist/index.json'
  $ver = ($index | ForEach-Object { $_ } | Where-Object { $_.lts -and $_.version -like 'v24.*' } | Select-Object -First 1).version
  Write-Host "Downloading portable Node $ver (nothing installed system-wide)..."
  $zip = Join-Path $dir 'node.zip'
  Invoke-WebRequest -UseBasicParsing "https://nodejs.org/dist/$ver/node-$ver-win-x64.zip" -OutFile $zip
  Expand-Archive -Path $zip -DestinationPath (Join-Path $dir 'node') -Force
  Remove-Item $zip -Force
  $node = (Get-ChildItem (Join-Path $dir 'node') -Filter node.exe -Recurse | Select-Object -First 1).FullName
}
$mjs = Join-Path $dir 'compute-worker.mjs'
Invoke-WebRequest -UseBasicParsing "$hub/worker.mjs" -OutFile $mjs
Invoke-WebRequest -UseBasicParsing "$hub/worker-exec.cs" -OutFile (Join-Path $dir 'worker-exec.cs')
$exe = Join-Path $dir 'compute-give.exe'
try {
  Invoke-WebRequest -UseBasicParsing "$hub/download/compute-give.exe" -OutFile $exe
} catch {
  Remove-Item $exe -Force -ErrorAction SilentlyContinue
  Write-Host 'The Give app is not available yet; the worker runs in this window instead (close it to stop sharing).'
}
$env:COMPUTE_WORKER_DIR = $dir
$workerArgs = @('"' + $mjs + '"', '--hub', $hub, '--invite-token', $inviteToken, '--name', ('"' + $label + '"'))
if (Test-Path $exe) {
  Start-Process -FilePath $node -ArgumentList $workerArgs -WorkingDirectory $dir -WindowStyle Hidden
  Start-Process -FilePath $exe -WorkingDirectory $dir
  Write-Host 'Compute Give is running. Use the Give app to change limits, pause or disconnect.'
} else {
  & $node $mjs --hub $hub --invite-token $inviteToken --name $label
}
`;
  return [
    "@echo off",
    'set "CG_SELF=%~f0"',
    "powershell -NoProfile -ExecutionPolicy Bypass -Command \"iex ((Get-Content -Raw -LiteralPath $env:CG_SELF) -split '#PS1#')[2]\"",
    "if errorlevel 1 pause",
    "exit /b",
    "#PS1#",
    ps,
  ].join("\r\n").replace(/(?<!\r)\n/g, "\r\n");
}

/** The Linux/macOS Give launcher: the same worker, joined with this machine's invite token (no Give app there yet). */
export function renderGiveSh(origin: string, grant: { inviteToken: string; label: string }): string {
  return `#!/usr/bin/env bash
set -euo pipefail
HUB='${origin}'
INVITE_TOKEN='${grant.inviteToken}'
LABEL='${grant.label}'
DIR="\${HOME}/.compute-worker"
mkdir -p "$DIR"
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 22+ is required. Install Node.js first, then run this file again." >&2
  exit 1
fi
curl -fsSL "$HUB/worker.mjs" -o "$DIR/compute-worker.mjs"
echo "Compute Give: sharing this machine as $LABEL (Ctrl-C stops it)"
export COMPUTE_WORKER_DIR="$DIR"
node "$DIR/compute-worker.mjs" --hub "$HUB" --invite-token "$INVITE_TOKEN" --name "$LABEL"
`;
}
