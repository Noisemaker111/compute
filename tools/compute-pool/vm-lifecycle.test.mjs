// VM lifecycle proofs for Boat, Colab, and GCP: warm reuse, 503 capacity backoff, single-SSH busy locks (no HTTP 429),
// TTL expiry guards (no machine_not_running), and idle self-destruct/reap (zero leaked cloud billing).
import "./test-env.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { boatMaxWarm, isWarmSandboxNearExpiry } from "./boat.mjs";
import {
  clearColabBackoff,
  clearColabBusy,
  colabBackoff,
  isColabWarmBusy,
  markColabBusy,
  reapIdleColabWarm,
  recordColabBackoff,
  touchColabWarm,
} from "./colab.mjs";
import {
  GCP_WARM_IDLE_S,
  liveWarmGcpVms,
  markGcpWarmBusy,
  reapIdleGcpWarm,
  sweepOrphans,
  touchGcpWarm,
} from "./gcp.mjs";
import { buildCandidates, parseNeed } from "./place.mjs";

test("Colab 503 capacity backoff skips colab:new immediately and busy lock prevents HTTP 429 collisions", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "vm-colab-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const prevBo = process.env.COMPUTE_COLAB_BACKOFF_FILE;
  const prevWm = process.env.COMPUTE_COLAB_WARM_FILE;
  process.env.COMPUTE_COLAB_BACKOFF_FILE = path.join(dir, "colab-backoff.json");
  process.env.COMPUTE_COLAB_WARM_FILE = path.join(dir, "colab-warm.json");
  t.after(() => {
    if (prevBo === undefined) delete process.env.COMPUTE_COLAB_BACKOFF_FILE;
    else process.env.COMPUTE_COLAB_BACKOFF_FILE = prevBo;
    if (prevWm === undefined) delete process.env.COMPUTE_COLAB_WARM_FILE;
    else process.env.COMPUTE_COLAB_WARM_FILE = prevWm;
  });

  const now = Date.now();
  recordColabBackoff("CPU", "HTTP 503 while allocating CPU", { now, ttlMs: 300_000 });
  assert.ok(colabBackoff("CPU", { now })?.remainingS > 290);

  // Busy lock hides warm session from concurrent placement; 503 backoff hides colab:new.
  touchColabWarm("pool-abc123", { tier: "CPU" }, { now });
  markColabBusy("pool-abc123", "cj-job1", { now });
  assert.equal(isColabWarmBusy("pool-abc123", { now }), true);

  const snap = {
    now,
    vps: { reachable: false },
    pc: null,
    boat: { available: false },
    colab: { available: true, sessions: [{ name: "pool-abc123", hardware: "CPU" }] },
    gcp: { available: true },
  };
  const r1 = buildCandidates(parseNeed("cpu"), snap);
  assert.deepEqual(r1.candidates.map((c) => c.place), []);
  assert.ok(r1.notes.some((n) => /busy with another SSH job/.test(n)), r1.notes.join("\n"));
  assert.ok(r1.notes.some((n) => /in capacity backoff/.test(n)), r1.notes.join("\n"));

  // Once job releases busy lock and backoff clears, warm session is offered before colab:new.
  clearColabBusy("pool-abc123", "cj-job1", { now: now + 1000 });
  clearColabBackoff("CPU");
  const r2 = buildCandidates(parseNeed("cpu"), { ...snap, now: now + 1000 });
  assert.equal(r2.candidates[0].place, "colab:pool-abc123");
  assert.equal(r2.candidates[1].place, "colab:new");
});

test("Colab warm reaper stops idle and excess warm CPU sessions while keeping fresh/busy ones", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "vm-colab-reap-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "colab-warm.json");
  const now = Date.now();
  touchColabWarm("pool-old", { tier: "CPU" }, { file, now: now - 900_000 }); // 15m idle -> reap
  touchColabWarm("pool-a", { tier: "CPU" }, { file, now: now - 60_000 });
  touchColabWarm("pool-b", { tier: "CPU" }, { file, now: now - 30_000 });
  touchColabWarm("pool-c", { tier: "CPU" }, { file, now }); // newest (keepSession)

  const stopped = [];
  await reapIdleColabWarm({
    maxWarm: 2,
    idleS: 600,
    keepSession: "pool-c",
    stop: async (s) => (stopped.push(s), { ok: true }),
    file,
    now,
  });
  assert.deepEqual(stopped.sort(), ["pool-a", "pool-old"]);
});

test("a warm Colab session or GCP VM a job runs on is never reaped, not even over the cap", async (t) => {
  // Replays the bad sequence: a job is on warm entry X (marked busy) when another job keeps its own entry warm and
  // reaps with the cap at 1. Counting busy entries against the cap, the reaper stopped X under its job.
  const dir = mkdtempSync(path.join(os.tmpdir(), "vm-warm-busy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const now = Date.now();
  const colabFile = path.join(dir, "colab-warm.json");
  touchColabWarm("pool-busy", { tier: "CPU" }, { file: colabFile, now: now - 120_000 });
  markColabBusy("pool-busy", "cj-running", { file: colabFile, now: now - 120_000 });
  touchColabWarm("pool-idle", { tier: "CPU" }, { file: colabFile, now: now - 60_000 });
  touchColabWarm("pool-kept", { tier: "CPU" }, { file: colabFile, now });
  const stopped = [];
  await reapIdleColabWarm({ maxWarm: 1, idleS: 600, keepSession: "pool-kept", stop: async (x) => (stopped.push(x), { ok: true }), file: colabFile, now });
  assert.deepEqual(stopped, ["pool-idle"], "only the idle one over the cap goes; the busy one stays");

  const gcpFile = path.join(dir, "gcp-warm.json");
  const vm = (name) => ({ name, zone: "us-central1-a", project: "p", ip: "10.0.0.1", machine: "e2-standard-2" });
  touchGcpWarm(vm("pool-busy"), {}, { file: gcpFile, now: now - 120_000 });
  markGcpWarmBusy("pool-busy", "cj-running", { file: gcpFile, now: now - 120_000 });
  touchGcpWarm(vm("pool-idle"), {}, { file: gcpFile, now: now - 60_000 });
  touchGcpWarm(vm("pool-kept"), {}, { file: gcpFile, now });
  const deleted = [];
  const run = async (args) => (args.includes("delete") && deleted.push(args[3]), { ok: true, out: "", err: "" });
  await reapIdleGcpWarm({ maxWarm: 1, keepName: "pool-kept", run, file: gcpFile, now });
  assert.deepEqual(deleted, ["pool-idle"], "only the idle one over the cap goes; the busy one stays");
});

test("GCP warm CPU Spot VMs are never offered for placement while GCP is disabled in code", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "vm-gcp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "gcp-warm.json");
  const now = Date.now();
  const vm = { name: "pool-warm1", zone: "us-central1-a", project: "test-proj", ip: "34.1.2.3", machine: "e2-standard-2" };
  touchGcpWarm(vm, { spec: { machine: "e2-standard-2", ramGb: 8, vcpu: 2 }, usdH: 0.045 }, { file, now });

  assert.deepEqual(liveWarmGcpVms({ now, file }), []);

  const snap = { now, vps: { reachable: false }, pc: null, boat: { available: false }, colab: { available: false }, gcp: { available: true, warmVms: [vm] }, routing: { cpuOrder: ["gcp"], gpuOrder: ["gcp"], disabled: [] } };
  const cpuPick = buildCandidates(parseNeed("cpu"), snap);
  assert.deepEqual(cpuPick.candidates, []);
  assert.ok(cpuPick.notes.some((n) => /permanently disabled in code/i.test(n)));
  const gpuPick = buildCandidates(parseNeed("gpu"), snap);
  assert.deepEqual(gpuPick.candidates, []);

  // Fresh warm VM is preserved by sweepOrphans; expired idle VM is deleted!
  touchGcpWarm(vm, { spec: { machine: "e2-standard-2", ramGb: 8, vcpu: 2 } }, { file, now });
  const deleted = [];
  const fakeRun = async (args) => {
    if (args.includes("delete")) deleted.push(args[3]);
    return { ok: true, out: "", err: "" };
  };
  await sweepOrphans({
    vms: [{ name: "pool-warm1", zone: "us-central1-a", labels: { "compute-pool": "1", job: "cj-done" } }],
    liveJobIds: new Set(),
    project: "test-proj",
    run: fakeRun,
    warmFile: file,
    now: now + 60_000, // 1m idle -> keep!
  });
  assert.deepEqual(deleted, []);

  // Past GCP_WARM_IDLE_S (7m) -> deleted immediately!
  await reapIdleGcpWarm({
    maxWarm: 1,
    idleS: GCP_WARM_IDLE_S,
    run: fakeRun,
    file,
    now: now + (GCP_WARM_IDLE_S + 30) * 1000,
  });
  assert.deepEqual(deleted, ["pool-warm1"]);
});

test("Boat warm pool scales cleanly with plan hours, skips near-expiry VMs, and tracks shared busyJobs safely", async (t) => {
  assert.equal(boatMaxWarm(390), 4);
  assert.equal(boatMaxWarm(40), 2);
  assert.equal(boatMaxWarm(10), 0);

  const now = Date.now();
  assert.equal(isWarmSandboxNearExpiry({ expiresAt: new Date(now + 45_000).toISOString() }, { now }), true);
  assert.equal(isWarmSandboxNearExpiry({ expiresAt: new Date(now + 600_000).toISOString() }, { now }), false);

  const { markWarmJobBusy, releaseWarmJob, readWarmState } = await import("./boat.mjs");
  const dir = mkdtempSync(path.join(os.tmpdir(), "vm-boat-share-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "boat-warm.json");
  markWarmJobBusy("bx_s1", "cj-a", now, file, { type: "small" });
  markWarmJobBusy("bx_s1", "cj-b", now + 1000, file, { type: "small" });
  assert.deepEqual(readWarmState(file).bx_s1.busyJobs, ["cj-a", "cj-b"]);
  assert.equal(readWarmState(file).bx_s1.busyBy, "cj-a");
  assert.deepEqual(releaseWarmJob("bx_s1", "cj-a", now + 2000, file), ["cj-b"]);
  assert.equal(readWarmState(file).bx_s1.busyBy, "cj-b", "still marked busy while cj-b runs");
  assert.deepEqual(releaseWarmJob("bx_s1", "cj-b", now + 3000, file), []);
  assert.equal(readWarmState(file).bx_s1.busyBy, null, "cleared only after last peer finishes");
});
