// Tiered placement: a plain CPU job whose owner order puts the VPS first (and reachable) must not pay for the
// Boat billing/list reads or the PC probe before it starts. Probes are injected fakes; nothing here touches the network.
import "./test-env.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { placementSnapshot, parseRunArgs, runWithRetry, trustedBoxFleet } from "../compute.mjs";
import { runJob } from "./job.mjs";
import { buildCandidates, cpuRoutingOrder, parseNeed, routingKeyOf } from "./place.mjs";

const vpsNode = { id: "game-host-1", label: "game-host", online: true, hardware: { hostname: "game-host", platform: "linux", cores: 16, ramTotalGb: 64 }, limits: { enabled: true, maxCores: 16, maxRamGb: 48 } };
const friendNode = {
  id: "friend-1", label: "Friend PC", online: true, caps: ["workspace", "outs"],
  hardware: { hostname: "friend-pc", platform: "linux", cores: 16, ramTotalGb: 32, diskTotalGb: 500 },
  limits: { enabled: true, maxCores: 12, maxRamGb: 24, maxCpuPct: 90 },
  telemetry: { cpuPct: 4, ramFreeGb: 26, diskFreeGb: 300 },
};
const idlePc = (extra = {}) => ({
  local: true, cores: 16, cpuPct: 5, ramFreeGb: 40, ramTotalGb: 64, diskFreeGb: 200,
  activeGames: [], agentGames: [], gpuApps: [], heavyLocal: [], gpu: null, ...extra,
});
const reachableVps = { reachable: true, cores: 16, load1: 1, ramAvailGb: 40, ramTotalGb: 64, diskFreeGb: 200, diskTotalGb: 400 };

function fakeProbes({ routing = { cpuOrder: [], gpuOrder: [], disabled: [] }, vps = reachableVps, nodes = [vpsNode] } = {}) {
  const calls = { vps: 0, fleet: 0, boat: 0, pc: 0 };
  const probes = {
    vps: async () => { calls.vps++; return vps; },
    fleet: async () => { calls.fleet++; return { configured: true, reachable: true, nodes, leases: [], routing }; },
    boat: async () => { calls.boat++; return { available: true, billing: {}, sandboxes: [] }; },
    pc: async () => { calls.pc++; return idlePc(); },
  };
  return { calls, probes };
}

test("a quiet job probes Boat even when the vps is first and reachable (the vps can never take it)", async () => {
  const { calls, probes } = fakeProbes();
  const snap = await placementSnapshot(parseNeed("cpu,quiet"), { probes });
  assert.equal(calls.boat, 1);
  assert.equal(snap.boat.deferred, undefined);
  assert.equal(snap.deferredPlaces, undefined);
});

test("pinned inputs never probe elastic capacity or fall back to a PC or a hub-only worker", async () => {
  const { calls, probes } = fakeProbes({ vps: { reachable: false }, nodes: [friendNode] });
  const opts = parseRunArgs(["--inputs", "pins.json", "--dry-run", "--", "true"]);
  const snap = await placementSnapshot(opts.need, { ...opts, probes });
  assert.deepEqual(calls, { vps: 1, fleet: 1, boat: 0, pc: 0 });
  for (const key of ["boat", "colab", "gcp"]) assert.equal(snap[key].available, false);
  const res = await runJob({ ...opts, history: false }, snap);
  assert.equal(res.code, 69);
  assert.deepEqual(res.queueTargets, []);
  const trusted = await runJob({ ...opts, history: false }, { ...snap, hostSshByNode: { [friendNode.id]: "configured" } });
  assert.equal(trusted.place, "fleet:" + friendNode.id);
});

test("(a) tiered placement: vps first and reachable => boat and pc probes are never called", async () => {
  const { calls, probes } = fakeProbes();
  const snap = await placementSnapshot(parseNeed("cpu"), { probes });
  assert.equal(calls.vps, 1);
  assert.equal(calls.fleet, 1);
  assert.equal(calls.boat, 0);
  assert.equal(calls.pc, 0);
  assert.equal(snap.vps.reachable, true);
  assert.equal(snap.boat.available, false);
  assert.equal(snap.boat.deferred, true);
  assert.match(snap.boat.error, /not probed: vps is first and reachable/);
  assert.equal(snap.pc, null);
  assert.deepEqual(snap.deferredPlaces, ["boat", "pc"]);
});

test("(b) tiered placement: owner cpuOrder with boat first => all places are probed", async () => {
  const { calls, probes } = fakeProbes({ routing: { cpuOrder: ["boat", "vps"], gpuOrder: [], disabled: [] } });
  const snap = await placementSnapshot(parseNeed("cpu"), { probes });
  assert.equal(calls.boat, 1);
  if (process.platform === "win32" || true) assert.equal(calls.pc, 1);
  assert.equal(snap.boat.deferred, undefined);
  assert.equal(snap.deferredPlaces, undefined);
  assert.notEqual(snap.pc, null);
});

test("(c) tiered placement: vps unreachable => all places are probed", async () => {
  const { calls, probes } = fakeProbes({ vps: { reachable: false, error: "ssh down" } });
  const snap = await placementSnapshot(parseNeed("cpu"), { probes });
  assert.equal(calls.boat, 1);
  assert.equal(calls.pc, 1);
  assert.equal(snap.deferredPlaces, undefined);
});

test("(d) tiered placement: vps in exclude => all places are probed", async () => {
  const { calls, probes } = fakeProbes();
  const snap = await placementSnapshot(parseNeed("cpu"), { probes, exclude: ["vps"] });
  assert.equal(calls.boat, 1);
  assert.equal(calls.pc, 1);
  assert.equal(snap.deferredPlaces, undefined);
});

test("(e) tiered placement: GPU, local and here needs keep their old probes", async () => {
  // GPU: fleet only; boat/pc never probed, pc stays null.
  {
    const { calls, probes } = fakeProbes();
    const snap = await placementSnapshot(parseNeed("gpu"), { probes });
    assert.equal(calls.fleet, 1);
    assert.equal(calls.vps, 0);
    assert.equal(calls.boat, 0);
    assert.equal(calls.pc, 0);
    assert.equal(snap.pc, null);
    assert.equal(snap.deferredPlaces, undefined);
  }
  // Local: pc + fleet only.
  {
    const { calls, probes } = fakeProbes();
    const snap = await placementSnapshot(parseNeed("local"), { probes });
    assert.equal(calls.pc, 1);
    assert.equal(calls.fleet, 1);
    assert.equal(calls.vps, 0);
    assert.equal(calls.boat, 0);
    assert.equal(snap.deferredPlaces, undefined);
  }
  // Here: boat never probed (on the PC, the pc probe; on game-host, vps+fleet), exactly as before.
  {
    const { calls, probes } = fakeProbes();
    const snap = await placementSnapshot(parseNeed("cpu"), { here: true, probes });
    assert.equal(calls.boat, 0);
    assert.equal(snap.deferredPlaces, undefined);
    assert.ok("onVps" in snap || "pc" in snap);
    if (process.platform === "win32" && os.hostname().toLowerCase() !== "game-host") assert.equal(calls.pc, 1);
  }
});

test("(f) runWithRetry: first-tier exit 69 with tried null triggers exactly one full-tier rerun and returns its result", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-tiers-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const deferredSnap = {
    vps: { reachable: false, error: "no room" }, vpsNode: null, fleetNodes: [], leases: [],
    boat: { available: false, deferred: true, error: "not probed: vps is first and reachable" },
    pc: null, deferredPlaces: ["boat", "pc"],
    colab: { available: false, error: "no colab" }, gcp: { available: false, error: "no gcp" },
  };
  const fullSnap = {
    vps: { reachable: false, error: "no room" }, vpsNode: null, fleetNodes: [], leases: [],
    boat: { available: false, error: "boat CLI not installed on this machine" },
    pc: idlePc(), colab: { available: false, error: "no colab" }, gcp: { available: false, error: "no gcp" },
  };
  const snapCalls = [];
  const errLines = [];
  const stderrLines = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, ...rest) => { stderrLines.push(String(chunk)); return true; };
  let result;
  try {
    result = await runWithRetry(
      { ...parseRunArgs(["--no-wait", "--cwd", dir, "--", "true"]), here: false },
      {
        history: false, supervise: false,
        decisionsFile: path.join(dir, "decisions.jsonl"), ledgerFile: path.join(dir, "ledger.jsonl"),
        sink: { out: () => {}, err: (l) => errLines.push(l) },
      },
      async (need, opts) => {
        snapCalls.push({ tier: opts?.tier, exclude: opts?.exclude });
        return opts?.tier === "full" ? fullSnap : deferredSnap;
      },
    );
  } finally {
    process.stderr.write = origWrite;
  }
  assert.equal(snapCalls.length, 2, JSON.stringify(snapCalls));
  assert.notEqual(snapCalls[0].tier, "full");
  assert.equal(snapCalls[1].tier, "full");
  assert.ok(Array.isArray(snapCalls[0].exclude));
  assert.match(stderrLines.join(""), /vps cannot take it now; checking the other places/);
  assert.equal(result.code, 0);
  assert.equal(result.tried, "pc");
  // The internal tier-1 VPS handoff must not pollute decisions.jsonl with a fake exit-69 failure row.
  const rows = readFileSync(path.join(dir, "decisions.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.equal(rows[0].exit, 0);
});

test("(g) a deferred boat/pc produces no 'passed over boat' note, and dry-run lists the not-probed places once", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-tiers-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const snap = {
    vps: reachableVps, vpsNode, fleetNodes: [vpsNode], leases: [],
    boat: { available: false, deferred: true, error: "not probed: vps is first and reachable" },
    pc: null, deferredPlaces: ["boat", "pc"],
    colab: { available: false, error: "no colab" }, gcp: { available: false, error: "no gcp" },
  };
  const built = buildCandidates(parseNeed("cpu"), snap);
  assert.ok(!built.notes.some((n) => /^boat:/.test(n)), JSON.stringify(built.notes));
  assert.ok(!built.notes.some((n) => /^pc:/.test(n)), JSON.stringify(built.notes));

  const errLines = [];
  const r = await runJob(
    {
      need: parseNeed("cpu"), cmdParts: ["true"], outs: [], sync: false, cwd: dir, dryRun: true,
      history: false, sink: { out: () => {}, err: (l) => errLines.push(l) },
    },
    snap,
  );
  assert.equal(r.code, 0);
  assert.ok(!errLines.some((l) => /passed over boat/.test(l)), errLines.join("\n"));
  assert.ok(!errLines.some((l) => /passed over pc/.test(l)), errLines.join("\n"));
  const notProbed = errLines.filter((l) => /not probed \(vps is first and has room\): boat, pc/.test(l));
  assert.equal(notProbed.length, 1, errLines.join("\n"));
});

test("(h) cpuRoutingOrder is the single order applyRouting applies, for several policies including disabled keys", () => {
  const billing = {
    plan: "box_20", planEnd: "2030-06-01T14:30:00.000Z", planHoursLeft: 550, planHours: 555,
    cancelsAtEnd: true, walletUsd: 5, keepGoing: false, nextStartUsd: 0, canStart: true, blocked: null,
    startsLeftToday: 200, types: { small: true, default: true, large: true, xlarge: false },
  };
  const base = {
    vps: reachableVps, vpsNode, fleetNodes: [vpsNode, friendNode],
    boat: { available: true, billing, sandboxes: [] },
    colab: { available: true, sessions: [] }, gcp: { available: true },
    pc: idlePc(), leases: [], now: Date.parse("2026-12-08T04:00:00Z"),
  };
  const policies = [
    undefined,
    { cpuOrder: [], gpuOrder: [], disabled: [] },
    { cpuOrder: ["boat", "vps"], gpuOrder: [], disabled: [] },
    { cpuOrder: ["fleet:friend-1", "pc", "vps"], gpuOrder: [], disabled: [] },
    { cpuOrder: ["gcp", "boat"], gpuOrder: [], disabled: ["pc", "colab"] },
    { cpuOrder: [], gpuOrder: [], disabled: ["vps", "boat", "fleet:friend-1", "gcp"] },
  ];
  for (const routing of policies) {
    const snap = { ...base, routing };
    const helperOrder = cpuRoutingOrder({ routing, fleetNodes: snap.fleetNodes, vpsNode });
    const candidateKeys = buildCandidates(parseNeed("cpu"), snap).candidates.map((c) => routingKeyOf(c.place));
    // Candidate keys, collapsed to first sighting, must equal the helper restricted to places that had a candidate.
    const collapsed = [...new Set(candidateKeys)];
    const present = new Set(candidateKeys);
    assert.deepEqual(collapsed, helperOrder.filter((k) => present.has(k)), JSON.stringify(routing));
    // Every helper key with a candidate ranks in helper order (non-decreasing).
    const ranks = candidateKeys.map((k) => helperOrder.indexOf(k));
    assert.ok(ranks.every((r) => r >= 0), JSON.stringify({ routing, ranks }));
    assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b), JSON.stringify(routing));
    for (const k of routing?.disabled ?? []) assert.ok(!helperOrder.includes(k), `${k} disabled but in ${JSON.stringify(helperOrder)}`);
  }
  // Built-in order, exactly (GCP permanently removed).
  assert.deepEqual(
    cpuRoutingOrder({ routing: null, fleetNodes: [vpsNode, friendNode], vpsNode }),
    ["vps", "boat", "instabox", "fleet:friend-1", "colab", "pc"],
  );
});

test("(h2) a stale pc-sandbox node is never offered as a route, candidate, or queue target", () => {
  const bill = { plan: "box_20", planEnd: "2030-06-01T14:30:00.000Z", planHoursLeft: 550, planHours: 555, walletUsd: 5, keepGoing: false, nextStartUsd: 0, canStart: true, startsLeftToday: 200, types: {} };
  const stale = {
    id: "pc-sandbox", label: "Owner's PC (Sandbox)", online: true, caps: ["pc-sandbox"],
    hardware: { hostname: "owner-pc", platform: "win32", arch: "x64", cores: 24, ramTotalGb: 64, diskTotalGb: 500, gpuName: null, vramTotalGb: 0 },
    limits: { enabled: true, maxCores: 24, maxRamGb: 48, maxCpuPct: 100 },
    telemetry: { cpuPct: 1, ramFreeGb: 50, diskFreeGb: 300 },
  };
  const staleByCap = { ...stale, id: "old-pc", label: "Old PC", caps: ["t3-sandbox"] };
  const snap = {
    vps: reachableVps, vpsNode, fleetNodes: [vpsNode, stale, staleByCap, friendNode],
    boat: { available: true, billing: bill, sandboxes: [] },
    colab: { available: false }, gcp: { available: false }, pc: idlePc(), leases: [], now: Date.parse("2026-12-08T04:00:00Z"),
    routing: { cpuOrder: ["fleet:pc-sandbox", "fleet:friend-1"], gpuOrder: [], disabled: [] }, closedPlaces: {},
  };
  const built = buildCandidates(parseNeed("cpu"), snap);
  const places = built.candidates.map((c) => c.place);
  assert.ok(!places.some((p) => /pc-sandbox|old-pc/.test(p)), places.join(", "));
  assert.ok(places.includes("fleet:friend-1"), places.join(", "));
  assert.deepEqual(built.queueTargets.map((t) => t.place).sort(), ["fleet:friend-1", "vps"]);
  assert.ok(!cpuRoutingOrder(snap).includes("fleet:pc-sandbox"));
  assert.ok(!cpuRoutingOrder(snap).includes("fleet:old-pc"));
  assert.ok(cpuRoutingOrder(snap).includes("fleet:friend-1"));
  assert.deepEqual(built.notes.filter((n) => /pc-sandbox|old-pc/.test(n)), []);
});

/** A box hop stand-in (box-lease.mjs openBoxHop) answering `view`, or failing to reach the box. */
const fakeHop = (view, { fails = false } = {}) => {
  const hop = { drops: 0, view: fails ? Promise.reject(new Error("box lease: mux down")) : Promise.resolve(view), take: async () => ({ type: "placed", release() {} }), drop: () => hop.drops++ };
  hop.view.catch(() => {});
  return hop;
};
const boxView = ({ routing = { cpuOrder: [], gpuOrder: [], disabled: [] }, routingLive = true, limitsLive = true, limits = vpsNode.limits } = {}) =>
  ({ ...reachableVps, psi: { cpu10: 0, mem10: 0, io10: 0 }, fleet: { limits, limitsLive, nodeId: vpsNode.id, routing, routingLive } });

test("(i) one hop: the box's pushed sliders and routing put vps first => no daemon probe, no hub read, and the hop rides in the snapshot", async () => {
  const { calls, probes } = fakeProbes();
  const hop = fakeHop(boxView());
  const snap = await placementSnapshot(parseNeed("cpu"), { probes: { ...probes, hop: () => hop }, hop: true });
  assert.deepEqual(calls, { vps: 0, fleet: 0, boat: 0, pc: 0 });
  assert.equal(snap.boxHop, hop);
  assert.deepEqual(snap.vpsNode.limits, vpsNode.limits);
  assert.deepEqual(snap.deferredPlaces, ["boat", "pc", "fleet"]);
  assert.deepEqual(snap.leases, []);
  const { candidates } = buildCandidates(parseNeed("cpu"), snap);
  assert.equal(candidates[0].place, "vps");
  // No slider cap (vpsNode.limits has none): the box's 16 cores less the 1 its load says is busy (fit.mjs room).
  assert.equal(candidates[0].capacityCores, 15, "capacity is the measured room when no slider caps it");
  // Without opts.hop (map, queue, prove-remote) nothing changes.
  const plain = fakeProbes();
  await placementSnapshot(parseNeed("cpu"), { probes: { ...plain.probes, hop: () => assert.fail("hop started") } });
  assert.equal(plain.calls.vps, 1);
});

test("(j) the box says another place is first, or its sockets are down => the hub is read, but the box's view still replaces the daemon probe", async (t) => {
  // A configured hub this machine has not found down (loopback, so the test-run guard allows it; the probes are fakes).
  Object.assign(process.env, { COMPUTE_HUB_URL: "http://127.0.0.1:9", COMPUTE_HUB_TOKEN: "t" });
  t.after(() => (delete process.env.COMPUTE_HUB_URL, delete process.env.COMPUTE_HUB_TOKEN));
  for (const view of [boxView({ routing: { cpuOrder: ["boat", "vps"], gpuOrder: [], disabled: [] } }), boxView({ routingLive: false }), boxView({ limitsLive: false })]) {
    const { calls, probes } = fakeProbes();
    const hop = fakeHop(view);
    const snap = await placementSnapshot(parseNeed("cpu"), { probes: { ...probes, hop: () => hop }, hop: true });
    assert.equal(calls.vps, 0, "the hop's view is the vps probe");
    assert.equal(calls.fleet, 1, "the hub decides");
    assert.equal(snap.boxHop, hop, "the same hop still takes the lease if vps is chosen");
    assert.equal(snap.vps, view);
  }
});

test("(k) a hop that cannot reach the box: the daemon probe and the hub, as before, and no hop in the snapshot", async () => {
  const { calls, probes } = fakeProbes();
  const snap = await placementSnapshot(parseNeed("cpu"), { probes: { ...probes, hop: () => fakeHop(null, { fails: true }) }, hop: true });
  assert.equal(calls.vps, 1);
  assert.equal(calls.fleet, 1);
  assert.equal(snap.boxHop, null);
  // An older daemon (no /box): the view is null, the daemon is probed, the hop still takes the lease.
  const old = fakeProbes();
  const hop = fakeHop(null);
  const snap2 = await placementSnapshot(parseNeed("cpu"), { probes: { ...old.probes, hop: () => hop }, hop: true });
  assert.equal(old.calls.vps, 1);
  assert.equal(snap2.boxHop, hop);
  // Needs the box cannot answer for alone, and an excluded vps, never start a hop.
  for (const [need, extra] of [["gpu", {}], ["local", {}], ["cpu,cross=x86_64-pc-windows-msvc", {}], ["cpu", { exclude: ["vps"] }]]) {
    const f = fakeProbes();
    await placementSnapshot(parseNeed(need), { probes: { ...f.probes, hop: () => assert.fail(`hop started for ${need}`) }, hop: true, ...extra });
  }
});

test("(l) box facts are trusted when live, or when this machine cannot ask the hub anyway (down or none)", () => {
  const v = boxView({ routingLive: false });
  assert.equal(trustedBoxFleet(v, { hubOn: true, hubDown: false }), null);
  assert.ok(trustedBoxFleet(v, { hubOn: true, hubDown: true }));
  assert.ok(trustedBoxFleet(v, { hubOn: false }));
  assert.deepEqual(trustedBoxFleet(boxView()).vpsNode.limits, vpsNode.limits);
  assert.equal(trustedBoxFleet(boxView({ limits: null })).vpsNode, null);
  assert.equal(trustedBoxFleet(null), null);
  assert.equal(trustedBoxFleet({ reachable: true }), null, "an older daemon has no fleet facts");
});
