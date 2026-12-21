#!/usr/bin/env bash
# door-cutover: moves every job a retiring box does (cutover-roles.mjs lists them) off it, inside the box's exit window
# (retired-hosts.mjs: from 48 h to 24 h before its paid term ends; it refuses earlier), and checks each answers after.
#
#   bash tools/compute-pool/door-cutover.sh <retiring ssh alias> [--dry-run] [--ark-home <admin ssh alias>] [--force]
#
# --dry-run: any day, changes nothing. Prints the window, the steps, the copy the ARK move makes, and every role with its
#   new home and answer check, each check run against what answers for it today (exit 1 if one does not).
# --ark-home: where OpenARK's test work goes (in-game proof, parity, coverage, Vigil's shadow; default the GCP door VM,
#   inside GCP's $3/day cap). A dedicated box is new spend: it must exist and the owner must have said yes before it is
#   named here. Never the live game host: OpenARK refuses it for every test target.
#
# 1. compute gcp door up: the VM from the warm snapshot (its ~/door clones, slots and caches), the ssh alias at its IP.
# 2. door setup-runner, then door seed in every ~/Projects checkout whose trunk has a door.json (trunk moved since the
#    snapshot, or GitHub rewrote its history).
# 3. OpenARK's test host on the ARK home: an `ark` user (/srv/ark), Wine 9 and xvfb; /srv/ark copied from the old box
#    (build outputs and the three secret files stay behind); Vigil's shadow stopped there and started here; the
#    ark-test ssh alias (user ark on the ARK home). The fleet telemetry prober (code, outage history, user unit) moves
#    to the door VM.
# 4. ~/.door/config.json runners -> [gcp-door, boat:door-runner]; machines.json door-runner -> gcp-door, pool-box
#    dropped; ~/.openark/hosts.json ingame and offbox -> ark-test; fleet.local.json prober.ssh -> gcp-door; the old
#    box's fleet worker stopped (its `retired` marker keeps it stopped across reboots) and its Caddy stopped.
# 5. cutover-roles.mjs --after (every role answers at its new home), then retired-hosts.mjs: both must pass.
# 6. The in-game proof's cheapest real probe on the new test host (cold Wine client ~730 s; it leaves the client warm).
# Measured 2026-12-21 on the disk the snapshot holds (door --no-land, one source file touched): hq 3.4 s, customize 3.2 s,
# rust-craft 9.3 s, loot-run 3.2 s, vigil 3.3 s, jonpatch 3.4 s, tokens-and-context 3.9 s, compute 18.9 s,
# mc-client-hyper 17.7 s, OpenARK 22.9 s, t3code-custom 7.5 s, ettin 5.7 s; a real tokens-and-context landing 7.1 s.
# The ARK copy (rsync -n on the old box, 2026-12-21): ~41 GB in ~251k files, 26 GB of it the ASE server tree. Never
# rehearsed: rehearsing needs the door VM running (retired-hosts fails that before the window) or a new box.
set -euo pipefail
old=${1:?usage: door-cutover.sh <retiring ssh alias> [--dry-run] [--ark-home <admin ssh alias>] [--force]}
shift
force= dry= ark_home=gcp-door
while [ $# -gt 0 ]; do
  case $1 in
    --force) force=1 ;;
    --dry-run) dry=1 ;;
    --ark-home) ark_home=${2:?--ark-home needs an ssh alias}; shift ;;
    *) echo "door-cutover: unknown argument $1" >&2; exit 2 ;;
  esac
  shift
done
here=$(cd "$(dirname "$0")/../.." && pwd)
new=gcp-door
ark=ark-test
t0=$(date +%s)
say() { printf 'door-cutover: %s\n' "$*"; }
# What of /srv/ark stays behind: build outputs the OpenARK repo rebuilds, package caches, the secrets (copied only
# where Jon approves), and ~/.ssh (the new login's keys are the ARK home's own, set up before the copy).
ark_excludes=(--exclude='/dev-build*' --exclude=/release-build --exclude=/release-target --exclude=/gate-build --exclude=/cache
  --exclude=/.cache --exclude=/.npm --exclude=/.kache-ipc --exclude=/.ssh
  --exclude=/first-passwords.txt --exclude=/google-oauth.json --exclude=/pelican-api.json)
# Runs `ssh <host> sudo -u ark systemctl --user <args>`: the ark user's units, from the admin login.
ark_user_ctl() { local host=$1; shift; ssh -o BatchMode=yes -o ConnectTimeout=10 "$host" "sudo -n -u ark XDG_RUNTIME_DIR=/run/user/\$(id -u ark) systemctl --user $*"; }
# Writes (or rewrites) a whole Host block in ~/.ssh/config.
ssh_alias() {
  node -e '
    const fs = require("fs"), f = require("os").homedir() + "/.ssh/config", [alias, ip, user, key] = process.argv.slice(1);
    let t = fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "";
    const block = `Host ${alias}\n    HostName ${ip}\n    User ${user}\n    IdentityFile ${key}\n    IdentitiesOnly yes\n    StrictHostKeyChecking accept-new\n`;
    const re = new RegExp(`^Host ${alias}\\s*\\n(?:[ \\t]+.*\\n?)*`, "m");
    t = re.test(t) ? t.replace(re, block) : `${t.replace(/\n*$/, "\n")}\n${block}`;
    fs.writeFileSync(f, t);
  ' "$@"
}

if [ -n "$dry" ]; then
  node "$here/tools/compute-pool/retired-hosts.mjs" --json > "${TMPDIR:-/tmp}/door-cutover-check.json" || true
  node -e '
    const v = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const r = v.rows.find((x) => x.host === process.argv[2]);
    if (!r) console.log(`door-cutover: ${process.argv[2]} is not a retiring host in hosts.json`);
    else console.log(`door-cutover: dry run, nothing changes. ${r.host} is paid to ${r.cancelDate}; the cutover may run from ${r.exitOpens} to ${r.deadline} (now ${new Date().toISOString().slice(0, 16).replace("T", " ")}Z${Date.now() < Date.parse(r.exitOpens.replace(" ", "T")) ? ": a real run refuses until then" : ""})`);
  ' "${TMPDIR:-/tmp}/door-cutover-check.json" "$old"
  say "steps: 1 the GCP door VM (~224 s from the snapshot), 2 setup-runner and seeds (~100 s + 1-2 min), 3 OpenARK's test host and Vigil's shadow on $ark_home, 4 roles, 5 answer checks and retired-hosts, 6 the in-game proof (~730 s cold)"
  node "$here/tools/compute.mjs" gcp door status 2>/dev/null | sed 's/^/door-cutover: door VM now: /' || true
  say "the ARK copy, measured on $old now (rsync -n, writes nothing):"
  ssh -o BatchMode=yes -o ConnectTimeout=10 "$old" "sudo -n ionice -c3 nice rsync -aHn --stats $(printf '%q ' "${ark_excludes[@]}") /srv/ark/ /nonexistent-door-cutover-estimate/ 2>&1 | grep -E 'Number of files:|Total transferred file size'" | sed 's/^/door-cutover:   /' || say "  could not measure it (ssh or sudo on $old)"
  echo
  exec node "$here/tools/compute-pool/cutover-roles.mjs" "$old" --ark-home "$ark_home"
fi

if [ -z "$force" ]; then
  node "$here/tools/compute-pool/retired-hosts.mjs" --json > "${TMPDIR:-/tmp}/door-cutover-check.json" || true
  node -e '
    const v = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const r = v.rows.find((x) => x.host === process.argv[2]);
    if (!r) { console.error(`door-cutover: ${process.argv[2]} is not a retiring host in hosts.json`); process.exit(2); }
    const opens = Date.parse(r.exitOpens.replace(" ", "T"));
    if (Date.now() < opens) { console.error(`door-cutover: ${r.host} is paid to ${r.cancelDate}; its exit window opens ${r.exitOpens}. Use it until then (--dry-run shows the plan; --force overrides).`); process.exit(2); }
  ' "${TMPDIR:-/tmp}/door-cutover-check.json" "$old"
fi

say "1/6 the GCP door VM"
ip=$(node "$here/tools/compute.mjs" gcp door up --json | node -e 'let s="";process.stdin.on("data",(c)=>(s+=c)).on("end",()=>process.stdout.write(JSON.parse(s).ip||""))')
[ -n "$ip" ] || { say "no IP from compute gcp door up"; exit 1; }
ssh_alias "$new" "$ip" ubuntu "~/.ssh/gcp_door"
# ssh retries the connect itself (once a second) while the VM boots.
ssh -o BatchMode=yes -o ConnectTimeout=5 -o ConnectionAttempts=60 "$new" true
say "$new is up at $ip ($(( $(date +%s) - t0 )) s)"

say "2/6 setup-runner and seeds"
door setup-runner "$new" | tail -n 1
for d in "$HOME"/Projects/*/; do
  [ -e "$d/.git" ] || continue
  trunk=$(node -e 'try{process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).trunk||"")}catch{}' "$d/door.json"); trunk=${trunk:-main}
  git -C "$d" cat-file -e "origin/$trunk:door.json" 2>/dev/null || [ -f "$d/door.json" ] || continue
  (cd "$d" && door seed "$new" 2>&1 | tail -n 1) || say "seed failed in $d (its next door may send the history)"
done

say "3/6 OpenARK's test host and Vigil's shadow on $ark_home"
ark_move() {
t3=$(date +%s)
ark_ip=$(ssh -G "$ark_home" | awk '/^hostname /{print $2; exit}')
ark_admin=$(ssh -G "$ark_home" | awk '/^user /{print $2; exit}')
ark_key=$(ssh -G "$ark_home" | awk '/^identityfile /{print $2; exit}')
ssh -o BatchMode=yes -o ConnectTimeout=10 "$ark_home" 'set -e
  id ark >/dev/null 2>&1 || sudo -n useradd --system --create-home --home-dir /srv/ark --shell /bin/bash ark
  sudo -n install -d -o ark -g ark -m 700 /srv/ark/.ssh
  sudo -n install -o ark -g ark -m 600 "$HOME/.ssh/authorized_keys" /srv/ark/.ssh/authorized_keys
  sudo -n loginctl enable-linger ark
  # What the old box runs (Ubuntu 24.04 both: apt has Wine 9.0): wine64 plus wine32 on i386, xvfb, xauth.
  if ! command -v wine >/dev/null || ! command -v xvfb-run >/dev/null; then
    sudo -n dpkg --add-architecture i386
    sudo -n apt-get update -qq && sudo -n DEBIAN_FRONTEND=noninteractive apt-get install -y -qq wine wine64 wine32:i386 xvfb xauth >/dev/null
  fi
  echo "ark user ready; $(wine --version)"'
# Vigil's shadow stops on the old box first, so the recordings copied are its last.
ark_user_ctl "$old" disable --now vigild.service || say "could not stop vigild on $old (stop it there as ark: systemctl --user stop vigild)"
# The old box pushes straight to the new one (its key is in the warm snapshot's authorized_keys), as root on both ends.
bun_there=$(ssh -o BatchMode=yes "$ark_home" 'command -v bun || true')
ssh -o BatchMode=yes -o ConnectTimeout=10 "$old" "TO=$ark_admin@$ark_ip BUN_THERE='$bun_there' bash -s -- $(printf '%q ' "${ark_excludes[@]}")" <<'EOF'
set -euo pipefail
keys=(); for k in "$HOME"/.ssh/*; do [ -f "$k.pub" ] && keys+=(-i "$k"); done
e="ssh ${keys[*]} -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=$HOME/.ssh/known_hosts"
log=$(mktemp)
sudo -n rsync -aH --stats --rsync-path='sudo -n rsync' -e "$e" "$@" /srv/ark/ "$TO:/srv/ark/" > "$log" 2>&1 || { tail -n 20 "$log"; exit 1; }
grep -E 'Number of files:|Total transferred file size|bytes/sec' "$log" || true
[ -n "$BUN_THERE" ] || sudo -n rsync -a --rsync-path='sudo -n rsync' -e "$e" /usr/local/bin/bun "$TO:/usr/local/bin/bun"
EOF
ssh -o BatchMode=yes "$ark_home" 'sudo -n chown -R ark:ark /srv/ark && sudo -n chmod 700 /srv/ark/.ssh'
ssh_alias "$ark" "$ark_ip" ark "$ark_key"
ark_user_ctl "$ark_home" daemon-reload
ark_user_ctl "$ark_home" enable --now vigild.service
say "$ark (ark on $ark_home) has /srv/ark and Vigil's shadow ($(( $(date +%s) - t3 )) s)"
}
# A failed ARK move leaves the door move standing, and OpenARK's pointers on the old box (paid until its term ends), so
# releases keep a test host. `set -e` holds inside the subshell only as a plain statement, never under if/||.
fail=0
set +e
( set -e; ark_move )
ark_rc=$?
set -e
if [ "$ark_rc" != 0 ]; then
  fail=1
  say "the ARK move failed (exit $ark_rc): OpenARK's test host stays on $old; rerun this inside the window (--force past it)"
  ark_user_ctl "$old" enable --now vigild.service || say "could not restart vigild on $old"
fi

# The fleet telemetry prober (tokens-and-context): its code, outage history and user unit go to the door VM.
prober_cfg="$HOME/.local/share/fleet-telemetry/fleet.local.json"
prober_dir=$(node -e 'try{const p=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).prober;if(p&&p.ssh)process.stdout.write(String(p.dir||"fleet-prober").replace(/[^\w.\/-]/g,""))}catch{}' "$prober_cfg")
prober_move() {
  ssh -o BatchMode=yes "$old" 'systemctl --user disable --now fleet-prober.service'
  ssh -o BatchMode=yes "$new" 'mkdir -p ~/.config/systemd/user'
  ssh -o BatchMode=yes -o ConnectTimeout=10 "$old" "TO=ubuntu@$ip bash -s -- $prober_dir" <<'EOF'
set -euo pipefail
keys=(); for k in "$HOME"/.ssh/*; do [ -f "$k.pub" ] && keys+=(-i "$k"); done
e="ssh ${keys[*]} -o BatchMode=yes -o StrictHostKeyChecking=accept-new"
rsync -a -e "$e" "$HOME/$1/" "$TO:$1/"
rsync -a -e "$e" "$HOME/.config/systemd/user/fleet-prober.service" "$TO:.config/systemd/user/"
EOF
  # Its unit runs /usr/local/bin/bun; the door VM may keep bun elsewhere.
  ssh -o BatchMode=yes "$new" 'set -e; [ -x /usr/local/bin/bun ] || sudo -n ln -sf "$(command -v bun || ls "$HOME/.bun/bin/bun")" /usr/local/bin/bun
    sudo -n loginctl enable-linger "$(id -un)"; systemctl --user daemon-reload; systemctl --user enable --now fleet-prober.service; systemctl --user is-active fleet-prober.service'
}
prober_rc=0
if [ -n "$prober_dir" ]; then
  say "the fleet telemetry prober -> $new"
  set +e
  ( set -e; prober_move )
  prober_rc=$?
  set -e
  if [ "$prober_rc" != 0 ]; then
    fail=1
    say "the prober move failed (exit $prober_rc): it stays on $old"
    ssh -o BatchMode=yes "$old" 'systemctl --user enable --now fleet-prober.service' || say "could not restart the prober on $old"
  fi
fi

say "4/6 roles"
node -e '
  const fs = require("fs"), h = require("os").homedir(), [neu, ark, arkMoved, proberMoved] = process.argv.slice(1);
  const rw = (f, edit) => { let j = {}; try { j = JSON.parse(fs.readFileSync(f, "utf8")); } catch {} edit(j); fs.writeFileSync(f, JSON.stringify(j, null, 2) + "\n"); };
  rw(`${h}/.door/config.json`, (j) => { j.runner = neu; j.runners = [neu, "boat:door-runner"]; });
  rw(`${h}/.compute-fleet/machines.json`, (j) => { j.roles = { ...(j.roles || {}), "door-runner": neu }; delete j.roles["pool-box"]; });
  // Parity and coverage go where the in-game proof goes: OpenARK never falls back to the live game host.
  if (arkMoved === "1") rw(`${h}/.openark/hosts.json`, (j) => { j.ingame = ark; j.offbox = ark; });
  if (proberMoved === "1") rw(`${h}/.local/share/fleet-telemetry/fleet.local.json`, (j) => { j.prober = { ...(j.prober || {}), ssh: neu }; });
' "$new" "$ark" "$([ "$ark_rc" = 0 ] && echo 1)" "$([ -n "$prober_dir" ] && [ "$prober_rc" = 0 ] && echo 1)"
ssh -o BatchMode=yes -o ConnectTimeout=10 "$old" 'mkdir -p ~/.compute-worker && date -u +%FT%TZ > ~/.compute-worker/retired && systemctl --user stop compute-worker.service && echo "fleet worker stopped"' || say "could not stop the fleet worker on $old (stop it there: systemctl --user stop compute-worker)"
# Nothing reaches it (the site's names resolve to the game host); stopping it proves the site does not need it.
ssh -o BatchMode=yes -o ConnectTimeout=10 "$old" 'sudo -n systemctl disable --now caddy && echo "caddy stopped"' || say "could not stop caddy on $old (stop it there: sudo systemctl disable --now caddy)"

say "5/6 answer checks"
node "$here/tools/compute-pool/cutover-roles.mjs" "$old" --ark-home "$ark_home" --after || fail=1
node "$here/tools/compute-pool/retired-hosts.mjs" || fail=1

say "6/6 the in-game proof on $ark (cold Wine client ~730 s)"
if [ "$ark_rc" != 0 ]; then
  say "skipped: the ARK move failed, so the proof would only test $old again"
elif [ -f "$HOME/Projects/OpenARK/tools/openark.ts" ]; then
  (cd "$HOME/Projects/OpenARK" && bun tools/openark.ts ingame run --probe client-ping --worktree) || { say "the in-game probe failed on $ark: releases stay refused until it passes"; fail=1; }
else
  say "no ~/Projects/OpenARK checkout: run \`openark ingame run --probe client-ping\` from one"; fail=1
fi
say "done in $(( $(date +%s) - t0 )) s$([ "$fail" = 0 ] || echo ', WITH FAILURES above')"
exit "$fail"
