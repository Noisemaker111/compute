#!/usr/bin/env bash
# t3-worker-bootstrap.sh — Provision ANY Ubuntu/Debian Linux host (GCP Spot, Boat.dev, Linveo, OVH, Hop One, or any VPS)
# as an isolated, zero-public-port T3 Code cloud worker host with Spot/idle work-preservation checkpoints.
#
# Security & privacy guarantees:
#   - T3 server binds strictly to 127.0.0.1:3773 (ZERO public ports). The desktop PC reaches it over SSH -L or `boat forward`.
#   - NEVER copies the PC's statev2.sqlite, private quote lists, Chrome profiles, or logs.
#   - Official unmodified agent CLIs only: never wraps or proxies Google's signed `agy` binary.
#   - Preemption / idle-stop checkpoint script commits dirty worktrees to `wip/cloud/<host>/<branch>` on origin
#     (never pushes to main) and flushes SQLite WAL before shutdown so zero work is lost.
#
# Usage (run as the non-root worker user, with sudo -n for apt/systemd linger):
#   bash t3-worker-bootstrap.sh [--label cloud-worker-1] [--port 3773] [--repos "owner/repo1 owner/repo2"]
#     [--custom-server-dir /path/to/t3code-custom/apps/server] [--door-runner door-runner]
# Custom builds need installed dependencies for the worker's Linux architecture/libc.
# --custom-server-dir also accepts the checkout root. Set up the door runner SSH alias separately.
set -euo pipefail

LABEL="cloud-worker-1"
PORT="3773"
REPOS=""
CUSTOM_SERVER_DIR=""
DOOR_RUNNER_ALIAS=""
say() { printf '[t3-worker-bootstrap] %s\n' "$*"; }
die() { say "$*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  [ $# -ge 2 ] && [[ $2 != --* ]] && [ -n "$2" ] || die "Missing value for $1"
  case "$1" in
    --label) LABEL="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --repos) REPOS="$2"; shift 2 ;;
    --custom-server-dir) CUSTOM_SERVER_DIR="$2"; shift 2 ;;
    --door-runner) DOOR_RUNNER_ALIAS="$2"; shift 2 ;;
    *) echo "unknown flag: $1" >&2; exit 2 ;;
  esac
done

[[ $PORT =~ ^[1-9][0-9]{0,4}$ ]] && (( PORT <= 65535 )) || die "Invalid port"
[[ -z $DOOR_RUNNER_ALIAS || $DOOR_RUNNER_ALIAS =~ ^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$ ]] || die "Expected an SSH alias for --door-runner"
if [ -n "$CUSTOM_SERVER_DIR" ]; then
  [ ! -d "$CUSTOM_SERVER_DIR/apps/server" ] || CUSTOM_SERVER_DIR="$CUSTOM_SERVER_DIR/apps/server"
  [ -f "$CUSTOM_SERVER_DIR/package.json" ] && [ -f "$CUSTOM_SERVER_DIR/dist/bin.mjs" ] ||
    die "Expected a built apps/server directory (package.json and dist/bin.mjs)"
  CUSTOM_SERVER_DIR=$(realpath "$CUSTOM_SERVER_DIR")
fi
export PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH"
mkdir -p "$HOME/.local/bin"
SUDO=()
if command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
  SUDO=(sudo -n)
fi

# This host can also have a separate service account. Never follow it for worker state.
SHARED_ID=/srv/t3/.t3/userdata/environment-id
T3_HOME="$HOME/.t3"
WORKER_ID="$T3_HOME/userdata/environment-id"
[ "$(realpath -m "$WORKER_ID")" != "$("${SUDO[@]}" realpath -m "$SHARED_ID")" ] ||
  die "Worker state resolves to the separate service account; use a dedicated worker home"
SHARED_ID_EXISTS=false
if "${SUDO[@]}" test -f "$SHARED_ID"; then
  say "CHECK WARNING: another user directory already has an environment ID; checking for a distinct worker ID" >&2
  SHARED_ID_EXISTS=true
elif [ -d /srv/t3 ] && [ ! -x /srv/t3/.t3/userdata ] && [ ${#SUDO[@]} -eq 0 ]; then
  say "CHECK WARNING: cannot inspect the separate service account's state; never copy its environment ID" >&2
fi
mkdir -p "$T3_HOME/userdata"
[ -O "$T3_HOME" ] && [ -O "$T3_HOME/userdata" ] || die "Worker must own its T3 data directories"
if [ ! -e "$WORKER_ID" ] && [ ! -L "$WORKER_ID" ]; then
  # Create once, before launching either CLI; preserve this worker's own pairing on reruns.
  (umask 077; set -o noclobber; cat /proc/sys/kernel/random/uuid > "$WORKER_ID")
fi
assert_worker_id() {
  [ ! -L "$WORKER_ID" ] && [ -f "$WORKER_ID" ] && [ -O "$WORKER_ID" ] || die "Expected a worker-owned environment ID file"
  local worker_id
  worker_id=$(<"$WORKER_ID")
  [[ $worker_id =~ ^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$ ]] || die "Invalid worker environment ID"
  if $SHARED_ID_EXISTS; then
    local shared_id
    shared_id=$("${SUDO[@]}" cat "$SHARED_ID") || die "Could not check the separate service account's environment ID"
    [ "$worker_id" != "$shared_id" ] || die "Duplicate environment ID; use a fresh, dedicated worker data directory"
  fi
}
assert_worker_id
INITIAL_WORKER_ID=$(<"$WORKER_ID")

# 1. Base packages & Node 24 / Bun / GitHub CLI
say "1/6 base packages, git, ripgrep, gh, bun"
if command -v apt-get >/dev/null 2>&1 && [ ${#SUDO[@]} -gt 0 ]; then
  sudo -n apt-get update -qq
  sudo -n apt-get install -y -qq curl git gh ripgrep jq build-essential pkg-config libssl-dev ca-certificates unzip sqlite3 >/dev/null
fi
if ! command -v bun >/dev/null 2>&1; then
  curl -fsSL https://bun.sh/install | bash
fi

if [ -n "$CUSTOM_SERVER_DIR$DOOR_RUNNER_ALIAS" ]; then
  export PATH="$HOME/.local/share/t3-worker-node/node_modules/.bin:$PATH"
  if ! node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 24 || major === 24 && minor >= 10 ? 0 : 1)' 2>/dev/null; then
    if ! command -v npm >/dev/null 2>&1 && command -v apt-get >/dev/null 2>&1 && [ ${#SUDO[@]} -gt 0 ]; then
      sudo -n apt-get install -y -qq npm >/dev/null
    fi
    command -v npm >/dev/null 2>&1 || die "Install Node 24.10+ or npm to provision it"
    npm install --prefix "$HOME/.local/share/t3-worker-node" --no-audit --no-fund node@24
  fi
  NODE=$(command -v node)
fi

install_custom_server() (
  local dest="$HOME/.local/lib/t3-custom-server" stage
  [ "$CUSTOM_SERVER_DIR" != "$(realpath -m "$dest")" ] || die "Pass the build directory, not the installed server directory"
  mkdir -p "$(dirname "$dest")"
  stage=$(mktemp -d "$dest.stage.XXXXXX")
  trap 'rm -rf -- "$stage" "$stage.wrapper"' EXIT
  "$NODE" - "$CUSTOM_SERVER_DIR" "$stage" <<'JS'
const fs = require('node:fs');
const path = require('node:path');
const [source, stage] = process.argv.slice(2);
const externals = ['@ff-labs/fff-node', 'ffi-rs', 'koffi', 'node-pty', 'proper-lockfile', 'undici'];
const manifest = dir => JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
const store = path.join(stage, 'node_modules', '.bootstrap-packages');
const copied = new Map();

// Resolve from the real package directory, so hoisted, nested and Bun symlinked installs work.
function resolvePackage(from, name) {
  for (let dir = from; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'node_modules', name);
    if (fs.existsSync(path.join(candidate, 'package.json'))) return fs.realpathSync(candidate);
    if (dir === path.dirname(dir)) return undefined;
  }
}

function linkDependency(from, to, name, optional = false) {
  const src = resolvePackage(from, name);
  if (!src) {
    if (optional) return; // Native packages list binaries for multiple platforms.
    throw new Error(`Missing installed runtime dependency ${name} (from ${from})`);
  }
  if (!copied.has(src)) {
    const dest = path.join(store, String(copied.size));
    copied.set(src, dest); // A dependency cycle can link back to this copy.
    fs.cpSync(src, dest, {
      recursive: true, dereference: true,
      filter: file => file !== path.join(src, 'node_modules'),
    });
    const pkg = manifest(src);
    const deps = { ...pkg.peerDependencies, ...pkg.dependencies, ...pkg.optionalDependencies };
    for (const dep of Object.keys(deps)) {
      const optional = Object.hasOwn(pkg.optionalDependencies ?? {}, dep) ||
        (!Object.hasOwn(pkg.dependencies ?? {}, dep) && pkg.peerDependenciesMeta?.[dep]?.optional === true);
      linkDependency(src, dest, dep, optional);
    }
  }
  const link = path.join(to, 'node_modules', name);
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(path.relative(path.dirname(link), copied.get(src)), link);
}

fs.copyFileSync(path.join(source, 'package.json'), path.join(stage, 'package.json'));
fs.cpSync(path.join(source, 'dist'), path.join(stage, 'dist'), {
  recursive: true, dereference: true, filter: file => !file.endsWith('.map'),
});
for (const name of externals) linkDependency(source, stage, name);
JS
  # Catch missing or wrong-platform native binaries before replacing the working install.
  (cd "$stage" && "$NODE" --input-type=module -e 'for (const name of ["@ff-labs/fff-node", "ffi-rs", "koffi", "node-pty", "proper-lockfile", "undici"]) await import(name)')
  "$NODE" "$stage/dist/bin.mjs" --version
  rm -rf -- "$dest"
  mv -T -- "$stage" "$dest"
  printf '#!/usr/bin/env bash\nexec %q %q "$@"\n' "$NODE" "$dest/dist/bin.mjs" > "$stage.wrapper"
  install -m 755 "$stage.wrapper" "$HOME/.local/bin/t3"
)

configure_door() {
  local door_dir="$HOME/.door" door_source="" file
  mkdir -p -m 700 "$door_dir"
  (umask 077; printf '{"runner":"%s","runners":["%s"]}\n' "$DOOR_RUNNER_ALIAS" "$DOOR_RUNNER_ALIAS" > "$door_dir/config.json")
  chmod 600 "$door_dir/config.json"
  if command -v door >/dev/null 2>&1; then
    say "Door runner configured; using the installed door wrapper"
    return
  fi
  if [ -n "$CUSTOM_SERVER_DIR" ]; then
    door_source=$(git -C "$CUSTOM_SERVER_DIR" rev-parse --show-toplevel 2>/dev/null) || door_source=""
  fi
  if [ -n "$door_source" ] && git -C "$door_source" cat-file -e HEAD:tools/door/door.mjs 2>/dev/null; then
    mkdir -p "$door_dir/tools/door"
    # Copy only these committed runner tools. Never copy a workstation's door or privacy config.
    for file in door.mjs setup-runner.sh runner-guard.sh; do
      if git -C "$door_source" cat-file -e "HEAD:tools/door/$file" 2>/dev/null; then
        git -C "$door_source" show "HEAD:tools/door/$file" > "$door_dir/tools/door/$file"
      fi
    done
    printf '#!/usr/bin/env bash\nexec %q %q "$@"\n' "$NODE" "$door_dir/tools/door/door.mjs" > "$HOME/.local/bin/door"
    chmod 755 "$HOME/.local/bin/door"
  else
    say 'Door runner configured. Install the committed tools/door files under ~/.door and add an executable ~/.local/bin/door Bash wrapper:'
    printf 'exec %q "$HOME/.door/tools/door/door.mjs" "$@"\n' "$NODE"
  fi
}

# 2. T3 Code CLI + loopback-only systemd user service
say "2/6 T3 Code CLI & loopback-only service (127.0.0.1:$PORT)"
cat > "$T3_HOME/service.env" <<EOF
T3CODE_HOST=127.0.0.1
T3CODE_PORT=$PORT
T3CODE_LAN=false
T3CODE_TAILSCALE_SERVE=false
EOF
chmod 600 "$T3_HOME/service.env"
if [ -n "$CUSTOM_SERVER_DIR" ]; then
  install_custom_server
elif ! command -v t3 >/dev/null 2>&1; then
  curl -fsSL https://t3.codes/install.sh | sh
fi
t3 environment name --base-dir "$T3_HOME" "$LABEL"
if [ ${#SUDO[@]} -gt 0 ]; then
  sudo -n loginctl enable-linger "$(id -un)"
  sudo -n "$(command -v t3)" browser setup || say "Browser setup skipped; run t3 browser setup if needed"
fi
if [ -n "$CUSTOM_SERVER_DIR" ]; then
  # The stock service installer targets the stock launcher. Run the staged build directly.
  # Keep the foreground CLI's info-level startup pairing URL out of the journal.
  mkdir -p "$HOME/.config/systemd/user"
  cat > "$HOME/.config/systemd/user/t3code.service" <<EOF
[Unit]
Description=T3 Code custom worker

[Service]
EnvironmentFile=%h/.t3/service.env
Environment="PATH=%h/.local/bin:%h/.bun/bin:/usr/local/bin:/usr/bin:/bin"
WorkingDirectory=%h
ExecStart=%h/.local/bin/t3 --no-browser --log-level warning --base-dir "%h/.t3" --host 127.0.0.1 --port $PORT
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable t3code.service
else
  t3 service install --base-dir "$T3_HOME"
fi
systemctl --user restart t3code.service
assert_worker_id
[ "$(<"$WORKER_ID")" = "$INITIAL_WORKER_ID" ] || die "The worker environment ID changed during service setup"
if [ -n "$DOOR_RUNNER_ALIAS" ]; then configure_door; fi

# 3. Official, unmodified agent provider CLIs (zero wrappers/proxies; sign in separately per provider rules)
say "3/6 official provider CLIs (claude, codex, opencode; agy managed natively by T3)"
if ! command -v claude >/dev/null 2>&1; then
  curl -fsSL https://claude.ai/install.sh | sh || say "claude install skipped (install manually if needed)"
fi
if command -v npm >/dev/null 2>&1; then
  command -v codex >/dev/null 2>&1 || npm install -g @openai/codex >/dev/null 2>&1 || true
  command -v opencode >/dev/null 2>&1 || npm install -g @opencode/cli >/dev/null 2>&1 || true
fi
# NOTE: Antigravity (`agy`) must ONLY be installed as Google's official signed binary (via T3 Settings -> Providers ->
# Antigravity managed runtime or Google's official Linux installer) — NEVER through any proxy or wrapper.

# 4. Spot preemption & shutdown work-preservation checkpoint script
say "4/6 installing Spot/idle-stop worktree checkpoint script"
mkdir -p "$HOME/.local/bin" "$HOME/.config/systemd/user"
cat > "$HOME/.local/bin/t3-worker-checkpoint.sh" <<'EOF'
#!/usr/bin/env bash
# Commits & pushes any dirty or unpushed worktree branches to refs/heads/wip/cloud/<host>/<branch> (never main),
# then checkpoints T3's SQLite WAL so a Spot preemption or idle-stop loses zero work.
set -euo pipefail
HOST_TAG=$(hostname -s 2>/dev/null || echo cloud)
STAMP=$(date -u +%Y%m%dT%H%M%SZ)

checkpoint_repo() {
  local dir="$1"
  [ -e "$dir/.git" ] || return 0
  local branch
  branch=$(git -C "$dir" rev-parse --abbrev-ref HEAD 2>/dev/null || echo "")
  [ -n "$branch" ] && [ "$branch" != "HEAD" ] && [ "$branch" != "main" ] && [ "$branch" != "master" ] || return 0
  local dirty
  dirty=$(git -C "$dir" status --porcelain 2>/dev/null || true)
  local ahead
  ahead=$(git -C "$dir" rev-list --count "@{u}..HEAD" 2>/dev/null || echo "1")
  if [ -z "$dirty" ] && [ "$ahead" = "0" ]; then
    return 0
  fi
  local wip_ref="refs/heads/wip/cloud/${HOST_TAG}/${branch//\//-}"
  if [ -n "$dirty" ]; then
    # Detached WIP tree commit without mutating the worker's index or branch HEAD
    local tmp_idx
    tmp_idx=$(mktemp)
    trap 'rm -f "$tmp_idx"' RETURN
    cp -f "$(git -C "$dir" rev-parse --git-path index)" "$tmp_idx" 2>/dev/null || true
    GIT_INDEX_FILE="$tmp_idx" git -C "$dir" add -A >/dev/null 2>&1 || true
    local tree parent commit
    tree=$(GIT_INDEX_FILE="$tmp_idx" git -C "$dir" write-tree 2>/dev/null || true)
    parent=$(git -C "$dir" rev-parse HEAD 2>/dev/null || true)
    if [ -n "$tree" ] && [ -n "$parent" ]; then
      commit=$(printf 'wip checkpoint (%s %s)\n' "$HOST_TAG" "$STAMP" | git -C "$dir" commit-tree "$tree" -p "$parent" 2>/dev/null || true)
      [ -n "$commit" ] && (git -C "$dir" push origin "${commit}:${wip_ref}" --force-with-lease 2>/dev/null || git -C "$dir" push origin "${commit}:${wip_ref}" --force 2>/dev/null || true)
    fi
    rm -f "$tmp_idx"
  else
    git -C "$dir" push origin "HEAD:${wip_ref}" --force 2>/dev/null || true
  fi
}

for root in "$HOME/.t3/worktrees" "$HOME/Projects"; do
  [ -d "$root" ] || continue
  while IFS= read -r gitdir; do
    checkpoint_repo "$(dirname "$gitdir")" || true
  done < <(find "$root" -maxdepth 4 -name .git 2>/dev/null)
done

# Flush T3 SQLite WAL cleanly if present
DB="$HOME/.t3/userdata/statev2.sqlite"
if [ -f "$DB" ] && command -v sqlite3 >/dev/null 2>&1; then
  sqlite3 "$DB" "PRAGMA wal_checkpoint(TRUNCATE);" >/dev/null 2>&1 || true
fi
EOF
chmod +x "$HOME/.local/bin/t3-worker-checkpoint.sh"

# 5. Periodic 5-min checkpoint timer + GCE Spot preemption event watcher unit (blocking HTTP long-poll, no sleep loop)
say "5/6 installing periodic checkpoint timer and preemption event watcher"
cat > "$HOME/.config/systemd/user/t3-worker-checkpoint.service" <<'EOF'
[Unit]
Description=Checkpoint dirty cloud T3 worktrees to origin wip/cloud/*

[Service]
Type=oneshot
ExecStart=%h/.local/bin/t3-worker-checkpoint.sh
EOF

cat > "$HOME/.config/systemd/user/t3-worker-checkpoint.timer" <<'EOF'
[Unit]
Description=Checkpoint cloud T3 worktrees every 5 minutes

[Timer]
OnBootSec=3min
OnUnitActiveSec=5min
Persistent=true

[Install]
WantedBy=timers.target
EOF

cat > "$HOME/.local/bin/t3-worker-preempt-watch.sh" <<'EOF'
#!/usr/bin/env bash
# Blocks on GCP metadata server's HTTP long-poll for Spot preemption notice (30 s warning) and runs checkpoint + stop.
# Exits cleanly on non-GCP hosts; systemd Restart=on-failure handles transient metadata reconnects without a sleep loop.
set -euo pipefail
URL="http://metadata.google.internal/computeMetadata/v1/instance/preempted?wait_for_change=true"
ans=$(curl -fsS --max-time 3600 -H "Metadata-Flavor: Google" "$URL")
if [ "$ans" = "TRUE" ]; then
  "$HOME/.local/bin/t3-worker-checkpoint.sh" || true
  systemctl --user stop t3code.service || true
fi
EOF
chmod +x "$HOME/.local/bin/t3-worker-preempt-watch.sh"

cat > "$HOME/.config/systemd/user/t3-worker-preempt.service" <<'EOF'
[Unit]
Description=Watch GCP Spot preemption event and checkpoint worktrees before shutdown

[Service]
Type=simple
ExecStart=%h/.local/bin/t3-worker-preempt-watch.sh
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload || true
systemctl --user enable --now t3-worker-checkpoint.timer || true
if curl -fsS --max-time 1 -H "Metadata-Flavor: Google" http://metadata.google.internal/computeMetadata/v1/instance/id >/dev/null 2>&1; then
  systemctl --user enable --now t3-worker-preempt.service || true
fi

# 6. Optional repo cloning & T3 project registration
say "6/6 ready"
if [ -n "$REPOS" ]; then
  mkdir -p "$HOME/Projects"
  for repo in $REPOS; do
    name="${repo##*/}"
    if [ ! -d "$HOME/Projects/$name/.git" ]; then
      gh repo clone "$repo" "$HOME/Projects/$name" || true
    fi
    if [ -d "$HOME/Projects/$name/.git" ]; then
      t3 project add --base-dir "$T3_HOME" "$HOME/Projects/$name" || true
    fi
  done
fi

say "Bootstrap complete. T3 binds only to 127.0.0.1:$PORT. Pair from the controller via SSH/Boat tunnel + t3 environment link --from - --access full-access."
