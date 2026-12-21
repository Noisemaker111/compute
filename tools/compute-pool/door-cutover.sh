#!/usr/bin/env bash
# door-cutover: moves the door runner, the pool box and OpenARK's offbox host off a retiring box onto the GCP door VM,
# inside the box's exit window (retired-hosts.mjs: from 48 h to 24 h before its paid term ends; it refuses earlier).
#
#   bash tools/compute-pool/door-cutover.sh <retiring ssh alias> [--force]
#
# 1. compute gcp door up: the VM from the warm snapshot (its ~/door clones, slots and caches), the ssh alias at its IP.
# 2. door setup-runner, then door seed in every ~/Projects checkout whose trunk has a door.json (trunk moved since the
#    snapshot, or GitHub rewrote its history).
# 3. ~/.door/config.json runners -> [<alias>, boat:door-runner]; machines.json roles door-runner -> <alias>, pool-box
#    dropped; ~/.openark/hosts.json offbox dropped; the old box's fleet worker stopped, its `retired` marker keeping it
#    stopped across reboots (the compute-worker.service drop-in reads it).
# 4. retired-hosts.mjs must pass.
# Measured 2026-12-21 on the disk the snapshot holds (door --no-land, one source file touched): hq 3.4 s, customize 3.2 s,
# rust-craft 9.3 s, loot-run 3.2 s, vigil 3.3 s, jonpatch 3.4 s, tokens-and-context 3.9 s, compute 18.9 s,
# mc-client-hyper 17.7 s, OpenARK 22.9 s, t3code-custom 7.5 s, ettin 5.7 s; a real tokens-and-context landing 7.1 s.
set -euo pipefail
old=${1:?usage: door-cutover.sh <retiring ssh alias> [--force]}
force=${2:-}
here=$(cd "$(dirname "$0")/../.." && pwd)
new=gcp-door
t0=$(date +%s)
say() { printf 'door-cutover: %s\n' "$*"; }

if [ "$force" != --force ]; then
  node "$here/tools/compute-pool/retired-hosts.mjs" --json > "${TMPDIR:-/tmp}/door-cutover-check.json" || true
  node -e '
    const v = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const r = v.rows.find((x) => x.host === process.argv[2]);
    if (!r) { console.error(`door-cutover: ${process.argv[2]} is not a retiring host in hosts.json`); process.exit(2); }
    const opens = Date.parse(r.exitOpens.replace(" ", "T"));
    if (Date.now() < opens) { console.error(`door-cutover: ${r.host} is paid to ${r.cancelDate}; its exit window opens ${r.exitOpens}. Use it until then (--force overrides).`); process.exit(2); }
  ' "${TMPDIR:-/tmp}/door-cutover-check.json" "$old"
fi

say "1/4 the GCP door VM"
ip=$(node "$here/tools/compute.mjs" gcp door up --json | node -e 'let s="";process.stdin.on("data",(c)=>(s+=c)).on("end",()=>process.stdout.write(JSON.parse(s).ip||""))')
[ -n "$ip" ] || { say "no IP from compute gcp door up"; exit 1; }
node -e '
  const fs = require("fs"), f = require("os").homedir() + "/.ssh/config", [alias, ip] = process.argv.slice(1);
  let t = fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "";
  const block = new RegExp(`(^Host ${alias}\\s*\\n(?:[ \\t]+.*\\n?)*)`, "m");
  if (block.test(t)) t = t.replace(block, (b) => b.replace(/HostName\s+\S+/, `HostName ${ip}`));
  else t += `\nHost ${alias}\n    HostName ${ip}\n    User ubuntu\n    IdentityFile ~/.ssh/gcp_door\n    IdentitiesOnly yes\n    StrictHostKeyChecking accept-new\n`;
  fs.writeFileSync(f, t);
' "$new" "$ip"
# ssh retries the connect itself (once a second) while the VM boots.
ssh -o BatchMode=yes -o ConnectTimeout=5 -o ConnectionAttempts=60 "$new" true
say "$new is up at $ip ($(( $(date +%s) - t0 )) s)"

say "2/4 setup-runner and seeds"
door setup-runner "$new" | tail -n 1
for d in "$HOME"/Projects/*/; do
  [ -e "$d/.git" ] || continue
  trunk=$(node -e 'try{process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).trunk||"")}catch{}' "$d/door.json"); trunk=${trunk:-main}
  git -C "$d" cat-file -e "origin/$trunk:door.json" 2>/dev/null || [ -f "$d/door.json" ] || continue
  (cd "$d" && door seed "$new" 2>&1 | tail -n 1) || say "seed failed in $d (its next door may send the history)"
done

say "3/4 roles"
node -e '
  const fs = require("fs"), h = require("os").homedir(), [neu] = process.argv.slice(1);
  const rw = (f, edit) => { let j = {}; try { j = JSON.parse(fs.readFileSync(f, "utf8")); } catch {} edit(j); fs.writeFileSync(f, JSON.stringify(j, null, 2) + "\n"); };
  rw(`${h}/.door/config.json`, (j) => { j.runner = neu; j.runners = [neu, "boat:door-runner"]; });
  rw(`${h}/.compute-fleet/machines.json`, (j) => { j.roles = { ...(j.roles || {}), "door-runner": neu }; delete j.roles["pool-box"]; });
  rw(`${h}/.openark/hosts.json`, (j) => { delete j.offbox; });
' "$new"
ssh -o BatchMode=yes -o ConnectTimeout=10 "$old" 'mkdir -p ~/.compute-worker && date -u +%FT%TZ > ~/.compute-worker/retired && systemctl --user stop compute-worker.service && echo "fleet worker stopped"' || say "could not stop the fleet worker on $old (stop it there: systemctl --user stop compute-worker)"

say "4/4 check"
node "$here/tools/compute-pool/retired-hosts.mjs"
say "done in $(( $(date +%s) - t0 )) s"
