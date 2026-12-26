// Runs one pool job over a single SSH connection (VPS login or Colab's ssh proxy): workspace in, live output out, --out
// files back, the job's place cleaned after.
//
// Protocol on the one connection: stdin carries the script itself (its length is on the command line), then the
// workspace tar.gz (its length is in the script). For a git
// workspace the script first prints HAVE when the repo's object store already holds HEAD, or NEED with the commits it
// does hold; the client then sends "<length>\n" and a git pack of what is missing. The remote script moves a working
// copy it leases for the job (a slot, see remoteScript) to HEAD, or makes a fresh dir without git, unpacks the tar
// over it, prints a SYNCED marker, readies dependencies (DEPS_SH), and starts a supervisor in its own process group
// that runs the command (bash -o pipefail) with stdout/stderr through tee into the job's run dir
// ($C/runs/<id>: out.log, err.log, exit, out.tgz) and live to the caller. When the command exits the supervisor packs
// the --out files (and, for a git workspace, every file the command added or changed that git doesn't ignore, under
// .cw-auto/ with .cw-auto.manifest listing each file's blob before the run, which applyOutputs applies only where the
// local file still matches) and the script prints an EXIT marker with the exit code, the archive's length, CPU user
// and system time (bash `times`), then those bytes. After SYNCED stdin carries one byte from the caller: D once it has
// everything (the run dir goes, the watcher cleans the slot off the caller's clock), K to stop the command (its log,
// exit and outputs still come back). stdin's end with no D is a dropped connection or a dead caller: the command runs
// on, the run dir keeps its log, exit and outputs, and the caller reconnects with collectScript, resuming the log at
// the bytes it has. A place that exists only for the job (endHost) ends once the job is over with no collect attached.
// Markers carry a random nonce per job. `trace: true` adds one stderr line of per-phase times (remote-bench.mjs).
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { boxLeaseAcquireSnippet } from "./box-lease.mjs";
import { JOB_MEMORY_PROPS, LINUX_IO_WEIGHT, LINUX_MEM_HIGH_PCT } from "./host-guard.mjs";
import { poolSystemdArgs, slicePath, USER_CGROUP } from "./vps-guard.mjs";
import { extractPlainSshHost, spawnViaMux } from "./ssh-mux.mjs";
import { assertCloudAllowed } from "./state-dir.mjs";
import { provisionScript } from "./provision.mjs";

function isLoopbackSshTarget(sshArgs) {
  if (!Array.isArray(sshArgs) || sshArgs.length === 0) return false;
  const plain = extractPlainSshHost(sshArgs);
  const raw = plain ?? sshArgs.filter((a) => typeof a === "string" && a && !a.startsWith("-")).at(-1);
  if (!raw) return false;
  const host = raw.includes("@") ? raw.slice(raw.lastIndexOf("@") + 1) : raw;
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

/** The largest run bundle the Fleet Hub keeps (compute-fleet/worker/runs.ts RUN_MAX_BYTES; a test holds them equal). */
export const RUN_BUNDLE_MAX_BYTES = 32 * 1024 * 1024;

/** Shared cargo target dirs on a pool box (cargo_prune): idle this many days they go; below this much free disk (GB, or a
 *  quarter of the disk if that is less) the least recently used go first. */
export const CARGO_TARGET_IDLE_DAYS = 3;
export const CARGO_KEEP_FREE_GB = 80;

export function shQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/** One shell line from the words after `--`: a single word is already a shell line; several are quoted each. */
export function commandLine(parts) {
  if (parts.length === 1) return parts[0];
  // A literal %NAME% argument must not look like a request for batch expansion to placement.
  return parts.map((p) => (/^[A-Za-z0-9_@+=:,./-]+$/.test(p) ? p : shQuote(p))).join(" ");
}

// Dependencies ready before the command runs, from the nearest package.json + lockfile at or above its folder.
// Installs are cached by a hash of the lockfile, package.json, bunfig/.npmrc, the tool version and the CPU type, in
// $C/deps/<hash>/node_modules; a job gets a node_modules of its own whose entries link into that cache, so a repeat
// run links in milliseconds, a changed lockfile installs once into a new hash, and a job writing node_modules/.vite
// or similar writes into its own folder. A job holds a shared lock on its hash, and a cache unused for 14 days is
// deleted only when no job holds it. Workspaces (whose links point into the repo) install in place from bun's/npm's
// own warm download cache instead. Rust: CARGO_TARGET_DIR is one per repo, so built dependencies carry over.
// `python` on a box that only has `python3` (Ubuntu, the Boat snapshot): a link in /tmp/.cw-pybin-$J, outside the job
// dir so it never comes back as a changed file, removed by finish(). 2026-12-09: every `python bench/…` job exited 127
// on Boat in 1 s, the retries burned Boat's 12 free starts a minute, and the rest fell to paid GCP Spot VMs.
export const PYTHON_SHIM_SH = String.raw`if ! command -v python >/dev/null 2>&1 && command -v python3 >/dev/null 2>&1; then mkdir -p "/tmp/.cw-pybin-$J" && ln -sf "$(command -v python3)" "/tmp/.cw-pybin-$J/python" && export PATH="/tmp/.cw-pybin-$J:$PATH"; fi`;

// (No dollar-brace anywhere in here: String.raw would keep the escape.)
const PNPM_PROVISION_SH = provisionScript({}, { tools: ["pnpm"] });
const DEPS_SH = String.raw`deps() {
  local d=$PWD lock= pm= install
  while :; do
    if [ -f "$d/package.json" ] || [ -f "$d/pnpm-workspace.yaml" ]; then
      for l in pnpm-lock.yaml pnpm-workspace.yaml bun.lock bun.lockb package-lock.json; do [ -f "$d/$l" ] && { lock=$l; break; }; done
      [ -n "$lock" ] && break
    fi
    { [ "$d" = "$D" ] || [ "$d" = / ]; } && return 0
    up "$d"; d=$UP
  done
  NM="$d/node_modules"
  # pnpm links workspace members and a virtual store relative to this checkout.
  # Let pnpm reuse its content store, never transplant those links between jobs.
  if [[ $lock == pnpm-* ]]; then
    PNPM_DEPS=1
    STATUS_PATHS=(-- . ':(exclude,glob)**/node_modules/**')
    if ! command -v pnpm >/dev/null && ! command -v corepack >/dev/null; then
      %PNPM_PROVISION%
    fi
    if command -v pnpm >/dev/null; then pm=pnpm
    elif command -v corepack >/dev/null; then
      # Expose pnpm to the command and its children without global Corepack changes.
      mkdir -p "$R/bin" && printf '%s\n' '#!/bin/sh' 'exec corepack pnpm "$@"' > "$R/bin/pnpm" && chmod +x "$R/bin/pnpm" || return 69
      export PATH="$R/bin:$PATH"
      pm=pnpm
    else echo "compute: deps: $lock requires pnpm or Corepack" >&2; return 69; fi
    install="$pm install --frozen-lockfile"
    [ "$lock" = pnpm-workspace.yaml ] && install="$pm install --lockfile=false"
    echo "compute: deps: $lock, $install in place" >&2
    (cd "$d" && CI=true $install </dev/null) 2>&1 | tee "$R/deps.out" >&2
    [ "$PIPESTATUS" = 0 ] && return 0
    # A lockfile no machine can install (a package gone from its registry, a lockfile out of date) fails the same on every
    # box: say so and stop (65), never 69, which tries the next box. 2026-12-21: a lockfile pinning a deleted preview
    # package sent each job through 2-3 boxes at 30-87 s of install apiece, even "which node" and "cut".
    local lockerr; lockerr=$(grep -m1 -oE 'ERR_PNPM_(FETCH_4[0-9][0-9]|OUTDATED_LOCKFILE|LOCKFILE_[A-Z_]+|NO_MATCHING_VERSION|TARBALL_INTEGRITY|BAD_TARBALL_SIZE)[^[:cntrl:]]{0,160}' "$R/deps.out")
    if [ -n "$lockerr" ]; then
      echo "compute: deps: $lock cannot install on any machine: $lockerr (fix the lockfile; a retry elsewhere would fail the same)" >&2
      return 65
    fi
    echo "compute: deps: $install failed" >&2
    return 69
  fi
  [ -e "$d/node_modules" ] && return 0
  case $lock in package-lock.json) pm=npm; install="npm ci --no-audit --no-fund";; *) pm=bun; install="bun install --frozen-lockfile";; esac
  command -v $pm >/dev/null 2>&1 || { echo "compute: deps: $lock found but $pm is not installed here; skipping" >&2; return 0; }
  us; local t=$US
  local pj=; IFS= read -r -d '' pj < "$d/package.json"
  if [[ $pj == *'"workspaces"'* ]]; then
    (cd "$d" && $install) >&2 || echo "compute: deps: $install failed" >&2
    echo "compute: deps: workspaces, $install in place in $(ms $t) ms" >&2
    return 0
  fi
  local key
  read -r -n 16 key < <({ cat "$d/$lock" "$d/package.json"; for f in bunfig.toml .npmrc; do [ -f "$d/$f" ] && cat "$d/$f"; done; $pm --version; echo "$ARCH"; } | sha256sum)
  local K="$C/deps/$key" how=hit
  [ -d "$C/deps" ] || mkdir -p "$C/deps" || return 0
  exec 8>"$K.lock"
  if [ ! -d "$K/node_modules" ]; then
    [ $FLOCK = 1 ] && flock -x 8
    if [ ! -d "$K/node_modules" ]; then
      how=installed
      local tmp="$K.tmp-$J"
      rm -rf "$tmp"; mkdir -p "$tmp"
      for f in package.json $lock bunfig.toml .npmrc; do [ -f "$d/$f" ] && cp "$d/$f" "$tmp/"; done
      echo "compute: deps: new $lock (cache $key), installing once" >&2
      if (cd "$tmp" && $install) >&2; then
        mkdir -p "$tmp/node_modules" && mv "$tmp" "$K"
      else
        rm -rf "$tmp"; exec 8>&-
        echo "compute: deps: cached install failed; $install in place" >&2
        (cd "$d" && $install) >&2
        return 0
      fi
      find "$C/deps" -mindepth 1 -maxdepth 1 -type d -mtime +14 2>/dev/null | while read -r old; do
        (exec 7>"$old.lock"; { [ $FLOCK = 0 ] || flock -n -x 7; } && rm -rf "$old" "$old.lock")
      done
    fi
  fi
  [ $FLOCK = 1 ] && flock -s 8
  mkdir "$d/node_modules" || return 0
  shopt -s nullglob
  set -- "$K"/node_modules/* "$K"/node_modules/.[!.]*
  shopt -u nullglob
  [ $# -gt 0 ] && ln -s "$@" "$d/node_modules/"
  touch "$K"
  echo "compute: deps: $lock cache $how ($key), $# packages linked, $(ms $t) ms" >&2
}
cargo_target() {
  [ -n "$KEY" ] && no_target_dir || return 0
  local d=$PWD
  until [ -f "$d/Cargo.toml" ]; do { [ "$d" = "$D" ] || [ "$d" = / ]; } && return 0; up "$d"; d=$UP; done
  export CARGO_TARGET_DIR="$C/cargo-target/$KEY"
  # Held shared for as long as the command runs (it inherits the fd), so cargo_prune never removes a dir in use. The lock
  # file is never removed (a lock on an unlinked file guards nothing); the dir is made, or touched, once the lock is held.
  mkdir -p "$C/cargo-target"
  [ $FLOCK = 0 ] || { exec 12>"$CARGO_TARGET_DIR.lock" && flock -s 12; }
  mkdir -p "$CARGO_TARGET_DIR" && touch "$CARGO_TARGET_DIR"
  cargo_prune
  echo "compute: cargo: shared target dir $CARGO_TARGET_DIR" >&2
}`.replace("%PNPM_PROVISION%", PNPM_PROVISION_SH);

// The browser the job's Playwright drives, on Linux, before the command runs. If node_modules holds the playwright package
// (what @playwright/test and Vitest's browser mode launch through), that version's Chromium and headless shell must be in
// the box's shared ms-playwright cache. Playwright's own INSTALLATION_COMPLETE marker says whether they are, for the
// revisions its browsers.json names: a few stats, no process. If they are missing, the package's own CLI installs them
// once per version per box, under a lock. Playwright drops a version once no checkout on the box links it.
// Chromium's system libraries are checked once per browser: when some are missing and sudo needs no password,
// Playwright installs them; otherwise a line says what is missing. A failed install never fails the job: the command
// runs and Playwright's own error names what is missing. playwright-core alone (a library driving an installed Chrome)
// does not count, and PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD skips it all. 2026-12-21: every *.browser.test.tsx run on a
// Linux box failed with "Executable doesn't exist … chrome-headless-shell", so workers ran them on the owner's PC.
// (No dollar-brace in here: String.raw keeps the escape.)
export const BROWSERS_SH = String.raw`browsers() {
  [ -n "$NM" ] && [ -d "$NM" ] || return 0
  case $OSTYPE in linux*) ;; *) return 0;; esac
  if [ -v PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD ]; then case $PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD in ''|0|false) ;; *) return 0;; esac; fi
  local reg=$HOME/.cache/ms-playwright pw core r k v name cr hs miss ver t bin libs ok
  [ -v XDG_CACHE_HOME ] && [ -n "$XDG_CACHE_HOME" ] && reg=$XDG_CACHE_HOME/ms-playwright
  [ -v PLAYWRIGHT_BROWSERS_PATH ] && [ -n "$PLAYWRIGHT_BROWSERS_PATH" ] && reg=$PLAYWRIGHT_BROWSERS_PATH
  shopt -s nullglob
  set -- "$NM"/playwright "$NM"/.pnpm/playwright@*/node_modules/playwright
  shopt -u nullglob
  for pw in "$@"; do
    [ -f "$pw/cli.js" ] || continue
    core=$pw/node_modules/playwright-core
    [ -f "$core/browsers.json" ] || { up "$pw"; core=$UP/playwright-core; }
    [ -f "$core/browsers.json" ] || continue
    r=$reg; [ "$r" = 0 ] && r=$core/.local-browsers
    name=; cr=; hs=; miss=; ver=
    while IFS='"' read -r _ k _ v _; do
      case $k in
        name) name=$v ;;
        revision)
          case $name in
            chromium) cr=$r/chromium-$v; [ -f "$cr/INSTALLATION_COMPLETE" ] || miss+=" chromium-$v" ;;
            chromium-headless-shell) hs=$r/chromium_headless_shell-$v; [ -f "$hs/INSTALLATION_COMPLETE" ] || miss+=" chromium_headless_shell-$v" ;;
          esac
          name= ;;
      esac
    done < "$core/browsers.json"
    # Before Playwright 1.49 the headless shell came inside chromium's own folder.
    [ -n "$hs" ] || hs=$cr
    [ -n "$hs" ] || continue
    ok=$hs/.compute-libs-ok
    [ -z "$miss" ] && [ -f "$ok" ] && continue
    # A published package.json has one key a line.
    while IFS='"' read -r _ k _ v _; do [ "$k" = version ] && { ver=$v; break; }; done < "$pw/package.json"
    [ -n "$ver" ] || ver="(unknown version)"
    us; t=$US
    if [ -n "$miss" ]; then
      echo "compute: browsers: Playwright $ver's$miss not on this box, installing it once" >&2
      if ( mkdir -p "$r" && exec 9>>"$r/.compute-install.lock" && { [ $FLOCK = 0 ] || flock -x 9; } && timeout 900 node "$pw/cli.js" install chromium </dev/null ) > "$R/browsers.out" 2>&1; then
        echo "compute: browsers: Playwright $ver's Chromium ready in $(ms $t) ms" >&2
      else
        echo "compute: browsers: Playwright $ver's Chromium did not install: $(tail -n 3 "$R/browsers.out" | tr '\n' ' ')" >&2
        continue
      fi
    fi
    bin=
    for bin in "$hs"/chrome-headless-shell-linux64/chrome-headless-shell "$hs"/chrome-linux/headless_shell "$hs"/chrome-linux/chrome ""; do [ -x "$bin" ] && break; done
    [ -n "$bin" ] && command -v ldd >/dev/null || continue
    libs=$(ldd "$bin" 2>/dev/null | awk '/not found/ { printf " %s", $1 }')
    if [ -n "$libs" ]; then
      if sudo -n true 2>/dev/null; then
        echo "compute: browsers: Chromium lacks$libs here, installing its system libraries" >&2
        ( exec 9>>"$r/.compute-install.lock" && { [ $FLOCK = 0 ] || flock -x 9; } && timeout 900 node "$pw/cli.js" install-deps chromium </dev/null ) >> "$R/browsers.out" 2>&1
        libs=$(ldd "$bin" 2>/dev/null | awk '/not found/ { printf " %s", $1 }')
      fi
      if [ -n "$libs" ]; then
        echo "compute: browsers: Chromium lacks system libraries here:$libs. They did not install (no passwordless sudo, or apt failed): bake them into this box" >&2
        continue
      fi
    fi
    : > "$ok"
  done
}`;

// A cross-built `cargo build` (cargo-target.mjs builds): list the top-level .exe and .dll of <target dir>/<sub> as
// "index, workspace dir relative to the job, name, bytes, path". The workspace comes from cargo itself, so the caller
// can put the files where its own build would have (<workspace>/target/...). No deps/, .pdb or incremental files.
// (No dollar-brace in here: String.raw keeps the escape.)
const CARGO_ARTIFACTS_SH = String.raw`export CW_ART_DIR="$R"
cw_cargo_artifacts() {
  local i=$1 mode=$2
  shift 2
  "$@" | python -c 'import json, sys
with open(sys.argv[1], "w", encoding="utf-8") as out:
    for line in sys.stdin:
        try:
            row = json.loads(line)
        except ValueError:
            sys.stdout.write(line)
            continue
        if sys.argv[2] == "json":
            sys.stdout.write(line)
        elif row.get("reason") == "compiler-message":
            sys.stderr.write(row.get("message", {}).get("rendered") or "")
        if row.get("reason") == "compiler-artifact":
            for name in row.get("filenames", []):
                if name.lower().endswith((".exe", ".dll")):
                    out.write(name + "\n")
' "$CW_ART_DIR/artifacts-$i" "$mode"
}
export -f cw_cargo_artifacts`;

const BUILD_BACK_SH = String.raw`built() {
  local i=$1 dir=$2 man=$3 td=$4 sub=$5 tracked=$6 ws base f wsrel=.
  (
    cd "$dir" 2>/dev/null || exit 0
    if [ -n "$td" ]; then base=$td
    else
      if [ -n "$man" ]; then ws=$(cargo locate-project --workspace --message-format plain --manifest-path "$man" 2>/dev/null) || exit 0
      else ws=$(cargo locate-project --workspace --message-format plain 2>/dev/null) || exit 0; fi
      ws=$(dirname "$ws")
      base=$(printenv CARGO_TARGET_DIR || echo "$ws/target")
      wsrel=$(realpath --relative-to="$(cd "$D" && pwd -P)" "$ws")
    fi
    if [ "$tracked" = 1 ]; then
      [ -s "$R/artifacts-$i" ] || exit 0
      while IFS= read -r f; do
        [ -f "$f" ] && [ ! -L "$f" ] && [ "$(basename "$(dirname "$f")")" = "$(basename "$sub")" ] || continue
        printf '%s\t%s\t%s\t%s\t%s\n' "$i" "$wsrel" "$(basename "$f")" "$(stat -c %s -- "$f")" "$f"
      done < <(sort -u "$R/artifacts-$i")
    else
      find "$base/$sub" -maxdepth 1 -type f \( -name '*.exe' -o -name '*.dll' \) -printf "$i\t$wsrel\t%f\t%s\t%p\n" 2>/dev/null
    fi
  ) >> "$R/art"
}`;

/**
 * The bash script the remote side runs.
 * git: { key, head, branch, origin, user: { name, email }, deleted } when the workspace is HEAD + changed files
 * (workspace.mjs gitSnapshot); then the tar holds only those files and HEAD comes from the per-repo object store.
 */
/** Changed files brought back without --out, at most this many and this many bytes; past either, none come back. */
export const AUTO_BACK_MAX_FILES = 500;
export const AUTO_BACK_MAX_BYTES = 100e6;

// The command's own scope, named before the watcher starts so both shells can kill what is left in it (reap).
function scopeVars(limits) {
  if (!limits) return "UNIT=; CG=";
  return `UNIT="cw-$J-$$"; CG="${USER_CGROUP}$UID.slice/user@$UID.service/${slicePath(limits.slice)}/$UNIT.scope"`;
}

function remoteDefaultCeilingScope() {
  return `export XDG_RUNTIME_DIR="\${XDG_RUNTIME_DIR:-/run/user/$UID}"
if [ "\${COMPUTE_LINUX_UNCAP:-0}" != "1" ] && command -v systemd-run >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
  _cw_sc="${USER_CGROUP}$UID.slice/user@$UID.service/cgroup.subtree_control"
  # No CPU cap and no thread cap: placement is the only throttle.
  _cw_p=()
  if grep -qw memory "$_cw_sc" 2>/dev/null; then
    _cw_p+=(-p "MemoryHigh=${LINUX_MEM_HIGH_PCT}%" ${JOB_MEMORY_PROPS.map((p) => `-p ${p}`).join(" ")})
  fi
  if grep -qw io "$_cw_sc" 2>/dev/null; then
    _cw_p+=(-p "IOWeight=${LINUX_IO_WEIGHT}")
  fi
  UNIT="cw-$J-$$"
  CG="${USER_CGROUP}$UID.slice/user@$UID.service/app.slice/$UNIT.scope"
  RUN=(systemd-run --user --scope --quiet --collect --unit="$UNIT" --slice=app.slice --working-directory="$PWD" "\${_cw_p[@]}" -- bash -o pipefail -c "$CMD")
fi`;
}

function remotePoolScope(limits) {
  const pool = poolSystemdArgs(limits);
  const args = (words) => words.map(shQuote).join(" ");
  return `export XDG_RUNTIME_DIR="\${XDG_RUNTIME_DIR:-/run/user/$UID}"
if command -v systemd-run >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
  io=()
  if grep -qw io "${USER_CGROUP}$UID.slice/user@$UID.service/cgroup.subtree_control" 2>/dev/null; then
    io=(${shQuote("IOWeight=" + limits.ioWeight)})
  fi
  if ! systemctl ${args(pool.start)} || ! systemctl ${args(pool.set)} "\${io[@]}"; then
    echo "compute: could not configure the shared pool slice" >&2
    printf '\\n%s 69 0 0m0s 0m0s pool\\n' "__CW_\${N}_EXIT"
    exit 69
  fi
  RUN=(systemd-run --user --scope --quiet --unit="$UNIT" ${args([...pool.scope, ...JOB_MEMORY_PROPS.flatMap((p) => ["-p", p])])} -- bash -o pipefail -c "$CMD")
else
  echo "compute: user systemd unavailable; could not use the shared pool slice" >&2
  printf '\\n%s 69 0 0m0s 0m0s pool\\n' "__CW_\${N}_EXIT"
  exit 69
fi`;
}

/**
 * A sampler runs beside every job: a STAT marker with the job's process group's CPU (utime+stime+cutime+cstime, ms),
 * I/O (rchar+wchar, bytes) and resident memory (rss pages x page size, bytes) from /proc, every 5 s for the caller's
 * silence heartbeat (live.mjs: "job CPU 98% RSS 1.20 GB"). `stat: true` (compute run --stall) samples every 0.5 s,
 * so the caller's stall clock (supervise.mjs Liveness) sees a quiet compile or download as alive.
 * The sampler's sleep never holds the job's stdout, so killing the sampler at exit never delays the end of the stream.
 */
/**
 * `builds` (cargo-target.mjs): after a clean exit, each cross-built cargo build's .exe/.dll ride back under .cw-art/<i>/
 * with .cw-art.manifest, within the AUTO_BACK limits; applyOutputs puts them where a local build would have.
 */
/** A git config value, quoted so any name, email or URL reads back as written. */
function gitConfigValue(v) {
  return `"${String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\t/g, "\\t")}"`;
}

// Where a git job runs (needs flock, which every Linux place has): a working copy per repo kept between jobs, a "slot",
// $C/wt/<key>/<n>. A job leases the first slot whose flock it can take (fd 6, held for the job and its cleanup, so the
// kernel frees it however the job ends) and so never shares a tree with a running job; when every slot is taken it
// makes a new one. A clean slot is the tree at some commit H0 with nothing else in it, so a job moves it to its own
// commit with one `git reset --hard` (writes only what differs from H0), and git's index already holds every file's
// stat, so listing what the command changed walks the tree without reading it. After the job, the watcher (its own
// process group, so the ssh-mux's SIGKILL of the session can't skip it) puts the slot back to clean at H: the job's
// refs, objects, config and every untracked or ignored file go, all but Blood's store (`.blood`, a compiler cache like
// the shared cargo target dir: without it every Blood job built from nothing). Its state file says "clean <head>" only once that is
// done; any other state (a job killed before its watcher started) is cleaned by the next job to lease it.
// Without flock (Git Bash in tests) or without git, a job gets a fresh dir under `base`, removed when it ends.
// 2026-12-12: per job the old fresh checkout + two full-tree `git add -A` + rm -rf cost 160 ms on a 230-file repo and
// 920 ms on a 4,197-file one (remote-bench.mjs), and 26 dirs (4.6 GB) of SIGKILLed jobs were never removed.
export function normalizeRemoteShellCmd(cmd) {
  const s = String(cmd ?? "");
  // Ubuntu /bin/sh is dash (no `set -o pipefail` or `[[`). remoteScript already runs in bash -o pipefail,
  // so upgrade any top-level `sh -c ...` line (including after prepended preflight lines) containing bashisms to `bash -c ...`.
  return s.replace(/^([ \t]*)(?:\/bin\/)?sh([ \t]+-c\b[^\n]*)$/gm, (line, indent, rest) =>
    /(?:-o\s+pipefail|\bset\s+-[a-z]*o\s+pipefail|\[\[ )/.test(rest) ? `${indent}bash${rest}` : line,
  );
}

export function remoteScript({ id, nonce, tarBytes, cmd, rel = "", outs = [], env = {}, limits = null, git = null, back = true, stat = false, builds = [], inputs = null, reportCwd = false, trace = false, base = "$HOME/.compute-pool/jobs", cache = "$HOME/.cache/compute-pool", endHost = "", preemptUrl = "", upload = null, boxLease = null, boxLeaseHeld = false, startAck = false, graceS = 0 }) {
  const exports = Object.entries(env)
    .map(([k, v]) => `export ${k}=${shQuote(v)}`)
    .join("\n");
  const tb = Number(tarBytes) || 0;
  const extraBytes = inputs?.tgz?.length ?? 0;
  const overlay = extraBytes || inputs?.links.length;
  const cfg = [
    git?.origin ? `[remote "origin"]\n\turl = ${gitConfigValue(git.origin)}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n` : "",
    git?.user?.name || git?.user?.email ? `[user]\n${git.user.name ? `\tname = ${gitConfigValue(git.user.name)}\n` : ""}${git.user.email ? `\temail = ${gitConfigValue(git.user.email)}\n` : ""}` : "",
  ].join("");
  return `set -u
[ -f /tmp/.cw-idle.pid ] && { kill "$(cat /tmp/.cw-idle.pid 2>/dev/null)" 2>/dev/null; rm -f /tmp/.cw-idle.pid; } || true
J=${shQuote(id)}; N=${shQuote(nonce)}
C="${cache}"
B="${base}"
P=
R="$C/runs/$J"
EPH=${endHost ? 1 : "''"}
UPU=${shQuote(upload?.url ?? "")}; UPT=${shQuote(upload?.token ?? "")}
NM=; PNPM_DEPS=0; STATUS_PATHS=()
H=${shQuote(git?.head ?? "")}; BR=${shQuote(git?.branch ?? "")}; KEY=${shQuote(git?.key ?? "")}
DEL=(${(git?.deleted ?? []).map(shQuote).join(" ")})
if [ -n "\${EPOCHREALTIME:-}" ]; then us() { US=\${EPOCHREALTIME//[.,]/}; }; else us() { US=$(( $(date +%s%N) / 1000 )); }; fi
ms() { us; echo $(( (US - $1) / 1000 )); }
# The folder above $1 (deps and cargo_target walk up with it; dirname would start a process per step).
up() { UP=\${1%/*}; UP=\${UP:-/}; }
ARCH=\${HOSTTYPE:-$(uname -m)}
no_target_dir() { [ -z "\${CARGO_TARGET_DIR:-}" ]; }
TR=${trace ? 1 : 0}; PH=; us; LAST=$US
st() { [ $TR = 1 ] || return 0; us; PH+=" $1=$(( (US - LAST) / 100 ))"; LAST=$US; }
FLOCK=0; command -v flock >/dev/null 2>&1 && FLOCK=1
# GNU tar reads an archive name with a colon before its first slash as host:path (rmt), so an archive in the run dir
# under a HOME like C:/Users/<name> (Git Bash) failed with "Cannot connect to C:" and --out came back empty. Every
# archive this script names is a local file. (The script's own tar only; the job's command is not affected.)
tar() { command tar --force-local "$@"; }
SLOT=0; [ -n "$H" ] && [ $FLOCK = 1 ] && [ ${overlay ? 1 : 0} = 0 ] && SLOT=1
BLF=; BLC=1; BLR=0
${boxLease ? boxLeaseAcquireSnippet({ id, ...boxLease }) : ""}
${boxLeaseHeld ? `# A lease holder (box-lease.mjs BOX_LEASE_SCRIPT) already admitted this job; the supervisor below takes its file over.
BLF="\${LEASE_DIR:-/dev/shm/compute-box-leases-$UID}/$J.lease"` : ""}
watcher=; D=; pw=
# What a place that exists only for this job (a GCP VM) runs once the caller's connection is gone, whoever closed it:
# a caller killed with no handler running leaves nobody to delete the VM, so the VM ends itself. Runs once.
EH=0
endhost() { [ $EH = 0 ] || return 0; EH=1; ${endHost ? `{ ${endHost}; } >/dev/null 2>&1 </dev/null` : ":"}; }
# A place that goes with its job (UPU set: a GCP or Boat VM) sends a run dir nobody collected to the Fleet Hub (a
# per-job token that can only write this job's copy) before it goes: log, exit, pack lines, kept note and packed
# outputs, so \`compute collect <id>\` gets them from anywhere. Over the hub's limit the outputs stay out and then the
# logs are cut to their ends, each said in err.log first. $R/uploaded marks it sent; $R/upload.err says why not.
upload() {
  [ -n "$UPU" ] && [ -d "$R" ] || return 0
  local f="/tmp/cw-$J.bundle.tgz" t="/tmp/cw-$J.up" n
  bundle() { local d=$1 names=(); shift; for n in "$@"; do [ -e "$d/$n" ] && names+=("$n"); done; tar -czf "$f" -C "$d" -- "\${names[@]}" 2>>"$R/upload.err"; }
  over() { [ "$(stat -c %s "$f" 2>/dev/null || echo 0)" -gt ${RUN_BUNDLE_MAX_BYTES} ]; }
  bundle "$R" out.log err.log exit pack.log kept out.tgz || return 0
  if over; then
    echo "compute: the packed outputs ($(stat -c %s "$R/out.tgz" 2>/dev/null || echo 0) bytes gz) are over the Fleet Hub's ${RUN_BUNDLE_MAX_BYTES} byte limit, so the hub has this job's log and exit only; name smaller outputs with --out" >> "$R/err.log"
    bundle "$R" out.log err.log exit pack.log kept || return 0
  fi
  if over; then
    rm -rf "$t"; mkdir -p "$t" || return 0
    for n in out.log err.log; do [ -e "$R/$n" ] && tail -c ${Math.floor(RUN_BUNDLE_MAX_BYTES / 4)} "$R/$n" > "$t/$n"; done
    echo "compute: the log is over the Fleet Hub's limit; the hub has its last ${Math.floor(RUN_BUNDLE_MAX_BYTES / 4)} bytes of out.log and err.log" >> "$t/err.log"
    for n in exit pack.log kept; do [ -e "$R/$n" ] && cp "$R/$n" "$t/$n"; done
    bundle "$t" out.log err.log exit pack.log kept || return 0
  fi
  if command -v curl >/dev/null 2>&1; then
    curl -sS --fail-with-body -X PUT -H "Authorization: Bearer $UPT" -H 'Content-Type: application/gzip' --data-binary @"$f" "$UPU" >/dev/null 2>>"$R/upload.err"
  else
    python3 -c 'import sys, urllib.request as u
u.urlopen(u.Request(sys.argv[2], data=open(sys.argv[1], "rb").read(), method="PUT", headers={"Authorization": "Bearer " + sys.argv[3], "Content-Type": "application/gzip"}))' "$f" "$UPU" "$UPT" 2>>"$R/upload.err"
  fi && : > "$R/uploaded"
  rm -rf "$f" "$t"
}
${scopeVars(limits)}
# Kills what is left of the command: its process group, and in a scope anything that left the group (setsid, a
# daemon). Only a scope that still holds a process costs a systemctl, which returns once its cgroup is empty, so no
# process of the job writes after this. 2026-12-12: a setsid writer outlived its job and wrote into the slot after
# it was cleaned; the next job leased that "clean" slot and saw the file.
reap() {
  # No group when setsid is missing (Git Bash): the command's own process then.
  [ -n "$1" ] && { kill -KILL -- -"$1" 2>/dev/null || kill -KILL "$1" 2>/dev/null; }
  [ -n "$CG" ] || return 0
  local p=; read -r p 2>/dev/null < "$CG/cgroup.procs"; [ -n "$p" ] || return 0
  echo 1 > "$CG/cgroup.kill" 2>/dev/null
  systemctl --user stop "$UNIT.scope" >/dev/null 2>&1
}
# Puts the job's place back: a slot to clean at H, a fresh dir removed. Runs once, after the job (watcher or EXIT trap).
cleanup() {
  cd /
  if [ -z "$D" ]; then :
  elif [ $SLOT = 1 ]; then
    printf 'cleaning %s\\n' "$J" > "$D.state"
    if clean_slot "$H"; then printf 'clean %s\\n' "$H" > "$D.state"; else wipe "$D"; rm -f "$D.state"; fi
  elif [ -n "$D" ]; then wipe "\${P:-$D}"; rm -f "\${P:-$D}.lock"
  fi
  [ -n "$BLF" ] && rm -f "$BLF"
  rm -rf "/tmp/cw-$J".* "/tmp/.cw-pybin-$J"
}
# What jobs killed before their cleanup left: a fresh dir whose lock nobody holds (or, from before the locks, a day
# old), slots unused for 14 days, and temp files a week old (never a lock or pid file: a running job's watcher reads
# those). Only dirs an hour old are looked at, so a job still setting up is never one. 2026-12-12: 26 dirs, 4.6 GB.
prune() {
  local d k
  find /tmp -maxdepth 1 -name "cw-cj-*" ! -name "*.main" ! -name "*.pid" -mtime +7 -exec rm -rf {} + 2>/dev/null
  while IFS= read -r -d "" d; do
    if [ -e "$d.lock" ]; then (exec 7>"$d.lock"; flock -n 7) || continue
    else [ -n "$(find "$d" -maxdepth 0 -mmin +1440)" ] || continue
    fi
    wipe "$d"; rm -f "$d.lock"
  done < <(find "$B" -mindepth 1 -maxdepth 1 -type d -name "cj-*" -mmin +60 -print0 2>/dev/null)
  while IFS= read -r -d "" d; do
    d=\${d%.state}
    (exec 7>"$d.lock"; flock -n 7 && wipe "$d" && rm -f "$d.state" "$d.gitconfig")
  done < <(find "$C/wt" -mindepth 2 -maxdepth 2 -name "*.state" -mtime +14 -print0 2>/dev/null)
  # Run dirs nobody collected and paths kept from auto-back, after 14 days (a run still going holds its run.lock).
  while IFS= read -r -d "" d; do
    (exec 7>>"$d/run.lock"; flock -n 7 && wipe "$d")
  done < <(find "$C/runs" "$C/kept" -mindepth 1 -maxdepth 1 -type d -mtime +14 -print0 2>/dev/null)
  # Package installs and Blood stores kept before pack stopped keeping them: each is made again, so none waits out its 14 days.
  while IFS= read -r -d "" d; do
    k=\${d#"$C/kept/"}; k="$C/kept/\${k%%/*}"
    (exec 7>>"$k/run.lock"; flock -n 7 && wipe "$d")
  done < <(find "$C/kept" -mindepth 2 -maxdepth 6 -type d \\( -name node_modules -o -name .blood \\) -prune -print0 2>/dev/null)
  cargo_prune
}
# Shared cargo target dirs (cargo_target) are a cache: a dir unused for ${CARGO_TARGET_IDLE_DAYS} days goes, and while the disk
# has less than ${CARGO_KEEP_FREE_GB} GB (or a quarter of it) free, the least recently used go first. A job holds its dir's lock
# shared while its command runs, so a dir in use is never one. 2026-12-20: 138 GB of them on a fleet build box (63 GB
# untouched for three days) put it at its disk floor, and its builds went back to the owner's PC.
cargo_prune() {
  local d f keep
  [ -d "$C/cargo-target" ] || return 0
  while IFS= read -r -d "" d; do
    (exec 7>"$d.lock"; { [ $FLOCK = 0 ] || flock -n -x 7; } && wipe "$d")
  done < <(find "$C/cargo-target" -mindepth 1 -maxdepth 1 -type d -mtime +${CARGO_TARGET_IDLE_DAYS - 1} -print0 2>/dev/null)
  # Without flock a dir in use can't be told apart, so only the idle rule above applies there.
  [ $FLOCK = 1 ] || return 0
  read -r f keep < <(df -Pk "$C" 2>/dev/null | awk -v cap=${CARGO_KEEP_FREE_GB} 'NR==2 { q = int($2 / 4194304); print int($4 / 1048576), (q < cap ? q : cap) }')
  [ -n "$f" ] && [ "$f" -lt "$keep" ] || return 0
  while IFS= read -r d; do
    (exec 7>"$d.lock"; flock -n -x 7 && wipe "$d" && echo "compute: cargo: removed unused target dir $d ($f GB free, keeping $keep)" >&2)
    read -r f < <(df -Pk "$C" 2>/dev/null | awk 'NR==2 { print int($4 / 1048576) }')
    [ -n "$f" ] && [ "$f" -lt "$keep" ] || break
  done < <(find "$C/cargo-target" -mindepth 1 -maxdepth 1 -type d -printf '%T@ %p\\n' 2>/dev/null | sort -n | cut -d' ' -f2-)
}
wipe() { rm -rf "$1" 2>/dev/null || { chmod -R u+w "$1" 2>/dev/null; rm -rf "$1"; }; }
# The slot's .git back to just HEAD at $1, its config and the shared objects; the tree and index back to $1, nothing else.
clean_slot() {
  cd "$D" 2>/dev/null && [ -f .git/objects/info/alternates ] && [ -f "$D.gitconfig" ] || return 1
  local g del=()
  for g in .git/* .git/.[!.]* .git/objects/*; do
    case $g in .git/index|.git/objects|.git/objects/info|'.git/.[!.]*'|'.git/objects/*') ;; *) del+=("$g");; esac
  done
  [ \${#del[@]} = 0 ] || rm -rf -- "\${del[@]}" || return 1
  mkdir -p .git/refs/heads .git/refs/tags && cp "$D.gitconfig" .git/config || return 1
  printf '%s\\n' "$1" > .git/HEAD && printf '%s\\n' "$1" > .git/shallow || return 1
  git reset -q --hard 2>/dev/null && git clean -ffdxq -e .blood 2>/dev/null
}
# A slot nobody holds: dirty ones are cleaned (or remade) first. Sets D and H0 (the commit a clean slot is at).
lease() {
  local i=0 s h
  W="$C/wt/$KEY"
  [ -d "$W" ] || mkdir -p "$W" || exit 70
  while :; do
    D="$W/$i"
    exec 6>"$D.lock"
    flock -n 6 && break
    i=$((i + 1))
  done
  s=; h=; read -r s h 2>/dev/null < "$D.state"
  printf 'busy %s\\n' "$J" > "$D.state"
  H0=
  if [ "$s" = clean ] && [ -d "$D/.git" ]; then H0=$h; return 0; fi
  if [ -d "$D/.git" ] && clean_slot "$H"; then H0=$H; return 0; fi
  cd /; wipe "$D"
  mkdir -p "$D" && cd "$D" && git init -q --template= . && printf "%s\\n" "$H" > .git/HEAD || exit 70
  (cd "$S/objects" && { pwd -W 2>/dev/null || pwd; }) > .git/objects/info/alternates && cp .git/config "$D.gitconfig" || exit 70
}
# This shell's own temp files go as it exits; the tree goes in cleanup (the watcher's, once it runs).
finish() { stop_pw; [ -n "$watcher" ] || endhost; rm -rf "/tmp/.cw-pybin-$J" "/tmp/cw-$J.sh" "/tmp/cw-$J.ws.tgz" "/tmp/cw-$J.extra.tgz" "/tmp/cw-$J.list"; [ -n "$watcher" ] && [ $FLOCK = 1 ] || { cleanup; rm -rf "$R"; }; }
# The caller's stop (K): the stop file first, then the pid, so a supervisor that writes the pid after it still stops.
stop_job() { : > "$R/stop" 2>/dev/null; local p=; read -r p 2>/dev/null < "$R/pid" && { kill -TERM -- -"$p" 2>/dev/null || kill -TERM "$p" 2>/dev/null; }; }
trap finish EXIT
# Once the client is gone, writes hit a closed pipe; exit through the EXIT trap so the job's place is still cleaned.
trap 'exit 129' HUP PIPE TERM INT
exec 3<&0
# The place's own word that it is being reclaimed (GCP Spot: instance/preempted turns TRUE ~30 s before the VM goes):
# a long-poll on the metadata server, so the caller hears it as a marker the moment it happens and reruns the job.
PURL=${shQuote(preemptUrl)}
# The watch runs in a process group of its own (set -m), so one kill takes its curl too: a shell blocked reading a
# command substitution may not act on its own kill until curl returns, and the long-poll only returns on a change.
stop_pw() { [ -n "$pw" ] || return 0; kill -TERM -- -"$pw" 2>/dev/null || kill -TERM "$pw" 2>/dev/null; pw=; }
if [ -n "$PURL" ] && command -v curl >/dev/null 2>&1; then
  set -m
  # Default signal handling: with the script's TERM trap inherited, bash would put off a kill until the long-poll returns.
  ( trap - HUP PIPE TERM INT; exec 3<&- </dev/null
    while v=$(curl -sf -H 'Metadata-Flavor: Google' "$PURL?wait_for_change=true" 2>/dev/null); do
      [ "$v" = TRUE ] && { printf '%s\\n' "__CW_\${N}_PREEMPTED"; break; }
    done ) &
  pw=$!
  set +m
fi
NEED=0
st boot
if [ -n "$H" ]; then
  # One object store per repo, shared by every job on it through alternates. Built aside and renamed into place, so two
  # first jobs racing (no flock: Git Bash) never init into the same dir; the loser drops its copy and uses the winner's.
  S="$C/git/$KEY.git"
  [ -f "$S/HEAD" ] || { mkdir -p "$C/git" && { [ $FLOCK = 1 ] && flock 9; [ -f "$S/HEAD" ] || { T="$S.init.$$"; rm -rf "$T"; git init -q --bare --template= "$T" && git --git-dir="$T" config gc.auto 0 && { mv -T "$T" "$S" 2>/dev/null || rm -rf "$T"; } && [ -f "$S/HEAD" ]; }; } 9>"$C/git/$KEY.lock"; } || exit 70
  if ${[...new Set(["$H", ...(git?.named ?? []).map((n) => n.sha)])].map((c) => `git --git-dir="$S" cat-file -e "${c}^{commit}" 2>/dev/null`).join(" && ")}; then printf '%s\\n' "__CW_\${N}_HAVE"
  else NEED=1; printf '%s %s\\n' "__CW_\${N}_NEED" "$(git --git-dir="$S" for-each-ref --sort=-committerdate --count=8 --format='%(objectname)' refs/cw/ | tr '\\n' ' ')"; fi
fi
st store
if [ ${tb} -gt 0 ]; then head -c ${tb} <&3 > "/tmp/cw-$J.ws.tgz" || { echo "compute: workspace receive failed" >&2; exit 70; }; fi
${extraBytes ? `head -c ${extraBytes} <&3 > "/tmp/cw-$J.extra.tgz" || exit 70` : ""}
st recv
if [ $NEED = 1 ]; then
  us; t=$US
  read -r PLEN <&3 && [ "\${PLEN:-0}" -gt 0 ] || { echo "compute: the caller sent no git objects" >&2; exit 70; }
  head -c "$PLEN" <&3 | git --git-dir="$S" index-pack --stdin >/dev/null || { echo "compute: git objects unpack failed" >&2; exit 70; }
  for c in "$H" ${(git?.named ?? []).map((n) => n.sha).join(" ")}; do git --git-dir="$S" update-ref "refs/cw/$c" "$c"; done
  echo "compute: git: stored $PLEN bytes of new objects in $(ms $t) ms" >&2
fi
st pack
if [ $SLOT = 1 ]; then
  us; t=$US
  lease
  cd "$D" || exit 70
  if [ "$H0" != "$H" ]; then
    # HEAD detached at H first: the reset then writes only the files that differ from the index (H0, or none yet).
    printf '%s\\n' "$H" > .git/shallow && printf '%s\\n' "$H" > .git/HEAD &&
    git reset -q --hard || { echo "compute: git checkout of $H failed" >&2; exit 70; }
  fi
  if [ -n "$BR" ]; then git update-ref "refs/heads/$BR" "$H" && printf 'ref: refs/heads/%s\\n' "$BR" > .git/HEAD || exit 70; fi
  ${cfg ? `printf '%s' ${shQuote(cfg)} >> .git/config` : ":"}
  us; echo "compute: git: checked out \${H:0:9}\${BR:+ on $BR} in $(( (US - t) / 1000 )) ms (slot \${D##*/}\${H0:+, kept from \${H0:0:9}})" >&2
else
  ${overlay ? `P="$B/$J"; D="$P"/${shQuote(inputs.rootName)}` : `D="$B/$J"`}
  mkdir -p "$D" && cd "$D" || exit 70
  if [ $FLOCK = 1 ]; then exec 6>"\${P:-$D}.lock"; flock -n 6; fi
  if [ -n "$H" ]; then
    us; t=$US
    git -c init.defaultBranch=main init -q . || exit 70
    (cd "$S/objects" && { pwd -W 2>/dev/null || pwd; }) > .git/objects/info/alternates
    echo "$H" > .git/shallow
    if [ -n "$BR" ]; then git symbolic-ref HEAD "refs/heads/$BR" && git update-ref "refs/heads/$BR" "$H"; else git update-ref --no-deref HEAD "$H"; fi
    git reset -q --hard || { echo "compute: git checkout of $H failed" >&2; exit 70; }
    ${cfg ? `printf '%s' ${shQuote(cfg)} >> .git/config` : ":"}
    echo "compute: git: checked out \${H:0:9}\${BR:+ on $BR} in $(ms $t) ms" >&2
  fi
fi
${git?.head ? `# The other commits the command names, each without its history, as HEAD is; no name of an earlier job's stays.
rm -rf .git/refs/remotes
printf '%s\\n' ${["\"$H\"", ...(git.named ?? []).map((n) => n.sha)].join(" ")} | sort -u > .git/shallow
${(git.named ?? []).filter((n) => n.ref).map((n) => `git update-ref ${shQuote(n.ref)} ${n.sha}`).join("\n")}` : ""}
st checkout
# The job's run dir: its log, its exit and its packed outputs live here, written by the supervisor below whatever
# happens to the connection, until the caller has them (D on stdin, or a later collect: collectScript).
mkdir -p "$R" || exit 70
if [ $FLOCK = 1 ]; then exec 5>"/tmp/cw-$J.main"; flock 5; fi
TL=()
if [ ${tb} -gt 0 ]; then
  # In a kept slot the caller's files are written with the time now (--touch), not the caller's: a build in the shared
  # CARGO_TARGET_DIR newer than an old-dated edit would otherwise count as up to date and be reused.
  TOUCH=; [ $SLOT = 1 ] && TOUCH=--touch
  tar --warning=no-timestamp $TOUCH -xvzf "/tmp/cw-$J.ws.tgz" > "/tmp/cw-$J.list" || { echo "compute: workspace unpack failed" >&2; exit 70; }
  mapfile -t TL < "/tmp/cw-$J.list"
fi
[ \${#DEL[@]} = 0 ] || rm -f -- "\${DEL[@]}"
${extraBytes ? `tar --warning=no-timestamp -xzf "/tmp/cw-$J.extra.tgz" -C "$P" && rm -f "/tmp/cw-$J.extra.tgz" || exit 70` : ""}
${inputs?.links.map((f) => `target="$P"/${shQuote(f.path)}; [ "$(realpath -m -- "$target")" = "$target" ] && mkdir -p -- "$(dirname -- "$target")" && cp -- "$HOME/.cache/compute-pool/inputs-v1/${f.sha256}" "$target" && chmod u+w "$target" || exit 70`).join("\n") ?? ""}
st untar
CW_START_ACK=${startAck ? 1 : 0}
printf '%s\\n' "__CW_\${N}_SYNCED"
# Wait for the caller to see SYNCED before the command can start. Without this, a drop
# that loses the marker can look like a safe pre-sync retry while the first copy runs.
if [ "$CW_START_ACK" = 1 ]; then
  IFS= read -r -n1 cw_start <&3 && [ "$cw_start" = S ] || exit 69
fi
# The watcher, in its own process group, reads the caller's word on stdin: K stops the command (its log and outputs
# still come back), D says everything arrived. stdin's end with no D is a lost connection or a caller killed with no
# handler: the command runs on, and its log, exit and outputs wait in $R for a collect. Once this shell is gone too
# (fd 5's lock frees even on SIGKILL) and the supervisor has packed, it stops what is left and cleans up.
set -m
( exec 5>&- >/dev/null 2>&1 </dev/null
  # Its own open of the lock file (an inherited fd would share this shell's lock), taken while the shell still holds it.
  [ $FLOCK = 0 ] || exec 4>>"/tmp/cw-$J.main"
  got=
  while IFS= read -r -n1 c <&3; do
    case $c in K) stop_job;; D) got=1; break;; esac
  done
  # Without flock (Git Bash) there is no detached run: the caller is gone, so is the command.
  [ $FLOCK = 1 ] || [ -n "$got" ] || stop_job
${graceS ? `  # A caller that is not back by now is dead, and its job ends too.
  [ -n "$got" ] || { sleep ${graceS}; flock -n "$R/collect.lock" true && stop_job; }
` : ""}  if [ $FLOCK = 1 ]; then
    flock 4
    # Not collected: wait for the supervisor to finish the command and pack it (its lock frees when it exits).
    [ -n "$got" ] || [ ! -e "$R/run.lock" ] || flock "$R/run.lock" true
    p=; read -r p 2>/dev/null < "$R/pid"; reap "$p"
    # The job's lock (fd 6) is held until its last write: prune.lock is taken before cleanup lets the place go (a
    # fresh dir's lock file removed, a slot's state written), and every write after fd 6 closes is the prune's, under
    # prune.lock until this exits. Waiting on the job's lock, then on prune.lock, so waits out everything here.
    # 2026-12-12: the mkdir and prune.lock came after a fresh dir's lock file was gone; 1 pool test run in 4 hit it.
    P=0; { [ -d "$C" ] || mkdir -p "$C"; } && exec 7>"$C/prune.lock" && flock -n 7 && P=1
    cleanup
    # Collected, or nothing ran: the run dir goes. Otherwise it stays for a collect (prune removes it after 14 days);
    # on a place that goes with its job, a run with no exit record still has a log for the hub.
    { [ -n "$got" ] || { [ ! -e "$R/exit" ] && [ -z "$UPU" ]; }; } && rm -rf "$R"
    # One prune at a time; the slot is let go first (the next job may have it while this prunes).
    [ $P = 0 ] || { exec 6>&-; prune; }
    # A place that goes with its job stays up while a collect is attached (the caller, or its machine's
    # compute-daemon once the caller died, reconnects as soon as the connection drops; a collect holds collect.lock
    # shared until it has the D). With none attached when the job is over, nobody has its output: it goes to the
    # Fleet Hub, and a place that exists only for this job ends now, so nothing bills for a caller that is gone.
    if [ -z "$got" ] && { [ -n "$EPH" ] || [ -n "$UPU" ]; } && [ -d "$R" ]; then
      flock "$R/collect.lock" true
      upload
    fi
  fi
  endhost ) &
watcher=$!
set +m
T0=
# The tree as synced, in a private index, so what the command changes can be listed after it exits. A slot was its
# index exactly, so only the paths the caller sent or deleted need a look; a fresh dir, a name tar had to escape, or a
# path git won't take (ignored here) gets the whole tree read instead, which is the same answer.
IX="/tmp/cw-$J.idx"
if [ -n "$H" ] && [ ${back ? 1 : 0} = 1 ] && cp .git/index "$IX" 2>/dev/null; then
  ok=0
  if [ $SLOT = 1 ]; then
    ok=1; ps=()
    for f in "\${TL[@]}"; do case $f in */) ;; *\\\\*) ok=0; break;; *) ps+=("$f");; esac; done
    [ $ok = 0 ] || [ $(( \${#ps[@]} + \${#DEL[@]} )) = 0 ] || GIT_LITERAL_PATHSPECS=1 GIT_INDEX_FILE="$IX" git add -A -- "\${ps[@]}" "\${DEL[@]}" >/dev/null 2>&1 || ok=0
  fi
  { [ $ok = 1 ] || GIT_INDEX_FILE="$IX" git add -A . 2>/dev/null; } && T0=1
  ${inputs?.localPaths?.length ? `GIT_LITERAL_PATHSPECS=1 GIT_INDEX_FILE="$IX" git add -f -- ${inputs.localPaths.map(shQuote).join(" ")} >/dev/null 2>&1 || T0=` : ""}
fi
st index0
cd ${shQuote(rel || ".")} 2>/dev/null || { mkdir -p ${shQuote(rel || ".")} && cd ${shQuote(rel || ".")}; } || { echo "compute: failed to enter working directory ${rel || "."} from $PWD" >&2; printf '\\n%s 70 0 0m0s 0m0s pool\\n' "__CW_\${N}_EXIT"; exit 70; }
${reportCwd ? `printf "%s %s\\n" ${shQuote(`__CW_${nonce}_CWD`)} "$(pwd -W 2>/dev/null || pwd -P)" >&2` : ""}
${DEPS_SH}
us; dep_start=$US
deps || { e=$?; [ $e = 65 ] && { printf '\\n%s 65 0 0m0s 0m0s 0 0\\n' "__CW_\${N}_EXIT"; exit 65; }; printf '\\n%s 69 0 0m0s 0m0s pool\\n' "__CW_\${N}_EXIT"; exit 69; }
[ -z "$NM" ] || export PATH="$NM/.bin:$PATH"
${BROWSERS_SH}
browsers
${inputs?.bin.length ? `export PATH="$P/.compute-bin:$PATH"` : ""}
cargo_target
us; dep_ms=$(( (US - dep_start) / 1000 ))
st deps
CW_SCRATCH=(.runs .scratch .tla ${rel ? [".runs", ".scratch", ".tla"].map((d) => shQuote(rel + "/" + d)).join(" ") : ""})
[ -z "$T0" ] || touch "$R/started"
${exports}
${PYTHON_SHIM_SH}
${builds.some((b) => b.tracked) ? CARGO_ARTIFACTS_SH : ""}
export COMPUTE_JOB_ID="$J" PYTHONUNBUFFERED=1
CMD=${shQuote(cmd)}
rust_ready() {
  command -v rustup >/dev/null 2>&1 || return 0
  case "$CMD" in *cw_ensure_rust*) return 0 ;; *cargo*|*rustc*|*rustup*|*clippy*) ;; *) [ -n "\${CARGO_TARGET_DIR:-}" ] || return 0 ;; esac
  if ! rustc --version >/dev/null 2>&1 </dev/null; then
    local tc
    tc=$(rustup toolchain list 2>/dev/null | awk 'NF && $1 != "no" { print $1; exit }')
    if [ -n "$tc" ]; then
      rustup default "$tc" >/dev/null 2>&1 || true
      export RUSTUP_TOOLCHAIN="$tc"
    else
      rustup toolchain install stable --profile minimal --component clippy,rustfmt >/dev/null 2>&1 && { rustup default stable >/dev/null 2>&1 || true; export RUSTUP_TOOLCHAIN=stable; } || true
    fi
  fi
  if ! cargo clippy --version >/dev/null 2>&1 </dev/null; then
    rustup component add clippy rustfmt >/dev/null 2>&1 || sudo -n env RUSTUP_HOME="\${RUSTUP_HOME:-/opt/rust/rustup}" CARGO_HOME="\${CARGO_HOME:-/opt/rust/cargo}" rustup component add clippy rustfmt >/dev/null 2>&1 || true
  fi
}
rust_ready
# pipefail: a pipeline fails when any part of it does (\`false | tail -1\` is 1, not 0). 2026-12-14: 69 bash -c jobs in
# the ledgers passed only because \`| tail\` hid a failure.
RUN=(bash -o pipefail -c "$CMD")
${limits ? remotePoolScope(limits) : remoteDefaultCeilingScope()}
st scope
# What comes back, packed by the supervisor into $R/out.tgz once the command is over (OUTN its bytes): --out files,
# cross-built products, and every file a git job changed. Nothing is skipped without a line saying so: changed files
# over the auto-back limits and git-ignored paths the job wrote are moved to $C/kept/$J on a place that stays (its
# path goes to the caller in a KEPT marker), and named with --out on a place that goes with its job.
pack() {
OUTN=0
TAR="$R/out.tar"
KD="$C/kept/$J"
OUTS=(${outs.map(shQuote).join(" ")})
declare -A seen=()
if [ \${#OUTS[@]} -gt 0 ]; then
  shopt -s globstar dotglob
  files=()
  add() { [ -n "\${seen[$1]+x}" ] || { seen[$1]=1; files+=("$1"); }; }
  for g in "\${OUTS[@]}"; do
    m=0
    while IFS= read -r f; do
      m=1
      # A folder brings its files; each file goes in once however many globs match it.
      if [ -d "$f" ]; then while IFS= read -r -d '' x; do add "$x"; done < <(find "$f" -type f -print0); else add "$f"; fi
    done < <(compgen -G "$g")
    [ $m = 1 ] || echo "compute: --out '$g' matched nothing" >&2
  done
  if [ \${#files[@]} -gt 0 ] && ! tar --no-recursion -cf "$TAR" -- "\${files[@]}"; then
    echo "compute: --out: packing \${#files[@]} file(s) failed (tar above); they are not brought back" >&2
  fi
fi
st outs
if [ ${builds.length} -gt 0 ] && [ "$rc" = 0 ]; then
  ${BUILD_BACK_SH}
  : > "$R/art"
  ${builds.map((b, i) => `built ${i} ${shQuote(b.dir ?? ".")} ${shQuote(b.manifest ?? "")} ${shQuote(b.typedTargetDir ?? "")} ${shQuote(b.sub)} ${b.tracked ? 1 : 0}`).join("\n  ")}
  an=0; ab=0
  while IFS=$'\\t' read -r i w f s p; do an=$((an + 1)); ab=$((ab + s)); done < "$R/art"
  if [ $an = 0 ]; then
    echo "compute: cargo: build exited successfully without any Windows .exe or .dll artifacts" >&2
    rc=1
  elif [ $an -gt ${AUTO_BACK_MAX_FILES} ] || [ $ab -gt ${AUTO_BACK_MAX_BYTES} ]; then
    echo "compute: cargo: $an build product(s) ($(( ab / 1000000 )) MB) not brought back (over ${AUTO_BACK_MAX_FILES} files or ${AUTO_BACK_MAX_BYTES / 1e6} MB); name what you need with --out" >&2
    rc=1
  elif [ $an -gt 0 ]; then
    : > "$R/art.m"
    while IFS=$'\\t' read -r i w f s p; do
      tar -C "$(dirname "$p")" --transform="flags=r;s,^,.cw-art/$i/," -rf "$TAR" -- "$f" && printf '%s\\t%s\\t%s\\n' "$i" "$w" "$f" >> "$R/art.m"
    done < "$R/art"
    tar -C "$R" --transform="flags=r;s,^art.m\\$,.cw-art.manifest," -rf "$TAR" "art.m"
    echo "compute: cargo: bringing back $an build product(s), $(( ab / 1000000 )) MB" >&2
  fi
fi
st builds
if [ -n "$T0" ]; then
  # Every regular file the command added or changed that git doesn't ignore, with its blob before the run ("-" if new):
  # one status against the private index (stat only, except for files whose stat changed), no index or tree written.
  cd "$D" && {
    chg=(); old=()
    while IFS= read -r -d '' e; do
      case $e in
        "1 "?M" "*)
          read -r -a fl <<< "$e"; f=$e
          for _ in 1 2 3 4 5 6 7 8; do f=\${f#* }; done
          case \${fl[5]} in 100644|100755) chg+=("$f"); old+=("\${fl[7]}");; esac;;
        "? "*) f=\${e#? }; [ -f "$f" ] && [ ! -L "$f" ] && { chg+=("$f"); old+=(-); };;
      esac
    done < <(GIT_INDEX_FILE="$IX" git status --porcelain=v2 -z -uall --no-renames --ignore-submodules=all "\${STATUS_PATHS[@]}" 2>/dev/null)
    # Ignored scratch outputs usable by the next local statement. Inputs are already in the private index,
    # so an unchanged input is never counted and an edited input gets the ordinary conflict check on return.
    while IFS= read -r -d '' f; do
      [ -f "$f" ] && [ ! -L "$f" ] && [ "$f" -nt "$R/started" ] || continue
      k=\${f#${shQuote(rel ? `${rel.replace(/\/+$/, "")}/` : "")}}
      [ -z "\${seen[$k]+x}" ] || continue
      case "/$f/" in
        */.env/*|*/.env.*/*|*/.ssh/*|*/node_modules/*|*/.git/*|*.sqlite/*|*.key/*|*.pem/*|*.pfx/*|*.p12/*|*/credentials.json/*) continue ;;
      esac
      chg+=("$f"); old+=(-)
    done < <(GIT_INDEX_FILE="$IX" git ls-files -z --others --ignored --exclude-standard -- "\${CW_SCRATCH[@]}" 2>/dev/null)
    bytes=0
    if [ \${#chg[@]} -gt 0 ]; then while read -r s; do bytes=$((bytes + s)); done < <(stat -c %s -- "\${chg[@]}"); fi
    if [ \${#chg[@]} -gt ${AUTO_BACK_MAX_FILES} ] || [ $bytes -gt ${AUTO_BACK_MAX_BYTES} ]; then
      keep "\${chg[@]}"
      echo "compute: \${#chg[@]} changed files ($(( bytes / 1000000 )) MB) not brought back (over ${AUTO_BACK_MAX_FILES} files or ${AUTO_BACK_MAX_BYTES / 1e6} MB); $KW" >&2
    elif [ \${#chg[@]} -gt 0 ]; then
      for i in "\${!chg[@]}"; do printf '%s\\t%s\\n' "\${chg[$i]}" "\${old[$i]}"; done > "$R/manifest"
      tar --no-recursion --transform='flags=r;s,^,.cw-auto/,' -rf "$TAR" -- "\${chg[@]}" &&
        tar -C "$R" --transform="flags=r;s,^manifest\\$,.cw-auto.manifest," -rf "$TAR" "manifest" ||
        echo "compute: packing \${#chg[@]} changed file(s) failed (tar above); they are not brought back" >&2
    fi
    # What the job wrote that git ignores (a clean slot or a fresh dir holds none before it): auto-back never takes
    # these, so say so. node_modules made by deps is the place's own; one named with --out came back already.
    # A package install the job made itself (its own bun or pnpm install) is its lockfile's to make again: never kept,
    # and said in a line of its own. 2026-12-21: 582 of them were 9.8 GB of a door runner's kept store (pnpm hard
    # links: 4.5 GB a job, counted once each).
    ign=(); pkg=0
    while IFS= read -r -d '' e; do
      case $e in "! "*)
        f=\${e#! }; f=\${f%/}; k=\${f#${shQuote(rel ? `${rel.replace(/\/+$/, "")}/` : "")}}
        case "/$f/" in */.runs/*|*/.scratch/*|*/.tla/*) continue;; esac
        [ "$D/$f" = "$NM" ] && continue
        if [ "$PNPM_DEPS" = 1 ]; then case /$f/ in */node_modules/*) continue;; esac; fi
        case "/$f/" in */.blood/*) continue;; esac
        case "/$f/" in */node_modules/*) pkg=$((pkg + 1)); continue;; esac
        { [ -n "$k" ] && [ -n "\${seen[$k]+x}" ]; } || ign+=("$f");;
      esac
    done < <(GIT_INDEX_FILE="$IX" git status --porcelain=v2 -z --ignored=traditional -unormal --ignore-submodules=all 2>/dev/null)
    [ $pkg = 0 ] || echo "compute: $pkg package install(s) the job made (node_modules) not kept: the lockfile makes them again" >&2
    if [ \${#ign[@]} -gt 0 ]; then
      keep "\${ign[@]}"
      nm=$(printf '%s, ' "\${ign[@]:0:4}"); nm=\${nm%, }; [ \${#ign[@]} -gt 4 ] && nm+=", ..."
      echo "compute: \${#ign[@]} git-ignored path(s) the job wrote not brought back ($nm); $KW" >&2
    fi
  }
fi
st changed
if [ -s "$TAR" ]; then gzip -c "$TAR" > "$R/out.tgz" && OUTN=$(stat -c %s "$R/out.tgz"); rm -f "$TAR"; fi
st gzip
# 141 is SIGPIPE: under pipefail a command cut off by the reader after it (\`| head\`) fails the pipeline.
[ "$rc" = 141 ] && echo "compute: exit 141 is SIGPIPE: a command before a pipe was cut off by its reader (e.g. | head); pipefail reports it" >&2
return 0
}
# Moves paths (relative to $D, which the job's cleanup empties anyway) to $C/kept/$J and sets KW to where they are.
# One mkdir and one mv per folder (per ~30 KB of names), never a process per path: a job over the auto-back limit names
# hundreds or thousands of paths, and four processes per path took 44 s for 501 files under Git Bash.
keep() {
  if [ -n "$EPH" ]; then KW="this place is deleted after the job, so name what you need with --out"; return 0; fi
  local ok=1
  (
    cd "$D" || exit 1
    rc=0; ps=("$@"); declare -A by=()
    for i in "\${!ps[@]}"; do f=\${ps[$i]}; d=.; [[ $f == */* ]] && d=\${f%/*}; by["/$d"]+=" $i"; done
    for d in "\${!by[@]}"; do
      mkdir -p -- "$KD$d" || { rc=1; continue; }
      g=(); n=0
      for i in \${by[$d]}; do
        g+=("\${ps[$i]}"); n=$((n + \${#ps[$i]} + 1))
        [ $n -lt 30000 ] && continue
        mv -f -t "$KD$d" -- "\${g[@]}" 2>/dev/null || rc=1
        g=(); n=0
      done
      [ \${#g[@]} -eq 0 ] || mv -f -t "$KD$d" -- "\${g[@]}" 2>/dev/null || rc=1
    done
    exit $rc
  ) || ok=0
  printf '%s\\n' "$KD" > "$R/kept"
  KW="kept on this place in $KD for 14 days$([ $ok = 1 ] || echo ' (some could not be moved)'); name what you need with --out"
}
# The supervisor, in its own process group so a session that ends (ssh dropped, the mux SIGKILLing this shell's group)
# leaves it running: it runs the command with stdout and stderr through tee into $R (tee -p: a broken connection stops
# only the live copy), then reaps what is left, packs --out, build products and changed files into $R/out.tgz, and
# writes $R/exit last. It holds $R/run.lock from before it starts until it exits, so a watcher or a collect waits on
# that lock: the command's end is an event, never a poll.
mkfifo "$R/o" "$R/e" "$R/p" "$R/s" || exit 70
: > "$R/pack.log"
if [ $FLOCK = 1 ]; then exec 9>"$R/run.lock"; flock 9; fi
printf '%s\\n' "__CW_\${N}_RUN" >&2
us; cmd_start=$US
set -m
( set +m; exec 3<&- 4>&- 5>&- 6>&- 7>&- 8>&- </dev/null
  # The box lease (box-lease.mjs) moves to this supervisor before the command starts, under the lease lock: the job's
  # main shell and a lease holder both end with the session (ssh dropped, the mux killing its group, the agent killed),
  # while this supervisor and its command run on. A lease file already gone means its holder ended first and an
  # admission may have given its room away: the command does not start, since it would run counted by nobody.
  if [ -n "$BLF" ]; then
    _bl_ok=
    if { exec 8>"\${BLF%/*}/.lock"; } 2>/dev/null && flock -w 5 8; then
      read -r _ _ _bl_c _bl_r _ 2>/dev/null < "$BLF" && read -r -a _bl_me 2>/dev/null < "/proc/$BASHPID/stat" &&
        printf '%s %s %s %s %s\\n' "$BASHPID" "\${_bl_me[21]}" "$_bl_c" "$_bl_r" "$J" > "$BLF.$BASHPID" && mv -f "$BLF.$BASHPID" "$BLF" && _bl_ok=1
      exec 8>&-
    fi
    if [ -z "$_bl_ok" ]; then
      rm -f "$BLF.$BASHPID"
      echo "compute: this job's box lease ended before its command started (its holder went first, so its room may be another job's now); the command did not run" | tee -a "$R/err.log" >&2
      printf '%s %s\\n' "__CW_\${N}_FULL" "the box lease ended before the command started"
      printf '\\n' > "$R/p"
      printf '69 0 0m0s 0m0s 0 0\\n' > "$R/exit"
      exit 69
    fi
  fi
  tee -p -a "$R/out.log" < "$R/o" 9>&- & t1=$!
  tee -p -a "$R/err.log" < "$R/e" >&2 9>&- & t2=$!
  setsid "\${RUN[@]}" > "$R/o" 2> "$R/e" 9>&- &
  pid=$!
  printf '%s\\n' "$pid" > "$R/pid"; printf '%s\\n' "$pid" > "$R/p"
  # A stop that came before the pid was written (stop_job writes the stop file first, then reads the pid).
  [ -e "$R/stop" ] && { kill -TERM -- -"$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null; }
  wait "$pid"; rc=$?
  # times in this shell, not in $(…): a subshell starts with no child CPU of its own.
  times > "$R/times"; { read -r _ _; read -r cu cs; } < "$R/times"
  # Before the changed files are listed: nothing of the command may still be writing them.
  reap "$pid"
  wait "$t1" "$t2"
  if [ "$rc" != 0 ] && [ -n "$UNIT" ] && [ ! -s "$R/out.log" ] && [ ! -s "$R/err.log" ]; then
    _cw_j=$(journalctl --user -p warning -u "$UNIT.scope" -n 8 --no-pager --output=cat 2>/dev/null | tr '\\n' ' ' | sed 's/[[:space:]]*$//')
    if [ -n "$_cw_j" ]; then
      printf 'compute: scope %s exited %s with no output: %s\\n' "$UNIT.scope" "$rc" "$_cw_j" >> "$R/err.log"
      printf 'compute: scope %s exited %s with no output: %s\\n' "$UNIT.scope" "$rc" "$_cw_j" >&2
    fi
  fi
  us; cmd_ms=$(( (US - cmd_start) / 1000 ))
  st cmd
  pack >> "$R/pack.log" 2>&1
  [ $TR = 0 ] || printf '%s\\n%s\\n' "$LAST" "$PH" > "$R/ph"
  # Read only once this supervisor is gone (its wait, its lock), so written in place.
  printf '%s %s %s %s %s %s\\n' "$rc" "$OUTN" "\${cu:-0m0s}" "\${cs:-0m0s}" "\${dep_ms:-0}" "$cmd_ms" > "$R/exit"
  # The pack's own lines go live too (a collect sends them from pack.log when the connection had dropped).
  [ ! -s "$R/pack.log" ] || cat "$R/pack.log" >&2 ) &
sup=$!
set +m
[ $FLOCK = 0 ] || exec 9>&-
read -r pid < "$R/p"
# TERM waits for a running awk (a trap runs after the foreground command) and the fifo wakes read -t immediately, so
# no STAT line can land after the EXIT marker, nothing holds stdout once the job is over, and no child sleep is ever
# forked (a child forked while TERM is trapped inherits bash's trap handler until execve, swallowing TERM and leaving
# sleep 5 running after settle).
exec 8<>"$R/s"
( exec 5>&- 6>&-
  trap 'exit 0' TERM
  tk=$(getconf CLK_TCK 2>/dev/null || echo 100); pg=$(getconf PAGESIZE 2>/dev/null || echo 4096)
  while kill -0 "$pid" 2>/dev/null; do
    # cat, not awk's own file list: a process that exits between the glob and the read is skipped (gawk aborts on it).
    # Into a file, not a pipe: 2026-12-14 a sampler hung twice with cat blocked in pipe_write after its awk was gone,
    # and the TERM trap waits for the foreground command, so the job's end waited too. A file write never blocks on a reader.
    # One subshell for both: the trap runs between commands, so it would end the loop after cat and lose the sample.
    ( cat /proc/[0-9]*/stat > "/tmp/cw-$J.stat" 2>/dev/null
      awk -v g="$pid" -v tk="$tk" -v pg="$pg" -v m="__CW_\${N}_STAT" '{ s=$0; q=s; sub(/ .*/,"",q); sub(/^.*\\) /,"",s); split(s,f," "); if (f[3]==g) { t+=f[12]+f[13]+f[14]+f[15]; r+=f[22]; p="/proc/" q "/io"; while ((getline l < p) > 0) if (l ~ /^(rchar|wchar):/) { split(l,a," "); io+=a[2] } close(p) } } END { printf "%s %.0f %.0f %.0f\\n", m, t*1000/tk, io, r*pg }' "/tmp/cw-$J.stat" )
    read -r -t ${stat ? 0.5 : 5} -u 8 && break
  done ) &
statp=$!
wait "$sup"
printf '\\n' >&8 2>/dev/null; exec 8>&-
kill "$statp" 2>/dev/null; wait "$statp" 2>/dev/null
# The command is over: no PREEMPTED marker may land in the --out bytes after EXIT (a reclaim from here on breaks the
# connection instead, and the caller asks GCP what happened).
[ -n "$pw" ] && { p=$pw; stop_pw; wait "$p" 2>/dev/null; }
[ $TR = 0 ] || { IFS= read -r LAST; IFS= read -r PH; } < "$R/ph"
rc=70; OUTN=0; cu=0m0s; cs=0m0s; cmd_ms=0
read -r rc OUTN cu cs _ cmd_ms 2>/dev/null < "$R/exit" || echo "compute: the job's supervisor ended without its exit record" >&2
if [ "$OUTN" -gt 0 ]; then
  # Some runtimes (notably Bun on Linux) leave O_NONBLOCK set on the shared stdout/stderr fd after exit,
  # which makes the large --out cat below fail with EAGAIN and deadlock against the local receiver waiting for OUTN bytes.
  if command -v perl >/dev/null 2>&1; then
    perl -MFcntl -e 'for(1,2){open my $f,">&=",$_ or next; my $fl=fcntl($f,F_GETFL,0); fcntl($f,F_SETFL,$fl&~O_NONBLOCK) if defined $fl}' 2>/dev/null || true
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c 'import os,fcntl
for fd in (1,2):
 try: fcntl.fcntl(fd,fcntl.F_SETFL,fcntl.fcntl(fd,fcntl.F_GETFL)&~os.O_NONBLOCK)
 except OSError: pass' 2>/dev/null || true
  elif command -v node >/dev/null 2>&1; then
    node -e 'try{process.stdout._handle?.setBlocking?.(true);process.stderr._handle?.setBlocking?.(true)}catch{}' 2>/dev/null || true
  fi
fi
st unblock
[ $TR = 1 ] && echo "compute: remote phases (0.1 ms):$PH" >&2
[ -s "$R/kept" ] && printf '%s %s\\n' "__CW_\${N}_KEPT" "$(cat "$R/kept")"
printf '\\n%s %d %d %s %s %s %s\\n' "__CW_\${N}_EXIT" "$rc" "$OUTN" "\${cu:-0m0s}" "\${cs:-0m0s}" "$dep_ms" "$cmd_ms"
if [ "$OUTN" -gt 0 ]; then
  if ! cat "$R/out.tgz"; then
    echo "compute: failed streaming --out archive ($OUTN bytes)" >&2
    [ $FLOCK = 1 ] || kill "$watcher" 2>/dev/null
    exit 70
  fi
fi
# With flock the watcher outlives this shell and cleans up after it; without, wait for the caller's D.
[ $FLOCK = 1 ] || wait "$watcher"
exit "$rc"
`;
}

/**
 * Splits a byte stream into lines for live display and pulls out the protocol markers.
 * onLine(text) for job output; onHave() / onNeed(tips) say whether the remote's store holds HEAD; onSynced();
 * onExit(rc, outBytes, outcome); optional outcome says setup failed ("pool") or the exit was unavailable ("unknown").
 * After EXIT, raw bytes go to onBinary(buf).
 */
export class MarkerStream {
  constructor(nonce, { onLine, onHave, onNeed, onSynced, onExit, onBinary, onStat, onPreempted, onKept, onGone, onLeased, onFull }) {
    this.have = `__CW_${nonce}_HAVE`;
    this.need = `__CW_${nonce}_NEED`;
    this.synced = `__CW_${nonce}_SYNCED`;
    this.exit = `__CW_${nonce}_EXIT `;
    this.stat = `__CW_${nonce}_STAT `;
    this.preempted = `__CW_${nonce}_PREEMPTED`;
    this.kept = `__CW_${nonce}_KEPT `;
    this.gone = `__CW_${nonce}_GONE`;
    this.leased = `__CW_${nonce}_LEASED `;
    this.full = `__CW_${nonce}_FULL `;
    this.statB = Buffer.from(this.stat);
    this.preemptedB = Buffer.from(this.preempted);
    Object.assign(this, { onLine, onHave, onNeed, onSynced, onExit, onBinary, onStat, onPreempted, onKept, onGone, onLeased, onFull });
    this.buf = Buffer.alloc(0);
    this.binary = false;
    this.pendingBlank = 0;
    // Bytes of the job's own stdout (its $R/out.log) taken as whole lines since SYNCED: where a collect resumes.
    this.counting = false;
    this.bodyBytes = 0;
  }
  /** How many of a whole line's bytes (and its newline) are the job's: marker text a sampler or watch wrote is not. */
  bodyLen(lb) {
    const si = lb.indexOf(this.statB);
    if (si >= 0) return si;
    const pi = lb.indexOf(this.preemptedB);
    if (pi >= 0) return lb.length - this.preemptedB.length;
    return lb.length + 1;
  }
  push(chunk) {
    if (this.binary) return this.onBinary(chunk);
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    let nl;
    while (!this.binary && (nl = this.buf.indexOf(10)) >= 0) {
      const lb = this.buf.subarray(0, nl);
      const line = lb.toString("utf8").replace(/\r$/, "");
      this.buf = this.buf.subarray(nl + 1);
      const counted = this.counting && !line.startsWith(this.kept) && !line.startsWith(this.exit) ? this.bodyLen(lb) : 0;
      this.line(line);
      this.bodyBytes += counted;
    }
    if (this.binary && this.buf.length) {
      const rest = this.buf;
      this.buf = Buffer.alloc(0);
      this.onBinary(rest);
    }
  }
  line(text) {
    // The stat sampler shares stdout with the job, so its one-write line can land after a partial job line.
    const si = text.indexOf(this.stat);
    if (si >= 0) {
      const m = /^(\d+) (\d+)(?: (\d+))?/.exec(text.slice(si + this.stat.length));
      if (m) this.onStat?.({ cpuMs: Number(m[1]), io: Number(m[2]), ...(m[3] != null && { rss: Number(m[3]) }) });
      if (si === 0) return;
      text = text.slice(0, si);
    }
    // The preemption watch shares stdout with the job too.
    const pi = text.indexOf(this.preempted);
    if (pi >= 0) {
      this.onPreempted?.();
      if (pi === 0 && text.length === this.preempted.length) return;
      text = text.slice(0, pi) + text.slice(pi + this.preempted.length);
    }
    if (text === this.synced) {
      this.counting = true;
      return this.onSynced?.();
    }
    if (text.startsWith(this.leased)) {
      const [jobs, usedCores, usedGb] = text.slice(this.leased.length).trim().split(/\s+/).map(Number);
      return this.onLeased?.({ jobs: jobs || 0, usedCores: usedCores || 0, usedGb: usedGb || 0 });
    }
    if (text.startsWith(this.full)) return this.onFull?.(text.slice(this.full.length).trim());
    if (text.startsWith(this.kept)) return this.onKept?.(text.slice(this.kept.length));
    if (text === this.gone) return this.onGone?.();
    if (text === this.have) return this.onHave?.();
    if (text === this.need || text.startsWith(`${this.need} `)) return this.onNeed?.(text.slice(this.need.length).split(" ").filter(Boolean));
    if (text.startsWith(this.exit)) {
      const [rcText, nText, ...times] = text.slice(this.exit.length).trimEnd().split(" ");
      const [rc, n] = [Number(rcText), Number(nText)];
      this.cpu = times.length >= 2 ? { userS: bashTime(times[0]), sysS: bashTime(times[1]) } : null;
      if (times.length === 4 && times.slice(2).every(t => /^\d+$/.test(t))) {
        this.depsMs = Number(times[2]);
        this.commandMs = Number(times[3]);
      }
      this.pendingBlank = Math.max(0, this.pendingBlank - 1); // the newline the script put before the marker
      this.flushBlank();
      this.binary = true;
      return this.onExit?.(rc, n, times.at(-1) === "pool" || times.at(-1) === "unknown" ? times.at(-1) : null);
    }
    if (text === "") {
      this.pendingBlank++;
      return;
    }
    this.flushBlank();
    for (const part of text.split("\r")) if (part) this.onLine(part);
  }
  flushBlank() {
    for (; this.pendingBlank > 0; this.pendingBlank--) this.onLine("");
  }
  end() {
    if (!this.binary && this.buf.length) this.line(this.buf.toString("utf8"));
    this.flushBlank();
  }
  /** The connection went before EXIT: blank lines held back are the job's; a part line is sent again by a collect. */
  cut() {
    this.flushBlank();
    this.buf = Buffer.alloc(0);
  }
}

/**
 * Lines of a job's stderr (split as lineSplitter does: \n, \r\n or a lone \r). The RUN marker the remote script prints
 * as the command starts is not shown; the bytes after it, taken as whole lines, are the job's $R/err.log (then its
 * pack.log): where a collect resumes.
 */
export class ErrStream {
  constructor(nonce, onLine) {
    this.run = `__CW_${nonce}_RUN`;
    this.onLine = onLine;
    this.buf = Buffer.alloc(0);
    this.counting = false;
    this.bodyBytes = 0;
    this.last = [];
    this.lastText = [];
  }
  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      const n = this.buf.indexOf(10);
      const r = this.buf.indexOf(13);
      let at = n < 0 ? r : r < 0 ? n : Math.min(n, r);
      if (at < 0) return;
      let len = 1;
      if (this.buf[at] === 13) {
        if (at + 1 >= this.buf.length) return; // a \r at the end may be half of a \r\n
        if (this.buf[at + 1] === 10) len = 2;
      }
      const text = this.buf.subarray(0, at).toString("utf8");
      this.buf = this.buf.subarray(at + len);
      if (!this.counting && text === this.run) {
        this.counting = true;
        continue;
      }
      if (this.counting) {
        this.bodyBytes += at + len;
        this.last.push(at + len);
        this.lastText.push(text);
        if (this.last.length > 8) (this.last.shift(), this.lastText.shift());
      }
      this.onLine(text);
    }
  }
  end() {
    if (this.buf.length) {
      const text = this.buf.toString("utf8").replace(/\r$/, "");
      if (text !== this.run) this.onLine(text);
    }
    this.buf = Buffer.alloc(0);
  }
  /**
   * The connection went before EXIT: a part line is sent again by a collect, and the ssh client's own last words
   * (it writes them to the same stderr after the remote's last byte) are not the job's.
   */
  cut() {
    this.buf = Buffer.alloc(0);
    while (this.lastText.length && SSH_CLIENT_LAST_WORDS.test(this.lastText.at(-1))) {
      this.lastText.pop();
      this.bodyBytes -= this.last.pop();
    }
  }
}

/** What OpenSSH's client itself prints on stderr as a connection ends (clientloop.c, packet.c, sshconnect.c). */
const SSH_CLIENT_LAST_WORDS = /^(Connection to \S+ closed( by remote host)?\.|Timeout, server \S+ not responding\.|client_loop: .*|packet_write_wait: .*|Write failed: .*|Read from remote host .*|Connection (closed|reset) by .*|ssh_dispatch_run_fatal: .*|Broken pipe)$/;

/**
 * The script that collects a job whose connection dropped (remoteScript's supervisor keeps it running into its run
 * dir): it waits for the job's end on the supervisor's lock (an event, no poll), sends the log from the byte offsets
 * the caller already has, the EXIT marker and the packed outputs, and on the caller's D removes the run dir (and
 * lets a place that exists only for this job go). K on stdin stops the job, as on the first connection.
 */
export function collectScript({ id, nonce, cache = "$HOME/.cache/compute-pool", outOff = 0, errOff = 0 }) {
  return `set -u
[ -f /tmp/.cw-idle.pid ] && { kill "$(cat /tmp/.cw-idle.pid 2>/dev/null)" 2>/dev/null; rm -f /tmp/.cw-idle.pid; } || true
J=${shQuote(id)}; N=${shQuote(nonce)}; C="${cache}"; R="$C/runs/$J"; OO=${Number(outOff) || 0}; EO=${Number(errOff) || 0}
[ -d "$R" ] || { printf '%s\\n' "__CW_\${N}_GONE"; exit 0; }
# Held (shared) until this collect ends: a place that exists only for this job waits for it before ending itself.
exec 8>>"$R/collect.lock"; flock -s 8
printf '%s\\n' "__CW_\${N}_SYNCED"
printf '%s\\n' "__CW_\${N}_RUN" >&2
exec 3<&0 </dev/null
stop_job() { : > "$R/stop" 2>/dev/null; local p=; read -r p 2>/dev/null < "$R/pid" && { kill -TERM -- -"$p" 2>/dev/null || kill -TERM "$p" 2>/dev/null; }; }
( exec >/dev/null 2>&1
  while IFS= read -r -n1 c <&3; do
    case $c in
      K) stop_job;;
      D) rm -rf "$R"; break;;
    esac
  done ) &
reader=$!
exec 3<&-
# The supervisor holds run.lock until it has packed; before it starts, the job's shell holds its .main lock.
lk() { [ -e "$R/run.lock" ] && flock "$R/run.lock" true; }
lk || { [ ! -e "/tmp/cw-$J.main" ] || flock "/tmp/cw-$J.main" true; lk; }
rc=70; OUTN=0; cu=0m0s; cs=0m0s; dm=0; cmd_ms=0
outcome=
if ! read -r rc OUTN cu cs dm cmd_ms 2>/dev/null < "$R/exit"; then
  echo "compute: the job's supervisor ended without its exit record" >&2
  outcome=unknown
fi
[ -f "$R/out.log" ] && tail -c +$((OO + 1)) "$R/out.log"
es=0; [ -f "$R/err.log" ] && es=$(stat -c %s "$R/err.log")
if [ $EO -le $es ]; then
  [ -f "$R/err.log" ] && tail -c +$((EO + 1)) "$R/err.log" >&2
  cat "$R/pack.log" >&2 2>/dev/null
else tail -c +$((EO - es + 1)) "$R/pack.log" >&2 2>/dev/null
fi
[ -s "$R/kept" ] && printf '%s %s\\n' "__CW_\${N}_KEPT" "$(cat "$R/kept")"
printf '\\n%s %d %d %s %s %s %s %s\\n' "__CW_\${N}_EXIT" "$rc" "$OUTN" "$cu" "$cs" "$dm" "$cmd_ms" "$outcome"
[ "$OUTN" -gt 0 ] && cat "$R/out.tgz"
wait "$reader"
`;
}

/** Seconds from bash `times` ("1m2.345s"); null if it isn't one. */
export function bashTime(t) {
  const m = /^(?:(\d+)m)?(\d+(?:[.,]\d+)?)s$/.exec(String(t));
  return m ? Number(m[1] ?? 0) * 60 + Number(m[2].replace(",", ".")) : null;
}

/** Line splitter for stderr (no markers). */
export function lineSplitter(onLine) {
  const decoder = new StringDecoder("utf8");
  let buf = "";
  let afterCR = false;
  return {
    push(chunk) {
      const text = decoder.write(chunk);
      if (!text) return;
      buf += afterCR && text.startsWith("\n") ? text.slice(1) : text;
      afterCR = text.endsWith("\r");
      let i;
      while ((i = buf.search(/\r?\n|\r/)) >= 0) {
        onLine(buf.slice(0, i));
        buf = buf.slice(i + (buf[i] === "\r" && buf[i + 1] === "\n" ? 2 : 1));
      }
    },
    end() {
      buf += decoder.end();
      if (buf) onLine(buf);
      buf = "";
    },
  };
}

/**
 * Run a job over ssh. sshArgs: everything before the remote command (options + destination). `transport` replaces
 * `ssh` (tests pass a local bash to run the same script without a network).
 * For plain SSH hosts (e.g. `t3`, without custom `transport`, `UserKnownHostsFile`, or `ProxyCommand`), tries the
 * persistent SSH mux relay first (unless `COMPUTE_SSH_MUX=0`) and falls back silently to direct `ssh` if the mux
 * fails before `SYNCED`.
 * onNeed(tips) returns the git pack the remote asked for (workspace.mjs packFor); it goes as "<length>\n<bytes>".
 * onPreempted() fires when the place says it is being reclaimed (remoteScript preemptUrl).
 * With startAck, send S at SYNCED to authorize starting the command. After that, stdin carries D once the EXIT
 * marker and the outputs are in (the place may let the job go),
 * K on `signal` (the remote stops the command and still sends its log, exit and outputs back). A connection that
 * closes before EXIT leaves the job running in its run dir; the same transport then reconnects with collectScript,
 * resuming the log at the bytes already shown, as long as each reconnect reaches the place.
 * canReconnect() (optional) is asked before each reconnect; false skips it (the place is known to be gone).
 * collectOnly { nonce, cache, stop } (no script): attach to a job already running in its run dir, as the reconnect
 * does; stop sends K once attached (owner-watch.mjs: the compute that owned the job died).
 * Returns { code, exited, syncMs, runMs, outTgz, kept, runDir, reattached }.
 */
export async function runOverSsh({ id, sshArgs, script, tgz, env, signal, out, err, info, onSynced, onHave, onNeed, onStat, onPreempted, onLeased, transport, mux, canReconnect, collectOnly = null }) {
  const directTransport = transport ?? ["ssh"];
  // The script goes first on stdin, not on the command line: Windows cuts a command line at 8191 characters.
  const scriptBytes = Buffer.from(script ?? "", "utf8");
  const remote = `f=/tmp/cw-${id}.sh; head -c ${scriptBytes.length} > $f && exec bash $f`;
  const nonce = collectOnly?.nonce ?? script.match(/N='([^']+)'/)[1];
  const cache = collectOnly?.cache ?? script.match(/^C="([^"]*)"$/m)?.[1] ?? "$HOME/.cache/compute-pool";
  // What this caller has shown of the job's log, in bytes of its run dir's out.log and err.log (+ pack.log).
  const shown = { out: 0, err: 0 };
  let stopped = Boolean(collectOnly?.stop);
  const startAck = script?.includes("\nCW_START_ACK=1\n");

  const runAttempt = (spawnChild, fallbackBeforeSynced, { collect = false } = {}) =>
    new Promise((resolve) => {
      const t0 = performance.now();
      let syncMs = null;
      let runStart = null;
      let rc = null;
      let outcome = null;
      let mayHaveRun = false;
      let outN = 0;
      const outChunks = [];
      let outLen = 0;
      let synced = false;
      let settled = false;
      let gone = false;
      let kept = null;
      let boxFull = null;
      let boxLeased = null;
      let doneSent = false;
      const pendingOut = [];
      const pendingErr = [];
      const emitOut = (line) => {
        if (fallbackBeforeSynced && !synced) pendingOut.push(line);
        else out(line);
      };
      const emitErr = (line) => {
        if (fallbackBeforeSynced && !synced) pendingErr.push(line);
        else err(line);
      };
      const flushPending = () => {
        for (const l of pendingOut) out(l);
        pendingOut.length = 0;
        for (const l of pendingErr) err(l);
        pendingErr.length = 0;
      };
      const child = spawnChild();
      const finishIfDone = () => {
        if (rc !== null && outLen >= outN && !doneSent) {
          doneSent = true;
          if (outcome !== "unknown") child.stdin.write("D");
          child.stdin.end();
        }
      };
      const ms = new MarkerStream(nonce, {
        onLine: emitOut,
        onStat,
        onPreempted,
        onHave,
        onKept: (dir) => (kept = dir),
        onGone: () => (gone = true),
        onLeased: (info) => {
          boxLeased = { ...info, ms: performance.now() - t0 };
          onLeased?.(boxLeased);
        },
        onFull: (reason) => {
          boxFull = reason;
        },
        onNeed: (tips) => {
          let pack = null;
          try {
            pack = onNeed?.(tips) ?? null;
          } catch (e) {
            emitErr(`compute: could not pack git objects: ${e.message}`);
          }
          child.stdin.write(`${pack?.length ?? 0}\n`);
          if (pack?.length) child.stdin.write(pack);
        },
        onSynced: () => {
          synced = true;
          flushPending();
          syncMs = performance.now() - t0;
          runStart = performance.now();
          mayHaveRun = collect || !startAck || !signal?.aborted;
          if (!collect && startAck && mayHaveRun) child.stdin.write("S");
          if (stopped) child.stdin.write("K");
          if (!collect) onSynced?.(syncMs);
        },
        onExit: (code, n, reportedOutcome) => {
          rc = code;
          outcome = reportedOutcome;
          outN = n;
          finishIfDone();
        },
        onBinary: (b) => {
          outChunks.push(b);
          outLen += b.length;
          finishIfDone();
        },
      });
      // Only setup messages before the RUN marker are ours. A program can
      // print "compute: ..." too, including when the program is compute.
      const es = new ErrStream(nonce, (line) => {
        if (info && !es.counting && line.startsWith("compute: ")) info(line.slice(9));
        else emitErr(line);
      });
      child.stdout.on("data", (c) => ms.push(c));
      child.stderr.on("data", (c) => es.push(c));
      child.stdin.on("error", () => {});
      if (!collect) {
        child.stdin.write(scriptBytes);
        if (tgz?.length) child.stdin.write(tgz);
      }
      // Before SYNCED nothing runs yet: end stdin and the transport (a launcher such as Git Bash's bash.exe dies alone
      // and leaves the process that holds the connection running). After it, K: the place stops the command and
      // sends back what it has, so a stop keeps the log and outputs.
      const onAbort = () => {
        stopped = true;
        if (synced) {
          if (!doneSent) child.stdin.write("K");
          return;
        }
        child.stdin.destroy();
        child.kill();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      child.on("close", (code, sig) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        if (rc === null && synced) {
          // Cut before EXIT: what was shown stays shown, the rest comes from the run dir.
          ms.cut();
          es.cut();
        } else {
          ms.end();
          es.end();
        }
        shown.out += ms.bodyBytes;
        shown.err += es.bodyBytes;
        if (fallbackBeforeSynced && !synced && rc === null && !boxFull && !signal?.aborted) {
          resolve({ fallback: true });
          return;
        }
        flushPending();
        resolve({
          code: boxFull ? 69 : (rc ?? (signal?.aborted ? 130 : code === 255 ? 69 : code ?? 1)),
          transportCode: code ?? sig,
          // The command's own exit marker arrived: false means the connection (or the place) went first.
          exited: rc !== null && !outcome,
          poolFailure: Boolean(boxFull || outcome === "pool" || (rc === null && !gone && !mayHaveRun && !signal?.aborted)),
          exitUnavailable: outcome === "unknown",
          mayHaveRun,
          synced,
          gone,
          kept,
          boxFull,
          boxLeased,
          syncMs,
          // Preserve the full post-sync interval for usage accounting.
          runMs: runStart ? performance.now() - runStart : null,
          depsMs: ms.depsMs ?? null,
          commandMs: ms.commandMs ?? null,
          outTgz: outLen ? Buffer.concat(outChunks).subarray(0, outN) : null,
          cpu: ms.cpu ?? null,
        });
      });
      child.on("error", (e) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        if (fallbackBeforeSynced && !synced && !signal?.aborted) {
          resolve({ fallback: true });
          return;
        }
        flushPending();
        err(`compute: ssh failed to start: ${e.message}`);
        resolve({ code: 69, poolFailure: !signal?.aborted, syncMs, runMs: null, outTgz: null });
      });
    });

  const muxDisabled = mux === false || process.env.COMPUTE_SSH_MUX === "0" || env?.COMPUTE_SSH_MUX === "0";
  const muxOpts = mux && typeof mux === "object" ? mux : null;
  const muxHost = muxDisabled ? null : muxOpts ? (muxOpts.host ?? extractPlainSshHost(sshArgs)) : transport === undefined ? extractPlainSshHost(sshArgs) : null;
  const guardEnv = env?.COMPUTE_ALLOW_REAL_CLOUD !== undefined ? env : process.env;
  const isUnmockedRealSsh = transport === undefined && !isLoopbackSshTarget(sshArgs);

  if (isUnmockedRealSsh && !muxOpts?.daemonInfo) {
    assertCloudAllowed("ssh", Array.isArray(sshArgs) ? sshArgs.join(" ") : "", guardEnv);
  }

  // The mux gets no signal: its cancel SIGKILLs the session, and a stop goes as K on stdin instead (onAbort).
  const viaMux = (cmd) => spawnViaMux({ ...muxOpts, host: muxHost, argv: [muxOpts?.bash || "bash", "-c", cmd] });
  const direct = (cmd) => spawn(directTransport[0], [...directTransport.slice(1), ...sshArgs, cmd], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env });
  let spawnVia = direct;
  let res = null;
  if (collectOnly) {
    if (isUnmockedRealSsh) assertCloudAllowed("ssh", Array.isArray(sshArgs) ? sshArgs.join(" ") : "", guardEnv);
    res = await runAttempt(() => direct(collectScript({ id, nonce, cache })), false, { collect: true });
    if (res.gone) err(`compute: job ${id}'s run dir is gone from the place (collected or pruned); its exit is unknown`);
  } else if (muxHost) {
    const muxRes = await runAttempt(() => viaMux(remote), true);
    if (!muxRes.fallback) {
      res = muxRes;
      spawnVia = viaMux;
    }
  }
  if (!res) {
    if (isUnmockedRealSsh) assertCloudAllowed("ssh", Array.isArray(sshArgs) ? sshArgs.join(" ") : "", guardEnv);
    res = await runAttempt(() => direct(remote), false);
  }
  // The connection went after the job started and before its EXIT: the job runs on in its run dir. Reconnect and
  // collect up to three times. An unreachable collect leaves the run on its original place.
  const runDir = `${cache.replace(/^\$HOME\b/, "~")}/runs/${id}`;
  const reconnects = [];
  while (!res.exited && res.mayHaveRun && !res.poolFailure && !res.gone && !res.exitUnavailable && reconnects.length < 3) {
    // The place can say first that it is gone (a reclaimed Spot VM): then nothing is left to reach.
    if (canReconnect && !(await canReconnect())) break;
    err(`compute: the connection to job ${id} closed before it finished (transport exit ${res.transportCode ?? "?"}); reconnecting to collect its log, exit and outputs from ${runDir}`);
    const t = performance.now();
    const c = await runAttempt(() => spawnVia(collectScript({ id, nonce, cache, outOff: shown.out, errOff: shown.err })), false, { collect: true });
    reconnects.push({ ms: Math.round(performance.now() - t), reached: Boolean(c.synced), exited: Boolean(c.exited) });
    if (c.gone) err(`compute: job ${id}'s run dir is gone from the place (collected or pruned); its exit is unknown`);
    if (!c.synced && !c.gone) {
      err(`compute: could not reach the place to collect job ${id} (transport exit ${c.transportCode ?? "?"}); its log, exit and outputs stay in ${runDir} there`);
      res = { ...res, transportCode: c.transportCode };
      break;
    }
    res = { ...c, mayHaveRun: res.mayHaveRun, poolFailure: false, syncMs: res.syncMs, runMs: res.runMs, depsMs: c.depsMs ?? res.depsMs };
  }
  const lost = !res.exited && !res.poolFailure && Boolean(res.mayHaveRun || res.gone);
  if (lost && !res.gone && reconnects.length === 3 && reconnects.at(-1).reached) {
    err(`compute: stopped reconnecting to job ${id}; its log, exit and outputs stay in ${runDir} there`);
  }
  return { ...res, lost, ...(lost && { code: signal?.aborted ? 130 : 69 }), reattached: reconnects.length ? reconnects : null, runDir: lost && !res.gone ? runDir : null };
}

/** Run a job in place on this machine, streaming like the remote path. */
/**
 * The bash a Windows job runs in: COMPUTE_BASH, else Git for Windows' (never System32's WSL launcher). Every other
 * place runs the command with bash, so the PC must too: one command line, the same meaning everywhere.
 */
export function windowsBash({ env = process.env, exists = existsSync } = {}) {
  const tries = [env.COMPUTE_BASH, ...[env.ProgramFiles, env.ProgramW6432, env["ProgramFiles(x86)"], env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Programs")].filter(Boolean).map((d) => path.join(d, "Git", "bin", "bash.exe"))];
  return tries.filter(Boolean).find((p) => exists(p)) ?? null;
}

export function runLocal({ cmd, cwd, env, signal, yieldSignal, out, err, onSpawn }) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const isWin = process.platform === "win32";
    const bash = isWin ? windowsBash() : "bash";
    const child = !bash
      ? spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", cmd], { cwd, env, windowsHide: true, windowsVerbatimArguments: true, stdio: ["ignore", "pipe", "pipe"] })
      : spawn(bash, ["-o", "pipefail", "-c", cmd], { cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], detached: !isWin });
    if (child.pid) onSpawn?.(child.pid);
    const os_ = lineSplitter(out);
    const es = lineSplitter(err);
    child.stdout.on("data", (c) => os_.push(c));
    child.stderr.on("data", (c) => es.push(c));
    const stop = () => {
      if (isWin) return new Promise((resolve) => {
        const kill = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" });
        kill.once("error", () => resolve(false));
        kill.once("close", (code) => resolve(code === 0));
      });
      try {
        return process.kill(-child.pid, "SIGTERM");
      } catch {
        return false;
      }
    };
    let yieldStop;
    const onYield = () => {
      if (child.pid && child.exitCode == null && child.signalCode == null && !signal?.aborted) yieldStop = stop();
    };
    const onAbort = () => { if (child.pid) stop(); };
    signal?.addEventListener("abort", onAbort, { once: true });
    yieldSignal?.addEventListener("abort", onYield, { once: true });
    if (signal?.aborted) onAbort();
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
      yieldSignal?.removeEventListener("abort", onYield);
    };
    child.on("close", async (code, sig) => {
      cleanup();
      os_.end();
      es.end();
      const yielded = (isWin ? code === 1 : sig === "SIGTERM") && await yieldStop === true;
      resolve({ code: signal?.aborted ? 130 : code ?? 1, yielded: yielded && !signal?.aborted, signal: sig, syncMs: 0, runMs: performance.now() - t0, outTgz: null });
    });
    child.on("error", (e) => {
      cleanup();
      err(`compute: ${e.message}`);
      resolve({ code: 127, syncMs: 0, runMs: null, outTgz: null });
    });
  });
}

/** git's blob id (SHA-1) of some bytes. */
export function blobId(buf) {
  return createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");
}

const AUTO_DIR = ".cw-auto";
const AUTO_MANIFEST = ".cw-auto.manifest";
const ART_DIR = ".cw-art";
const ART_MANIFEST = ".cw-art.manifest";
const WRITER_LOCK_TTL_MS = 5 * 60_000;
const lf = (buf) => Buffer.from(buf.toString("latin1").replace(/\r\n/g, "\n"), "latin1");
const crlf = (buf) => (buf.includes(0) ? buf : Buffer.from(buf.toString("latin1").replace(/\r?\n/g, "\r\n"), "latin1"));

/** Resolve the per-checkout git directory (handles both main `.git/` dirs and linked worktree `.git` files). */
export function resolveGitDir(rootAbs) {
  const dotGit = path.join(rootAbs, ".git");
  if (!existsSync(dotGit)) return null;
  try {
    const st = statSync(dotGit);
    if (st.isDirectory()) return dotGit;
    if (st.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
      if (m) return path.resolve(rootAbs, m[1].trim());
    }
  } catch {}
  return null;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

/**
 * Returns a human-readable reason why `.cw-auto/` must not mutate `rootAbs` right now (active git merge/rebase/
 * cherry-pick/revert, `index.lock`, or a live `<gitdir>/compute-writer.lock` held by a different conversation),
 * or null when the checkout is safe to update.
 */
export function gitBusyReason(rootAbs, { callerConvId = null, nowMs = Date.now(), lockTtlMs = WRITER_LOCK_TTL_MS, pidAlive = isPidAlive } = {}) {
  const gitDir = resolveGitDir(rootAbs);
  if (!gitDir) return null;
  const markers = [
    ["MERGE_HEAD", "git merge in progress (MERGE_HEAD)"],
    // A rebase is in progress only while rebase-merge/ or rebase-apply/ exists (git's own wt-status check). REBASE_HEAD
    // is left behind after a finished conflict rebase, so it never marks a rebase on its own.
    ["rebase-merge", "git rebase in progress (rebase-merge)"],
    ["rebase-apply", "git rebase in progress (rebase-apply)"],
    ["CHERRY_PICK_HEAD", "git cherry-pick in progress"],
    ["REVERT_HEAD", "git revert in progress"],
    ["index.lock", "git index locked (index.lock)"],
  ];
  for (const [file, reason] of markers) {
    if (existsSync(path.join(gitDir, file))) return reason;
  }
  for (const file of readdirSync(gitDir).filter(name => name.endsWith("-writer.lock"))) {
    const lockPath = path.join(gitDir, file);
    try {
      const lock = JSON.parse(readFileSync(lockPath, "utf8"));
      if (callerConvId && lock?.convId && lock.convId === callerConvId) continue;
      const updatedMs = Date.parse(lock?.updatedAt ?? lock?.startedAt ?? "") || statSync(lockPath).mtimeMs;
      const fresh = nowMs - updatedMs <= lockTtlMs;
      const pidLive = Number.isInteger(lock?.pid) ? pidAlive(lock.pid) : fresh;
      if (fresh && pidLive) {
        return `checkout locked by another writer (${lock?.convId || `pid ${lock?.pid}`})`;
      }
    } catch {}
  }
  return null;
}

/**
 * Put a job's results in place. Declared --out files land in `dest` (the job's folder) and overwrite, as asked.
 * Changed files the job brought back on its own (.cw-auto/, repo-relative) land in `root` only when the checkout is
 * not mid-merge/rebase/locked (`gitBusyReason`) and the local file is still what was synced: the blob from before the
 * run (as is, or with CRLF line ends for a Windows checkout of an LF blob, which keeps CRLF), or absent for a new
 * file. Anything else stays untouched here and the job's copy goes to `conflictDir`.
 * Build products of a cross-built cargo build (.cw-art/, remoteScript `builds`) land where the caller's own build would
 * have put them and overwrite, as that build would: `builds[i].localTargetDir` (or <root>/<workspace>/target) / `local`.
 * Returns { outs, auto, built: [{ path, bytes }], kept: [{ path, saved, reason? }] }.
 */
export async function applyOutputs(tgz, { dest, root = dest, conflictDir, builds = [], callerConvId = process.env.COMPUTE_CONV_ID || null }) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "compute-back-"));
  try {
    const listed = await extractOutputs(tgz, tmp);
    const outs = [];
    const built = [];
    const kept = [];
    for (const f of listed) {
      if (f === AUTO_MANIFEST || f.startsWith(`${AUTO_DIR}/`) || f === ART_MANIFEST || f.startsWith(`${ART_DIR}/`)) continue;
      const to = path.join(dest, f);
      mkdirSync(path.dirname(to), { recursive: true });
      copyFileSync(path.join(tmp, f), to);
      outs.push(f);
    }
    const artManifest = path.join(tmp, ART_MANIFEST);
    if (existsSync(artManifest)) {
      for (const line of readFileSync(artManifest, "utf8").split("\n")) {
        const [i, wsRel, name] = line.split("\t");
        const b = builds[Number(i)];
        const from = path.join(tmp, ART_DIR, String(i), name ?? "");
        if (!b || !name || /[\\/:]/.test(name) || name === "." || name === ".." || !existsSync(from)) continue;
        const ws = path.resolve(root, wsRel ?? ".");
        if (!b.localTargetDir && ws !== path.resolve(root) && !ws.startsWith(path.resolve(root) + path.sep)) continue;
        const to = path.join(b.localTargetDir ?? path.join(ws, "target"), ...b.local.split("/"), name);
        const temporary = to + ".compute-" + randomBytes(6).toString("hex");
        try {
          mkdirSync(path.dirname(to), { recursive: true });
          copyFileSync(from, temporary);
          const now = new Date();
          utimesSync(temporary, now, now);
          renameSync(temporary, to);
          built.push({ path: to, bytes: statSync(to).size });
        } catch (e) {
          // A running .exe is locked on Windows: keep the new one beside it rather than lose it.
          const saved = path.join(conflictDir ?? path.join(os.tmpdir(), "compute-kept"), "built", name);
          mkdirSync(path.dirname(saved), { recursive: true });
          copyFileSync(from, saved);
          kept.push({ path: to, saved, reason: `could not write it (${e.code ?? e.message})` });
        } finally {
          rmSync(temporary, { force: true });
        }
      }
    }
    const auto = [];
    const manifest = path.join(tmp, AUTO_MANIFEST);
    if (existsSync(manifest)) {
      const rootAbs = path.resolve(root);
      const busy = gitBusyReason(rootAbs, { callerConvId });
      for (const line of readFileSync(manifest, "utf8").split("\n")) {
        const [rel, base] = line.split("\t");
        if (!rel || !base) continue;
        const local = path.resolve(rootAbs, rel);
        const from = path.join(tmp, AUTO_DIR, rel);
        if (!local.startsWith(rootAbs + path.sep) || !existsSync(from)) continue;
        const remote = readFileSync(from);
        const have = existsSync(local) ? readFileSync(local) : null;
        if (have?.equals(remote)) continue;
        let write = null;
        if (!busy) {
          if (base === "-") write = have === null ? remote : null;
          else if (have !== null && blobId(have) === base) write = remote;
          else if (have !== null && have.includes(13) && blobId(lf(have)) === base) write = crlf(remote);
        }
        if (write) {
          mkdirSync(path.dirname(local), { recursive: true });
          writeFileSync(local, write);
          auto.push(rel);
        } else {
          const saved = path.join(conflictDir ?? path.join(os.tmpdir(), "compute-kept"), rel);
          mkdirSync(path.dirname(saved), { recursive: true });
          writeFileSync(saved, remote);
          kept.push(busy ? { path: rel, saved, reason: busy } : { path: rel, saved });
        }
      }
    }
    return { outs, auto, built, kept };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Unpack a tar.gz of --out files into dest (an empty folder); returns the paths written, "/"-separated. Windows' tar
 * reads the archive's names in the console code page unless told they are UTF-8 (Linux tar writes UTF-8), and prints
 * them in it too: "ünï.txt" was written as "├╝n├».txt" and listed as "++n+?.txt", so bringing it back threw. The list
 * is read from dest, not from tar's output.
 */
export function extractOutputs(tgz, dest) {
  return new Promise((resolve, reject) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "compute-out-"));
    const file = path.join(dir, "out.tgz");
    writeFileSync(file, tgz);
    const sysTar = process.platform === "win32" ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";
    const child = spawn(sysTar, [...(process.platform === "win32" ? ["--options", "hdrcharset=UTF-8"] : []), "-xzf", file, "-C", dest], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    let errText = "";
    child.stderr.on("data", (c) => (errText += c));
    child.on("close", (code) => {
      rmSync(dir, { recursive: true, force: true });
      if (code !== 0) return reject(new Error(`tar exited ${code}: ${errText.slice(0, 300)}`));
      const files = readdirSync(dest, { recursive: true, withFileTypes: true })
        .filter((e) => !e.isDirectory())
        .map((e) => path.relative(dest, path.join(e.parentPath, e.name)).split(path.sep).join("/"));
      resolve(files);
    });
  });
}
