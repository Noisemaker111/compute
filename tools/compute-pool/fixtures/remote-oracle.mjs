// ORACLE for remote-differential.test.mjs: remote.mjs as of 932df08 (fresh checkout + full-tree git add per job), unchanged. Never edit; the
// differential test runs the same jobs through this and through remote.mjs and compares every returned byte.
// Runs one pool job over a single SSH connection (VPS login or Colab's ssh proxy): workspace in, live output out, --out files back, remote dir removed.
//
// Protocol on the one connection: stdin carries the script itself (its length is on the command line), then the
// workspace tar.gz (its length is in the script). For a git
// workspace the script first prints HAVE when the repo's object store already holds HEAD, or NEED with the commits it
// does hold; the client then sends "<length>\n" and a git pack of what is missing. stdin then stays open with
// nothing on it. The remote script checks HEAD out into a fresh job dir, unpacks the tar over it, prints a SYNCED
// marker, readies dependencies (DEPS_SH), runs the command in its own process group and streams its stdout/stderr. When the command exits it prints an EXIT marker with the exit code
// and the byte length of a tar.gz of the --out files, then those bytes. The client closes stdin once it has them,
// and the script removes the job dir. For a git workspace the tar also carries every file the command added or changed
// that git doesn't ignore (under .cw-auto/, with .cw-auto.manifest listing each file's blob before the run), so
// edits come back without --out; the client applies one only where the local file still matches that blob
// (applyOutputs). The EXIT marker also carries the command's CPU user and system time (bash `times`) for the ledger.
// If the client dies or is stopped, ssh closes stdin early; a watcher on stdin
// kills the command's process group, so nothing is left running. Markers carry a random nonce per job.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { poolSystemdArgs, USER_CGROUP } from "../vps-guard.mjs";
import { extractPlainSshHost, spawnViaMux } from "../ssh-mux.mjs";
import { assertCloudAllowed } from "../state-dir.mjs";

function isLoopbackSshTarget(sshArgs) {
  if (!Array.isArray(sshArgs) || sshArgs.length === 0) return false;
  const plain = extractPlainSshHost(sshArgs);
  const raw = plain ?? sshArgs.filter((a) => typeof a === "string" && a && !a.startsWith("-")).at(-1);
  if (!raw) return false;
  const host = raw.includes("@") ? raw.slice(raw.lastIndexOf("@") + 1) : raw;
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

export function shQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/** One shell line from the words after `--`: a single word is already a shell line; several are quoted each. */
export function commandLine(parts) {
  if (parts.length === 1) return parts[0];
  return parts.map((p) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(p) ? p : shQuote(p))).join(" ");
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
const DEPS_SH = String.raw`deps() {
  local d=$PWD lock= pm= install
  while :; do
    if [ -f "$d/package.json" ]; then
      for l in bun.lock bun.lockb package-lock.json; do [ -f "$d/$l" ] && { lock=$l; break; }; done
      [ -n "$lock" ] && break
    fi
    { [ "$d" = "$D" ] || [ "$d" = / ]; } && return 0
    d=$(dirname "$d")
  done
  [ -e "$d/node_modules" ] && return 0
  case $lock in package-lock.json) pm=npm; install="npm ci --no-audit --no-fund";; *) pm=bun; install="bun install --frozen-lockfile";; esac
  command -v $pm >/dev/null 2>&1 || { echo "compute: deps: $lock found but $pm is not installed here; skipping" >&2; return 0; }
  local t=$(date +%s%N)
  if grep -q '"workspaces"' "$d/package.json"; then
    (cd "$d" && $install) >&2 || echo "compute: deps: $install failed" >&2
    echo "compute: deps: workspaces, $install in place in $(ms $t) ms" >&2
    return 0
  fi
  local key=$({ cat "$d/$lock" "$d/package.json"; for f in bunfig.toml .npmrc; do [ -f "$d/$f" ] && cat "$d/$f"; done; $pm --version; uname -m; } | sha256sum | cut -c1-16)
  local K="$C/deps/$key" how=hit
  mkdir -p "$C/deps" || return 0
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
  [ -n "$KEY" ] && [ -z "$(printenv CARGO_TARGET_DIR)" ] || return 0
  local d=$PWD
  until [ -f "$d/Cargo.toml" ]; do { [ "$d" = "$D" ] || [ "$d" = / ]; } && return 0; d=$(dirname "$d"); done
  export CARGO_TARGET_DIR="$C/cargo-target/$KEY"
  echo "compute: cargo: shared target dir $CARGO_TARGET_DIR" >&2
}`;

// A cross-built `cargo build` (cargo-target.mjs builds): list the top-level .exe and .dll of <target dir>/<sub> as
// "index, workspace dir relative to the job, name, bytes, path". The workspace comes from cargo itself, so the caller
// can put the files where its own build would have (<workspace>/target/...). No deps/, .pdb or incremental files.
// (No dollar-brace in here: String.raw keeps the escape.)
const BUILD_BACK_SH = String.raw`built() {
  local i=$1 dir=$2 man=$3 td=$4 sub=$5 ws base wsrel=.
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
    find "$base/$sub" -maxdepth 1 -type f \( -name '*.exe' -o -name '*.dll' \) -printf "$i\t$wsrel\t%f\t%s\t%p\n" 2>/dev/null
  ) >> "/tmp/cw-$J.art"
}`;

/**
 * The bash script the remote side runs.
 * git: { key, head, branch, origin, user: { name, email }, deleted } when the workspace is HEAD + changed files
 * (workspace.mjs gitSnapshot); then the tar holds only those files and HEAD comes from the per-repo object store.
 */
/** Changed files brought back without --out, at most this many and this many bytes; past either, none come back. */
export const AUTO_BACK_MAX_FILES = 500;
export const AUTO_BACK_MAX_BYTES = 100e6;

function remotePoolScope(limits) {
  const pool = poolSystemdArgs(limits);
  const args = (words) => words.map(shQuote).join(" ");
  return `export XDG_RUNTIME_DIR="\${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
if command -v systemd-run >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
  io=()
  uid=$(id -u)
  if grep -qw io "${USER_CGROUP}$uid.slice/user@$uid.service/cgroup.subtree_control" 2>/dev/null; then
    io=(${shQuote("IOWeight=" + limits.ioWeight)})
  fi
  if ! systemctl ${args(pool.start)} || ! systemctl ${args(pool.set)} "\${io[@]}"; then
    echo "compute: could not configure the shared pool slice" >&2
    printf '\\n%s 69 0 0m0s 0m0s\\n' "__CW_\${N}_EXIT"
    exit 69
  fi
  RUN=(systemd-run --user --scope --quiet ${args(pool.scope)} -- bash -c "$CMD")
else
  echo "compute: user systemd unavailable; could not use the shared pool slice" >&2
  printf '\\n%s 69 0 0m0s 0m0s\\n' "__CW_\${N}_EXIT"
  exit 69
fi`;
}

/**
 * `stat: true` (compute run --stall) adds a sampler beside the job: every 0.5 s a STAT marker with the job's process
 * group's CPU (utime+stime+cutime+cstime, ms) and I/O (rchar+wchar, bytes) from /proc, so the caller's stall clock
 * (supervise.mjs Liveness) sees a quiet compile or download as alive.
 */
/**
 * `builds` (cargo-target.mjs): after a clean exit, each cross-built cargo build's .exe/.dll ride back under .cw-art/<i>/
 * with .cw-art.manifest, within the AUTO_BACK limits; applyOutputs puts them where a local build would have.
 */
export function remoteScript({ id, nonce, tarBytes, cmd, rel = "", outs = [], env = {}, limits = null, git = null, back = true, stat = false, builds = [], base = "$HOME/.compute-pool/jobs", cache = "$HOME/.cache/compute-pool" }) {
  const exports = Object.entries(env)
    .map(([k, v]) => `export ${k}=${shQuote(v)}`)
    .join("\n");
  const tb = Number(tarBytes) || 0;
  return `set -u
J=${shQuote(id)}; N=${shQuote(nonce)}
D="${base}/$J"
C="${cache}"
H=${shQuote(git?.head ?? "")}; BR=${shQuote(git?.branch ?? "")}; KEY=${shQuote(git?.key ?? "")}
DEL=(${(git?.deleted ?? []).map(shQuote).join(" ")})
mkdir -p "$D" && cd "$D" || exit 70
finish() { cd /; rm -rf "$D" "/tmp/cw-$J.sh" "/tmp/cw-$J.out.tgz" "/tmp/cw-$J.out.tar" "/tmp/cw-$J.ws.tgz" "/tmp/cw-$J.idx" "/tmp/cw-$J.manifest" "/tmp/.cw-pybin-$J" "/tmp/cw-$J.art" "/tmp/cw-$J.art.m"; }
trap finish EXIT
# Once the client is gone, writes hit a closed pipe; exit through the EXIT trap so the job dir still goes.
trap 'exit 129' HUP PIPE TERM INT
exec 3<&0
ms() { echo $(( ($(date +%s%N) - $1) / 1000000 )); }
FLOCK=0; command -v flock >/dev/null 2>&1 && FLOCK=1
NEED=0
if [ -n "$H" ]; then
  # One object store per repo; every job checks out from it, so jobs on one repo never share a working tree.
  S="$C/git/$KEY.git"
  mkdir -p "$C/git" || exit 70
  { [ $FLOCK = 1 ] && flock 9; [ -f "$S/HEAD" ] || { git init -q --bare "$S" && git --git-dir="$S" config gc.auto 0; }; } 9>"$C/git/$KEY.lock"
  if git --git-dir="$S" cat-file -e "$H^{commit}" 2>/dev/null; then printf '%s\\n' "__CW_\${N}_HAVE"
  else NEED=1; printf '%s %s\\n' "__CW_\${N}_NEED" "$(git --git-dir="$S" for-each-ref --sort=-committerdate --count=8 --format='%(objectname)' refs/cw/ | tr '\\n' ' ')"; fi
fi
if [ ${tb} -gt 0 ]; then head -c ${tb} <&3 > "/tmp/cw-$J.ws.tgz" || { echo "compute: workspace receive failed" >&2; exit 70; }; fi
if [ $NEED = 1 ]; then
  t=$(date +%s%N)
  read -r PLEN <&3 && [ "\${PLEN:-0}" -gt 0 ] || { echo "compute: the caller sent no git objects" >&2; exit 70; }
  head -c "$PLEN" <&3 | git --git-dir="$S" index-pack --stdin >/dev/null || { echo "compute: git objects unpack failed" >&2; exit 70; }
  git --git-dir="$S" update-ref "refs/cw/$H" "$H"
  echo "compute: git: stored $PLEN bytes of new objects in $(ms $t) ms" >&2
fi
if [ -n "$H" ]; then
  t=$(date +%s%N)
  git -c init.defaultBranch=main init -q . || exit 70
  (cd "$S/objects" && { pwd -W 2>/dev/null || pwd; }) > .git/objects/info/alternates
  echo "$H" > .git/shallow
  if [ -n "$BR" ]; then git symbolic-ref HEAD "refs/heads/$BR" && git update-ref "refs/heads/$BR" "$H"; else git update-ref --no-deref HEAD "$H"; fi
  git reset -q --hard || { echo "compute: git checkout of $H failed" >&2; exit 70; }
  ${git?.origin ? `git remote add origin ${shQuote(git.origin)}` : ":"}
  ${git?.user?.name ? `git config user.name ${shQuote(git.user.name)}` : ":"}
  ${git?.user?.email ? `git config user.email ${shQuote(git.user.email)}` : ":"}
  echo "compute: git: checked out \${H:0:9}\${BR:+ on $BR} in $(ms $t) ms" >&2
fi
if [ ${tb} -gt 0 ]; then
  tar -xzf "/tmp/cw-$J.ws.tgz" 2>&1 | grep -v 'in the future' >&2
  [ "\${PIPESTATUS[0]}" = 0 ] || { echo "compute: workspace unpack failed" >&2; exit 70; }
  rm -f "/tmp/cw-$J.ws.tgz"
fi
for f in "\${DEL[@]}"; do rm -f -- "$f"; done
printf '%s\\n' "__CW_\${N}_SYNCED"
T0=
# The tree as synced, in a private index, so what the command changes can be listed after it exits.
if [ -n "$H" ] && [ ${back ? 1 : 0} = 1 ]; then
  cp .git/index "/tmp/cw-$J.idx" 2>/dev/null && T0=$(GIT_INDEX_FILE="/tmp/cw-$J.idx" git add -A . 2>/dev/null && GIT_INDEX_FILE="/tmp/cw-$J.idx" git write-tree 2>/dev/null) || T0=
fi
cd ${shQuote(rel || ".")} 2>/dev/null || { mkdir -p ${shQuote(rel || ".")} && cd ${shQuote(rel || ".")}; }
${DEPS_SH}
dep_start=$(date +%s%N)
deps
cargo_target
dep_ms=$(ms "$dep_start")
${exports}
${PYTHON_SHIM_SH}
export COMPUTE_JOB_ID="$J" PYTHONUNBUFFERED=1
CMD=${shQuote(cmd)}
RUN=(bash -c "$CMD")
${limits ? remotePoolScope(limits) : ""}
cmd_start=$(date +%s%N)
setsid "\${RUN[@]}" </dev/null &
pid=$!
( cat <&3 >/dev/null; kill -TERM -- -"$pid" 2>/dev/null ) >/dev/null 2>&1 &
watcher=$!
statp=
if [ ${stat ? 1 : 0} = 1 ]; then
  ( tk=$(getconf CLK_TCK 2>/dev/null || echo 100)
    while kill -0 "$pid" 2>/dev/null; do
      awk -v g="$pid" -v tk="$tk" -v m="__CW_\${N}_STAT" 'FNR==1 { s=$0; sub(/^.*\\) /,"",s); split(s,f," "); if (f[3]==g) { t+=f[12]+f[13]+f[14]+f[15]; p=FILENAME; sub(/stat$/,"io",p); while ((getline l < p) > 0) if (l ~ /^(rchar|wchar):/) { split(l,a," "); io+=a[2] } close(p) } } END { printf "%s %d %d\\n", m, t*1000/tk, io }' /proc/[0-9]*/stat 2>/dev/null
      sleep 0.5
    done ) &
  statp=$!
fi
wait "$pid"; rc=$?
cmd_ms=$(ms "$cmd_start")
[ -n "$statp" ] && kill "$statp" 2>/dev/null
# times in this shell, not in $(…): a subshell starts with no child CPU of its own.
times > "/tmp/cw-$J.times"; TM=($(cat "/tmp/cw-$J.times")); rm -f "/tmp/cw-$J.times"
kill -KILL -- -"$pid" 2>/dev/null
# Some runtimes (notably Bun on Linux) leave O_NONBLOCK set on the shared stdout/stderr fd after exit,
# which makes the large --out cat below fail with EAGAIN and deadlock against the local receiver waiting for OUTN bytes.
if command -v python3 >/dev/null 2>&1; then
  python3 -c 'import os,fcntl
for fd in (1,2):
 try: fcntl.fcntl(fd,fcntl.F_SETFL,fcntl.fcntl(fd,fcntl.F_GETFL)&~os.O_NONBLOCK)
 except OSError: pass' 2>/dev/null || true
elif command -v perl >/dev/null 2>&1; then
  perl -MFcntl -e 'for(1,2){open my $f,">&=",$_ or next; my $fl=fcntl($f,F_GETFL,0); fcntl($f,F_SETFL,$fl&~O_NONBLOCK) if defined $fl}' 2>/dev/null || true
elif command -v node >/dev/null 2>&1; then
  node -e 'try{process.stdout._handle?.setBlocking?.(true);process.stderr._handle?.setBlocking?.(true)}catch{}' 2>/dev/null || true
fi
OUTN=0
TAR="/tmp/cw-$J.out.tar"
OUTS=(${outs.map(shQuote).join(" ")})
if [ \${#OUTS[@]} -gt 0 ]; then
  shopt -s globstar dotglob
  files=()
  declare -A seen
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
  [ \${#files[@]} -gt 0 ] && tar --no-recursion -cf "$TAR" -- "\${files[@]}"
fi
if [ ${builds.length} -gt 0 ] && [ "$rc" = 0 ]; then
  ${BUILD_BACK_SH}
  : > "/tmp/cw-$J.art"
  ${builds.map((b, i) => `built ${i} ${shQuote(b.dir ?? ".")} ${shQuote(b.manifest ?? "")} ${shQuote(b.typedTargetDir ?? "")} ${shQuote(b.sub)}`).join("\n  ")}
  an=0; ab=0
  while IFS=$'\\t' read -r i w f s p; do an=$((an + 1)); ab=$((ab + s)); done < "/tmp/cw-$J.art"
  if [ $an -gt ${AUTO_BACK_MAX_FILES} ] || [ $ab -gt ${AUTO_BACK_MAX_BYTES} ]; then
    echo "compute: cargo: $an build product(s) ($(( ab / 1000000 )) MB) not brought back (over ${AUTO_BACK_MAX_FILES} files or ${AUTO_BACK_MAX_BYTES / 1e6} MB); name what you need with --out" >&2
  elif [ $an -gt 0 ]; then
    : > "/tmp/cw-$J.art.m"
    while IFS=$'\\t' read -r i w f s p; do
      tar -C "$(dirname "$p")" --transform="flags=r;s,^,.cw-art/$i/," -rf "$TAR" -- "$f" && printf '%s\\t%s\\t%s\\n' "$i" "$w" "$f" >> "/tmp/cw-$J.art.m"
    done < "/tmp/cw-$J.art"
    tar -C /tmp --transform="flags=r;s,^cw-$J.art.m\\$,.cw-art.manifest," -rf "$TAR" "cw-$J.art.m"
    echo "compute: cargo: bringing back $an build product(s), $(( ab / 1000000 )) MB" >&2
  fi
fi
if [ -n "$T0" ]; then
  # Every file the command added or changed that git doesn't ignore, with its blob before the run ("-" if new).
  (
    cd "$D" || exit 0
    GIT_INDEX_FILE="/tmp/cw-$J.idx" git add -A . 2>/dev/null || exit 0
    T1=$(GIT_INDEX_FILE="/tmp/cw-$J.idx" git write-tree 2>/dev/null) || exit 0
    [ "$T1" = "$T0" ] && exit 0
    chg=(); bytes=0
    while IFS= read -r -d '' f; do
      [ -f "$f" ] && [ ! -L "$f" ] || continue
      chg+=("$f"); bytes=$(( bytes + $(stat -c %s -- "$f") ))
    done < <(git diff-tree -r -z --name-only --diff-filter=AM "$T0" "$T1")
    [ \${#chg[@]} -gt 0 ] || exit 0
    if [ \${#chg[@]} -gt ${AUTO_BACK_MAX_FILES} ] || [ $bytes -gt ${AUTO_BACK_MAX_BYTES} ]; then
      echo "compute: \${#chg[@]} changed files ($(( bytes / 1000000 )) MB) not brought back (over ${AUTO_BACK_MAX_FILES} files or ${AUTO_BACK_MAX_BYTES / 1e6} MB); name what you need with --out" >&2
      exit 0
    fi
    for f in "\${chg[@]}"; do printf '%s\\t%s\\n' "$f" "$(git rev-parse -q --verify "$T0:$f" 2>/dev/null || echo -)"; done > "/tmp/cw-$J.manifest"
    tar --no-recursion --transform='flags=r;s,^,.cw-auto/,' -rf "$TAR" -- "\${chg[@]}" &&
      tar -C /tmp --transform="flags=r;s,^cw-$J.manifest\\$,.cw-auto.manifest," -rf "$TAR" "cw-$J.manifest"
  )
fi
[ -s "$TAR" ] && gzip -c "$TAR" > "/tmp/cw-$J.out.tgz" && OUTN=$(stat -c %s "/tmp/cw-$J.out.tgz")
printf '\\n%s %d %d %s %s %s %s\\n' "__CW_\${N}_EXIT" "$rc" "$OUTN" "\${TM[2]:-0m0s}" "\${TM[3]:-0m0s}" "$dep_ms" "$cmd_ms"
if [ "$OUTN" -gt 0 ]; then
  if ! cat "/tmp/cw-$J.out.tgz"; then
    echo "compute: failed streaming --out archive ($OUTN bytes)" >&2
    kill "$watcher" 2>/dev/null
    exit 70
  fi
fi
wait "$watcher"
exit "$rc"
`;
}

/**
 * Splits a byte stream into lines for live display and pulls out the protocol markers.
 * onLine(text) for job output; onHave() / onNeed(tips) say whether the remote's store holds HEAD; onSynced();
 * onExit(rc, outBytes); after EXIT, raw bytes go to onBinary(buf).
 */
export class MarkerStream {
  constructor(nonce, { onLine, onHave, onNeed, onSynced, onExit, onBinary, onStat }) {
    this.have = `__CW_${nonce}_HAVE`;
    this.need = `__CW_${nonce}_NEED`;
    this.synced = `__CW_${nonce}_SYNCED`;
    this.exit = `__CW_${nonce}_EXIT `;
    this.stat = `__CW_${nonce}_STAT `;
    Object.assign(this, { onLine, onHave, onNeed, onSynced, onExit, onBinary, onStat });
    this.buf = Buffer.alloc(0);
    this.binary = false;
    this.pendingBlank = 0;
  }
  push(chunk) {
    if (this.binary) return this.onBinary(chunk);
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    let nl;
    while (!this.binary && (nl = this.buf.indexOf(10)) >= 0) {
      const line = this.buf.subarray(0, nl).toString("utf8").replace(/\r$/, "");
      this.buf = this.buf.subarray(nl + 1);
      this.line(line);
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
      const m = /^(\d+) (\d+)/.exec(text.slice(si + this.stat.length));
      if (m) this.onStat?.({ cpuMs: Number(m[1]), io: Number(m[2]) });
      if (si === 0) return;
      text = text.slice(0, si);
    }
    if (text === this.synced) return this.onSynced?.();
    if (text === this.have) return this.onHave?.();
    if (text === this.need || text.startsWith(`${this.need} `)) return this.onNeed?.(text.slice(this.need.length).split(" ").filter(Boolean));
    if (text.startsWith(this.exit)) {
      const [rcText, nText, ...times] = text.slice(this.exit.length).split(" ");
      const [rc, n] = [Number(rcText), Number(nText)];
      this.cpu = times.length >= 2 ? { userS: bashTime(times[0]), sysS: bashTime(times[1]) } : null;
      if (times.length === 4 && times.slice(2).every(t => /^\d+$/.test(t))) {
        this.depsMs = Number(times[2]);
        this.commandMs = Number(times[3]);
      }
      this.pendingBlank = Math.max(0, this.pendingBlank - 1); // the newline the script put before the marker
      this.flushBlank();
      this.binary = true;
      return this.onExit?.(rc, n);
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
}

/** Seconds from bash `times` ("1m2.345s"); null if it isn't one. */
export function bashTime(t) {
  const m = /^(?:(\d+)m)?(\d+(?:[.,]\d+)?)s$/.exec(String(t));
  return m ? Number(m[1] ?? 0) * 60 + Number(m[2].replace(",", ".")) : null;
}

/** Line splitter for stderr (no markers). */
export function lineSplitter(onLine) {
  let buf = "";
  return {
    push(chunk) {
      buf += chunk.toString("utf8");
      let i;
      while ((i = buf.search(/\r?\n|\r/)) >= 0) {
        onLine(buf.slice(0, i));
        buf = buf.slice(i + (buf[i] === "\r" && buf[i + 1] === "\n" ? 2 : 1));
      }
    },
    end() {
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
 * Returns { code, syncMs, runMs, outTgz }.
 */
export async function runOverSsh({ id, sshArgs, script, tgz, env, signal, out, err, onSynced, onHave, onNeed, onStat, transport, mux }) {
  const directTransport = transport ?? ["ssh"];
  // The script goes first on stdin, not on the command line: Windows cuts a command line at 8191 characters.
  const scriptBytes = Buffer.from(script, "utf8");
  const remote = `f=/tmp/cw-${id}.sh; head -c ${scriptBytes.length} > $f && exec bash $f`;
  const nonce = script.match(/N='([^']+)'/)[1];

  const runAttempt = (spawnChild, fallbackBeforeSynced) =>
    new Promise((resolve) => {
      const t0 = performance.now();
      let syncMs = null;
      let runStart = null;
      let rc = null;
      let outN = 0;
      const outChunks = [];
      let outLen = 0;
      let synced = false;
      let settled = false;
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
        if (rc !== null && outLen >= outN) child.stdin.end();
      };
      const ms = new MarkerStream(nonce, {
        onLine: emitOut,
        onStat,
        onHave,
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
          onSynced?.(syncMs);
        },
        onExit: (code, n) => {
          rc = code;
          outN = n;
          finishIfDone();
        },
        onBinary: (b) => {
          outChunks.push(b);
          outLen += b.length;
          finishIfDone();
        },
      });
      const es = lineSplitter(emitErr);
      child.stdout.on("data", (c) => ms.push(c));
      child.stderr.on("data", (c) => es.push(c));
      child.stdin.on("error", () => {});
      child.stdin.write(scriptBytes);
      if (tgz?.length) child.stdin.write(tgz);
      const onAbort = () => child.kill();
      signal?.addEventListener("abort", onAbort, { once: true });
      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        ms.end();
        es.end();
        if (fallbackBeforeSynced && !synced && rc === null && !signal?.aborted) {
          resolve({ fallback: true });
          return;
        }
        flushPending();
        resolve({
          code: rc ?? (signal?.aborted ? 130 : code === 255 ? 69 : code ?? 1),
          transportCode: code,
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
        resolve({ code: 69, syncMs, runMs: null, outTgz: null });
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

  if (muxHost) {
    const remoteBash = muxOpts?.bash || "bash";
    const muxRes = await runAttempt(
      () => spawnViaMux({ ...muxOpts, host: muxHost, argv: [remoteBash, "-c", remote], signal }),
      true,
    );
    if (!muxRes.fallback) return muxRes;
  }

  if (isUnmockedRealSsh) {
    assertCloudAllowed("ssh", Array.isArray(sshArgs) ? sshArgs.join(" ") : "", guardEnv);
  }

  return runAttempt(
    () => spawn(directTransport[0], [...directTransport.slice(1), ...sshArgs, remote], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env }),
    false,
  );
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

export function runLocal({ cmd, cwd, env, signal, out, err, onSpawn }) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const isWin = process.platform === "win32";
    const bash = isWin ? windowsBash() : "bash";
    const child = !bash
      ? spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", cmd], { cwd, env, windowsHide: true, windowsVerbatimArguments: true, stdio: ["ignore", "pipe", "pipe"] })
      : spawn(bash, ["-c", cmd], { cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], detached: !isWin });
    if (child.pid) onSpawn?.(child.pid);
    const os_ = lineSplitter(out);
    const es = lineSplitter(err);
    child.stdout.on("data", (c) => os_.push(c));
    child.stderr.on("data", (c) => es.push(c));
    const onAbort = () => {
      if (isWin) spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" });
      else {
        try {
          process.kill(-child.pid, "SIGTERM");
        } catch {}
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.on("close", (code) => {
      signal?.removeEventListener("abort", onAbort);
      os_.end();
      es.end();
      resolve({ code: signal?.aborted ? 130 : code ?? 1, syncMs: 0, runMs: performance.now() - t0, outTgz: null });
    });
    child.on("error", (e) => {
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
    ["REBASE_HEAD", "git rebase in progress (REBASE_HEAD)"],
    ["rebase-merge", "git rebase in progress"],
    ["rebase-apply", "git rebase in progress"],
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
        if (!b || !name || name.includes("/") || !existsSync(from)) continue;
        const ws = path.resolve(root, wsRel ?? ".");
        if (!b.localTargetDir && ws !== path.resolve(root) && !ws.startsWith(path.resolve(root) + path.sep)) continue;
        const to = path.join(b.localTargetDir ?? path.join(ws, "target"), ...b.local.split("/"), name);
        try {
          mkdirSync(path.dirname(to), { recursive: true });
          copyFileSync(from, to);
          built.push({ path: to, bytes: statSync(to).size });
        } catch (e) {
          // A running .exe is locked on Windows: keep the new one beside it rather than lose it.
          const saved = path.join(conflictDir ?? path.join(os.tmpdir(), "compute-kept"), "built", name);
          mkdirSync(path.dirname(saved), { recursive: true });
          copyFileSync(from, saved);
          kept.push({ path: to, saved, reason: `could not write it (${e.code ?? e.message})` });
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

/** Unpack a tar.gz of --out files into dest; returns the list of paths written. */
export function extractOutputs(tgz, dest) {
  return new Promise((resolve, reject) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "compute-out-"));
    const file = path.join(dir, "out.tgz");
    writeFileSync(file, tgz);
    const sysTar = process.platform === "win32" ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";
    const child = spawn(sysTar, ["-xvzf", file, "-C", dest], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let listing = "";
    child.stdout.on("data", (c) => (listing += c));
    child.stderr.on("data", (c) => (listing += c));
    child.on("close", (code) => {
      rmSync(dir, { recursive: true, force: true });
      const files = listing
        .split(/\r?\n/)
        .map((l) => l.replace(/^x /, "").trim())
        .filter((l) => l && !l.endsWith("/") && !/^tar:/.test(l));
      code === 0 ? resolve(files) : reject(new Error(`tar exited ${code}: ${listing.slice(0, 300)}`));
    });
  });
}
