// The vps lease taken on the box (box-lease.mjs): the real bash holder under flock, raced, killed and checked against
// the hub's own choosePlace; plus runJob taking it instead of the hub and reporting to the hub in the background.
import "./test-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync as rmFile, watch, writeFileSync } from "node:fs";
// rmSync here waits for a remote job's after-exit cleanup before deleting (a plain rmSync raced it: ENOTEMPTY).
import { rmTree as rmSync } from "./fixtures/settle.mjs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { choosePlace } from "../../compute-fleet/shared/lease.ts";
import { createServer } from "node:http";
import { hubOnlyVpsUse, localHolder, openBoxHop, takeBoxLease, takeLine, vpsFirstIn } from "./box-lease.mjs";
import { boxAdmission, boxHolderFor, EXIT_POOL, runJob } from "./job.mjs";
import { markHubDown, reportLease } from "./hub.mjs";
import { cpuRoutingOrder, parseNeed } from "./place.mjs";
import { premise } from "../premise.mjs";
// What each gated test needs from the machine (premise.mjs): where it does not hold, the test is reported not run.
const on_os_linux_cmd_flock = premise("os=linux,cmd:flock", import.meta.url);

// A hub-down mark left by a real run must not turn the background report off here.
process.env.COMPUTE_HUB_DOWN_FILE = path.join(os.tmpdir(), `box-lease-test-hub-down-${process.pid}`);

const tmpDir = () => mkdtempSync(path.join(os.tmpdir(), "box-lease-"));
const holderIn = (dir, over = {}) => (env, signal) => localHolder({ ...env, LEASE_DIR: dir, ...over }, signal);
const liveFiles = (dir) => readdirSync(dir).filter((f) => f.endsWith(".lease"));
/** Resolves when no lease file is left, on the directory's own change events. */
const filesGone = (dir) =>
  new Promise((resolve) => {
    const w = watch(dir, () => liveFiles(dir).length === 0 && (w.close(), resolve()));
    if (liveFiles(dir).length === 0) (w.close(), resolve());
  });

on_os_linux_cmd_flock.gate(test)("twenty jobs racing for 8 cores get exactly 8 box leases; releasing them frees all 8 again", async () => {
  const dir = tmpDir();
  try {
    const holder = holderIn(dir);
    const race = await Promise.all(
      Array.from({ length: 20 }, (_, i) => takeBoxLease({ id: `cj-race${i}`, cores: 1, ramGb: 1, capacityCores: 8, capacityGb: 100 }, { holder })),
    );
    const placed = race.filter((r) => r.type === "placed");
    assert.equal(placed.length, 8, `placed ${placed.length}: ${race.map((r) => r.type).join(",")}`);
    assert.ok(race.filter((r) => r.type === "full").every((r) => /^8 cores leased \+ 1 cores > 8 cores$/.test(r.reason)));
    assert.equal(liveFiles(dir).length, 8);
    for (const r of placed) r.release();
    // A released holder removes its file as it exits.
    await filesGone(dir);
    const again = await Promise.all(Array.from({ length: 8 }, (_, i) => takeBoxLease({ id: `cj-again${i}`, cores: 1, ramGb: 1, capacityCores: 8 }, { holder })));
    assert.deepEqual(again.map((r) => r.type), Array(8).fill("placed"));
    for (const r of again) r.release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

on_os_linux_cmd_flock.gate(test)("a holder killed without releasing (its runner crashed) stops counting at once", async () => {
  const dir = tmpDir();
  try {
    let child;
    const holder = (env, signal) => (child = localHolder({ ...env, LEASE_DIR: dir }, signal));
    const a = await takeBoxLease({ id: "cj-crash", cores: 8, ramGb: 1, capacityCores: 8 }, { holder });
    assert.equal(a.type, "placed");
    const blocked = await takeBoxLease({ id: "cj-wait", cores: 1, ramGb: 1, capacityCores: 8 }, { holder: holderIn(dir) });
    assert.equal(blocked.type, "full");
    const gone = new Promise((resolve) => child.once("close", resolve));
    child.kill("SIGKILL");
    await gone;
    assert.equal(liveFiles(dir).length, 1, "the killed holder left its file behind");
    const b = await takeBoxLease({ id: "cj-after", cores: 8, ramGb: 1, capacityCores: 8 }, { holder: holderIn(dir) });
    assert.equal(b.type, "placed", "a dead holder's file still counted");
    assert.deepEqual(liveFiles(dir), ["cj-after.lease"], "the dead holder's file was pruned");
    b.release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

on_os_linux_cmd_flock.gate(test)("box admission gives the same verdict as the hub's choosePlace for random jobs, capacities and hub-only leases", async () => {
  let seed = 7;
  const rnd = (n) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);
  for (let round = 0; round < 6; round++) {
    const dir = tmpDir();
    const held = [];
    const capCores = 1 + rnd(8);
    const capGb = rnd(3) === 0 ? undefined : 2 + rnd(20);
    const hubOnly = rnd(2) ? [{ id: "old", place: "vps", exclusive: false, ramGb: rnd(3), cores: 1 + rnd(2), need: "cpu" }] : [];
    const extra = hubOnlyVpsUse(hubOnly);
    try {
      for (let j = 0; j < 6; j++) {
        const cand = { place: "vps", exclusive: false, cores: 1 + rnd(3), ramGb: rnd(5), capacityCores: capCores, ...(capGb != null ? { capacityGb: capGb } : {}) };
        const hub = choosePlace([...hubOnly, ...held.map((h) => h.lease)], [cand]);
        const box = await takeBoxLease({ id: `cj-r${round}j${j}`, ...cand, extraCores: extra.cores, extraGb: extra.gb }, { holder: holderIn(dir) });
        assert.equal(box.type === "placed", Boolean(hub.chosen), `round ${round} job ${j}: hub ${hub.chosen ? "placed" : hub.skipped[0]?.reason}, box ${box.type} ${box.reason ?? ""}`);
        if (box.type === "full") assert.equal(box.reason, hub.skipped[0].reason.replace(/^full: /, ""));
        if (box.type === "placed") held.push({ box, lease: { id: `j${j}`, place: "vps", exclusive: false, ramGb: cand.ramGb, cores: cand.cores } });
      }
    } finally {
      for (const h of held) h.box.release();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

on_os_linux_cmd_flock.gate(test)("two runJob calls racing for the last vps core: one runs, the other gets exit 69 with the box's reason, then the core is free again", async () => {
  const dir = tmpDir();
  const state = tmpDir();
  try {
    const fifo = path.join(state, "go");
    execFileSync("mkfifo", [fifo]);
    // A one-core box: the first job holds its lease until the test writes to the fifo, so the second must find it full.
    const holder = holderIn(dir);
    const snap = { onVps: true, vps: { reachable: true, cores: 1, load1: 0, cpuPct: 0, ramAvailGb: 40, diskFreeGb: 200, psi: { cpu10: 0, mem10: 0, io10: 0 } }, leases: [], colab: { available: false }, gcp: { available: false }, boat: { available: false }, pc: null, fleetNodes: [] };
    const reports = [];
    const job = (cmd) =>
      runJob(
        {
          need: parseNeed("cpu"), cmdParts: [cmd], outs: [], sync: false, cwd: state, history: false, supervise: false,
          sink: { out: () => {}, err: () => {} }, boxLease: holder, hubCfg: { hubUrl: "http://hub.invalid", adminToken: "t" },
          reportLease: (cfg, j, c) => (reports.push({ j, c }), { update: async () => null, onStop() {}, close() {} }),
          ledgerFile: path.join(state, "ledger.jsonl"), decisionsFile: path.join(state, "decisions.jsonl"), usageFile: path.join(state, "usage.jsonl"),
        },
        snap,
      );
    const first = job(`exec 3<>${fifo}; read -r -t 60 _ <&3; echo first`);
    // The first job's lease is on disk before the second job asks.
    while (liveFiles(dir).length === 0) await new Promise((r) => setImmediate(r));
    const second = await job("echo second");
    assert.equal(second.code, EXIT_POOL);
    assert.equal(second.tried, null, "nothing was tried: the CLI re-probes the other places or waits for room");
    execFileSync("bash", ["-c", `echo go > ${fifo}`]);
    const r1 = await first;
    assert.equal(r1.code, 0);
    assert.equal(r1.place, "vps");
    assert.equal(reports.length, 1, "only the job that ran reported to the hub");
    assert.match(reports[0].j.need, /(^|\s)lease=box(\s|$)/);
    assert.equal(reports[0].c.place, "vps", "reportLease (tested below) strips the capacity: the hub is told, never asked");
    await filesGone(dir);
    const third = await job("echo third");
    assert.equal(third.code, 0, "the first job's lease was released when it ended");
    // The third job's holder was let go as the job ended and removes its file as it exits; then its core is free.
    await filesGone(dir);
    const next = await takeBoxLease({ id: "cj-next", cores: 1, ramGb: 1, capacityCores: 1 }, { holder: holderIn(dir) });
    assert.equal(next.type, "placed", next.reason);
    next.release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test("vps is the box's to admit; tests and other places never reach a real box", () => {
  const ssh = { place: "vps", kind: "ssh", ssh: "t3" };
  const allow = { env: { COMPUTE_ALLOW_REAL_CLOUD: "1" } };
  assert.equal(typeof boxHolderFor(ssh, {}, allow), "function");
  assert.equal(boxHolderFor(ssh, {}, { env: { COMPUTE_ALLOW_REAL_CLOUD: "0" } }), null);
  assert.equal(boxHolderFor(ssh, {}, { env: { COMPUTE_SSH_MUX: "0" } }), null);
  assert.equal(boxHolderFor(ssh, { boxLease: false }, allow), null);
  assert.equal(boxHolderFor({ place: "boat:new", kind: "boat" }, {}, allow), null);
  assert.equal(boxHolderFor({ place: "pc:gpu", kind: "local" }, {}, allow), null);
  assert.equal(typeof boxHolderFor({ place: "vps", kind: "local" }, {}, { ...allow, platform: "linux" }), "function");
  assert.equal(boxHolderFor({ place: "vps", kind: "local" }, {}, { ...allow, platform: "win32" }), null);
  assert.throws(() => takeLine({ id: "x; rm -rf ~" }), /bad job id/);
  assert.equal(takeLine({ id: "cj-1", cores: 2.2, ramGb: 3, capacityCores: 8 }), "take cj-1 3 3 8 - 0 0\n");
  assert.deepEqual(hubOnlyVpsUse([
    { place: "vps", cores: 2, ramGb: 3, need: "cpu" },
    { place: "vps", need: "cpu cores=4" },
    { place: "vps", cores: 6, ramGb: 9, need: "cpu lease=box" },
    { place: "pc", cores: 8, need: "cpu" },
  ]), { cores: 6, gb: 3 });
});

test("reportLease never holds the job up: it answers at once, places one capacity-free candidate, and a close mid-connect drops the socket", async () => {
  const placed = [];
  let opened;
  const open = (cfg, { signal }) =>
    new Promise((resolve, reject) => {
      opened = { resolve, signal };
      signal.addEventListener("abort", () => reject(new Error("cancelled")));
    });
  const lease = { place: async (job, cands) => (placed.push({ job, cands }), { type: "placed" }), update: async () => ({ type: "updated" }), onStop() {}, close() {} };
  const r = reportLease({}, { id: "cj-1" }, { place: "vps", exclusive: false, cores: 2, ramGb: 1, capacityCores: 8, capacityGb: 40 }, { open });
  assert.equal(typeof r.close, "function");
  opened.resolve(lease);
  assert.deepEqual(await r.ready, { type: "placed" });
  assert.deepEqual(placed[0].cands, [{ place: "vps", exclusive: false, cores: 2, ramGb: 1 }]);
  const early = reportLease({}, { id: "cj-2" }, { place: "vps" }, { open });
  early.close();
  assert.equal(opened.signal.aborted, true);
  assert.equal(await early.ready, null);
});

/** A stand-in compute-daemon answering GET /box (or `status` for every path) on a free loopback port. */
async function fakeDaemon(answer, status = 200) {
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    res.statusCode = req.url === "/box" ? status : 404;
    res.end(JSON.stringify(answer));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { port: String(server.address().port), hits, close: () => new Promise((r) => server.close(r)) };
}

const VIEW = { reachable: true, cores: 8, load1: 0.2, ramAvailGb: 40, fleet: { limits: { enabled: true, maxCores: 7, explicitCores: true }, limitsLive: true, routing: { cpuOrder: ["vps"], gpuOrder: [], disabled: [] }, routingLive: true } };

on_os_linux_cmd_flock.gate(test)("one hop: the holder answers with compute-daemon's /box first, then takes the lease on the same process", async () => {
  const dir = tmpDir();
  const daemon = await fakeDaemon(VIEW);
  try {
    const hop = openBoxHop({ holder: holderIn(dir), env: { LEASE_DAEMON_PORT: daemon.port } });
    const view = await hop.view;
    assert.deepEqual({ ...view, hopMs: undefined }, { ...VIEW, hopMs: undefined });
    assert.ok(view.hopMs >= 0);
    assert.deepEqual(daemon.hits, ["/box"]);
    assert.deepEqual(liveFiles(dir), [], "nothing is held before the take");
    const lease = await hop.take({ id: "cj-hop", cores: 2, ramGb: 1, capacityCores: 7 });
    assert.equal(lease.type, "placed");
    assert.deepEqual(liveFiles(dir), ["cj-hop.lease"]);
    hop.drop(); // after a take: changes nothing
    assert.deepEqual(liveFiles(dir), ["cj-hop.lease"]);
    await assert.rejects(hop.take({ id: "cj-again", cores: 1 }), /already used/);
    lease.release();
    await filesGone(dir);
  } finally {
    await daemon.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

on_os_linux_cmd_flock.gate(test)("no daemon, an older one (404) or a dropped hop: the view is null or the holder just exits, and no lease is left", async () => {
  const dir = tmpDir();
  const old = await fakeDaemon({ error: "not found" }, 404);
  try {
    const a = openBoxHop({ holder: holderIn(dir), env: { LEASE_DAEMON_PORT: old.port } });
    assert.equal(await a.view, null);
    const placed = await a.take({ id: "cj-old", cores: 1, ramGb: 0 });
    assert.equal(placed.type, "placed", "the lease does not need the daemon");
    placed.release();
    await filesGone(dir);
    // A port nothing listens on.
    const free = await fakeDaemon(VIEW);
    const port = free.port;
    await free.close();
    const b = openBoxHop({ holder: holderIn(dir), env: { LEASE_DAEMON_PORT: port } });
    assert.equal(await b.view, null);
    let closed;
    const c = openBoxHop({ holder: (env, signal) => (closed = localHolder({ ...env, LEASE_DIR: dir, LEASE_DAEMON_PORT: port }, signal)) });
    await c.view;
    const gone = new Promise((r) => closed.once("close", r));
    c.drop();
    assert.equal(await gone, 0, "a dropped holder exits 0 without taking anything");
    b.drop();
    assert.deepEqual(liveFiles(dir), []);
  } finally {
    await old.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runJob takes the vps lease on the snapshot's hop with the candidate's own sums, and lets the hop go when vps is not the place", async () => {
  const state = tmpDir();
  try {
    const takes = [];
    let drops = 0;
    const hop = (answer) => ({
      view: Promise.resolve(VIEW),
      take: async (spec) => (takes.push(spec), answer),
      drop: () => drops++,
    });
    const vps = { reachable: true, cores: 8, load1: 0, cpuPct: 0, ramAvailGb: 40, diskFreeGb: 200, psi: { cpu10: 0, mem10: 0, io10: 0 } };
    const snap = (extra) => ({ onVps: true, vps, vpsNode: { id: "game-host-1", limits: VIEW.fleet.limits }, leases: [], colab: { available: false }, gcp: { available: false }, boat: { available: false, deferred: true }, pc: null, fleetNodes: [], deferredPlaces: ["boat", "pc", "fleet"], ...extra });
    const reports = [];
    const job = (s, cmd = "echo hi") =>
      runJob(
        {
          need: parseNeed("cpu"), cmdParts: [cmd], outs: [], sync: false, cwd: state, history: false, supervise: false,
          sink: { out: () => {}, err: () => {} }, hubCfg: { hubUrl: "http://hub.invalid", adminToken: "t" },
          reportLease: (cfg, j, c) => (reports.push({ j, c }), { update: async () => null, onStop() {}, close() {} }),
          ledgerFile: path.join(state, "ledger.jsonl"), decisionsFile: path.join(state, "decisions.jsonl"), usageFile: path.join(state, "usage.jsonl"),
        },
        s,
      );
    let released = 0;
    const ok = await job(snap({ boxHop: hop({ type: "placed", jobs: 0, usedCores: 0, usedGb: 0, ms: 20, viewMs: 30, release: () => released++ }) }));
    assert.equal(ok.code, 0);
    assert.equal(ok.place, "vps");
    assert.equal(takes.length, 1);
    assert.equal(takes[0].id, ok.id);
    assert.equal(takes[0].capacityCores, 7, "the slider from the box's own answer capped the lease");
    assert.equal(released, 1, "the lease was released when the job ended");
    assert.equal(reports.length, 1, "the hub still hears about the job, in the background");
    // The box is full: only vps was looked at, so nothing is tried and the CLI probes every place (runWithRetry).
    const full = await job(snap({ boxHop: hop({ type: "full", reason: "7 cores leased + 1 cores > 7 cores", ms: 20 }) }));
    assert.equal(full.code, EXIT_POOL);
    assert.equal(full.tried, null);
    // The owner paused vps with its slider: vps is no candidate, the hop is let go untaken, and the CLI probes the rest.
    const before = takes.length;
    const paused = await job(snap({ vpsNode: { limits: { ...VIEW.fleet.limits, enabled: false } }, boxHop: hop(null) }));
    assert.equal(paused.code, EXIT_POOL);
    assert.equal(paused.tried, null);
    assert.equal(takes.length, before, "a paused vps is never taken");
    assert.ok(drops >= 1);
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
});

test("vpsFirstIn never says vps is first when the full order would put another place first (random policies, fleets that come and go)", () => {
  const keys = ["vps", "boat", "fleet:friend-1", "fleet:gone", "colab", "pc", "gcp"];
  const friend = { id: "friend-1", label: "Friend PC", online: true, hardware: { hostname: "friend-pc" } };
  let seed = 11;
  const rnd = (n) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);
  const pick = () => keys.filter(() => rnd(3) === 0).sort(() => rnd(3) - 1);
  for (let i = 0; i < 400; i++) {
    const routing = rnd(5) === 0 ? null : { cpuOrder: pick(), gpuOrder: [], disabled: pick().slice(0, rnd(3)) };
    for (const fleetNodes of [[], [friend]]) {
      const first = cpuRoutingOrder({ routing, fleetNodes, vpsNode: null })[0];
      if (vpsFirstIn(routing)) assert.equal(first, "vps", JSON.stringify({ routing, fleetNodes: fleetNodes.length }));
    }
  }
  assert.equal(vpsFirstIn(null), true, "the built-in order puts vps first");
  assert.equal(vpsFirstIn({ cpuOrder: ["pc", "vps"], disabled: ["pc"] }), true);
  assert.equal(vpsFirstIn({ cpuOrder: ["boat", "vps"], disabled: [] }), false);
  assert.equal(vpsFirstIn({ cpuOrder: [], disabled: ["vps"] }), false);
});

/** A WebSocket stand-in the test drives by hand: fire("open"|"close"|"message", data). */
function fakeSockets() {
  const made = [];
  let onMade = null;
  class FakeWS {
    constructor(url, opts) {
      this.url = url;
      this.opts = opts;
      this.handlers = {};
      made.push(this);
      onMade?.();
    }
    addEventListener(type, fn) {
      (this.handlers[type] ??= []).push(fn);
    }
    fire(type, data) {
      for (const fn of this.handlers[type] ?? []) fn({ data });
    }
    close() {
      this.fire("close");
    }
  }
  return { FakeWS, made, next: () => new Promise((r) => (onMade = r)) };
}

test("compute-daemon mirrors the routing order the hub pushes: read once per socket, then each push, and not live while the socket is down", async () => {
  const { watchRouting } = await import("../compute-daemon.mjs");
  const { FakeWS, made, next } = fakeSockets();
  let answer;
  const reads = [];
  const routing = () => new Promise((resolve) => reads.push(resolve)).then(() => answer);
  const state = watchRouting({ cfg: { hubUrl: "https://hub.test", adminToken: "a b" }, WebSocketImpl: FakeWS, routing, retryMs: 1 });
  try {
    assert.equal(made[0].url, "wss://hub.test/ws/dashboard?token=a%20b");
    assert.equal(state.live, false);
    made[0].fire("open");
    answer = { cpuOrder: ["boat", "vps"], gpuOrder: [], disabled: [] };
    reads.shift()();
    await new Promise(setImmediate);
    assert.equal(state.live, true);
    assert.deepEqual(state.policy.cpuOrder, ["boat", "vps"]);
    made[0].fire("message", JSON.stringify({ type: "routing", routing: { cpuOrder: ["vps"], gpuOrder: [], disabled: [] } }));
    assert.deepEqual(state.policy.cpuOrder, ["vps"], "a dashboard change reaches the box at once");
    made[0].fire("message", new ArrayBuffer(8)); // telemetry frames are ignored
    // The socket drops: not live, and it comes back by itself.
    const again = next();
    made[0].fire("close");
    assert.equal(state.live, false);
    await again;
    // A push that lands while the reconnect's read is on its way is newer than that read.
    made[1].fire("open");
    made[1].fire("message", JSON.stringify({ type: "routing", routing: { cpuOrder: ["pc"], gpuOrder: [], disabled: [] } }));
    answer = { cpuOrder: ["stale"], gpuOrder: [], disabled: [] };
    reads.shift()();
    await new Promise(setImmediate);
    assert.equal(state.live, true);
    assert.deepEqual(state.policy.cpuOrder, ["pc"]);
  } finally {
    state.stop();
  }
  const none = watchRouting({ cfg: null });
  assert.equal(none.live, true, "no hub: the built-in order, which nothing can change");
  assert.equal(none.policy, null);
});

test("compute-daemon reads the box's sliders from the fleet worker the hub pushes them to, and says when they may be stale", async () => {
  const { boxAnswer, workerLimits } = await import("../compute-daemon.mjs");
  const dir = tmpDir();
  try {
    const file = path.join(dir, "config.json");
    assert.equal((await workerLimits({ file })).live, false, "no worker installed");
    const { writeFileSync } = await import("node:fs");
    writeFileSync(file, JSON.stringify({ controlPort: 4242, controlToken: "tok", nodeId: "game-host-1" }));
    const limits = { enabled: true, explicitCores: true, maxCores: 7 };
    const seen = [];
    const fetchImpl = (connected) => async (url, init) => (seen.push([url, init.headers.Authorization]), { ok: true, status: 200, json: async () => ({ connected, limits, nodeId: "game-host-1" }) });
    const live = await workerLimits({ file, fetchImpl: fetchImpl(true) });
    assert.deepEqual(live, { limits, live: true, nodeId: "game-host-1", why: null });
    assert.deepEqual(seen[0], ["http://127.0.0.1:4242/status", "Bearer tok"]);
    const stale = await workerLimits({ file, fetchImpl: fetchImpl(false) });
    assert.equal(stale.live, false);
    assert.match(stale.why, /not connected/);
    const down = await workerLimits({ file, fetchImpl: async () => { throw new Error("ECONNREFUSED"); } });
    assert.equal(down.live, false);
    const answer = await boxAnswer({ routingState: { policy: null, live: false, why: "hub socket closed" }, limitsRead: async () => live });
    assert.equal(answer.reachable, true);
    assert.deepEqual(answer.fleet, { limits, limitsLive: true, nodeId: "game-host-1", routing: null, routingLive: false, why: "routing: hub socket closed" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- a vps job is always admitted by the box (tla-scratch box-fallback.tla.ts) ----
// The bad sequence: runner A holds a box lease whose hub report is still in flight; runner B's box take gets no answer
// (lock busy 5 s, no answer in 8 s, hop closed), so B asked the hub with vps still in the running, tagged lease=box.
// The hub, not yet seeing A, put B on vps; B then ran there with no box lease, and box admission skipped its hub lease
// because of the tag. B was counted by neither.

const IDLE_PC = { local: true, cores: 24, cpuPct: 2, ramFreeGb: 40, activeGames: [], heavyLocal: [], gpuApps: [] };
const BOX = { reachable: true, cores: 8, load1: 0, cpuPct: 0, ramAvailGb: 40, diskFreeGb: 200, psi: { cpu10: 0, mem10: 0, io10: 0 } };
const silentHop = () => ({ view: Promise.resolve(VIEW), take: async () => { throw new Error("box lease: no lease answer in 8000 ms"); }, drop() {} });
/** A hub that places the first candidate it is offered (or the one named `pick`), recording what it was asked. */
const fakeHub = (asked, pick = null) => async () => ({
  async place(job, cands) {
    asked.push({ job, cands });
    const c = cands.find((x) => x.place === pick) ?? cands[0];
    return { type: "placed", lease: { id: job.id }, chosen: c };
  },
  update: async () => ({ type: "updated" }),
  onStop() {},
  close() { asked.closed = (asked.closed ?? 0) + 1; },
});

async function placeJob(snapExtra, optsExtra = {}) {
  const state = tmpDir();
  try {
    const snap = { onVps: true, vps: BOX, vpsNode: { id: "game-host-1", limits: VIEW.fleet.limits }, leases: [], colab: { available: false }, gcp: { available: false }, boat: { available: false }, pc: IDLE_PC, fleetNodes: [], ...snapExtra };
    return await runJob(
      {
        need: parseNeed("cpu"), cmdParts: ["echo hi"], outs: [], sync: false, cwd: state, history: false, supervise: false,
        sink: { out: () => {}, err: () => {} }, hubCfg: { hubUrl: "http://hub.invalid", adminToken: "t" },
        reportLease: () => ({ update: async () => null, onStop() {}, close() {} }),
        ledgerFile: path.join(state, "ledger.jsonl"), decisionsFile: path.join(state, "decisions.jsonl"), usageFile: path.join(state, "usage.jsonl"),
        ...optsExtra,
      },
      snap,
    );
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
}

test("a box that does not answer keeps the job off vps: the hub is asked without vps and without lease=box", async () => {
  const asked = [];
  const r = await placeJob({ boxHop: silentHop() }, { openLease: fakeHub(asked) });
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0].cands.map((c) => c.place), ["pc"], "the hub could still put the job on vps");
  assert.doesNotMatch(asked[0].job.need, /lease=box/);
  assert.equal(r.place, "pc");
  assert.equal(r.code, 0);
});

test("a box that does not answer while the hub is down: the job runs on the next place, never on vps with no lease at all", async () => {
  markHubDown("test: hub down");
  try {
    const r = await placeJob({ boxHop: silentHop() }, { openLease: () => assert.fail("the hub is marked down") });
    assert.equal(r.place, "pc");
  } finally {
    rmFile(process.env.COMPUTE_HUB_DOWN_FILE, { force: true });
  }
});

test("the hub puts a job on vps and the box then does not answer: the job does not run there, and its hub lease is let go", async () => {
  const asked = [];
  // The owner ranks the PC first; the hub picks vps (the PC full), and the box has the last word.
  const r = await placeJob({ boxHop: silentHop(), routing: { cpuOrder: ["pc", "vps"], gpuOrder: [], disabled: [] } }, { openLease: fakeHub(asked, "vps") });
  assert.deepEqual(asked[0].cands.map((c) => c.place), ["pc", "vps"]);
  assert.match(asked[0].job.need, /lease=box/, "a job the box will admit on vps is the box's on the hub");
  assert.equal(r.code, EXIT_POOL, "the job ran on vps with no box lease");
  assert.equal(r.tried, "vps", "the retry goes elsewhere");
  assert.equal(asked.closed, 1, "the hub lease was not let go");
});

test("a vps job the box cannot admit is never lease=box on the hub, so box admission counts it", async () => {
  const asked = [];
  const r = await placeJob({ pc: null }, { openLease: fakeHub(asked), boxLease: false });
  assert.equal(r.place, "vps");
  assert.doesNotMatch(asked[0].job.need, /lease=box/, "box admission would skip a job that holds no box lease");
  assert.deepEqual(hubOnlyVpsUse([{ place: "vps", cores: 1, ramGb: 2, need: asked[0].job.need }]), { cores: 1, gb: 2 });
});

test("every way onto vps is admitted by the box: ssh jobs in their own START even with the ssh-mux off", () => {
  const ssh = { place: "vps", kind: "ssh", ssh: "box" };
  const real = { env: { COMPUTE_ALLOW_REAL_CLOUD: "1" } };
  const muxOff = { env: { COMPUTE_ALLOW_REAL_CLOUD: "1", COMPUTE_SSH_MUX: "0" } };
  // Before: COMPUTE_SSH_MUX=0 had no holder, so the job asked the hub tagged lease=box and ran with no box lease.
  assert.equal(boxAdmission(ssh, {}, muxOff), "inline");
  assert.equal(boxAdmission(ssh, {}, real), "inline");
  assert.equal(boxAdmission(ssh, { inlineBoxLease: false }, real), "holder");
  assert.equal(boxAdmission(ssh, { inlineBoxLease: false }, muxOff), null);
  assert.equal(boxAdmission({ place: "vps", kind: "local" }, {}, { ...real, platform: "linux" }), "holder");
  assert.equal(boxAdmission(ssh, { boxLease: () => null }, real), "holder");
  assert.equal(boxAdmission(ssh, { boxLease: false }, real), null);
  assert.equal(boxAdmission(ssh, {}, { env: { COMPUTE_ALLOW_REAL_CLOUD: "0" } }), null, "tests never reach a real box");
  assert.equal(boxAdmission({ place: "boat:new", kind: "boat" }, {}, real), null);
});

on_os_linux_cmd_flock.gate(test)("a holder let go only removes a lease file that still names it: a supervisor that took it over keeps it", async () => {
  const dir = tmpDir();
  try {
    let child;
    const lease = await takeBoxLease({ id: "cj-over", cores: 1, ramGb: 1, capacityCores: 4 }, { holder: (env, signal) => (child = localHolder({ ...env, LEASE_DIR: dir }, signal)) });
    assert.equal(lease.type, "placed");
    // What remote.mjs's supervisor writes when it takes the file over: its own pid and start time (here this process).
    const st = readFileSync(`/proc/${process.pid}/stat`, "utf8");
    const start = st.slice(st.lastIndexOf(")") + 2).split(" ")[19];
    writeFileSync(path.join(dir, "cj-over.lease"), `${process.pid} ${start} 1 1 cj-over\n`);
    const gone = new Promise((r) => child.once("close", r));
    lease.release();
    await gone;
    assert.deepEqual(liveFiles(dir), ["cj-over.lease"], "the holder removed the supervisor's lease");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
