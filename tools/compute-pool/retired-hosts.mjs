// retired-hosts — fails when anything this PC runs still points at a rented box that is going away, once it is close to
// its end date. A box goes away when its hosts.json row is cancelled with a cancelDate; from POINTERS_GONE_DAYS before
// that date every pointer to it fails the check, so the move is done while the box still answers.
//
//   node tools/compute-pool/retired-hosts.mjs [--now <iso>] [--json]
//   exit 0: no pointer, or the deadline is still ahead (pointers listed, not a failure); 1: a pointer after the deadline
//
// A box's names: its hosts.json alias, sshHost, IP, host id, instance name and fleet node id, plus every ~/.ssh/config
// alias whose HostName is its IP (OpenARK reached the old box through such an alias) and the label of its fleet node. Pointers are where placement and doors read a
// machine from: ~/.door/config.json and warm.json (door runners), machines.json roles, ~/.openark/hosts.json (the parity
// and test-map host), every ~/Projects/*/door.json, and the fleet hub's online nodes. hosts.json itself is the inventory
// and machines.json `providers` is the provider's API (how the box is cancelled), so neither counts.
// 2026-12-21: the old pool box (paid to 12-29, not renewed) held the door runner, the pool box, OpenARK's offbox host and a fleet
// node, all in PC config no repo test could see.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const POINTERS_GONE_DAYS = 2;
const DAY = 86_400_000;

/**
 * Hosts going away: [{ alias, cancelDate, deadline (ms), names: Set<lowercase> }]. `fleetNodes` (the hub's) adds the
 * label of the box's own fleet node: machines.json named the pool box by that label ("pool-box": "<label>").
 */
export function retiringHosts(hostsJson, sshConfig = "", fleetNodes = []) {
  const aliasesByIp = sshAliasesByIp(sshConfig);
  const labelOf = (id) => (fleetNodes ?? []).find((n) => n.id === id)?.label;
  return (hostsJson?.hosts ?? [])
    .filter((h) => h.cancelDate && /cancel|retir/i.test(String(h.status ?? "")))
    .map((h) => {
      const names = [h.alias, h.sshHost, h.ip, h.hostId, h.instanceName, h.fleetNodeId, labelOf(h.fleetNodeId), ...(aliasesByIp.get(h.ip) ?? [])].filter(Boolean).map((s) => String(s).toLowerCase());
      return { alias: h.alias, cancelDate: h.cancelDate, deadline: Date.parse(`${h.cancelDate}T00:00:00Z`) - POINTERS_GONE_DAYS * DAY, names: new Set(names) };
    });
}

/** ~/.ssh/config: Map<HostName, [alias...]> for single-alias Host blocks with a literal HostName. */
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
    { file: path.join(home, ".openark", "hosts.json"), pick: all },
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

/** { failing, rows: [{ host, cancelDate, deadline, pointers, failing }] } at `now`. */
export function judge(hosts, pointers, now = Date.now()) {
  const rows = hosts.map((h) => {
    const mine = pointers.filter((p) => p.host === h.alias);
    return { host: h.alias, cancelDate: h.cancelDate, deadline: new Date(h.deadline).toISOString().slice(0, 10), pointers: mine, failing: now >= h.deadline && mine.length > 0 };
  });
  return { failing: rows.some((r) => r.failing), rows };
}

async function hubNodes() {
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
  const verdict = judge(hosts, findPointers(hosts, pointerSources(home), { fleetNodes }), now);
  if (argv.includes("--json")) console.log(JSON.stringify({ ...verdict, fleetNodesRead: fleetNodes != null }, null, 2));
  else {
    for (const r of verdict.rows) {
      const days = Math.ceil((Date.parse(r.deadline) - now) / DAY);
      const head = `${r.failing ? "FAIL" : "ok  "} ${r.host}: ends ${r.cancelDate}, pointers must be gone by ${r.deadline}`;
      console.log(`${head} (${r.pointers.length ? `${r.pointers.length} left${days > 0 ? `, ${days} day(s) to go` : ""}` : "none left"})`);
      for (const p of r.pointers) console.log(`       ${p.where} = ${p.value}`);
    }
    if (fleetNodes == null) console.log("retired-hosts: the fleet hub did not answer; its nodes were not checked");
    console.log(verdict.failing ? "retired-hosts: FAILING (move each pointer above off the box)" : `retired-hosts: ok (${hosts.length} retiring host(s))`);
  }
  return verdict.failing ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exit(await main(process.argv.slice(2)));
