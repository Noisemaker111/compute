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
# Usage (run as non-root worker user, e.g. t3worker, with sudo -n for apt/systemd linger):
#   bash t3-worker-bootstrap.sh [--label cloud-worker-1] [--port 3773] [--repos "owner/repo1 owner/repo2"]
set -euo pipefail

LABEL="cloud-worker-1"
PORT="3773"
REPOS=""
while [ $# -gt 0 ]; do
  case "$1" in
    --label) LABEL="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --repos) REPOS="$2"; shift 2 ;;
    *) echo "unknown flag: $1" >&2; exit 2 ;;
  esac
done

say() { printf '[t3-worker-bootstrap] %s\n' "$*"; }

# 1. Base packages & Node 24 / Bun / GitHub CLI
say "1/6 base packages, git, ripgrep, gh, bun"
if command -v apt-get >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
  sudo -n apt-get update -qq
  sudo -n apt-get install -y -qq curl git gh ripgrep jq build-essential pkg-config libssl-dev ca-certificates unzip sqlite3 >/dev/null
fi
if ! command -v bun >/dev/null 2>&1; then
  curl -fsSL https://bun.sh/install | bash
fi
export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH"

# 2. T3 Code CLI + loopback-only systemd user service
say "2/6 T3 Code CLI & loopback-only service (127.0.0.1:$PORT)"
if ! command -v t3 >/dev/null 2>&1; then
  curl -fsSL https://t3.codes/install.sh | sh
fi
mkdir -p "$HOME/.t3"
cat > "$HOME/.t3/service.env" <<EOF
T3CODE_HOST=127.0.0.1
T3CODE_PORT=$PORT
T3CODE_LAN=false
EOF
chmod 600 "$HOME/.t3/service.env"
t3 environment name "$LABEL" || true
if sudo -n true 2>/dev/null; then
  sudo -n loginctl enable-linger "$(id -un)" || true
  sudo -n t3 browser setup || true
fi
t3 service install || true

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
      t3 project add "$HOME/Projects/$name" || true
    fi
  done
fi

say "Bootstrap complete. T3 binds only to 127.0.0.1:$PORT. Pair from Jon's PC via SSH/Boat tunnel + t3 environment link --from - --access full-access."
