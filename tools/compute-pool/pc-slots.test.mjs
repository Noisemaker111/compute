// The owner's PC takes no more pool jobs than its slots, whether or not the hub answers (job.mjs PC_SLOT_LOCK).
import "./test-env.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync as rmFile } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { rmTree as rmSync } from "./fixtures/settle.mjs";
import { markHubDown } from "./hub.mjs";
import { EXIT_POOL, runJob } from "./job.mjs";
import { buildCandidates, parseNeed } from "./place.mjs";

process.env.COMPUTE_HUB_DOWN_FILE = path.join(os.tmpdir(), `pc-slots-test-hub-down-${process.pid}`);

// An idle 8-core PC: one pool job at a time (PC_CORES_PER_JOB = 6). Every remote place is down, so the PC is the
// last-resort candidate, as when the box is full and Boat/Colab are out.
const PC = { local: true, cores: 8, cpuPct: 2, ramFreeGb: 40, activeGames: [], heavyLocal: [], gpuApps: [] };
const SNAP = { vps: { reachable: false }, leases: [], colab: { available: false }, gcp: { available: false }, boat: { available: false }, pc: PC, fleetNodes: [] };

test("the PC candidate says how many pool jobs it takes at once", () => {
  const pc = buildCandidates(parseNeed("cpu"), SNAP).candidates.find((c) => c.place === "pc");
  assert.equal(pc?.pcSlots, 1);
  assert.equal(buildCandidates(parseNeed("cpu"), { ...SNAP, pc: { ...PC, cores: 24 } }).candidates.find((c) => c.place === "pc")?.pcSlots, 4);
});

test("with the hub down, a second agent's job does not pile onto a PC whose slots are taken; it gets the PC once the first ends", async () => {
  // Replays the bad sequence: two agents on this machine see the same idle PC, the hub is marked down, so neither
  // takes a lease and nothing counted them: both ran on the PC.
  const state = mkdtempSync(path.join(os.tmpdir(), "pc-slots-"));
  const info = [];
  const job = (cmdParts) =>
    runJob(
      {
        need: parseNeed("cpu"), cmdParts, outs: [], sync: false, cwd: state, history: false, supervise: false,
        sink: { out: () => {}, err: (l) => info.push(l) }, hubCfg: { hubUrl: "http://hub.invalid", adminToken: "t" },
        openLease: () => assert.fail("the hub is marked down"),
        ledgerFile: path.join(state, "ledger.jsonl"), decisionsFile: path.join(state, "decisions.jsonl"), usageFile: path.join(state, "usage.jsonl"),
      },
      SNAP,
    );
  // The first job runs until the test lets go of its connection: it is on the PC while the second one places.
  const connected = Promise.withResolvers();
  const server = net.createServer((sock) => connected.resolve(sock)).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const hold = `require("node:net").connect(${server.address().port}, "127.0.0.1").on("error", () => process.exit(3))`;
  markHubDown("test: hub down");
  let first;
  let sock;
  try {
    first = job(["node", "-e", hold]);
    sock = await Promise.race([connected.promise, first.then((r) => assert.fail(`the first job ended first: ${JSON.stringify(r)}\n${info.join("")}`))]);
    const second = await job(["node", "-e", "console.log('second')"]);
    assert.equal(second.code, EXIT_POOL, info.join(""));
    assert.equal(second.place, null, "the second job did not run on the PC");
    assert.ok(info.some((l) => /pc: all 1 of its pool job slot\(s\) are taken/.test(l)), info.join(""));
    sock.destroy();
    const r1 = await first;
    assert.equal(r1.code, 0, info.join(""));
    assert.equal(r1.place, "pc");
    const third = await job(["node", "-e", "console.log('third')"]);
    assert.equal(third.place, "pc", "the slot is free again once the first job is over");
    assert.equal(third.code, 0);
  } finally {
    rmFile(process.env.COMPUTE_HUB_DOWN_FILE, { force: true });
    sock?.destroy();
    await first?.catch(() => {});
    server.close();
    rmSync(state, { recursive: true, force: true });
  }
});
