#!/usr/bin/env bash
# door-cutover: moves every job a retiring box does (cutover-roles.mjs lists them) off it, inside the box's exit window
# (retired-hosts.mjs: from 48 h to 24 h before its paid term ends; it refuses earlier), and checks each answers after.
#
#   bash tools/compute-pool/door-cutover.sh <retiring ssh alias> [--dry-run] [--force]
#
# --dry-run: any day, changes nothing. Prints the window, the steps, and every role with its new home and answer check,
#   each check run against what answers for it today (exit 1 if one does not).
#
# Ask 75 / Jon's call (2026-12-21): Jon turned down a dedicated ARK test box and removed the remote ARK test machine
# (0 ark-test GCP VMs; openark-ingame and the ark-test alias/home are dropped; openark-offbox is reported and left for
# now — no 38 GB /srv/ark copy, no Wine/xvfb install). Only Vigil's shadow (24 MB, /srv/ark/vigil) moves directly to
# gcp-door beside the door runner and telemetry prober.
#
# 1. compute gcp door up: the VM from the warm snapshot (its ~/door clones, slots and caches), the ssh alias at its IP.
# 2. door setup-runner, then door seed in every ~/Projects checkout whose trunk has a door.json (trunk moved since the
#    snapshot, or GitHub rewrote its history).
# 3. Vigil's shadow (24 MB, /srv/ark/vigil) stopped on the old box and moved directly to gcp-door under an ark user,
#    plus the fleet telemetry prober (code, outage history, user unit) moved to gcp-door.
# 4. ~/.door/config.json runners -> [gcp-door, boat:door-runner]; machines.json door-runner -> gcp-door, pool-box
#    dropped; fleet.local.json prober.ssh -> gcp-door; the old box's fleet worker stopped (its `retired` marker keeps it
#    stopped across reboots) and its Caddy stopped.
# 5. cutover-roles.mjs --after (every role answers at its new home), then retired-hosts.mjs: both must pass.
set -euo pipefail
old=${1:?usage: door-cutover.sh <retiring ssh alias> [--dry-run] [--force]}
shift
force= dry=
while [ $# -gt 0 ]; do
  case $1 in
    --force) force=1 ;;
    --dry-run) dry=1 ;;
    *) echo "door-cutover: unknown argument $1" >&2; exit 2 ;;
  esac
  shift
done
here=$(cd "$(dirname "$0")/../.." && pwd)
new=gcp-door
t0=$(date +%s)
say() { printf 'door-cutover: %s\n' "$*"; }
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
  say "steps: 1 the GCP door VM (~224 s from the snapshot), 2 setup-runner and seeds (~100 s + 1-2 min), 3 Vigil shadow (24 MB) and telemetry prober directly to $new (no ark-test VM/alias, no 38 GB copy), 4 roles, 5 answer checks and retired-hosts"
  node "$here/tools/compute.mjs" gcp door status 2>/dev/null | sed 's/^/door-cutover: door VM now: /' || true
  node "$here/tools/compute.mjs" gcp guard --vm-day 2.64 2>&1 | sed 's/^/door-cutover: GCP spend guard: /' || say "GCP spend guard REFUSES starting $new right now (no free credit or over dailyCapUsd)"
  echo
  exec node "$here/tools/compute-pool/cutover-roles.mjs" "$old"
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

say "1/5 the GCP door VM"
ip=$(node "$here/tools/compute.mjs" gcp door up --json | node -e 'let s="";process.stdin.on("data",(c)=>(s+=c)).on("end",()=>process.stdout.write(JSON.parse(s).ip||""))')
[ -n "$ip" ] || { say "no IP from compute gcp door up"; exit 1; }
ssh_alias "$new" "$ip" ubuntu "~/.ssh/gcp_door"
# ssh retries the connect itself (once a second) while the VM boots.
ssh -o BatchMode=yes -o ConnectTimeout=5 -o ConnectionAttempts=60 "$new" true
say "$new is up at $ip ($(( $(date +%s) - t0 )) s)"

say "2/5 setup-runner and seeds"
door setup-runner "$new" | tail -n 1
for d in "$HOME"/Projects/*/; do
  [ -e "$d/.git" ] || continue
  trunk=$(node -e 'try{process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).trunk||"")}catch{}' "$d/door.json"); trunk=${trunk:-main}
  git -C "$d" cat-file -e "origin/$trunk:door.json" 2>/dev/null || [ -f "$d/door.json" ] || continue
  (cd "$d" && door seed "$new" 2>&1 | tail -n 1) || say "seed failed in $d (its next door may send the history)"
done

say "3/5 Vigil's shadow (24 MB) and the fleet telemetry prober -> $new"
vigil_move() {
  t3=$(date +%s)
  ssh -o BatchMode=yes -o ConnectTimeout=10 "$new" 'set -e
    id ark >/dev/null 2>&1 || sudo -n useradd --system --create-home --home-dir /srv/ark --shell /bin/bash ark
    sudo -n install -d -o ark -g ark -m 755 /srv/ark/vigil /srv/ark/.config/systemd/user
    sudo -n loginctl enable-linger ark'
  ark_user_ctl "$old" disable --now vigild.service || say "could not stop vigild on $old (stop it there as ark: systemctl --user stop vigild)"
  ssh -o BatchMode=yes -o ConnectTimeout=10 "$old" "TO=ubuntu@$ip bash -s" <<'EOF'
set -euo pipefail
keys=(); for k in "$HOME"/.ssh/*; do [ -f "$k.pub" ] && keys+=(-i "$k"); done
e="ssh ${keys[*]} -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=$HOME/.ssh/known_hosts"
sudo -n rsync -a --rsync-path='sudo -n rsync' -e "$e" /srv/ark/vigil/ "$TO:/srv/ark/vigil/"
sudo -n rsync -a --rsync-path='sudo -n rsync' -e "$e" /srv/ark/.config/systemd/user/vigild.service "$TO:/srv/ark/.config/systemd/user/vigild.service"
EOF
  ssh -o BatchMode=yes "$new" 'sudo -n chown -R ark:ark /srv/ark/vigil /srv/ark/.config'
  ark_user_ctl "$new" daemon-reload
  ark_user_ctl "$new" enable --now vigild.service
  say "vigild running on $new ($(( $(date +%s) - t3 )) s)"
}
fail=0
set +e
( set -e; vigil_move )
vigil_rc=$?
set -e
if [ "$vigil_rc" != 0 ]; then
  fail=1
  say "the Vigil move failed (exit $vigil_rc): leaving vigild on $old"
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

say "4/5 roles"
node -e '
  const fs = require("fs"), h = require("os").homedir(), [neu, proberMoved] = process.argv.slice(1);
  const rw = (f, edit) => { let j = {}; try { j = JSON.parse(fs.readFileSync(f, "utf8")); } catch {} edit(j); fs.writeFileSync(f, JSON.stringify(j, null, 2) + "\n"); };
  rw(`${h}/.door/config.json`, (j) => { j.runner = neu; j.runners = [neu, "boat:door-runner"]; });
  rw(`${h}/.compute-fleet/machines.json`, (j) => { j.roles = { ...(j.roles || {}), "door-runner": neu }; delete j.roles["pool-box"]; });
  // Ask 75 dropped openark-ingame and left openark-offbox with no replacement host; drop both keys (never fall back to the live game host).
  rw(`${h}/.openark/hosts.json`, (j) => { delete j.ingame; delete j.offbox; });
  if (proberMoved === "1") rw(`${h}/.local/share/fleet-telemetry/fleet.local.json`, (j) => { j.prober = { ...(j.prober || {}), ssh: neu }; });
' "$new" "$([ -n "$prober_dir" ] && [ "$prober_rc" = 0 ] && echo 1)"
ssh -o BatchMode=yes -o ConnectTimeout=10 "$old" 'mkdir -p ~/.compute-worker && date -u +%FT%TZ > ~/.compute-worker/retired && systemctl --user stop compute-worker.service && echo "fleet worker stopped"' || say "could not stop the fleet worker on $old (stop it there: systemctl --user stop compute-worker)"
# Nothing reaches it (the site's names resolve to the game host); stopping it proves the site does not need it.
ssh -o BatchMode=yes -o ConnectTimeout=10 "$old" 'sudo -n systemctl disable --now caddy && echo "caddy stopped"' || say "could not stop caddy on $old (stop it there: sudo systemctl disable --now caddy)"
# bo3pub is ephemeral (jonpatch publish targets ubuntu-latest in ci.yml); surface it only if a live runner happens to be mid-job.
ssh -o BatchMode=yes -o ConnectTimeout=10 "$old" 'if ps -u bo3pub -o pid= 2>/dev/null | grep -q . || sudo -n test -e /home/bo3pub/runner-2.339.1/.runner 2>/dev/null; then echo "bo3pub active or registered — wait for publish job to exit before cancelling"; else echo "bo3pub idle and deregistered (no move needed)"; fi' || true

say "5/5 answer checks"
node "$here/tools/compute-pool/cutover-roles.mjs" "$old" --after || fail=1
node "$here/tools/compute-pool/retired-hosts.mjs" || fail=1
say "done in $(( $(date +%s) - t0 )) s$([ "$fail" = 0 ] || echo ', WITH FAILURES above')"
exit "$fail"
