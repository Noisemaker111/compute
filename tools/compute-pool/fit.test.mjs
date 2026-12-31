// fit.mjs: a job's measured weight against each machine's measured room, and the order placement takes from it.
import "./test-env.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { choosePlace } from "../../compute-fleet/shared/lease.ts";
import { ALL_CORES_RE, fitFor, jobWeight, leasedAt, orderByFit } from "./fit.mjs";
import { freeDoorCores, MAX_CPU_PCT, placeThread, rankDoorRunners } from "./place-unified.mjs";
import { buildCandidates, FIT_RESERVE, parseNeed } from "./place.mjs";
import { readSeeds } from "./facts.mjs";

const R = FIT_RESERVE;
const need = (extra = {}) => ({ ...parseNeed("cpu"), ...extra });
/** game-host at 21:09Z Dec 14, as compute-daemon /box reported it (hostSplit over 11 s). */
const gameHost = (split = {}, extra = {}) => ({
  reachable: true, cores: 8, cpuPct: 99, load1: 41.4, ramAvailGb: 32.7, poolCpuPct: 0, poolRamUsedGb: 0, diskFreeGb: 386,
  psi: { cpu10: 0, mem10: 0, io10: 0 },
  hostSplit: { cores: 8, windowS: 11, gameCores: 1.9, measureCores: 2.1, systemCores: 0.1, idleCores: 3.8, ...split },
  ...extra,
});
const okExits = { ok: 3, fail: 0, unavailable: 0 };
const hist = (byPlace) => ({
  sig: "cargo build", n: 3, peakRamGb: null, cores: null,
  byPlace: Object.fromEntries(Object.entries(byPlace).map(([k, s]) => [k, { exits: okExits, ...s }])),
});
const vpsC = { place: "vps", kind: "ssh", exclusive: false, ramGb: 2, capacityCores: 8, why: "vps" };
const boatC = { place: "boat:new", kind: "boat", exclusive: false, why: "boat" };
const pcC = { place: "pc", kind: "local", exclusive: false, ramGb: 2, why: "pc" };

test("a measured light job fits where the box has room, and says what it read", () => {
  const f = fitFor(vpsC, need(), { vps: gameHost({ idleCores: 0.5 }), hist: hist({ vps: { parallelism: 1.2, n: 3 } }), cmd: "cargo build" }, R);
  assert.equal(f.fits, true);
  // 8 - (1.9 games + 2.1 testmaps + 0.1 system + 0.5 other) - 1 kept = 2.4 free.
  assert.match(f.why, /^vps: needs 1\.2 cores \(measured 1\.2 cores here\), 2\.4 free of 8 \(games 1\.9, testmaps 2\.1, system 0\.1, other work 0\.5, 1 kept\)$/);
});

test("a job heavier than the box's free cores does not fit, and moves behind the cloud without being dropped", () => {
  const snap = { vps: gameHost(), hist: hist({ boat: { parallelism: 6, n: 4 } }), cmd: "cargo build --release", leases: [] };
  const f = fitFor(vpsC, need(), snap, R);
  assert.equal(f.fits, false);
  assert.match(f.why, /^vps: needs 6 cores \(measured 6 cores elsewhere\), 0 free of 8 /);
  const r = orderByFit([vpsC, boatC], need(), snap, R);
  assert.deepEqual(r.candidates.map((c) => c.place), ["boat:new", "vps"]);
  assert.match(r.notes[0], /-> boat:new first$/);
  // Nowhere else: it stays, last, never refused.
  const alone = orderByFit([vpsC], need(), snap, R);
  assert.deepEqual(alone.candidates.map((c) => c.place), ["vps"]);
  assert.match(alone.notes[0], /nothing else can take it, kept last$/);
});

test("measured cores are CPU-s over the command's own run time, not over the remote job's open and sync", async () => {
  const { summarize } = await import("./ledger.mjs");
  // The real 21:10Z Dec 14 row: game ark-server-abi release build on a warm Boat VM.
  const row = { ts: "2026-12-14T21:10:27.867Z", place: "boat:bx_fxn2tp5b", repo: "/r", sig: "cargo build Cargo.toml --release", wallMs: 19477,
    split: { openMs: 169, syncMs: 15188, runMs: 3469 }, cpuUserS: 4, cpuKernelS: 0.661, procs: null, peakRamMb: null, peakVramMb: null, exitClass: "ok" };
  assert.equal(summarize([row])[0].parallelism, 1.34);
  assert.equal(summarize([{ ...row, split: null }])[0].parallelism, 0.24, "a row without its split keeps the old wall-time reading");
});

test("the cloud always fits: each VM is the job's own", () => {
  for (const c of [boatC, { place: "gcp:new", kind: "gcp" }, { place: "colab:new", kind: "colab" }, { place: "boat:bx_1", kind: "boat", warm: true }]) {
    assert.equal(fitFor(c, need({ cores: 64, ramGb: 200 }), { cmd: "make -j" }, R).fits, true, c.place);
  }
});

test("first-seen: a compiler or test runner counts as every core of the machine; anything else as one, measured after", () => {
  for (const cmd of ["cargo build --release", "cargo +nightly test -p x", "make -j", "cmake --build build", "go test ./...", "bun test", "npm run build", "node --test a.mjs", "pytest -n auto", "dotnet build", "./gradlew assemble", "cd x && ninja"]) {
    assert.ok(ALL_CORES_RE.test(` ${cmd}`), cmd);
  }
  for (const cmd of ["ls -la", "git status", "echo cargo", "python3 tool.py", "bun run dev"]) assert.ok(!ALL_CORES_RE.test(` ${cmd}`), cmd);
  assert.deepEqual(jobWeight(need(), null, "cargo build --release", vpsC, 8), { cores: 8, ramGb: 2, from: "first run; a compiler or test runner: every core" });
  // History without a CPU reading is no measurement either, and says so.
  assert.equal(jobWeight(need(), hist({ vps: { parallelism: null } }), "cargo build", vpsC, 8).from, "3 run(s), CPU never measured; a compiler or test runner: every core");
  assert.deepEqual(jobWeight(need(), null, "python3 tool.py", vpsC, 8), { cores: 1, ramGb: 2, from: "first run" });
  // An idle 8-core box with 1 core kept never has all 8 free: a first-seen build goes to a VM, then is measured.
  const idle = gameHost({ gameCores: 0, measureCores: 0, systemCores: 0, idleCores: 0 });
  assert.equal(fitFor(vpsC, need(), { vps: idle, cmd: "cargo build --release" }, R).fits, false);
  assert.equal(fitFor(vpsC, need(), { vps: idle, cmd: "cargo build --release", hist: hist({ boat: { parallelism: 3.4 } }) }, R).fits, true);
  // Kept last there, the compiler is admitted with the cores that are free, not refused by the box lease for asking
  // every core (2026-12-20: a Windows cross build only vps could run asked 8 of its 7 pool cores, then ran on the PC).
  const last = orderByFit([vpsC], need(), { vps: idle, cmd: "cargo build -p horizon-ctl" }, R).candidates[0];
  assert.equal(last.fit, false);
  assert.ok(last.cores >= 1 && last.cores <= last.capacityCores, JSON.stringify(last));
  assert.ok(last.cores < 8, JSON.stringify(last));
  assert.match(last.why, /runs on the \d+ free core\(s\) if tried/);
  // Not a compiler: a too-big ask stays as it is.
  const plain = orderByFit([vpsC], need({ cores: 8 }), { vps: idle, cmd: "python3 tool.py" }, R).candidates[0];
  assert.equal(plain.cores, 8);
  // Measured parallelism is capped at the machine: 16 cores measured on a big VM is "every core" on an 8-core box.
  assert.equal(jobWeight(need(), hist({ boat: { parallelism: 16 } }), "cargo build", vpsC, 8).cores, 8);
  // RAM: the place's own p90 when it is above what the need asks.
  assert.equal(jobWeight(need(), hist({ vps: { parallelism: 1, peakRamMbP90: 6144 } }), "x", vpsC, 8).ramGb, 6);
});

test("leases hold the job's expected cores: ten jobs launched together never all take one free box", () => {
  const leases = [{ place: "vps", cores: 2, ramGb: 3 }, { place: "vps", need: "cpu cores=1.5" }, { place: "pc", cores: 6 }];
  assert.deepEqual(leasedAt(leases, "vps"), { cores: 3.5, ramGb: 3, n: 2 });
  // 8 - 3.1 (ARK as in the brief) - 1 kept = 3.9 room; 3.5 leased leaves 0.4: a 2-core job no longer fits.
  const vps = gameHost({ gameCores: 3.1, measureCores: 0, systemCores: 0, idleCores: 0 });
  const snap = { vps, hist: hist({ vps: { parallelism: 2 } }), cmd: "x", leases };
  const f = fitFor(vpsC, need(), snap, R);
  assert.equal(f.fits, false);
  assert.match(f.why, /needs 2 cores .*0\.4 free of 8 .*games 3\.1.*leased 3\.5 to 2 job\(s\)\)/);
  // Without those leases it fits, and the candidate carries its room as capacity, so the hub's check is atomic.
  const r = orderByFit([vpsC, boatC], need(), { ...snap, leases: [] }, R);
  const v = r.candidates[0];
  assert.deepEqual({ place: v.place, cores: v.cores, capacityCores: v.capacityCores }, { place: "vps", cores: 2, capacityCores: 3 });
  // Ten jobs from ten processes that all read the same (empty) lease list: the hub takes one at a time.
  const held = [];
  for (let i = 0; i < 10; i++) {
    const { chosen } = choosePlace(held, r.candidates);
    held.push({ id: `j${i}`, place: chosen.place, exclusive: false, ramGb: chosen.ramGb ?? 0, cores: chosen.cores ?? 0 });
  }
  assert.deepEqual(held.map((l) => l.place), ["vps", ...Array(9).fill("boat:new")]);
});

test("pool jobs' own measured use on the box is counted through their leases, not twice", () => {
  // 3 cores of the idle class are the pool's (37.5% of 8): credited back; the box lease counts those jobs' leases.
  const vps = gameHost({ gameCores: 1, measureCores: 0, systemCores: 0, idleCores: 3 }, { poolCpuPct: 37.5, poolRamUsedGb: 6, ramAvailGb: 20 });
  const f = fitFor(vpsC, need(), { vps, cmd: "x", hist: hist({ vps: { parallelism: 6 } }), leases: [] }, R);
  assert.equal(f.room.roomCores, 6);
  assert.equal(f.room.roomGb, 24);
  assert.equal(f.fits, true);
  assert.equal(fitFor(vpsC, need(), { vps, cmd: "x", hist: hist({ vps: { parallelism: 6 } }), leases: [{ place: "vps", cores: 3 }] }, R).fits, false);
});

test("the PC keeps the owner's cores and RAM first and counts running pool jobs conservatively", () => {
  const pc = { local: true, cores: 16, cpuPct: 25, ramFreeGb: 30 };
  // 16 - 4 busy - 4 kept = 8 room.
  assert.equal(fitFor(pcC, need(), { pc, cmd: "x", hist: hist({ pc: { parallelism: 6 } }) }, R).fits, true);
  assert.equal(fitFor(pcC, need(), { pc, cmd: "x", hist: hist({ pc: { parallelism: 6 } }), leases: [{ place: "pc", cores: 4 }] }, R).fits, false);
  // RAM: 30 free - 8 kept for the desktop = 22; a 24 GB job does not fit.
  const big = fitFor(pcC, need({ ramGb: 24 }), { pc, cmd: "x", hist: hist({ pc: { parallelism: 1 } }) }, R);
  assert.equal(big.fits, false);
  assert.match(big.why, /needs 24 GB RAM, 22 GB free/);
  // No CPU sample: unmeasured, keeps its routing place.
  assert.equal(fitFor(pcC, need(), { pc: { local: true, cores: 16 }, cmd: "x" }, R).fits, null);
});

test("fleet machines: their CPU% and the owner's cores slider", () => {
  const node = { id: "n1", online: true, hardware: { cores: 12 }, telemetry: { cpuPct: 50, ramFreeGb: 20 }, limits: { maxCores: 4 } };
  const c = { place: "fleet:n1", kind: "fleet", nodeId: "n1", capacityGb: 16 };
  const snap = { fleetNodes: [node], cmd: "x", hist: hist({ fleet: { parallelism: 4 } }) };
  assert.equal(fitFor(c, need(), snap, R).fits, true);
  assert.equal(fitFor(c, need(), { ...snap, hist: hist({ fleet: { parallelism: 5 } }) }, R).fits, false);
  assert.equal(fitFor(c, need(), { ...snap, fleetNodes: [{ ...node, limits: {}, telemetry: { cpuPct: 75, ramFreeGb: 20 } }] }, R).fits, false);
});

test("buildCandidates: game-host under tonight's load sends a release build to Boat, keeps the vps last, and logs why", () => {
  const boatBilling = { canStart: true, planHoursLeft: 380, nextStartUsd: 0 };
  const snap = {
    // CPU% and load under the old busy thresholds, and the games' host share not full (non-game 2 + 1 <= 5 left), so
    // only fit moves it: the measured build needs 5.2 cores and the cgroup split leaves 3.
    vps: gameHost({ measureCores: 0, idleCores: 2 }, { cpuPct: 50, load1: 4 }), vpsNode: null, now: Date.parse("2026-12-14T21:09:00Z"), fleetNodes: [], boat: { available: true, billing: boatBilling }, colab: { available: false }, gcp: { available: true },
    pc: null, leases: [], cmd: "cargo build --release", hist: hist({ vps: { parallelism: 5.2, n: 6 } }),
    // Boat VMs boot from the toolchain snapshot (facts.mjs seed); a plain VM has no cargo and would not be offered.
    facts: { boat: readSeeds()["boat-snapshot:*"] },
  };
  const r = buildCandidates(parseNeed("cpu"), snap);
  const places = r.candidates.map((c) => c.place);
  assert.equal(places.at(-1), "vps", places.join(","));
  assert.ok(places.indexOf("boat:new") < places.indexOf("vps"));
  assert.ok(r.notes.some((n) => /^vps: needs 5\.2 cores \(measured 5\.2 cores here\), [\d.]+ free of 8 .*-> boat:new first$/.test(n)), r.notes.join(" | "));
  assert.deepEqual(r.fit.find((f) => f.place === "vps"), { place: "vps", fits: false, why: r.fit.find((f) => f.place === "vps").why });
  // Tonight's real split (measurement 2.1, other work 3.8): the games' share is full, so the box is not offered at all
  // from off the box (host-share.mjs), and the note says why.
  const full = buildCandidates(parseNeed("cpu"), { ...snap, vps: gameHost({}, { cpuPct: 50, load1: 4 }) });
  assert.ok(!full.candidates.some((c) => c.place === "vps"), full.candidates.map((c) => c.place).join(","));
  assert.equal(full.candidates[0].place, "boat:new");
  assert.ok(full.notes.some((n) => /^vps: game host share full: /.test(n)), full.notes.join(" | "));
  // Maps at 1 core and tonight's other work gone (8 - 1 - 0.1 - 1 kept = 5.9 free): the build fits, but a box with
  // live games is still the last choice.
  const quiet = buildCandidates(parseNeed("cpu"), { ...snap, vps: gameHost({ gameCores: 1, idleCores: 0, measureCores: 0 }, { cpuPct: 25, load1: 2 }) });
  assert.equal(quiet.candidates.at(-1).place, "vps");
  assert.match(quiet.candidates.at(-1).why, /fits: needs 5\.2 cores/);
});

test("first-seen compiler fits on a dedicated fleet node (the pool box) with normal background CPU instead of bouncing to Boat", () => {
  const poolBox = { id: "worker-east", label: "pool-box", online: true, hardware: { cores: 12 }, telemetry: { cpuPct: 6, ramFreeGb: 42 }, limits: { maxCores: 12, maxRamGb: 42 } };
  const c = { place: "fleet:worker-east", kind: "fleet", nodeId: "worker-east", capacityGb: 42 };
  // 12 cores * 6% busy = 0.72 busy -> 11.3 free; first-seen compiler estimates half the machine (6 cores), so it fits cleanly.
  const f = fitFor(c, need(), { fleetNodes: [poolBox], cmd: "cargo test --workspace", leases: [] }, R);
  assert.equal(f.fits, true, f.why);
  assert.equal(f.weight.cores, 6);
  // Two concurrent first-seen builds fill the pool box (6 leased leaves 5.3 < 6), overflowing the next one cleanly.
  const f2 = fitFor(c, need(), { fleetNodes: [poolBox], cmd: "cargo test --workspace", leases: [{ place: "fleet:worker-east", cores: 6 }] }, R);
  assert.equal(f2.fits, false, f2.why);
});

test("contiguous fitting flat hosts (pool-box + game-host) load-balance coolest-first past a 20% gap and overflow to Boat when full", () => {
  const poolBoxNode = (cpuPct = 0) => ({
    id: "worker-east", label: "pool-box", online: true,
    hardware: { cores: 12, ramTotalGb: 48, platform: "linux" },
    telemetry: { cpuPct, ramFreeGb: 42, diskFreeGb: 193 },
    limits: { enabled: true, maxCores: 12, maxRamGb: 42, maxCpuPct: 100 },
    caps: ["workspace"],
  });
  const poolBoxC = { place: "fleet:worker-east", kind: "fleet", nodeId: "worker-east", capacityGb: 42, why: "pool-box" };
  const vpsQuiet = gameHost({ gameCores: 1.5, measureCores: 0, systemCores: 0, idleCores: 0 }, { cpuPct: 20, load1: 1.5 });
  // vpsQuiet usable pool cores = 8 - 1.5 - 1 kept = 5.5.
  const h = hist({ fleet: { parallelism: 3, n: 4 }, vps: { parallelism: 3, n: 4 } });

  // Both idle (0% vs 0%): routing order preserved -> pool-box #1, game-host #2.
  const r1 = orderByFit([poolBoxC, vpsC, boatC], need(), { fleetNodes: [poolBoxNode(0)], vps: vpsQuiet, hist: h, cmd: "cargo test", leases: [] }, R);
  assert.deepEqual(r1.candidates.map((c) => c.place), ["fleet:worker-east", "vps", "boat:new"]);

  // pool-box busy at 40% (or 4 leased cores of 12 = 33%) while game-host is 0% pool load -> game-host leaps ahead!
  const r2 = orderByFit([poolBoxC, vpsC, boatC], need(), {
    fleetNodes: [poolBoxNode(5)], vps: vpsQuiet, hist: h, cmd: "cargo test",
    leases: [{ place: "fleet:worker-east", cores: 4 }],
  }, R);
  assert.deepEqual(r2.candidates.map((c) => c.place), ["vps", "fleet:worker-east", "boat:new"]);
  assert.match(r2.candidates[0].why, /balanced ahead of busier fleet:worker-east/);

  // Now game-host takes a 3-core lease (~55% pool load) while pool-box is at ~38% -> pool-box takes the next job!
  const r3 = orderByFit([poolBoxC, vpsC, boatC], need(), {
    fleetNodes: [poolBoxNode(5)], vps: vpsQuiet, hist: h, cmd: "cargo test",
    leases: [{ place: "fleet:worker-east", cores: 4 }, { place: "vps", cores: 3 }],
  }, R);
  assert.equal(r3.candidates[0].place, "fleet:worker-east");

  // Both full -> Boat takes overflow first.
  const r4 = orderByFit([poolBoxC, vpsC, boatC], need(), {
    fleetNodes: [poolBoxNode(5)], vps: vpsQuiet, hist: h, cmd: "cargo test",
    leases: [{ place: "fleet:worker-east", cores: 9 }, { place: "vps", cores: 3 }],
  }, R);
  assert.equal(r4.candidates[0].place, "boat:new");

  // Non-adjacent flat hosts (explicit intermediate boat) never cross Boat's rank.
  const r5 = orderByFit([poolBoxC, boatC, vpsC], need(), {
    fleetNodes: [poolBoxNode(5)], vps: vpsQuiet, hist: h, cmd: "cargo test",
    leases: [{ place: "fleet:worker-east", cores: 4 }],
  }, R);
  assert.deepEqual(r5.candidates.map((c) => c.place), ["fleet:worker-east", "boat:new", "vps"]);
});

test("placeThread and rankDoorRunners balance across PC, game host, and fleet nodes under 80% target / 92% hard ceiling", () => {
  const mkSnap = ({ pcCpu = 25, gameCores = 2.0, hostIdle = 1.5, hostCpu = 45, poolCpu = 2 } = {}) => ({
    pc: { local: true, cores: 24, cpuPct: pcCpu, ramFreeGb: 32, ramTotalGb: 64, diskFreeGb: 500, activeGames: [], gpu: { name: "RTX 3070", utilPct: 0, vramUsedMb: 1900, vramTotalMb: 8192 } },
    vpsNode: { id: "gh", label: "game-host", hardware: { hostname: "game-host" } },
    vps: { reachable: true, t3Active: true, cores: 8, cpuPct: hostCpu, load1: 3.5, ramAvailGb: 40, ramTotalGb: 64, diskFreeGb: 150, hostSplit: { cores: 8, windowS: 10, gameCores, measureCores: 0, systemCores: 0.1, idleCores: hostIdle } },
    fleetNodes: [{ id: "worker-east", label: "pool-box", online: true, hardware: { platform: "linux", cores: 12, ramTotalGb: 48, diskTotalGb: 200 }, telemetry: { cpuPct: poolCpu, ramFreeGb: 42, diskFreeGb: 190 }, limits: { enabled: true, maxCores: 12, maxRamGb: 42, maxCpuPct: 100 } }],
    t3Links: { localEnvId: "env-pc", links: [{ environmentId: "env-gh", label: "game-host", reachable: true }, { environmentId: "env-pb", label: "pool-box-worker", reachable: true }] },
  });
  assert.equal(placeThread("os=linux", mkSnap({ hostIdle: 2.0, hostCpu: 50, poolCpu: 2 })).target, "pool-box-worker");
  assert.equal(placeThread("cpu", mkSnap({ gameCores: 1.5, hostIdle: 0.2, hostCpu: 20, poolCpu: 70 })).target, "game-host");
  const full = placeThread("os=linux", mkSnap({ gameCores: 4.5, hostIdle: 2.5, hostCpu: 88, poolCpu: 95 }));
  assert.equal(full.ready, false);
  assert.match(full.machines.find((m) => m.target === "pool-box-worker").skipReason, new RegExp(`>= ${MAX_CPU_PCT}%`));
  for (const n of ["os=windows", "gpu", "rtx3070", "local"]) assert.equal(placeThread(n, mkSnap({ pcCpu: 35, poolCpu: 2 })).target, "pc");
  assert.equal(freeDoorCores({ cores: 16, doorBusyPct: 95, state: "up" }), 0);
  assert.deepEqual(rankDoorRunners(["a", "b"], { file: "/nonexistent/fleet-load.json", now: 1 }).ordered, ["a", "b"]);
  const colab = (state) => rankDoorRunners(["a", "colab:door", "b"], { file: "/nonexistent/fleet-load.json", now: 1, colab: state }).ordered;
  assert.deepEqual([colab("ready"), colab("starting")], [["colab:door", "a", "b"], ["a", "b", "colab:door"]]);
});

test("placeThread never selects a Windows host for another OS, an OS-less node, or a retired pc-sandbox", () => {
  const pc = { local: true, cores: 24, cpuPct: 1, ramFreeGb: 40, ramTotalGb: 64, diskFreeGb: 300, activeGames: [], gpu: null };
  assert.equal(placeThread("os=linux", { pc }).ready, false);
  assert.equal(placeThread("os=darwin", { pc }).ready, false);
  const windows = {
    id: "win-box", label: "Windows box", online: true, caps: ["workspace"],
    hardware: { hostname: "win-box", platform: "win32", cores: 16, ramTotalGb: 32, diskTotalGb: 500 },
    limits: { enabled: true, maxCores: 8, maxRamGb: 16 }, telemetry: { cpuPct: 1, ramFreeGb: 20, diskFreeGb: 200 },
  };
  const unknown = { ...windows, id: "unknown-box", label: "Unknown box", hardware: { ...windows.hardware, hostname: "unknown-box", platform: undefined } };
  const missing = placeThread("os=linux", { fleetNodes: [unknown], pc: null });
  assert.equal(missing.ready, false);
  assert.match(missing.machines.find((m) => m.place === "fleet:unknown-box").skipReason, /does not report its OS/);
  assert.equal(placeThread("os=linux", { fleetNodes: [windows], pc: null }).ready, false);
  assert.equal(placeThread("os=darwin", { fleetNodes: [windows], pc: null }).ready, false);
  assert.equal(placeThread("os=windows", { fleetNodes: [windows], pc: null }).target, "Windows box");
  const stale = { ...windows, id: "pc-sandbox", label: "Owner's PC (Sandbox)", caps: ["pc-sandbox"] };
  const stalePick = placeThread("cpu", { fleetNodes: [stale], pc: null });
  assert.equal(stalePick.ready, false);
  assert.ok(!stalePick.machines.some((m) => m.place === "fleet:pc-sandbox"));
});
