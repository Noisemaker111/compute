// cutover-roles — every job a retiring box does, where door-cutover.sh moves it, and a check that it answers there. One
// table, so the dry run, the move and the after-check read the same rows.
//
//   node tools/compute-pool/cutover-roles.mjs <old ssh alias> [--after] [--json]
//
// Dry run (default): each role with its new home and its answer check, and the check run against whatever answers for
// the role today (read-only: ssh probes, DNS, HTTPS GETs), so a check that cannot see a live answer fails now, not inside
// the exit window. It also lists every service running or failed on the old box: one running that no role accounts for
// fails the dry run (a job with no new home), and every hosts.json `holds` entry must have a row. It also prints the
// dormant users on the box (t3, qwen4, robrun) and what each holds.
// --after: the same checks against the new homes (door-cutover.sh's last step).
// Exit 0: every check answered and nothing running is unaccounted; 1: otherwise.
//
// Ask 75 / Jon's call (2026-12-21): Jon turned down a dedicated ARK test box and removed the remote ARK test machine
// (the 2 real-game checks run locally on Jon's PC when idle). There is no ark-test GCP VM (0 instances) and no ark-test
// ssh alias/home: `openark-ingame` is dropped, `vigil-shadow` (24 MB) moves directly to gcp-door, and `openark-offbox`
// is reported and left for now (no 38 GB /srv/ark copy; never falls back to the live game host).
import { spawnSync } from "node:child_process";
import { promises as dnsp } from "node:dns";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { GCP_EXECUTION_DISABLED } from "./gcp.mjs";
import { hubNodes, jsonStrings, namesHost, retiringHosts } from "./retired-hosts.mjs";

export const DOOR_HOME = "gcp-door";
/** The fleet telemetry prober's box (tokens-and-context tools/telemetry): `{ prober: { ssh, dir } }`, home-relative. */
export const PROBER_CONFIG = ".local/share/fleet-telemetry/fleet.local.json";
/** What a legacy remote ARK test host needed (kept for judgeArkProbe callers; ask 75 dropped the role). */
export const ARK_NEEDS = { freeGb: 40, ramGb: 15, wineMajor: 9 };
/** Dormant users on the retiring box (uid 993/994/995) audited 2026-12-21: none holds active work or unique unbacked code. */
export const LEGACY_USERS = [
  { user: "t3", uid: 993, home: "/srv/t3", holds: "dormant Dec 6-10 VPS agent host (t3.service failed, compute-agent/worker inactive, idle 13 d kache-engine; Projects/modding-accelerator clean on origin/lead/fast-pr-checks, 0 unpushed; Projects/mmt-before non-git dir)", disposition: "retires with the box" },
  { user: "qwen4", uid: 994, home: "/srv/qwen4", holds: "empty Dec 6-9 scratch home (dotfiles, .cache, .kache-ipc, .ssh, idle 12 d kache-engine; no Projects, no units)", disposition: "retires with the box" },
  { user: "robrun", uid: 995, home: "/srv/robrun", holds: "Dec 1-5 ROB RUN offline experiment (Steam, steamcmd, .wine, goldberg, enet-bridge, robrun-offline at cd508409, 86 commits — backed up on the PC archive; idle 12 d kache-engine)", disposition: "retires with the box" },
];

/** The read-only probe that a box can run OpenARK's test work: `key value` lines, then probe-ok. */
export const ARK_PROBE = [
  `printf 'wine %s\\n' "$(wine --version 2>/dev/null)"`,
  `command -v xvfb-run >/dev/null && echo xvfb yes`,
  `{ command -v bun || ls "$HOME/.bun/bin/bun"; } >/dev/null 2>&1 && echo bun yes`,
  `test -x /srv/ark/server/ShooterGame/Binaries/Linux/ShooterGameServer && echo server yes`,
  `test -d /srv/ark/winclient && echo winclient yes`,
  `test -x /srv/ark/bin/ark && echo arkbin yes`,
  `PATH="$HOME/.cargo/bin:$PATH" rustup target list --installed 2>/dev/null | grep -qx x86_64-pc-windows-msvc && echo msvc yes`,
  `df -BG --output=avail /srv/ark 2>/dev/null | tail -1 | tr -dc 0-9 | sed 's/^/free_gb /'; echo`,
  `awk '/^MemTotal/ {printf "ram_gb %d\\n", $2/1048576}' /proc/meminfo`,
  `echo probe-ok`,
].join("; ");

/** ARK_PROBE's output -> { ok, saw } against ARK_NEEDS. */
export function judgeArkProbe(out, needs = ARK_NEEDS) {
  if (!/probe-ok/.test(out)) return { ok: false, saw: "did not answer over ssh" };
  const kv = Object.fromEntries(String(out).split(/\r?\n/).map((l) => l.trim().split(/\s+(.*)/s)).filter((p) => p[0]).map(([k, v]) => [k, (v ?? "").trim()]));
  const wine = /wine-(\d+)/.exec(kv.wine ?? "");
  const missing = [];
  if (!wine || Number(wine[1]) < needs.wineMajor) missing.push(`Wine ${needs.wineMajor} (has ${kv.wine || "none"})`);
  for (const [k, what] of [["xvfb", "xvfb-run"], ["bun", "bun"], ["server", "the ASE server tree"], ["winclient", "the Wine client prefix"], ["arkbin", "the ark binary"], ["msvc", "rustup's x86_64-pc-windows-msvc target"]])
    if (kv[k] !== "yes") missing.push(what);
  const free = Number(kv.free_gb);
  const ram = Number(kv.ram_gb);
  if (!(free >= needs.freeGb)) missing.push(`${needs.freeGb} GB free (has ${kv.free_gb ?? "?"})`);
  if (!(ram >= needs.ramGb)) missing.push(`${needs.ramGb + 1} GB RAM (has ${kv.ram_gb ?? "?"})`);
  const saw = `${kv.wine || "no wine"}, ${kv.free_gb ?? "?"} GB free, ${kv.ram_gb ?? "?"} GB RAM`;
  return missing.length ? { ok: false, saw: `${saw}; missing ${missing.join(", ")}` } : { ok: true, saw: `${saw}; server tree, Wine client, ark binary, msvc target present` };
}

/** Caddyfile -> its site addresses ("name" or "name:port"), skipping global options and snippets. */
export function caddySites(text) {
  const out = [];
  let depth = 0;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    if (!line) continue;
    if (depth === 0 && line.endsWith("{") && !line.startsWith("(")) {
      const head = line.slice(0, -1).trim();
      if (head) out.push(...head.split(/[\s,]+/).filter(Boolean).map((a) => a.replace(/^https?:\/\//, "")));
    }
    depth += (line.match(/\{/g) ?? []).length - (line.match(/\}/g) ?? []).length;
  }
  return [...new Set(out)];
}

/** A name that spells the box's own IP (sslip.io, nip.io): it dies with the box and nothing should need it. */
export const spellsIp = (site, ip) => Boolean(ip) && (site.includes(ip) || site.includes(ip.replaceAll(".", "-")));

/** The unit scan: every running or failed system and lingering-user unit, and docker containers, as "<owner> <unit> <active> <sub>". */
export const UNIT_SCAN = [
  `systemctl list-units --type=service,scope,timer --state=running,failed --no-legend --plain 2>/dev/null | awk '{print "system", $1, $3, $4}'`,
  `for u in $(ls /var/lib/systemd/linger 2>/dev/null); do i=$(id -u "$u" 2>/dev/null) || continue; sudo -n -u "$u" XDG_RUNTIME_DIR=/run/user/$i systemctl --user list-units --type=service,scope,timer --state=running,failed --no-legend --plain 2>/dev/null | awk -v u="$u" '{print u, $1, $3, $4}'; done`,
  `command -v docker >/dev/null && sudo -n docker ps -a --format 'docker {{.Names}} {{.State}} -' 2>/dev/null`,
  `echo probe-ok`,
].join("; ");

/** The OS and session plumbing every box runs: never a role. */
export const BASE_UNITS = [
  /^(init|session-\d+)\.scope$/,
  /^(cron|dbus|fwupd|getty@.*|serial-getty@.*|ModemManager|multipathd|polkit|rsyslog|ssh|systemd-.*|udisks2|unattended-upgrades|user@\d+|containerd|docker|cloud-.*|motd-news|snapd|irqbalance|chrony|packagekit|qemu-guest-agent|networkd-dispatcher|apport|atd|google-.*)\.service$/,
  /^(dbus|at-spi-dbus-bus|gpg-agent.*|dirmngr|keyboxd|pipewire.*|wireplumber|xdg-.*|pk-.*|session-migration|launchpadlib-cache-clean|snap\..*)\.(service|timer|socket)$/,
];

/** UNIT_SCAN output + the roles -> [{ owner, unit, state, role }]: role null with state running = no new home. */
export function sortUnits(out, roles) {
  const rows = [];
  for (const line of String(out).split(/\r?\n/)) {
    const [owner, unit, active, sub] = line.trim().split(/\s+/);
    if (!owner || !unit || owner === "probe-ok") continue;
    if (BASE_UNITS.some((re) => re.test(unit))) continue;
    const running = owner === "docker" ? active === "running" : active === "active" || sub === "running";
    const role = roles.find((r) => (r.units ?? []).some((re) => re.test(unit)))?.id ?? null;
    rows.push({ owner, unit, state: running ? "running" : active === "failed" || sub === "failed" ? "failed" : active, role });
  }
  return rows;
}

/**
 * The roles. `o`: { old (admin ssh alias), names (the old box's names, lowercase Set), ip, fleetNodeId, offbox
 * (OpenARK's offbox alias today), gcpDisabled, doorHome, proberHome, vigilHome }. Each row: id, holds (hosts.json
 * `holds` it answers for), what, to, move, answers, units (the old box's units it accounts for), check(ctx, phase) -> { ok, saw }.
 */
export function cutoverRoles(o) {
  const oldArk = o.offbox ?? o.old;
  const gcpOff = o.gcpDisabled ?? GCP_EXECUTION_DISABLED;
  const isOld = (v) => Boolean(v) && namesHost(v, o.names ?? new Set([o.old]));
  const doorTarget = (ctx) => {
    if (!gcpOff) return DOOR_HOME;
    const cfg = ctx?.json(".door/config.json") ?? {};
    const list = Array.isArray(cfg.runners) ? cfg.runners : cfg.runner ? [cfg.runner] : [];
    return list.find((r) => !isOld(r)) ?? o.doorHome ?? DOOR_HOME;
  };
  const vigilTarget = (ctx) => (gcpOff ? o.vigilHome ?? ctx?.json(PROBER_CONFIG)?.gameHost ?? DOOR_HOME : DOOR_HOME);
  const proberTarget = (ctx) => (gcpOff ? ctx?.json(PROBER_CONFIG)?.prober?.ssh ?? o.proberHome ?? DOOR_HOME : DOOR_HOME);
  return [
    {
      id: "door-runner",
      holds: ["door-runner", "door-runner-role"],
      what: "the door runner: every repo's door and after-land suites",
      to: gcpOff ? (o.doorHome && !isOld(o.doorHome) ? o.doorHome : "the configured non-retiring runner (GCP is disabled in code)") : DOOR_HOME,
      move: gcpOff
        ? "GCP is disabled in code: drop the retiring alias from ~/.door/config.json runners and keep the configured non-retiring runner matching machines.json door-runner"
        : `compute gcp door up (the warm snapshot), door setup-runner, door seed in every repo; ~/.door/config.json runners [${DOOR_HOME}, boat:door-runner], machines.json door-runner ${DOOR_HOME}`,
      answers: (phase) =>
        phase === "after"
          ? gcpOff
            ? "the configured first runner is not the retiring box, ~/.door/config.json has no retiring entry, machines.json door-runner matches it, and ssh finds ~/door"
            : `ssh ${DOOR_HOME} finds ~/door and its seats file; ~/.door/config.json's first runner and machines.json door-runner name it`
          : `ssh ${o.old} finds ~/door and its seats file; ~/.door/config.json's first runner and machines.json door-runner name it`,
      // systemd-run scopes of after-land suites, and the headless browsers door and job tests start.
      units: [/^run-u\d+\.scope$/, /^app-org\.chromium\.Chromium-\d+\.scope$/],
      async check(ctx, phase) {
        const cfg = ctx.json(".door/config.json") ?? {};
        const list = Array.isArray(cfg.runners) ? cfg.runners : cfg.runner ? [cfg.runner] : [];
        const first = list[0];
        const role = ctx.json(".compute-fleet/machines.json")?.roles?.["door-runner"];
        const host = phase === "after" ? doorTarget(ctx) : o.old;
        const r = await ctx.ssh(host, `test -d "$HOME/door" && echo door-dir; test -r "$HOME/door/.runner/seats" && echo "seats $(cat "$HOME/door/.runner/seats")"; echo probe-ok`);
        const staleRunners = list.filter((x) => isOld(x));
        const points =
          phase === "after"
            ? gcpOff
              ? Boolean(first) && !isOld(first) && !staleRunners.length && role === first
              : first === DOOR_HOME && role === DOOR_HOME
            : isOld(first) && isOld(role);
        const seats = /seats (.+)/.exec(r.out)?.[1];
        const ok = /door-dir/.test(r.out) && points;
        return { ok, saw: `${/probe-ok/.test(r.out) ? `${host}: ~/door ${/door-dir/.test(r.out) ? "there" : "MISSING"}${seats ? `, seats ${seats}` : ""}` : `${host}: no ssh answer`}; first runner ${first ?? "(none)"}${phase === "after" && staleRunners.length ? ` (STALE in runners: ${staleRunners.join(", ")})` : ""}, door-runner role ${role ?? "(none)"}` };
      },
    },
    {
      id: "pool-box",
      holds: ["pool-box"],
      what: "a compute fleet worker (pool jobs)",
      to: gcpOff ? "dropped: GCP is disabled in code; retiring worker stopped and removed from machines.json and t3-workers.json" : "dropped: compute places pool jobs on Boat, GCP and this PC",
      move: "machines.json pool-box and retiring t3-workers.json entries dropped; the old box's fleet worker stopped, its `retired` marker keeping it stopped across reboots",
      answers: (phase) =>
        phase === "after"
          ? gcpOff
            ? "machines.json has no pool-box, t3-workers.json has no retiring entry, and the old box's fleet node is offline"
            : "machines.json has no pool-box, the old box's fleet node is offline, and another fleet node is online"
          : "machines.json pool-box names the old box and its fleet node is online",
      units: [/^compute-worker\.service$/, /^cw-.*\.scope$/],
      async check(ctx, phase) {
        const role = ctx.json(".compute-fleet/machines.json")?.roles?.["pool-box"];
        const workers = ctx.json(".compute-fleet/t3-workers.json") ?? {};
        const staleWorkers = [...jsonStrings(workers)].filter((s) => isOld(s.value)).map((s) => `${s.at}=${s.value}`);
        const nodes = await ctx.fleetNodes();
        if (!nodes) return { ok: false, saw: "the fleet hub did not answer" };
        const mine = nodes.find((n) => n.id === o.fleetNodeId);
        const others = nodes.filter((n) => n.online && n.id !== o.fleetNodeId);
        const ok =
          phase === "after"
            ? !role && !staleWorkers.length && !mine?.online && (gcpOff || others.length > 0)
            : isOld(role) && Boolean(mine?.online);
        return { ok, saw: `pool-box ${role ?? "(none)"}${staleWorkers.length ? `, t3-workers STALE (${staleWorkers.join(", ")})` : ""}; old node ${mine ? (mine.online ? "online" : "offline") : "absent"}; ${others.length} other node(s) online` };
      },
    },
    {
      id: "openark-offbox",
      holds: ["openark-offbox"],
      what: "OpenARK's off-box host: parity, coverage and test-map overflow (last parity run Dec 21 08:26Z; 3 idle Dec 7 bench/genprof procs)",
      to: "DROP on cutover (ask 75: no ark-test GCP VM or alias, no 38 GB /srv/ark copy; OpenARK refuses the live game host when offbox is unset)",
      move: "door-cutover drops offbox (and ingame) from ~/.openark/hosts.json at cutover so retired-hosts passes; never falls back to the live game host",
      answers: (phase) => (phase === "after" ? "~/.openark/hosts.json offbox is dropped or relocated off the retiring box and never names the live game host" : `ssh ${oldArk} finds the ark binary and the ASE server tree, and ~/.openark/hosts.json offbox names it`),
      units: [],
      async check(ctx, phase) {
        const hj = ctx.json(".openark/hosts.json") ?? {};
        if (phase === "after") {
          const liveGame = ctx.json(".compute-fleet/machines.json")?.roles?.["game-host"];
          const onOld = hj.offbox && isOld(hj.offbox);
          const onGame = hj.offbox && liveGame && String(hj.offbox).toLowerCase().includes(String(liveGame).toLowerCase());
          const ok = !onOld && !onGame;
          return { ok, saw: `offbox ${hj.offbox ?? "(none, dropped)"}${onOld ? " (STILL ON RETIRING BOX: OpenARK must drop or move it before Dec 28)" : onGame ? " (REFUSED: points at live game host)" : ""}` };
        }
        const host = hj.offbox ?? oldArk;
        const r = await ctx.ssh(host, `test -x /srv/ark/bin/ark && echo arkbin; test -x /srv/ark/server/ShooterGame/Binaries/Linux/ShooterGameServer && echo server; echo probe-ok`);
        const ok = isOld(hj.offbox) && /arkbin/.test(r.out) && /server/.test(r.out);
        return { ok, saw: `offbox ${hj.offbox ?? "(none)"}; on ${host}: ${/probe-ok/.test(r.out) ? `ark binary ${/arkbin/.test(r.out) ? "yes" : "NO"}, server tree ${/server/.test(r.out) ? "yes" : "NO"}` : "no ssh answer"}; leave for now (ask 75: last parity run Dec 21 08:26Z; 3 idle Dec 7 bench/genprof procs)` };
      },
    },
    {
      id: "openark-ingame",
      holds: ["openark-ingame"],
      what: "OpenARK's remote in-game test host (DROPPED by Jon / ask 75; 2 real-game checks run locally on Jon's PC when idle)",
      to: "DROP (ask 75: /srv/ark/winclient already deleted on the retiring box; ark-test GCP VM does not exist, 0 instances; ark-test alias/home dropped)",
      move: "nothing to copy, no Wine/xvfb install, no ark-test alias; OpenARK's gate already refuses remote test hosts",
      answers: () => "`openark ingame host` exits 0 (no remote test host on the live game host) and ~/.openark/hosts.json has no dropped ark-test alias",
      units: [/^ark-test-.*\.service$/, /^ark-hold-.*\.scope$/, /^winclient-.*\.service$/],
      async check(ctx) {
        const hj = ctx.json(".openark/hosts.json") ?? {};
        const h = ctx.openark(["ingame", "host"]);
        const removed = h != null && h.status === 2 && /unknown command ["']?ingame/i.test(h.out ?? "");
        const droppedAlias = hj.ingame === "ark-test" || hj.offbox === "ark-test" || isOld(hj.ingame);
        const ok = !droppedAlias && (h == null || h.status === 0 || removed);
        return { ok, saw: `dropped per ask 75 (0 ark-test GCP VMs, no ark-test alias); ingame ${hj.ingame ?? "(none)"}, offbox ${hj.offbox ?? "(none)"}; ${h == null ? "no OpenARK checkout: ingame host not run" : removed ? "ingame command removed from OpenARK" : `ingame host exit ${h.status}`}` };
      },
    },
    {
      id: "vigil-shadow",
      holds: [],
      what: "Vigil's read-only shadow (vigild, 24 MB, enforce off, record on): it records the test maps that run beside it",
      to: gcpOff ? (o.vigilHome ?? "live game host (GCP is disabled in code)") : `${DOOR_HOME} (moves directly to the door VM — no ark-test alias/home)`,
      move: gcpOff
        ? "GCP is disabled in code: verify vigild is running on its configured live host and stopped on the retiring box"
        : `only /srv/ark/vigil (24 MB: binaries, keys, recordings) copied to ${DOOR_HOME}; vigild stopped on the old box before the copy and started on ${DOOR_HOME} as ark`,
      answers: (phase) => `on ${phase === "after" ? (gcpOff ? o.vigilHome ?? "its live host" : DOOR_HOME) : oldArk}, 127.0.0.1:7780/healthz says ok and its dashboard refuses a request without the admin token`,
      units: [/^vigild\.service$/],
      async check(ctx, phase) {
        const host = phase === "after" ? vigilTarget(ctx) : oldArk;
        const r = await ctx.ssh(host, `printf 'health %s\\n' "$(curl -s --max-time 3 http://127.0.0.1:7780/healthz)"; printf 'admin %s\\n' "$(curl -s --max-time 3 http://127.0.0.1:7780/)"; echo probe-ok`);
        const health = /health (.*)/.exec(r.out)?.[1]?.trim();
        const admin = /admin (.*)/.exec(r.out)?.[1]?.trim();
        const ok = health === "ok" && /token/i.test(admin ?? "");
        return { ok, saw: /probe-ok/.test(r.out) ? `on ${host}: healthz ${health || "(nothing)"}, dashboard without token: ${admin || "(nothing)"}` : `${host} did not answer over ssh` };
      },
    },
    {
      id: "bo3-release-runner",
      holds: [],
      what: "BO3 release runner (user bo3pub, /home/bo3pub/runner-2.339.1): ephemeral GitHub Actions self-hosted runner for jonpatch publish (Wrangler)",
      to: gcpOff
        ? "GitHub-hosted ubuntu-latest (already in jonpatch .github/workflows/ci.yml publish job)"
        : `GitHub-hosted ubuntu-latest (already in jonpatch .github/workflows/ci.yml publish job), or ephemeral bo3pub on ${DOOR_HOME} if BO3 owner chooses self-hosted`,
      move: "nothing resident to copy: the runner self-deregisters after each job (last ran Dec 21 22:56-22:58Z, 0 procs/units); jonpatch publish already targets ubuntu-latest",
      answers: (phase) => (phase === "after" ? `no lingering bo3pub daemon or credentials left running on ${gcpOff ? o.old : DOOR_HOME}` : "bo3pub runner directory present with no lingering persistent daemon/credentials"),
      units: [],
      async check(ctx, phase) {
        const host = phase === "after" ? (gcpOff ? o.old : DOOR_HOME) : o.old;
        const r = await ctx.ssh(host, `ps -u bo3pub -o pid= 2>/dev/null | grep -q . && echo active; sudo -n test -e /home/bo3pub/runner-2.339.1/.runner 2>/dev/null && echo registered; sudo -n test -d /home/bo3pub/runner-2.339.1 2>/dev/null && echo dir; echo probe-ok`);
        if (!/probe-ok/.test(r.out)) return { ok: false, saw: `${host} did not answer over ssh` };
        const active = /active/.test(r.out);
        const reg = /registered/.test(r.out);
        const dir = /dir/.test(r.out);
        const ok = !active && !reg && (phase === "after" || dir);
        return { ok, saw: `on ${host}: ${dir ? "runner-2.339.1 present" : "no runner dir"}, ${active ? "ACTIVE process" : "0 processes"}, ${reg ? "REGISTERED (.runner present)" : "deregistered (ephemeral)"}` };
      },
    },
    {
      id: "fleet-prober",
      holds: ["fleet-prober"],
      what: "the fleet telemetry prober: the outside watcher whose probes and outage history survive a PC reboot",
      to: gcpOff ? (o.proberHome && !isOld(o.proberHome) ? o.proberHome : "the configured non-retiring prober host (GCP is disabled in code)") : DOOR_HOME,
      move: gcpOff
        ? "GCP is disabled in code: verify fleet-prober.service is active and fresh on its configured non-retiring prober.ssh host"
        : `~/fleet-prober (code and outage history) and its user unit copied to ${DOOR_HOME}, started there and stopped on the old box; fleet.local.json prober.ssh ${DOOR_HOME}`,
      answers: (phase) => `on ${phase === "after" ? (gcpOff ? o.proberHome ?? "its configured prober.ssh host" : DOOR_HOME) : o.old}, fleet-prober.service is active and wrote its probe store in the last 5 minutes; fleet.local.json prober.ssh names it`,
      units: [/^fleet-prober\.service$/],
      async check(ctx, phase) {
        const cfg = ctx.json(PROBER_CONFIG)?.prober;
        if (!cfg?.ssh) return { ok: true, saw: "no prober in fleet.local.json on this PC: nothing to move" };
        const host = phase === "after" ? proberTarget(ctx) : o.old;
        const dir = String(cfg.dir ?? "fleet-prober").replace(/[^\w./-]/g, "");
        const r = await ctx.ssh(host, `printf 'active %s\\n' "$(systemctl --user is-active fleet-prober.service)"; find "$HOME/${dir}/data" -maxdepth 1 -name 'prober.sqlite*' -mmin -5 2>/dev/null | grep -q . && echo fresh; echo probe-ok`);
        const active = /active (\S+)/.exec(r.out)?.[1];
        const fresh = /fresh/.test(r.out);
        const points = phase === "after" ? (gcpOff ? Boolean(cfg.ssh) && !isOld(cfg.ssh) : cfg.ssh === DOOR_HOME) : isOld(cfg.ssh);
        return { ok: points && active === "active" && fresh, saw: /probe-ok/.test(r.out) ? `prober.ssh ${cfg.ssh}; on ${host}: ${active ?? "?"}, store ${fresh ? "written in the last 5 min" : "NOT written in 5 min"}` : `${host} did not answer over ssh` };
      },
    },
    {
      id: "ark-web-proxy",
      holds: [],
      what: "Caddy, the reverse proxy for the ARK website",
      to: "none: the game host serves the site (every name it serves resolves there, not here)",
      move: "Caddy stopped and disabled on the old box (`sudo systemctl enable --now caddy` there undoes it)",
      answers: () => "every site in the old box's Caddyfile resolves (public DNS) to an address that is not the old box and answers HTTPS (status under 500); names that spell the old IP die with it",
      units: [/^caddy\.service$/],
      async check(ctx) {
        const r = await ctx.ssh(o.old, `cat /etc/caddy/Caddyfile 2>/dev/null; echo; echo probe-ok`);
        if (!/probe-ok/.test(r.out)) return { ok: false, saw: `${o.old} did not answer: its Caddyfile could not be read` };
        const sites = caddySites(r.out.replace(/probe-ok\s*$/, ""));
        if (!sites.length) return { ok: true, saw: "no Caddyfile sites on the old box" };
        const parts = [];
        let ok = true;
        for (const site of sites) {
          if (spellsIp(site, o.ip)) {
            parts.push(`${site}: spells the old IP, dies with the box`);
            continue;
          }
          const name = site.replace(/:\d+$/, "");
          const ips = await ctx.resolve(name);
          if (!ips.length) {
            parts.push(`${site}: does not resolve`);
            continue;
          }
          const here = ips.filter((ip) => ip === o.ip);
          const res = await ctx.https(`https://${site}/`);
          const answers = typeof res.status === "number" && res.status < 500;
          if (here.length || !answers) ok = false;
          parts.push(`${site} -> ${ips.join(",")}${here.length ? " (THE OLD BOX)" : ""}: ${res.status ?? res.error}`);
        }
        return { ok, saw: parts.join("; ") };
      },
    },
  ];
}

/** Every hosts.json `holds` entry needs a row, or the cutover would leave a job behind: [hold...] with none. */
export const unrowed = (holds, roles) => (holds ?? []).filter((h) => !roles.some((r) => r.holds.includes(h)));

function realCtx(home = os.homedir()) {
  const resolver = new dnsp.Resolver({ timeout: 4000, tries: 2 });
  resolver.setServers(["1.1.1.1", "8.8.8.8"]);
  let nodes;
  return {
    ssh: async (host, script) => {
      const r = spawnSync("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", host, script], { encoding: "utf8", windowsHide: true, timeout: 60_000 });
      return { status: r.status, out: String(r.stdout ?? "") };
    },
    json: (rel) => {
      try {
        return JSON.parse(readFileSync(path.join(home, rel), "utf8"));
      } catch {
        return null;
      }
    },
    resolve: async (name) => resolver.resolve4(name).catch(() => []),
    https: async (url) => {
      try {
        const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
        return { status: res.status };
      } catch (e) {
        return { error: String(e.cause?.code ?? e.message) };
      }
    },
    fleetNodes: async () => (nodes ??= await hubNodes()),
    openark: (args) => {
      const dir = path.join(home, "Projects", "OpenARK");
      if (!existsSync(path.join(dir, "tools", "openark.ts"))) return null;
      const r = spawnSync("bun", ["tools/openark.ts", ...args], { cwd: dir, encoding: "utf8", windowsHide: true, timeout: 60_000 });
      return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
    },
  };
}

/** { ok, rows: [{ role, ok, saw }], units, unrowed } for `old` at `phase` ("before" = the dry run, "after"). */
export async function survey({ old, phase = "before", ctx = realCtx(), hostsJson = ctx.json(".compute-fleet/hosts.json"), sshConfig = "", gcpDisabled = GCP_EXECUTION_DISABLED } = {}) {
  // The fleet node's label names the box too (machines.json's pool-box role is that label).
  const h = retiringHosts(hostsJson ?? {}, sshConfig, (await ctx.fleetNodes()) ?? []).find((x) => x.alias === old || x.sshHost === old);
  const row = (hostsJson?.hosts ?? []).find((x) => x.alias === old || x.sshHost === old);
  const doorCfg = ctx.json(".door/config.json") ?? {};
  const proberCfg = ctx.json(PROBER_CONFIG) ?? {};
  const doorList = Array.isArray(doorCfg.runners) ? doorCfg.runners : doorCfg.runner ? [doorCfg.runner] : [];
  const names = h?.names ?? new Set([old]);
  const roles = cutoverRoles({
    old,
    names,
    ip: row?.ip,
    fleetNodeId: row?.fleetNodeId,
    offbox: ctx.json(".openark/hosts.json")?.offbox,
    gcpDisabled,
    doorHome: doorList.find((r) => !namesHost(r, names)),
    proberHome: proberCfg.prober?.ssh,
    vigilHome: proberCfg.gameHost,
  });
  const rows = [];
  for (const role of roles) {
    let res;
    try {
      res = await role.check(ctx, phase);
    } catch (e) {
      res = { ok: false, saw: `check threw: ${e.message}` };
    }
    rows.push({ role, ...res });
  }
  const scan = await ctx.ssh(old, UNIT_SCAN);
  const units = /probe-ok/.test(scan.out) ? sortUnits(scan.out, roles) : null;
  const missing = unrowed(h?.holds ?? row?.holds, roles);
  const noHome = (units ?? []).filter((u) => u.state === "running" && !u.role);
  // After the move the old box's units are expected to be stopped or left to die with it, so only the dry run fails on them.
  const ok = rows.every((r) => r.ok) && !missing.length && (phase === "after" || (units != null && !noHome.length));
  return { ok, phase, old, retiring: Boolean(h), rows, units, unrowed: missing, noHome, legacyUsers: LEGACY_USERS };
}

function print(s, gcpDisabled = GCP_EXECUTION_DISABLED) {
  const head = s.phase === "after" ? "after the move" : "dry run (nothing changes)";
  const note = gcpDisabled
    ? "GCP is permanently disabled in code; roles are checked at their live configured non-retiring homes (no GCP VM started)"
    : `vigil-shadow and fleet-prober move directly to ${DOOR_HOME} (inside GCP's $3/day cap; no ark-test VM or alias)`;
  console.log(`cutover roles of ${s.old}, ${head}; ${note}`);
  if (!s.retiring) console.log(`  note: ${s.old} is not a retiring host in ~/.compute-fleet/hosts.json`);
  for (const r of s.rows) {
    console.log(`\n${r.ok ? "ok  " : "FAIL"} ${r.role.id}: ${r.role.what}`);
    console.log(`       new home: ${r.role.to}`);
    console.log(`       move:     ${r.role.move}`);
    console.log(`       answers:  ${r.role.answers(s.phase)}`);
    if (r.role.prove) console.log(`       proof:    ${r.role.prove}`);
    console.log(`       ${s.phase === "after" ? "now" : "today"}:    ${r.saw}`);
  }
  for (const h of s.unrowed) console.log(`\nFAIL hosts.json says ${s.old} holds "${h}", and no role here moves it`);
  if (s.legacyUsers?.length) {
    console.log(`\ndormant users on ${s.old} (retire with the box):`);
    for (const u of s.legacyUsers) console.log(`  ${u.user} (${u.uid}, ${u.home}): ${u.holds} -> ${u.disposition}`);
  }
  if (s.units == null) console.log(`\nFAIL ${s.old}'s services could not be listed over ssh`);
  else {
    const by = (u) => `${u.owner}:${u.unit}`;
    const roled = s.units.filter((u) => u.role);
    const left = s.units.filter((u) => !u.role && u.state !== "running");
    console.log(`\nservices on ${s.old}: ${roled.length} with a role above, ${left.length} not running (they retire with the box), ${s.noHome.length} running with no new home`);
    if (roled.length) console.log(`  with a role: ${roled.map((u) => `${by(u)} (${u.role}, ${u.state})`).join(", ")}`);
    if (left.length) console.log(`  not running: ${left.map((u) => `${by(u)} (${u.state})`).join(", ")}`);
    for (const u of s.noHome) console.log(`${s.phase === "after" ? "  still running" : "FAIL running with no new home"}: ${by(u)}`);
  }
  console.log(`\ncutover-roles: ${s.ok ? "ok" : "FAILING"}`);
}

async function main(argv) {
  const old = argv.find((a) => !a.startsWith("--"));
  if (!old) {
    console.error("usage: cutover-roles.mjs <old ssh alias> [--after] [--json]");
    return 2;
  }
  let sshConfig = "";
  try {
    sshConfig = readFileSync(path.join(os.homedir(), ".ssh", "config"), "utf8");
  } catch {}
  const s = await survey({ old, phase: argv.includes("--after") ? "after" : "before", sshConfig });
  if (argv.includes("--json")) console.log(JSON.stringify({ ...s, rows: s.rows.map((r) => ({ id: r.role.id, to: r.role.to, answers: r.role.answers(s.phase), ok: r.ok, saw: r.saw })) }, null, 2));
  else print(s);
  return s.ok ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exit(await main(process.argv.slice(2)));
