// retired-hosts — a rented box that is not renewed is left in one window, never before it and never after it. Its
// hosts.json row is cancelled with a cancelDate (the last paid day ends at 00:00Z that date):
//   - before EXIT_OPENS_H hours ahead of that (the box's paid compute is free to use): leaving early fails. Every job
//     the row `holds` must still point at the box, no paid replacement may run (gcp.json doorRunner, the GCP door VM),
//     and no self-stop may be armed on the box (an enabled *retire*.timer or the fleet worker's `retired` marker).
//   - from POINTERS_GONE_H hours ahead of it: anything still pointing at the box fails.
// For a box ending 2026-12-29 the exit window is 2026-12-27 00:00Z to 2026-12-28 00:00Z.
//
//   node tools/compute-pool/retired-hosts.mjs [--now <iso>] [--json]
//   exit 0: in order; 1: left too early, or still pointed at too late
//
// `holds` (hosts.json): "door-runner" (~/.door/config.json's first runner), "door-runner-role" and "pool-box"
// (machines.json roles),
// "openark-offbox" (~/.openark/hosts.json offbox), "openark-ingame" (its ingame, else offbox), "fleet-prober"
// (~/.local/share/fleet-telemetry/fleet.local.json prober.ssh). A box's names: its hosts.json alias, sshHost, IP, host id, instance
// name and fleet node id, every ~/.ssh/config alias whose HostName is its IP, and its fleet node's label. Pointers are
// where placement and doors read a machine from: ~/.door/config.json and warm.json, machines.json roles,
// ~/.openark/hosts.json, the telemetry prober's box, every ~/Projects/*/door.json, and the fleet hub's online nodes. hosts.json is the inventory and
// machines.json `providers` the provider's API (how the box is cancelled), so neither counts.
// 2026-12-21: the old pool box (paid to 12-29) was emptied 8 days early: its door-runner and pool-box roles and OpenARK's
// offbox host moved, a paid GCP door VM ran, and a self-stop was armed. Jon: "It's free compute for a week".
import { existsSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

/** tokens-and-context's fleet telemetry prober box, `{ prober: { ssh, dir } }` (home-relative). */
export const PROBER_FILE = [".local", "share", "fleet-telemetry", "fleet.local.json"];
export const EXIT_OPENS_H = 48;
export const POINTERS_GONE_H = 24;
const HOUR = 3_600_000;

/**
 * Hosts going away: [{ alias, sshHost, cancelDate, exitOpens, deadline (ms), holds, names: Set<lowercase> }].
 * `fleetNodes` (the hub's) adds the label of the box's own fleet node: machines.json names the pool box by it.
 */
export function retiringHosts(hostsJson, sshConfig = "", fleetNodes = []) {
  const aliasesByIp = sshAliasesByIp(sshConfig);
  const labelOf = (id) => (fleetNodes ?? []).find((n) => n.id === id)?.label;
  return (hostsJson?.hosts ?? [])
    .filter((h) => h.cancelDate && /cancel|retir/i.test(String(h.status ?? "")))
    .map((h) => {
      const names = [h.alias, h.sshHost, h.ip, h.hostId, h.instanceName, h.fleetNodeId, labelOf(h.fleetNodeId), ...(aliasesByIp.get(h.ip) ?? [])].filter(Boolean).map((s) => String(s).toLowerCase());
      const end = Date.parse(`${h.cancelDate}T00:00:00Z`);
      return { alias: h.alias, sshHost: h.sshHost ?? h.alias, cancelDate: h.cancelDate, exitOpens: end - EXIT_OPENS_H * HOUR, deadline: end - POINTERS_GONE_H * HOUR, holds: Array.isArray(h.holds) ? h.holds : [], names: new Set(names) };
    });
}

/** ~/.ssh/config: Map<HostName, [alias...]> for Host blocks with a literal HostName. */
export function sshAliasesByIp(text) {
  const out = new Map();
  let hosts = [];
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*(Host|HostName)\s+(.+?)\s*$/i.exec(line);
    if (!m) continue;
    if (/^host$/i.test(m[1])) hosts = m[2].split(/\s+/).filter((h) => !/[*?]/.test(h));
    else for (const h of hosts) out.set(m[2], [...(out.get(m[2]) ?? []), h]);
  }
  return out;
}

/** Every string in a JSON value with its path ("runners[0]", "roles.pool-box"), object keys included as `<path>{key}`. */
export function* jsonStrings(v, at = "") {
  if (typeof v === "string") yield { at, value: v };
  else if (Array.isArray(v)) for (const [i, x] of v.entries()) yield* jsonStrings(x, `${at}[${i}]`);
  else if (v && typeof v === "object")
    for (const [k, x] of Object.entries(v)) {
      yield { at: `${at}{${k}}`, value: k };
      yield* jsonStrings(x, at ? `${at}.${k}` : k);
    }
}

/** A string names a host when it is one of its names, or one of them is a whole token in it ("boat:x", "ubuntu@ip", "node-ab12 (old label)"). */
export function namesHost(value, names) {
  const s = String(value).toLowerCase();
  if (names.has(s)) return true;
  for (const n of names) {
    const i = s.indexOf(n);
    if (i < 0) continue;
    const before = s[i - 1] ?? " ";
    const after = s[i + n.length] ?? " ";
    if (!/[a-z0-9.-]/.test(before) && !/[a-z0-9.-]/.test(after)) return true;
  }
  return false;
}

/** The pointer files: [{ file, pick(json) -> json subtree that counts }]. */
export function pointerSources(home = os.homedir()) {
  const all = (j) => j;
  const files = [
    { file: path.join(home, ".door", "config.json"), pick: all },
    { file: path.join(home, ".door", "warm.json"), pick: all },
    { file: path.join(home, ".compute-fleet", "machines.json"), pick: (j) => ({ roles: j?.roles ?? {} }) },
    { file: path.join(home, ".compute-fleet", "t3-workers.json"), pick: all },
    { file: path.join(home, ".openark", "hosts.json"), pick: all },
    // The fleet telemetry prober's box; only `prober` counts (its targets are what it watches, not where it runs).
    { file: path.join(home, ...PROBER_FILE), pick: (j) => ({ prober: j?.prober ?? {} }) },
  ];
  const projects = path.join(home, "Projects");
  try {
    for (const d of readdirSync(projects)) {
      const f = path.join(projects, d, "door.json");
      if (existsSync(f)) files.push({ file: f, pick: all });
    }
  } catch {}
  return files;
}

/** Where each job a box can hold is read from: { file, at, value(json) }. */
export const HOLDS = {
  "door-runner": { file: [".door", "config.json"], at: "runners[0]", value: (j) => (Array.isArray(j?.runners) ? j.runners[0] : j?.runner) },
  "door-runner-role": { file: [".compute-fleet", "machines.json"], at: "roles.door-runner", value: (j) => j?.roles?.["door-runner"] },
  "pool-box": { file: [".compute-fleet", "machines.json"], at: "roles.pool-box", value: (j) => j?.roles?.["pool-box"] },
  "openark-offbox": { file: [".openark", "hosts.json"], at: "offbox", value: (j) => j?.offbox },
  // OpenARK's in-game proof host: `ingame`, else `offbox` (tools/ingame/proof.ts testHost), so dropping `offbox` moves it too.
  "openark-ingame": { file: [".openark", "hosts.json"], at: "ingame (else offbox)", value: (j) => j?.ingame ?? j?.offbox },
  "fleet-prober": { file: PROBER_FILE, at: "prober.ssh", value: (j) => j?.prober?.ssh },
};

/** Jobs the box should still hold but no longer points at: [{ host, why }]. `read(file)` -> parsed JSON (throws when missing). */
export function movedHolds(h, home, read = (f) => JSON.parse(readFileSync(f, "utf8"))) {
  const out = [];
  for (const job of h.holds) {
    const where = HOLDS[job];
    if (!where) {
      out.push({ host: h.alias, why: `holds "${job}", which this check cannot read` });
      continue;
    }
    const file = path.join(home, ...where.file);
    let v;
    try {
      v = where.value(read(file));
    } catch {}
    if (!v || !namesHost(v, h.names)) out.push({ host: h.alias, why: `${job} moved off it: ${file} ${where.at} = ${v ?? "(none)"}` });
  }
  return out;
}

/** Pointers to retiring hosts: [{ host, where, value }]. `fleetNodes`: the hub's nodes ([{ id, label, online }]) or null. */
export function findPointers(hosts, sources, { read = (f) => JSON.parse(readFileSync(f, "utf8")), fleetNodes = null } = {}) {
  const out = [];
  for (const src of sources) {
    let j;
    try {
      j = src.pick(read(src.file));
    } catch {
      continue; // missing or unreadable: it points nowhere
    }
    for (const { at, value } of jsonStrings(j)) for (const h of hosts) if (namesHost(value, h.names)) out.push({ host: h.alias, where: `${src.file} ${at}`, value });
  }
  for (const n of fleetNodes ?? []) {
    if (!n.online) continue;
    for (const h of hosts) if (namesHost(n.id, h.names)) out.push({ host: h.alias, where: `fleet hub: online node ${n.id} (${n.label ?? ""})`, value: n.id });
  }
  return out;
}

/**
 * { failing, rows } at `now`. `early`: [{ host, why }] signs the box is being left (movedHolds, a running paid
 * replacement, an armed self-stop); they fail only before the exit window opens. Pointers fail only from the deadline.
 */
export function judge(hosts, pointers, now = Date.now(), early = []) {
  const iso = (t) => new Date(t).toISOString().slice(0, 16).replace("T", " ") + "Z";
  const rows = hosts.map((h) => {
    const mine = pointers.filter((p) => p.host === h.alias);
    const leaving = early.filter((e) => e.host === h.alias);
    const tooEarly = now < h.exitOpens && leaving.length > 0;
    const tooLate = now >= h.deadline && mine.length > 0;
    return { host: h.alias, cancelDate: h.cancelDate, exitOpens: iso(h.exitOpens), deadline: iso(h.deadline), pointers: mine, early: leaving, tooEarly, tooLate, failing: tooEarly || tooLate };
  });
  return { failing: rows.some((r) => r.failing), rows };
}

export async function hubNodes() {
  try {
    const { hubFetch, loadHubConfig } = await import("./hub.mjs");
    const cfg = loadHubConfig();
    if (!cfg) return null;
    const r = await hubFetch(cfg, "/api/fleet", { signal: AbortSignal.timeout(5000) });
    const j = typeof r?.json === "function" ? await r.json() : r;
    return j?.nodes ?? null;
  } catch {
    return null;
  }
}

/** The box's own exit signs over ssh: an enabled *retire*.timer, or the fleet worker's `retired` marker. null: unreachable. */
export const SELF_STOP_PROBE = `systemctl --user list-unit-files '*retire*.timer' --state=enabled --no-legend 2>/dev/null | awk '{print $1}'; [ -e "$HOME/.compute-worker/retired" ] && echo "marker:$HOME/.compute-worker/retired"; echo probe-ok`;
export function parseSelfStop(out) {
  if (!/probe-ok/.test(out)) return null;
  return out.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && l !== "probe-ok");
}
function selfStops(h) {
  const r = spawnSync("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", h.sshHost, SELF_STOP_PROBE], { encoding: "utf8", windowsHide: true, timeout: 20_000 });
  return parseSelfStop(String(r.stdout ?? ""));
}

/** The paid replacement that must not run before the window: the GCP door VM (gcp.json doorRunner), or null. */
async function paidReplacement() {
  try {
    const { doorVmConfig, doorVmState } = await import("./gcp-door.mjs");
    const { loadGcpConfig } = await import("./gcp.mjs");
    const cfg = loadGcpConfig();
    const d = doorVmConfig(cfg);
    if (!d) return null;
    const s = await doorVmState({ d, cfg });
    return { name: d.name, status: s.status };
  } catch (e) {
    return { name: "door VM", status: "UNKNOWN", error: e.message };
  }
}

async function main(argv) {
  const at = argv.indexOf("--now");
  const now = at >= 0 ? Date.parse(argv[at + 1]) : Date.now();
  const home = os.homedir();
  const read = (f) => {
    try {
      return readFileSync(f, "utf8");
    } catch {
      return "";
    }
  };
  const hostsText = read(path.join(home, ".compute-fleet", "hosts.json"));
  if (!hostsText) {
    console.log("retired-hosts: no ~/.compute-fleet/hosts.json on this machine: nothing to check");
    return 0;
  }
  const fleetNodes = await hubNodes();
  const hosts = retiringHosts(JSON.parse(hostsText), read(path.join(home, ".ssh", "config")), fleetNodes ?? []);
  const notes = [];
  const early = [];
  const before = hosts.filter((h) => now < h.exitOpens);
  if (before.length) {
    for (const h of before) early.push(...movedHolds(h, home));
    const vm = await paidReplacement();
    if (vm && /^(RUNNING|STAGING|PROVISIONING)$/.test(vm.status)) for (const h of before) early.push({ host: h.alias, why: `the paid replacement ${vm.name} is ${vm.status} on GCP` });
    if (vm?.status === "UNKNOWN") notes.push(`the GCP door VM's state could not be read (${vm.error ?? "gcloud"})`);
    for (const h of before) {
      const s = selfStops(h);
      if (s == null) notes.push(`${h.alias} did not answer over ssh: its self-stop timers were not checked`);
      else for (const x of s) early.push({ host: h.alias, why: `a self-stop is armed on it: ${x}` });
    }
  }
  const verdict = judge(hosts, findPointers(hosts, pointerSources(home), { fleetNodes }), now, early);
  if (fleetNodes == null) notes.push("the fleet hub did not answer; its nodes were not checked");
  if (argv.includes("--json")) console.log(JSON.stringify({ ...verdict, notes }, null, 2));
  else {
    for (const r of verdict.rows) {
      const head = `${r.failing ? "FAIL" : "ok  "} ${r.host}: paid to ${r.cancelDate}; leave it between ${r.exitOpens} and ${r.deadline}`;
      console.log(head);
      if (r.tooEarly || (r.early.length && !r.tooLate)) for (const e of r.early) console.log(`       ${r.tooEarly ? "too early" : "leaving"}: ${e.why}`);
      if (r.tooLate || now >= Date.parse(r.exitOpens.replace(" ", "T"))) for (const p of r.pointers) console.log(`       ${r.tooLate ? "still points at it" : "to move"}: ${p.where} = ${p.value}`);
      else console.log(`       ${r.pointers.length} pointer(s) at it, to move inside the window`);
    }
    for (const n of notes) console.log(`retired-hosts: ${n}`);
    console.log(verdict.failing ? "retired-hosts: FAILING" : `retired-hosts: ok (${hosts.length} retiring host(s))`);
  }
  return verdict.failing ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exit(await main(process.argv.slice(2)));
