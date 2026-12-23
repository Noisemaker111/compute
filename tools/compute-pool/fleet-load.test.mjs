// fleet-load.json: the cheap read of the PC's and the runners' load (Ops' sweep reads it; no ssh or PowerShell).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fleetLoadWriter, gameCpuPct, ownerGame, parseLoad, pcMinuteLogger, readBoatSummary, readFleetPc, sampleRunner } from "./fleet-load.mjs";

test("Jon's game is a known game exe no agent started; its share comes from the last closed minute", () => {
  const procs = new Map([[1, { name: "ROB RUN.exe", agent: false }], [2, { name: "node.exe", agent: true }]]);
  assert.equal(ownerGame({ procs }), "ROB RUN.exe");
  assert.equal(ownerGame({ procs: new Map([[1, { name: "ROB RUN.exe", agent: true }]]) }), null, "an agent's game is not Jon's");
  const meter = { cores: 24, ring: [{ secs: 60, fam: { "rob run": [0, 360, 0] } }] };
  assert.equal(gameCpuPct(meter, "ROB RUN.exe"), 25);
});

test("runner load: ssh runners by nproc + loadavg, an idle Boat box by its listing with no ssh", async () => {
  assert.deepEqual(parseLoad("12\n38.46 51.09 48.57 32/910 749479\n"), { cores: 12, load1: 38.46, load5: 51.09, busyPct: null, doorBusyPct: null, afterBusyPct: null });
  const calls = [];
  const run = async (bin, args) => {
    calls.push([bin, args.at(-1)]);
    if (bin === "ssh") return { code: 0, out: "12\n24.0 1 1 1/1 1\n", err: "" };
    return { code: 0, out: JSON.stringify({ sandboxes: [{ name: "door-runner", id: "bx_1", state: "idle", vcpu: 4 }] }), err: "" };
  };
  const a = await sampleRunner("door-linux", { run });
  assert.equal(a.loadPct, 200);
  const b = await sampleRunner("boat:door-runner", { run });
  assert.deepEqual([b.state, b.cores, b.load1], ["idle", 4, 0]);
  assert.equal(calls.filter(([bin]) => bin !== "ssh").length, 1, "one boat list, no boat ssh for an idle box");
});

test("a runner's busy % is CPU really used, split door vs after-land cores: a full fence on 3 cores is not a busy door", () => {
  // 4 cores: the fence is cpu0, the door cpu1-3. Over the 1 s window cpu0 ran flat out (100 ticks busy), cpu1 half, the
  // rest idle, while the fence's queue pushed load1 to 9 (225%).
  const row = (n, user, idle) => `cpu${n} ${user} 0 0 ${idle} 0 0 0 0 0 0`;
  const before = [row(0, 1000, 0), row(1, 500, 500), row(2, 0, 1000), row(3, 0, 1000)];
  const after = [row(0, 1100, 0), row(1, 550, 550), row(2, 0, 1100), row(3, 0, 1100)];
  const l = parseLoad(["4", "9.00 8.00 7.00 30/900 1", ...before, "--", ...after].join("\n"));
  assert.equal(Math.round((l.load1 / l.cores) * 100), 225);
  assert.equal(l.afterBusyPct, 100);
  assert.equal(l.doorBusyPct, 17);
  assert.equal(l.busyPct, 38);
});

test("a runner's cores are its /proc/stat cpus, not the guard-pinned shell's nproc", () => {
  // 2026-12-21: the runner guard pins an untagged ssh shell to cpu0-2, so `nproc` said 3 on a 12-core runner: load read
  // 878% and "door busy" measured the after-land fence. Here the door's cpu3-11 are full and the fence is idle.
  const row = (n, user, idle) => `cpu${n} ${user} 0 0 ${idle} 0 0 0 0 0 0`;
  const before = Array.from({ length: 12 }, (_, n) => row(n, 0, 0));
  const after = Array.from({ length: 12 }, (_, n) => (n < 3 ? row(n, 0, 100) : row(n, 100, 0)));
  const l = parseLoad(["3", "26.33 23.42 21.00 70/900 1", ...before, "--", ...after].join("\n"));
  assert.equal(l.cores, 12);
  assert.equal(l.doorBusyPct, 100);
  assert.equal(l.afterBusyPct, 0);
  assert.equal(parseLoad("12\n1.0 1.0 1.0 1/2 3\n").cores, 12, "no /proc/stat lines: nproc's count");
});

test("a stopped Boat runner reads stopped, not missing: the listing asks for stopped boxes too", async () => {
  const seen = [];
  const run = async (bin, args) => {
    seen.push(args.join(" "));
    const all = [{ name: "door-runner", id: "bx_1", state: "stopped", vcpu: 4 }];
    return { code: 0, out: JSON.stringify({ sandboxes: args.includes("--filter") ? all : [] }), err: "" };
  };
  const b = await sampleRunner("boat:door-runner", { run });
  assert.deepEqual([b.state, b.cores, b.load1], ["stopped", 4, 0]);
  assert.match(seen[0], /--filter rsp/);
});

test("the writer writes the PC on every call and samples runners at most once per interval", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fleet-load-"));
  try {
    const file = path.join(dir, "fleet-load.json");
    let t = 1_000_000;
    let samples = 0;
    const w = fleetLoadWriter({ file, runners: () => ["door-linux"], sample: async (n) => (samples++, { name: n, cores: 12, load1: 6, loadPct: 50, state: "up" }), runnerEveryMs: 600_000, now: () => t });
    w.pc({ cpuPct: 33, cores: 24, game: null, gameCpuPct: null, targetPct: 70 });
    await w.sampleRunners();
    t += 5_000;
    w.pc({ cpuPct: 34, cores: 24, game: null, gameCpuPct: null, targetPct: 70 });
    await w.sampleRunners();
    assert.equal(samples, 1);
    const f = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(f.pc.cpuPct, 34);
    assert.equal(f.runners[0].loadPct, 50);
    assert.equal(readFleetPc(file, { now: t }).cpuPct, 34);
    assert.equal(readFleetPc(file, { now: t + 60_000 }), null, "stale: the daemon is down");
    t += 600_000;
    w.pc({ cpuPct: 35, cores: 24 });
    await w.sampleRunners();
    assert.equal(samples, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("one line per closed minute: whole-PC CPU, agent share and Jon's game, written once per minute", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pc-minutes-"));
  try {
    const file = path.join(dir, "pc-minutes.jsonl");
    const meter = { cores: 24, ring: [], procs: new Map([[1, { name: "ROB RUN.exe", agent: false }]]) };
    const log = pcMinuteLogger(meter, { file });
    assert.equal(log(), null, "no closed minute yet");
    meter.ring.push({ t0: 0, t1: 60_000, secs: 60, busyS: 720, agentS: 144, fam: { "rob run": [0, 360, 0], msmpeng: [0, 72, 0], bash: [30, 0, 0], node: [14.4, 0, 0], a: [1, 0, 0], b: [0.5, 0, 0] } });
    assert.deepEqual(log(), {
      t: new Date(60_000).toISOString(),
      cpuPct: 50,
      agentPct: 10,
      game: "ROB RUN.exe",
      gamePct: 25,
      defenderPct: 5,
      // The 5 busiest families (CPU-s this minute), so an hour of who used the PC survives a meter restart.
      top: { "rob run": 360, msmpeng: 72, bash: 30, node: 14.4, a: 1 },
    });
    assert.equal(log(), null, "the same minute is not written twice");
    assert.equal(readFileSync(file, "utf8").trim().split("\n").length, 1);
    // When I/O bytes are present (elems 3, 4), topIo logs the top families in GiB/day.
    const GiB = 1024 ** 3;
    meter.ring.push({ t0: 60_000, t1: 120_000, secs: 60, busyS: 100, agentS: 0, fam: { tagger_daemon: [0, 8, 1e8, Math.round((1259.3 * GiB * 60) / 86400), 0] } });
    assert.deepEqual(log().topIo, { tagger_daemon: { rGBd: 1259.3, wGBd: 0 } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the daemon samples runners at least once a minute, so Ops' 10-minute sweep never sizes workers on a stale runner", async () => {
  const { timer } = await import("./daemon-timers.mjs");
  assert.ok(timer("runner load").everyS <= 60, `runner load every ${timer("runner load").everyS} s`);
});

test("readBoatSummary extracts idle/busy VM counts and plan hours from boat-status.json", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "boat-sum-"));
  try {
    const file = path.join(dir, "boat-status.json");
    assert.equal(readBoatSummary(file), null);
    writeFileSync(file, JSON.stringify({
      readAt: "2026-12-22T04:17:31.000Z",
      boat: { planHoursLeft: 83.82, sandboxes: [
        { state: "idle", type: "large" }, { state: "idle", type: "large" },
        { state: "idle", type: "default" }, { state: "running", type: "large" },
      ] },
    }));
    assert.deepEqual(readBoatSummary(file), {
      readAt: "2026-12-22T04:17:31.000Z", total: 4, idleLarge: 2, idleDefault: 1, busyCount: 1, planHoursLeft: 83.82,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
