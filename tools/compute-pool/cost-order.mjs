// The built-in place order, computed from the capacity ledger (capacity.mjs) instead of typed in.
//
// A unit's effective cost is the cash it costs plus what it is worth if it would otherwise survive; a unit forecast
// to lapse costs nothing. Places sort by class, then by effective $/h:
//   lapsing  paid capacity forecast to lapse (Boat plan hours at the current pace, a cancelled host paid into the
//            future that the pool can still reach): use it first, soonest deadline first.
//   paid     flat or plan capacity that renews (the VPS, fleet machines, Colab CU on pace): no cash per job.
//   owner    the owner's own GPU (GPU jobs only, when the broker shows no game).
//   scarce   credit that survives (GCP free credit, nothing lapses before Dec 2027): every dollar used is gone.
// The owner's PC is last for CPU work, always. The owner's routing priority (place.mjs mergeRoutingOrder) still wins
// over all of this; places a job cannot use are dropped by placement, never here.
import { COLAB_USD_PER_CU, day, forecastLapse, paceOf, readCapacity } from "./capacity.mjs";

const CLASS_RANK = { lapsing: 0, paid: 1, owner: 2, scarce: 3, last: 9 };
const n1 = (n) => (n >= 100 ? n.toFixed(0) : n.toFixed(1));

// Hourly units each place draws, to turn a row's $/unit into $/h: Boat bills plan hours at the type's rate (the pool
// opens large VMs while the plan has room: 2x), Colab CPU 0.26 CU/h and a T4 2.17 CU/h (cost.mjs, measured), GCP the
// Spot machine's $/h (an e2-standard-8 ~ $0.07/h, an L4 ~ $0.25/h; gcp.mjs prices them exactly at placement).
const UNITS_PER_H = { boat: 2, colabCpu: 0.26, colabGpu: 2.17, gcpCpu: 0.07, gcpGpu: 0.25 };

/** Facts per routing key from the ledger: { cls, usdH, why, deadline }. */
export function placeFacts(ledger, { now = Date.now(), gpu = false, enrolledHosts = [] } = {}) {
  const rows = ledger?.rows ?? [];
  const facts = {};
  const boat = rows.find((r) => r.id === "boat-plan");
  if (boat && !gpu) {
    const lapse = forecastLapse(boat, now);
    const end = Date.parse(boat.expiresAt);
    const pace = paceOf(boat);
    facts.boat = lapse > 0
      ? { cls: "lapsing", usdH: 0, deadline: end, why: `~${n1(lapse)} Boat plan h forecast to lapse ${day(end)} at ${n1(pace)} h/day: free to use ($0/h effective)` }
      : { cls: "paid", usdH: (boat.cashPerUnit ?? 0) * UNITS_PER_H.boat, why: `Boat plan hours are on pace to be used by ${day(end)}: worth ~$${((boat.cashPerUnit ?? 0) * UNITS_PER_H.boat).toFixed(3)}/h` };
  }
  const vps = rows.find((r) => r.id === "host-vps");
  if (!gpu) facts.vps = { cls: "paid", usdH: 0, why: vps ? `flat $${Math.round((vps.cashPerUnit ?? 0) * 30)}/mo${vps.renewsAt ? `, renews ${day(Date.parse(vps.renewsAt))}` : ""}: $0/h when it has room` : "flat monthly: $0/h when it has room" };
  // A cancelled host still paid into the future: first, but only while the pool can reach it (a fleet node).
  for (const r of rows.filter((x) => x.kind === "flat" && x.cancelAt && Date.parse(x.cancelAt) > now)) {
    const key = enrolledHosts.find((e) => e.alias === r.alias)?.key;
    if (key && !gpu) facts[key] = { cls: "lapsing", usdH: 0, deadline: Date.parse(r.cancelAt), why: `${r.alias} is paid until ${day(Date.parse(r.cancelAt))} and then gone: $0/h` };
  }
  const colab = rows.find((r) => r.id === "colab-cu");
  if (colab) {
    const lapse = forecastLapse(colab, now);
    const cuH = gpu ? UNITS_PER_H.colabGpu : UNITS_PER_H.colabCpu;
    const usdH = lapse > 0 ? 0 : cuH * (colab.cashPerUnit ?? COLAB_USD_PER_CU);
    facts.colab = lapse > 0
      ? { cls: "lapsing", usdH: 0, deadline: Date.parse(colab.expiresAt), why: `~${n1(lapse)} Colab CU forecast to lapse: free to use` }
      : { cls: "paid", usdH, why: `Colab CU from the monthly plan, on pace (~$${usdH.toFixed(3)}/h at the pay-as-you-go price)` };
  }
  const gcpAll = rows.filter((r) => r.provider === "gcp");
  const grants = gcpAll.filter((r) => r.remaining != null);
  if (grants.length) {
    const lapse = grants.reduce((s, g) => s + forecastLapse(g, now), 0);
    const left = grants.reduce((s, g) => s + (g.remaining ?? 0), 0);
    const last = Math.max(...grants.map((g) => Date.parse(g.expiresAt) || 0));
    const usdH = gpu ? UNITS_PER_H.gcpGpu : UNITS_PER_H.gcpCpu;
    if (left <= 0) {
      facts.gcp = { cls: "last", usdH: Infinity, why: "$0.00 GCP free credit left (new GCP starts refused)" };
    } else {
      facts.gcp = lapse > 0
        ? { cls: "lapsing", usdH: 0, deadline: Math.min(...grants.map((g) => Date.parse(g.expiresAt) || Infinity)), why: `~$${lapse.toFixed(2)} GCP credit forecast to lapse: free to use` }
        : { cls: "scarce", usdH, why: `$${left.toFixed(2)} GCP credit${last ? ` lasts to ${new Date(last).getUTCFullYear()}` : ""} and nothing lapses: every $ used is gone (~$${usdH.toFixed(2)}/h)` };
    }
  } else if (gcpAll.length) {
    facts.gcp = { cls: "last", usdH: Infinity, why: "GCP free credit is unknown or stale (new GCP starts refused)" };
  }
  if (gpu) facts.pc = { cls: "owner", usdH: 0, why: "the RTX 3070, while the GPU broker shows no game: $0/h, before GCP's scarce credit" };
  else facts.pc = { cls: "last", usdH: 0, why: "the owner's PC: always last for CPU work" };
  return facts;
}

/**
 * Sort routing keys by their facts: class, then effective $/h, then soonest deadline; keys with no facts (fleet
 * machines, extra providers) count as paid $0/h and keep their given order. Returns { keys, why }.
 */
export function rankKeys(keys, facts) {
  const fleet = { cls: "paid", usdH: 0, why: "a fleet machine: $0/h" };
  const f = (k) => facts[k] ?? (k.startsWith("fleet:") ? fleet : { cls: "paid", usdH: 0, why: null });
  const sorted = keys
    .map((k, i) => ({ k, i, x: f(k) }))
    .sort((a, b) => CLASS_RANK[a.x.cls] - CLASS_RANK[b.x.cls] || a.x.usdH - b.x.usdH || (a.x.deadline ?? Infinity) - (b.x.deadline ?? Infinity) || a.i - b.i);
  return { keys: sorted.map((s) => s.k), why: Object.fromEntries(sorted.filter((s) => s.x.why).map((s) => [s.k, s.x.why])) };
}

/**
 * The cost order for placement: { cpu: facts, gpu: facts, asOf } from the ledger, or null when there is no ledger
 * (a fresh machine, the tests): then the built-in order stands.
 */
export function costOrder(ledger = readCapacity(), { now = Date.now(), enrolledHosts = [] } = {}) {
  if (!ledger?.rows?.length) return null;
  return { cpu: placeFacts(ledger, { now, enrolledHosts }), gpu: placeFacts(ledger, { now, gpu: true, enrolledHosts }), asOf: ledger.updatedAt, now };
}

/** True when the cost order would put the owner's GPU ahead of GCP for GPU work. */
export const pcGpuInOrder = (order) => Boolean(order?.gpu?.pc);

/** Fleet nodes that are hosts in hosts.json (matched by public IP or a `fleetNodeId` on the host row). */
export function enrolledHostsFrom(hosts = [], nodes = []) {
  const out = [];
  for (const h of hosts) {
    const n = nodes.find((x) => x.online && ((h.fleetNodeId && x.id === h.fleetNodeId) || (h.ip && [x.telemetry?.ip, x.hardware?.ip, x.ip].includes(h.ip))));
    if (n) out.push({ alias: h.alias, key: `fleet:${n.id}` });
  }
  return out;
}

