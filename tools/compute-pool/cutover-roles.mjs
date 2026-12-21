// cutover-roles — every job a retiring box does, where door-cutover.sh moves it, and a check that it answers there. One
// table, so the dry run, the move and the after-check read the same rows.
//
//   node tools/compute-pool/cutover-roles.mjs <old ssh alias> [--ark-home <ssh alias>] [--after] [--json]
//
// Dry run (default): each role with its new home and its answer check, and the check run against whatever answers for
// the role today (read-only: ssh probes, DNS, HTTPS GETs), so a check that cannot see a live answer fails now, not inside
// the exit window. It also lists every service running or failed on the old box: one running that no role accounts for
// fails the dry run (a job with no new home), and every hosts.json `holds` entry must have a row.
// --after: the same checks against the new homes (door-cutover.sh's last step).
// Exit 0: every check answered and nothing running is unaccounted; 1: otherwise.
//
// --ark-home is the box OpenARK's test work moves to: the in-game proof with its headless Wine client and test maps,
// parity and coverage, and Vigil's shadow. Default: the GCP door VM, inside GCP's $3/day cap. A dedicated box is new
// spend: name its admin ssh alias only once the owner said yes. No test target ever goes to the live game host, which
// runs the live maps: OpenARK refuses it (`openark ingame host` checks every target), and a busy test host queues.
// 2026-12-21: OpenARK's in-game proof read its host from hosts.json `offbox`; the cutover dropped `offbox` and set no
// `ingame`, which would have left `openark train` refusing every release after the move.
import { spawnSync } from "node:child_process";
import { promises as dnsp } from "node:dns";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { hubNodes, namesHost, retiringHosts } from "./retired-hosts.mjs";

export const DOOR_HOME = "gcp-door";
/** The ssh alias OpenARK's test host answers to after the move: the ark user on the ARK home. */
export const ARK_ALIAS = "ark-test";
/** The fleet telemetry prober's box (tokens-and-context tools/telemetry): `{ prober: { ssh, dir } }`, home-relative. */
export const PROBER_CONFIG = ".local/share/fleet-telemetry/fleet.local.json";
/** What OpenARK's in-game proof needs on its host (compute-2026-12-21 handoff, ask 67). */
export const ARK_NEEDS = { freeGb: 40, ramGb: 15, wineMajor: 9 };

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
 * The roles. `o`: { old (admin ssh alias), names (the old box's names, lowercase Set), ip, fleetNodeId, arkHome, offbox
 * (OpenARK's offbox alias today) }. Each row: id, holds (hosts.json `holds` it answers for), what, to, move, answers,
 * units (the old box's units it accounts for), check(ctx, phase) -> { ok, saw }, prove (a slower real proof, run last).
 */
export function cutoverRoles(o) {
  const arkHome = o.arkHome ?? DOOR_HOME;
  const oldArk = o.offbox ?? o.old;
  const isOld = (v) => Boolean(v) && namesHost(v, o.names ?? new Set([o.old]));
  return [
    {
      id: "door-runner",
      holds: ["door-runner", "door-runner-role"],
      what: "the door runner: every repo's door and after-land suites",
      to: DOOR_HOME,
      move: `compute gcp door up (the warm snapshot), door setup-runner, door seed in every repo; ~/.door/config.json runners [${DOOR_HOME}, boat:door-runner], machines.json door-runner ${DOOR_HOME}`,
      answers: (phase) => `ssh ${phase === "after" ? DOOR_HOME : o.old} finds ~/door and its seats file; ~/.door/config.json's first runner and machines.json door-runner name it`,
      // systemd-run scopes of after-land suites, and the headless browsers door and job tests start.
      units: [/^run-u\d+\.scope$/, /^app-org\.chromium\.Chromium-\d+\.scope$/],
      async check(ctx, phase) {
        const host = phase === "after" ? DOOR_HOME : o.old;
        const r = await ctx.ssh(host, `test -d "$HOME/door" && echo door-dir; test -r "$HOME/door/.runner/seats" && echo "seats $(cat "$HOME/door/.runner/seats")"; echo probe-ok`);
        const cfg = ctx.json(".door/config.json") ?? {};
        const first = Array.isArray(cfg.runners) ? cfg.runners[0] : cfg.runner;
        const role = ctx.json(".compute-fleet/machines.json")?.roles?.["door-runner"];
        const points = phase === "after" ? first === DOOR_HOME && role === DOOR_HOME : isOld(first) && isOld(role);
        const seats = /seats (.+)/.exec(r.out)?.[1];
        const ok = /door-dir/.test(r.out) && points;
        return { ok, saw: `${/probe-ok/.test(r.out) ? `~/door ${/door-dir/.test(r.out) ? "there" : "MISSING"}${seats ? `, seats ${seats}` : ""}` : "no ssh answer"}; first runner ${first ?? "(none)"}, door-runner role ${role ?? "(none)"}` };
      },
    },
    {
      id: "pool-box",
      holds: ["pool-box"],
      what: "a compute fleet worker (pool jobs)",
      to: "dropped: compute places pool jobs on Boat, GCP and this PC",
      move: "machines.json pool-box dropped; the old box's fleet worker stopped, its `retired` marker keeping it stopped across reboots",
      answers: (phase) => (phase === "after" ? "machines.json has no pool-box, the old box's fleet node is offline, and another fleet node is online" : "machines.json pool-box names the old box and its fleet node is online"),
      units: [/^compute-worker\.service$/, /^cw-.*\.scope$/],
      async check(ctx, phase) {
        const role = ctx.json(".compute-fleet/machines.json")?.roles?.["pool-box"];
        const nodes = await ctx.fleetNodes();
        if (!nodes) return { ok: false, saw: "the fleet hub did not answer" };
        const mine = nodes.find((n) => n.id === o.fleetNodeId);
        const others = nodes.filter((n) => n.online && n.id !== o.fleetNodeId);
        const ok = phase === "after" ? !role && !mine?.online && others.length > 0 : isOld(role) && Boolean(mine?.online);
        return { ok, saw: `pool-box ${role ?? "(none)"}; old node ${mine ? (mine.online ? "online" : "offline") : "absent"}; ${others.length} other node(s) online` };
      },
    },
    {
      id: "openark-offbox",
      holds: ["openark-offbox"],
      what: "OpenARK's off-box host: parity, coverage and test-map overflow",
      to: `${ARK_ALIAS} (the ark user on ${arkHome}), with the in-game proof; never the live game host, and a busy test host queues the run`,
      move: `~/.openark/hosts.json offbox ${ARK_ALIAS}`,
      answers: (phase) => `ssh ${phase === "after" ? ARK_ALIAS : oldArk} finds the ark binary and the ASE server tree, and ~/.openark/hosts.json offbox names it`,
      units: [],
      async check(ctx, phase) {
        const hj = ctx.json(".openark/hosts.json") ?? {};
        const host = phase === "after" ? ARK_ALIAS : hj.offbox ?? oldArk;
        const r = await ctx.ssh(host, `test -x /srv/ark/bin/ark && echo arkbin; test -x /srv/ark/server/ShooterGame/Binaries/Linux/ShooterGameServer && echo server; echo probe-ok`);
        const ok = (phase === "after" ? hj.offbox === ARK_ALIAS : isOld(hj.offbox)) && /arkbin/.test(r.out) && /server/.test(r.out);
        return { ok, saw: `offbox ${hj.offbox ?? "(none)"}; on ${host}: ${/probe-ok/.test(r.out) ? `ark binary ${/arkbin/.test(r.out) ? "yes" : "NO"}, server tree ${/server/.test(r.out) ? "yes" : "NO"}` : "no ssh answer"}` };
      },
    },
    {
      id: "openark-ingame",
      holds: ["openark-ingame"],
      what: "OpenARK's in-game proof (ask 67) with its headless Wine ARK client and test maps: `openark train` refuses a release without it",
      to: `${ARK_ALIAS} (the ark user on ${arkHome})`,
      move: `/srv/ark copied from the old box to ${arkHome} (server tree, Wine client prefix, ark binary, toolchains, test-map, parity and proof data; build outputs and the three secret files stay behind); Wine 9 and xvfb from apt; ~/.openark/hosts.json ingame ${ARK_ALIAS}`,
      answers: (phase) => `\`openark ingame host\` accepts ${phase === "after" ? ARK_ALIAS : "today's test host"} and finds no test target (in-game, parity, coverage) on the live game host, and it has Wine ${ARK_NEEDS.wineMajor}, xvfb, bun, the server tree, the Wine client, the ark binary, the msvc target, ${ARK_NEEDS.freeGb} GB free and ${ARK_NEEDS.ramGb + 1} GB RAM`,
      prove: "bun tools/openark.ts ingame run --probe client-ping --worktree (in ~/Projects/OpenARK; cold Wine client ~730 s, it also leaves the client warm)",
      units: [/^ark-test-.*\.service$/, /^ark-hold-.*\.scope$/, /^winclient-.*\.service$/],
      async check(ctx, phase) {
        const hj = ctx.json(".openark/hosts.json") ?? {};
        const host = hj.ingame ?? hj.offbox;
        const pointed = phase === "after" ? hj.ingame === ARK_ALIAS : isOld(host);
        const h = ctx.openark(["ingame", "host"]);
        if (!host) return { ok: false, saw: `~/.openark/hosts.json has no ingame or offbox: no test host, so every release is refused` };
        const probe = judgeArkProbe((await ctx.ssh(host, ARK_PROBE)).out);
        const ok = pointed && probe.ok && (h == null || h.status === 0);
        return { ok, saw: `test host ${host}${pointed ? "" : " (NOT the expected one)"}; ${h == null ? "no OpenARK checkout: ingame host not run" : `ingame host exit ${h.status}`}; ${probe.saw}` };
      },
    },
    {
      id: "vigil-shadow",
      holds: [],
      what: "Vigil's read-only shadow (vigild, enforce off, record on): it records the test maps that run beside it",
      to: `${ARK_ALIAS} (beside the test maps it records)`,
      move: "/srv/ark/vigil (binaries, keys, recordings) copied with /srv/ark; vigild stopped on the old box before the copy and started on the new one",
      answers: (phase) => `on ${phase === "after" ? ARK_ALIAS : oldArk}, 127.0.0.1:7780/healthz says ok and its dashboard refuses a request without the admin token`,
      units: [/^vigild\.service$/],
      async check(ctx, phase) {
        const host = phase === "after" ? ARK_ALIAS : oldArk;
        const r = await ctx.ssh(host, `printf 'health %s\\n' "$(curl -s --max-time 3 http://127.0.0.1:7780/healthz)"; printf 'admin %s\\n' "$(curl -s --max-time 3 http://127.0.0.1:7780/)"; echo probe-ok`);
        const health = /health (.*)/.exec(r.out)?.[1]?.trim();
        const admin = /admin (.*)/.exec(r.out)?.[1]?.trim();
        const ok = health === "ok" && /token/i.test(admin ?? "");
        return { ok, saw: /probe-ok/.test(r.out) ? `on ${host}: healthz ${health || "(nothing)"}, dashboard without token: ${admin || "(nothing)"}` : `${host} did not answer over ssh` };
      },
    },
    {
      id: "fleet-prober",
      holds: ["fleet-prober"],
      what: "the fleet telemetry prober: the outside watcher whose probes and outage history survive a PC reboot",
      to: DOOR_HOME,
      move: `~/fleet-prober (code and outage history) and its user unit copied to ${DOOR_HOME}, started there and stopped on the old box; fleet.local.json prober.ssh ${DOOR_HOME}`,
      answers: (phase) => `on ${phase === "after" ? DOOR_HOME : o.old}, fleet-prober.service is active and wrote its probe store in the last 5 minutes; fleet.local.json prober.ssh names it`,
      units: [/^fleet-prober\.service$/],
      async check(ctx, phase) {
        const cfg = ctx.json(PROBER_CONFIG)?.prober;
        if (!cfg?.ssh) return { ok: true, saw: "no prober in fleet.local.json on this PC: nothing to move" };
        const host = phase === "after" ? DOOR_HOME : o.old;
        const dir = String(cfg.dir ?? "fleet-prober").replace(/[^\w./-]/g, "");
        const r = await ctx.ssh(host, `printf 'active %s\\n' "$(systemctl --user is-active fleet-prober.service)"; find "$HOME/${dir}/data" -maxdepth 1 -name 'prober.sqlite*' -mmin -5 2>/dev/null | grep -q . && echo fresh; echo probe-ok`);
        const active = /active (\S+)/.exec(r.out)?.[1];
        const fresh = /fresh/.test(r.out);
        const points = phase === "after" ? cfg.ssh === DOOR_HOME : isOld(cfg.ssh);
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
export async function survey({ old, arkHome = DOOR_HOME, phase = "before", ctx = realCtx(), hostsJson = ctx.json(".compute-fleet/hosts.json"), sshConfig = "" } = {}) {
  // The fleet node's label names the box too (machines.json's pool-box role is that label).
  const h = retiringHosts(hostsJson ?? {}, sshConfig, (await ctx.fleetNodes()) ?? []).find((x) => x.alias === old || x.sshHost === old);
  const row = (hostsJson?.hosts ?? []).find((x) => x.alias === old || x.sshHost === old);
  const roles = cutoverRoles({ old, names: h?.names, ip: row?.ip, fleetNodeId: row?.fleetNodeId, arkHome, offbox: ctx.json(".openark/hosts.json")?.offbox });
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
  return { ok, phase, old, arkHome, retiring: Boolean(h), rows, units, unrowed: missing, noHome };
}

function print(s) {
  const head = s.phase === "after" ? "after the move" : "dry run (nothing changes)";
  console.log(`cutover roles of ${s.old}, ${head}; OpenARK's test work goes to ${s.arkHome}${s.arkHome === DOOR_HOME ? " (the door VM, inside GCP's $3/day cap)" : " (a dedicated box: new spend, needs the owner's yes)"}`);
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
  const old = argv.find((a, i) => !a.startsWith("--") && argv[i - 1] !== "--ark-home");
  if (!old) {
    console.error("usage: cutover-roles.mjs <old ssh alias> [--ark-home <ssh alias>] [--after] [--json]");
    return 2;
  }
  const at = argv.indexOf("--ark-home");
  const arkHome = at >= 0 ? argv[at + 1] : DOOR_HOME;
  let sshConfig = "";
  try {
    sshConfig = readFileSync(path.join(os.homedir(), ".ssh", "config"), "utf8");
  } catch {}
  const s = await survey({ old, arkHome, phase: argv.includes("--after") ? "after" : "before", sshConfig });
  if (argv.includes("--json")) console.log(JSON.stringify({ ...s, rows: s.rows.map((r) => ({ id: r.role.id, to: r.role.to, answers: r.role.answers(s.phase), ok: r.ok, saw: r.saw })) }, null, 2));
  else print(s);
  return s.ok ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exit(await main(process.argv.slice(2)));
