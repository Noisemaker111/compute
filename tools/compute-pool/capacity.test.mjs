// The capacity ledger (capacity.mjs) and the cost order it drives (cost-order.mjs, place.mjs). Numbers are the ones
// read from each account on 2026-12-14; nothing here touches the network.
import "./test-env.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { placementSnapshot } from "../compute.mjs";
import { vpsFirstIn } from "./box-lease.mjs";
import {
  aiRows, boatRows, cloudflareRows, creditLines, debitCapacity, forecastLapse, gcpBalance, gcpRows, hostRows, ledgerBurn,
  mergeRows, readCapacity, recordGcpAnchor, refreshCapacity, setManualRows, slopePerDay, warnings, withReading,
} from "./capacity.mjs";
import { costOrder, enrolledHostsFrom, placeFacts, rankKeys } from "./cost-order.mjs";
import { buildCandidates, cpuRoutingOrder, orderedPlaceKeys, parseNeed } from "./place.mjs";

const NOW = Date.parse("2026-12-14T05:30:00Z");
const DAY = 864e5;
const BILLING = { plan: "box_20", planEnd: "2027-01-07T14:31:57.000Z", planHoursLeft: 472.72, planHours: 555.56, cancelsAtEnd: true, walletUsd: 5, packHoursLeft: 138.89, packUsd: 5, nextStartUsd: 0, canStart: true, types: { small: true, default: true, large: true } };
const tmpFile = (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-capacity-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "capacity.json");
};

test("a balance slope over less than 7 days never pulls the pace below the pool's 7-day burn; a week-long one stands", () => {
  const h = (days, from, to) => [{ t: new Date(NOW - days * DAY).toISOString(), remaining: from }, { t: new Date(NOW).toISOString(), remaining: to }];
  const row = (history) => ({ id: "colab-cu", kind: "units", remaining: 2078.94, expiresAt: new Date(NOW + 90 * DAY).toISOString(), burnPerDay7d: 44.68, history });
  // Dec 14: 15 h of readings moved 3.5 CU (5.5/day) while pool jobs burned 44.7/day over the week: 1587 CU "lapsing" was wrong.
  const t0 = NOW - 0.64 * DAY;
  const first = mergeRows({ rows: [] }, [{ ...row(), remaining: 2082.44, asOf: new Date(t0).toISOString() }], t0);
  const short = mergeRows(first, [{ ...row(), asOf: new Date(NOW).toISOString() }], NOW).rows[0];
  assert.equal(short.accountBurnPerDay, 5.47);
  assert.equal(forecastLapse(short, NOW), 0);
  // A week of readings that shows less than the pool is the provider's word (refunds, a grant landing mid-week).
  const long = { ...row(h(8, 2122.94, 2078.94)), accountBurnPerDay: 5.5, accountBurnFrom: "balance readings" };
  assert.ok(forecastLapse(long, NOW) > 1500);
});

test("Boat: the plan period's own burn (VMs idling between jobs too) forecasts the lapse, not pool jobs alone", () => {
  const [plan, pack] = boatRows(BILLING, { now: NOW, burn7d: 3.73 });
  assert.equal(plan.id, "boat-plan");
  assert.equal(plan.cancelAt, BILLING.planEnd);
  assert.equal(plan.autoRenew, false);
  // 82.84 h used since Dec 7 14:31 (6.62 d): ~12.5 h/day.
  assert.ok(Math.abs(plan.accountBurnPerDay - 12.51) < 0.05, String(plan.accountBurnPerDay));
  const lapse = forecastLapse(plan, NOW);
  assert.ok(lapse > 160 && lapse < 180, String(lapse));
  // At the pool's pace alone it would be ~380 h, as the brief measured.
  const poolOnly = forecastLapse({ ...plan, accountBurnPerDay: null }, NOW);
  assert.ok(poolOnly > 370 && poolOnly < 390, String(poolOnly));
  assert.equal(pack.id, "boat-pack");
  assert.equal(forecastLapse(pack, NOW), 0, "a pack with no expiry never lapses");
});

test("GCP: two console reads measure what the inventory never meters; spend comes off the soonest-expiring grant", () => {
  const anchors = [{ usd: 152.92, asOf: "2026-12-09T03:55:40.257Z" }, { usd: 107.18, asOf: "2026-12-14T04:30:00.000Z", meteredSincePrev: 10.19 }];
  const gcp = { available: true, creditUsd: 107.18, creditAsOf: "2026-12-14T04:30:00.000Z", spentUsd: 0.14 };
  const b = gcpBalance(gcp, anchors, NOW);
  assert.equal(b.meteredLeft, 107.04);
  // $45.74 drawn, $10.19 metered: $35.55 over 5.02 days.
  assert.ok(Math.abs(b.unmeteredPerDay - 7.08) < 0.02, String(b.unmeteredPerDay));
  assert.ok(b.estimate < b.meteredLeft && b.estimate > 106.5, String(b.estimate));
  const ledger = { rows: [
    { id: "gcp-credit-100", provider: "gcp", granted: 100, remaining: 100, remainingAtAnchor: 100, expiresAt: "2027-12-07T00:00:00Z" },
    { id: "gcp-credit-40", provider: "gcp", granted: 40, remaining: 7.18, remainingAtAnchor: 7.18, expiresAt: "2027-12-06T00:00:00Z" },
  ], gcp: { anchors } };
  const rows = gcpRows(gcp, ledger, { now: NOW });
  const g40 = rows.find((r) => r.id === "gcp-credit-40");
  const g100 = rows.find((r) => r.id === "gcp-credit-100");
  assert.equal(g100.remaining, 100, "the later grant is untouched while the earlier one has money");
  assert.ok(g40.remaining < 7.18 && g40.remaining > 6.5, String(g40.remaining));
  assert.ok(Math.abs(g40.remaining + g100.remaining - b.estimate) < 0.02);
  assert.equal(rows.every((r) => forecastLapse(r, NOW) === 0), true, "at ~$9/day nothing lapses before Dec 2027");
});

test("hosts: a cancelled host paid into the future lapses unless the pool can reach it; an active one renews", () => {
  const hosts = [
    { alias: "vps", provider: "ovh", status: "active", ip: "203.0.113.5", monthlyUsd: 30, startedAt: "2026-12-09", name: "OVH" },
    { alias: "old-server", provider: "cloud-box", status: "cancelled", ip: "203.0.113.9", monthlyUsd: 30, cancelDate: "2026-12-29", name: "Cloud-box" },
    { alias: "gone", provider: "cloud-box", status: "cancelled", monthlyUsd: 30, cancelDate: "2026-12-01", name: "Old" },
  ];
  const rows = hostRows(hosts, { now: NOW, nextRenewal: () => "2027-01-09" });
  assert.deepEqual(rows.map((r) => r.id), ["host-vps", "host-old-server"], "a host past its end date is not capacity");
  const old = rows.find((r) => r.alias === "old-server");
  assert.equal(old.idlePaid, true);
  assert.equal(forecastLapse(old, NOW), 15);
  assert.match(warnings({ rows }, NOW).join("\n"), /old-server.*paid until Dec 29 and idle: not enrolled/);
  const vps = rows.find((r) => r.alias === "vps");
  assert.equal(vps.renewsAt, "2027-01-09");
  assert.equal(forecastLapse(vps, NOW), 0);
  // Enrolled: the hub shows it as an online fleet node at its IP.
  const enrolled = enrolledHostsFrom(rows, [{ id: "n9", online: true, telemetry: { ip: "203.0.113.9" } }]);
  assert.deepEqual(enrolled, [{ alias: "old-server", key: "fleet:n9" }]);
  const inPool = hostRows(hosts, { now: NOW, enrolled: (h) => h.alias === "old-server" }).find((r) => r.alias === "old-server");
  assert.equal(forecastLapse(inPool, NOW), 0);
});

test("Cloudflare: Durable Object rows read named per Worker; the overage is a warning, not lapsing capacity", () => {
  const [row] = cloudflareRows({ dos: { rows: 193.87e9, byScript: { "afg-test": 191.34e9, "afg-prod": 2.54e9 } }, cycle: { end: "2026-12-20" }, readAt: "2026-12-14T05:50:00Z" }, { now: NOW });
  assert.equal(row.overUsd, 168.87);
  assert.equal(forecastLapse(row, NOW), 0);
  assert.match(warnings({ rows: [row] }, NOW)[0], /Cloudflare: ~\$168\.87 .*afg-test read 191\.34 B/);
});

test("AI plans: Compute's usage answer is filed, credit balances are not filed twice, spare share lapses at reset", () => {
  const usage = { generatedAt: "2026-12-14T05:34:24Z", pools: [
    { id: "claude-duet", name: "Duet", state: "ok", binding: "week", usedPct: 0.8, resetsAt: Date.parse("2026-12-19T22:00:00Z"), sparePct: 95.6, source: "recorded", ageSec: 4584 },
    { id: "gcp-credits", state: "ok", binding: "credits", usedPct: 33, sparePct: null, source: "recorded" },
    { id: "claude-btg", state: "unread", usedPct: null },
  ] };
  const rows = aiRows(usage, { now: NOW });
  assert.deepEqual(rows.map((r) => r.id), ["ai-claude-duet"]);
  assert.equal(forecastLapse(rows[0], NOW), 95.6);
  assert.match(warnings({ rows }, NOW)[0], /claude-duet: ~96% of this week lapses at its reset Dec 19/);
});

test("merge: manual fields survive a live read, a source read in full drops its stale rows, readings give a slope", (t) => {
  const file = tmpFile(t);
  setManualRows([{ id: "ai-claude", provider: "claude", kind: "tokens", cancelAt: "2027-01-02T00:00:00Z" }], { file, now: NOW });
  let l = refreshCapacity({ ai: { generatedAt: new Date(NOW).toISOString(), pools: [{ id: "claude", state: "ok", binding: "week", usedPct: 46, resetsAt: NOW + 5 * DAY, sparePct: null }, { id: "codex", state: "ok", binding: "week", usedPct: 100 }] } }, { file, now: NOW });
  const claude = l.rows.find((r) => r.id === "ai-claude");
  assert.equal(claude.cancelAt, "2027-01-02T00:00:00Z");
  assert.equal(claude.remaining, 54);
  l = refreshCapacity({ ai: { pools: [{ id: "claude", state: "ok", binding: "week", usedPct: 50 }] } }, { file, now: NOW + 1000 });
  assert.equal(l.rows.some((r) => r.id === "ai-codex"), false, "codex no longer reported: dropped");
  assert.equal(l.rows.some((r) => r.id === "ai-claude"), true, "a manual row stays");
  // Readings: a falling balance gives a burn; a balance that grew (a grant) starts over.
  let h = withReading([], 100, "2026-12-01T00:00:00Z");
  h = withReading(h, 90, "2026-12-02T00:00:00Z");
  assert.equal(slopePerDay(h), 10);
  assert.deepEqual(withReading(h, 500, "2026-12-03T00:00:00Z"), [{ t: "2026-12-03T00:00:00Z", remaining: 500 }]);
});

test("refresh keeps the pool's burn when no job ledger was read (a placement billing read), and a job's end debits its row", (t) => {
  const file = tmpFile(t);
  const rows = [{ t: new Date(NOW - DAY).toISOString(), place: "boat:bx_1", tier: "large", billedMs: 3.6e6 }];
  assert.ok(Math.abs(ledgerBurn(rows, { now: NOW }).boat - 2 / 7) < 1e-9, "a large VM hour is 2 plan h");
  refreshCapacity({ boat: BILLING, usageRows: rows }, { file, now: NOW });
  const l = refreshCapacity({ boat: { billing: BILLING } }, { file, now: NOW + 1000 });
  assert.equal(l.rows.find((r) => r.id === "boat-plan").burnPerDay7d, 0.29);
  assert.equal(debitCapacity("boat:bx_1", { planH: 2.5 }, { file, now: NOW + 2000 }), true);
  assert.equal(readCapacity(file).rows.find((r) => r.id === "boat-plan").remaining, 470.22);
  assert.equal(debitCapacity("vps", { usd: 0 }, { file }), false, "a flat place draws nothing");
  assert.equal(debitCapacity("boat:x", { planH: 1 }, { file: path.join(path.dirname(file), "none.json") }), false, "no ledger, no file written");
  assert.equal(existsSync(path.join(path.dirname(file), "none.json")), false);
});

test("compute credits text: table, GCP's not-counted line and use-it-or-lose-it", (t) => {
  const file = tmpFile(t);
  recordGcpAnchor({ usd: 152.92, asOf: "2026-12-09T03:55:40.257Z" }, { file });
  recordGcpAnchor({ usd: 107.18, asOf: "2026-12-14T04:30:00.000Z", meteredSincePrev: 10.19 }, { file });
  const l = refreshCapacity({ boat: BILLING, gcp: { available: true, creditUsd: 107.18, creditAsOf: "2026-12-14T04:30:00.000Z", spentUsd: 0.14 }, colab: { balanceCu: 2082.44 } }, { file, now: NOW });
  const text = creditLines(l, NOW).join("\n");
  assert.match(text, /boat-plan +473\/556 plan h +ends Jan 7 2027/);
  assert.match(text, /GCP credit: \$107\.18 at the console read .* = \$107\.04/);
  assert.match(text, /not counting Vertex AI, the Gemini API and other projects/);
  assert.match(text, /Boat: ~1\d\d plan h lapse Jan 7 2027 at current pace/);
  assert.match(text, /`colab usage` shows one balance, not the grants/);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).rows.map((r) => r.id).sort(), ["boat-pack", "boat-plan", "colab-cu", "gcp-credit"]);
});

// --- cost order ---------------------------------------------------------------------------------------------------

const LAPSING = { updatedAt: new Date(NOW).toISOString(), rows: [
  { ...boatRows(BILLING, { now: NOW })[0] },
  { id: "host-vps", kind: "flat", alias: "vps", cashPerUnit: 1, renewsAt: "2027-01-09" },
  { id: "colab-cu", provider: "colab", kind: "units", remaining: 2082, expiresAt: new Date(NOW + 90 * DAY).toISOString(), burnPerDay7d: 44.6, cashPerUnit: 0.0999 },
  { id: "gcp-credit-100", provider: "gcp", kind: "usd", remaining: 100, expiresAt: "2027-12-07T00:00:00Z", accountBurnPerDay: 9.1 },
] };

test("cost order from the ledger: lapsing Boat hours first, the flat build-box, Colab, GCP's scarce credit, the PC last", () => {
  const order = costOrder(LAPSING, { now: NOW });
  const cpu = rankKeys(["vps", "boat", "colab", "pc", "gcp"], order.cpu);
  assert.deepEqual(cpu.keys, ["boat", "vps", "colab", "gcp", "pc"]);
  assert.match(cpu.why.boat, /Boat plan h forecast to lapse Jan 7 2027/);
  assert.match(cpu.why.gcp, /nothing lapses/);
  assert.deepEqual(rankKeys(["colab", "gcp", "pc"], order.gpu).keys, ["colab", "pc", "gcp"]);
  // Boat on pace: its hours are worth their price, so the flat build-box goes first.
  const onPace = { ...LAPSING, rows: LAPSING.rows.map((r) => (r.id === "boat-plan" ? { ...r, accountBurnPerDay: 25 } : r)) };
  assert.deepEqual(rankKeys(["vps", "boat", "colab", "pc", "gcp"], placeFacts(onPace, { now: NOW })).keys, ["vps", "colab", "boat", "gcp", "pc"]);
  // A cancelled host still paid until Dec 29 goes first, but only once it is a fleet node the pool reaches.
  const withOld = { ...LAPSING, rows: [...LAPSING.rows, { id: "host-old-server", kind: "flat", alias: "old-server", cancelAt: "2026-12-29", remaining: 15, idlePaid: false }] };
  const facts = placeFacts(withOld, { now: NOW, enrolledHosts: [{ alias: "old-server", key: "fleet:n9" }] });
  assert.deepEqual(rankKeys(["vps", "boat", "fleet:n9", "colab", "pc", "gcp"], facts).keys.slice(0, 3), ["fleet:n9", "boat", "vps"]);
  assert.equal(placeFacts(withOld, { now: NOW })["fleet:n9"], undefined, "not enrolled: never ranked");
  assert.equal(costOrder({ rows: [] }), null, "no ledger: the built-in order stands");
});

const idleVps = { reachable: true, cores: 8, load1: 1, cpuPct: 10, ramAvailGb: 40, ramTotalGb: 64, diskFreeGb: 200 };
const boatSnap = { available: true, billing: BILLING, sandboxes: [] };

test("placement: with the ledger Boat comes first and says why; the owner's routing priority still wins", () => {
  const costOrder_ = costOrder(LAPSING, { now: NOW });
  const snap = { vps: idleVps, boat: boatSnap, colab: { available: false }, gcp: { available: false }, fleetNodes: [], leases: [], now: NOW, costOrder: costOrder_ };
  const r = buildCandidates(parseNeed("cpu"), snap);
  assert.equal(r.candidates[0].place, "boat:new");
  assert.match(r.candidates[0].why, /cost order: ~1\d\d Boat plan h forecast to lapse/);
  assert.equal(r.candidates[1].place, "vps");
  assert.equal(cpuRoutingOrder(snap)[0], "boat");
  const owned = buildCandidates(parseNeed("cpu"), { ...snap, routing: { cpuOrder: ["vps"], gpuOrder: [], disabled: [] } });
  assert.equal(owned.candidates[0].place, "vps");
  assert.match(owned.candidates[0].why, /ranked by the owner's routing priority/);
  // No ledger: exactly the old order and reasons.
  const plain = buildCandidates(parseNeed("cpu"), { ...snap, costOrder: null });
  assert.equal(plain.candidates[0].place, "vps");
  assert.doesNotMatch(plain.candidates[0].why, /cost order/);
  assert.deepEqual(orderedPlaceKeys(parseNeed("cpu"), {}), ["vps", "boat", "colab", "pc", "gcp"]);
});

test("vpsFirstIn follows the cost order when the owner ranked nothing", () => {
  assert.equal(vpsFirstIn(null, ["boat", "vps"]), false);
  assert.equal(vpsFirstIn({ cpuOrder: [], disabled: ["boat"] }, ["boat", "vps"]), true);
  assert.equal(vpsFirstIn({ cpuOrder: ["vps"], disabled: [] }, ["boat", "vps"]), true, "the owner's order wins");
  assert.equal(vpsFirstIn(null), true);
});

const pcWithGpu = (broker) => ({
  local: true, cores: 16, cpuPct: 5, ramFreeGb: 40, activeGames: [], gpuApps: [], heavyLocal: [],
  gpu: { name: "NVIDIA GeForce RTX 3070", utilPct: 2, vramUsedMb: 1000, vramTotalMb: 8192, powerW: 20 }, gpuBroker: broker,
});

test("GPU: the RTX 3070 sits between Colab and GCP only while the broker answers and shows no game", () => {
  const order = costOrder(LAPSING, { now: NOW });
  const base = { colab: { available: true, sessions: [] }, gcp: { available: true }, fleetNodes: [], leases: [], costOrder: order };
  const ok = buildCandidates(parseNeed("gpu"), { ...base, pc: pcWithGpu({ holder: null, ownerGame: null }) });
  assert.deepEqual(ok.candidates.map((c) => c.place), ["colab:new", "pc:gpu", "gcp:new"]);
  assert.match(ok.candidates[1].why, /broker shows no game/);
  const game = buildCandidates(parseNeed("gpu"), { ...base, pc: pcWithGpu({ holder: null, ownerGame: { name: "ARK" } }) });
  assert.equal(game.candidates.some((c) => c.place === "pc:gpu"), false);
  assert.ok(game.notes.some((n) => /pc: a game is active \(ARK\)/.test(n)));
  const noBroker = buildCandidates(parseNeed("gpu"), { ...base, pc: pcWithGpu(null) });
  assert.ok(noBroker.notes.some((n) => /broker did not answer/.test(n)));
  const big = buildCandidates(parseNeed("gpu,vram=24"), { ...base, pc: pcWithGpu({}) });
  assert.equal(big.candidates.some((c) => c.place === "pc:gpu"), false, "a job the card cannot hold");
  const plain = buildCandidates(parseNeed("gpu"), { ...base, costOrder: null, pc: pcWithGpu({}) });
  assert.equal(plain.candidates.some((c) => c.place === "pc:gpu"), false, "no ledger: only jobs that ask for it");
});

test("placementSnapshot: Boat first in the cost order means Boat is probed, and GPU probes the PC only when it is ranked", async () => {
  const calls = { vps: 0, fleet: 0, boat: 0, pc: 0 };
  const probes = {
    vps: async () => { calls.vps++; return idleVps; },
    fleet: async () => { calls.fleet++; return { configured: true, reachable: true, nodes: [], leases: [], routing: null }; },
    boat: async () => { calls.boat++; return boatSnap; },
    pc: async () => { calls.pc++; return pcWithGpu({}); },
  };
  const order = costOrder(LAPSING, { now: NOW });
  const snap = await placementSnapshot(parseNeed("cpu"), { probes, costOrder: order });
  assert.equal(calls.boat, 1);
  assert.equal(snap.deferredPlaces, undefined);
  assert.equal(snap.costOrder, order);
  const gpu = await placementSnapshot(parseNeed("gpu"), { probes, costOrder: order });
  assert.equal(calls.pc, 2, "once for the CPU snapshot, once for the GPU one");
  assert.ok(gpu.pc);
  const before = calls.pc;
  await placementSnapshot(parseNeed("gpu"), { probes, costOrder: null });
  assert.equal(calls.pc, before, "no ledger: the PC is not probed for GPU work");
});
