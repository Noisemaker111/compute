// game-host — hosts the owner keeps for something else (live game servers) and closes to routed pool work.
//
//   node tools/compute-pool/game-host.mjs [--hours 24] [--json]
//
// A host row in ~/.compute-fleet/hosts.json with `"poolWork": false` is closed: placement (place.mjs buildCandidates,
// queueNode, orderedPlaceKeys) never offers its place to a routed job, whatever the need (`--need os=linux` included),
// and placementSnapshot (compute.mjs) neither probes it nor opens the box hop to it. An explicit pin still runs there:
// `--here` on the box itself, or `--node <machine>`. The row maps to places by its alias or sshHost (the configured
// VPS alias -> "vps") and by its fleetNodeId ("fleet:<id>").
//
// Run as a script it is the check: exit 1 when the pool ledger shows any routed job on a closed host in the last
// --hours (default 24). 2026-12-21: the box running the owner's live game maps took 231 pool jobs in a day.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readConfig } from "./config.mjs";
import { statePath } from "./state-dir.mjs";

/** Whether a probed box is serving live game servers now (compute-daemon /status, or the direct probe). */
export const hostsLiveGames = (box) =>
  Number(box?.gameServersRunning ?? (Number(box?.arkMapsRunning ?? 0) + Number(box?.asaServersRunning ?? 0))) > 0 ||
  // The box's one-hop view (/box) carries no server count, only what its game units use.
  Number(box?.hostSplit?.gameCores ?? 0) > 0;

/** Why such a box takes no job at all right now: more runnable work than cores, so more would reach the players. */
export function liveHostOverloaded(box) {
  if (!hostsLiveGames(box) || !(Number(box.load1) > Number(box.cores))) return null;
  return `hosts live game servers and its load ${Number(box.load1).toFixed(1)} is above its ${box.cores} cores`;
}

/** A place's routing key ("vps", "fleet:<id>", "boat", ...), as place.mjs routingKeyOf (not imported: place.mjs imports this). */
const routingKeyOf = (place) => {
  const cls = String(place).split(":")[0];
  return cls === "fleet" ? String(place) : cls;
};

/** Routing keys closed to pool work -> the reason placement prints, from a hosts.json value. */
export function closedPlaces(hosts, { vpsAliases = ["vps"] } = {}) {
  const list = Array.isArray(hosts) ? hosts : (hosts?.hosts ?? []);
  const vps = new Set(vpsAliases.filter(Boolean));
  const out = {};
  for (const h of list) {
    if (h?.poolWork !== false) continue;
    const why = `closed to pool work (hosts.json "${h.alias ?? h.sshHost}" has poolWork: false); pin it with --here on the box or --node to run there anyway`;
    if (vps.has(h.alias) || vps.has(h.sshHost)) out.vps = why;
    if (h.fleetNodeId) out[`fleet:${h.fleetNodeId}`] = why;
  }
  return out;
}

/** closedPlaces() for this machine: hosts.json under the state dir (or COMPUTE_HOSTS_FILE), the configured VPS aliases. */
export function readClosedPlaces(env = process.env) {
  const file = env.COMPUTE_HOSTS_FILE || statePath("hosts.json");
  if (!existsSync(file)) return {};
  let hosts;
  try {
    hosts = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return {};
  }
  const { alias, jobAlias } = readConfig(env).vps;
  return closedPlaces(hosts, { vpsAliases: [alias, jobAlias] });
}

/** Pool-ledger rows (ledger.mjs) routed to a closed place since `sinceMs`. */
export function closedPlaceJobs(rows, closed, sinceMs = 0) {
  return rows.filter((r) => r?.src === "pool" && r.place && Object.hasOwn(closed, routingKeyOf(r.place)) && Date.parse(r.ts) >= sinceMs);
}

/** {ok, lines} for the check. */
export function closedVerdict(jobs, closed, hours) {
  const keys = Object.keys(closed);
  if (!keys.length) return { ok: true, lines: ["no host in hosts.json has poolWork: false; nothing to check"] };
  const byPlace = {};
  for (const j of jobs) byPlace[routingKeyOf(j.place)] = (byPlace[routingKeyOf(j.place)] ?? 0) + 1;
  const lines = keys.map((k) => `${byPlace[k] ? "FAIL" : "ok  "} ${k}: ${byPlace[k] ?? 0} pool job(s) in the last ${hours} h`);
  return { ok: jobs.length === 0, lines };
}

function readLedger(file) {
  if (!existsSync(file)) return [];
  const rows = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {}
  }
  return rows;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const i = args.indexOf("--hours");
  const hours = i >= 0 ? Number(args[i + 1]) : 24;
  if (!(hours > 0)) {
    console.error("--hours takes a positive number");
    process.exit(2);
  }
  const closed = readClosedPlaces();
  const jobs = closedPlaceJobs(readLedger(statePath("ledger.jsonl")), closed, Date.now() - hours * 3600_000);
  const v = closedVerdict(jobs, closed, hours);
  if (args.includes("--json")) console.log(JSON.stringify({ ...v, closed: Object.keys(closed), jobs: jobs.map(({ id, ts, place, need }) => ({ id, ts, place, need })) }, null, 1));
  else console.log(v.lines.join("\n"));
  process.exitCode = v.ok ? 0 : 1;
}
