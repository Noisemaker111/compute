// Where a job must run is read from its repo's own marks by every caller (compute.mjs withPin), and heavy work that must
// run on the owner's PC queues for a PC slot (withPcAdmission, job.mjs pcAdmit) instead of starting beside every other.
import "./test-env.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseRunArgs, withPcAdmission, withPin } from "../compute.mjs";
import { rmTree as rmSync } from "./fixtures/settle.mjs";
import { runJob, pcHeavySlots } from "./job.mjs";
import { localSlot, tryLocalSlot } from "./local-lock.mjs";
import { buildCandidates, parseNeed } from "./place.mjs";

const WIN_TRIPLE = "x86_64-pc-windows-msvc";

/** A repo shaped like a game's render workspace: a virtual workspace whose payload crate says test-os = ["windows"]. */
function repo() {
  const w = mkdtempSync(path.join(os.tmpdir(), "pin-"));
  mkdirSync(path.join(w, ".git"));
  writeFileSync(path.join(w, "Cargo.toml"), `[workspace]\nmembers = ["crates/payload", "crates/plain"]\n`);
  for (const [name, meta] of [["payload", `\n[package.metadata.game-test]\ntest-os = ["windows"]\n`], ["plain", ""]]) {
    mkdirSync(path.join(w, "crates", name, "src"), { recursive: true });
    writeFileSync(path.join(w, "crates", name, "Cargo.toml"), `[package]\nname = "${name}"\nversion = "0.1.0"\n${meta}`);
    writeFileSync(path.join(w, "crates", name, "src", "lib.rs"), "pub fn f() {}\n");
  }
  mkdirSync(path.join(w, "tools"));
  writeFileSync(path.join(w, "tools", "install.ts"), "// compute: here (writes this machine's global git config)\n");
  return w;
}

const run = (argv, cwd) => ({ ...parseRunArgs(argv), cwd });

test("a Windows-only test, even behind `timeout 590`, stays on the Windows PC; from Linux it needs a Windows machine", async () => {
  const w = repo();
  try {
    const cmd = ["timeout 590 cargo test -p payload --lib --profile fast"];
    const onPc = await withPin(run(["--", ...cmd], w), { platform: "win32", triple: WIN_TRIPLE });
    assert.equal(onPc.here, true);
    assert.match(onPc.pinned, /crate payload has test-os = \["windows"\]/);
    const onLinux = await withPin(run(["--", ...cmd], w), { platform: "linux" });
    assert.equal(onLinux.here, false);
    assert.equal(onLinux.need.os, "windows");
    // Not marked: placed as before.
    const plain = await withPin(run(["--", "timeout 590 cargo test -p plain"], w), { platform: "win32", triple: WIN_TRIPLE });
    assert.equal(plain.here, false);
    assert.equal(plain.pinned, undefined);
    // A need the caller typed wins.
    const typed = await withPin(run(["--need", "os=linux", "--", ...cmd], w), { platform: "win32", triple: WIN_TRIPLE });
    assert.equal(typed.here, false);
    // A cloud-only run (released off a busy PC, --inputs) has no Windows place: refused up front, with the reason.
    await assert.rejects(withPin({ ...run(["--", ...cmd], w), cloud: true }, { platform: "win32", triple: WIN_TRIPLE }), /needs Windows \(crate payload has test-os/);
  } finally {
    rmSync(w, { recursive: true, force: true });
  }
});

test("a compile-only cargo build the cross toolchain builds whole may still leave the PC", async () => {
  const w = repo();
  try {
    const built = await withPin(run(["--", "cargo build -p payload --release"], w), { platform: "win32", triple: WIN_TRIPLE });
    assert.equal(built.here, false, "cargo xwin builds the Windows DLL on Linux and brings it back");
    const checked = await withPin(run(["--", "cargo check -p payload"], w), { platform: "win32", triple: WIN_TRIPLE });
    assert.equal(checked.here, true, "a native Linux check of a Windows crate checks the wrong OS");
  } finally {
    rmSync(w, { recursive: true, force: true });
  }
});

test("a `compute: here` script runs on the machine that started it, from Windows or Linux", async () => {
  const w = repo();
  try {
    for (const platform of ["win32", "linux"]) {
      const o = await withPin(run(["--", "bun tools/install.ts --global"], w), { platform, triple: WIN_TRIPLE });
      assert.equal(o.here, true, platform);
      assert.match(o.pinned, /install\.ts is marked compute: here/);
    }
    await assert.rejects(withPin({ ...run(["--", "bun tools/install.ts"], w), cloud: true }, { platform: "win32" }), /--cloud never uses this one/);
  } finally {
    rmSync(w, { recursive: true, force: true });
  }
});

test("with only Linux places, a job that needs Windows is refused with the reason named, never placed on Linux", () => {
  const snap = {
    pc: null, vps: { reachable: true, cores: 8, ramAvailGb: 40, ramTotalGb: 62, diskFreeGb: 50, cpuPct: 5, load1: 0.2 },
    leases: [], colab: { available: false }, gcp: { available: false }, boat: { available: false }, fleetNodes: [],
  };
  const r = buildCandidates(parseNeed("cpu,os=windows"), snap);
  assert.deepEqual(r.candidates, []);
  assert.ok(r.notes.some((n) => /^vps: runs linux, needs windows/.test(n)), r.notes.join("\n"));
});

test("heavy work that must run on the PC is admitted through a PC slot; servers, nested jobs and light commands are not", async () => {
  const w = repo();
  try {
    const at = (argv, env = {}) => withPcAdmission(run(argv, w), { platform: "win32", env });
    assert.equal((await at(["--here", "--", "cargo test -p payload"])).pcAdmit, true);
    assert.equal((await at(["--here", "--", "timeout 590 cargo test -p payload"])).pcAdmit, true);
    assert.equal((await at(["--here", "--", "echo hi"])).pcAdmit, undefined);
    assert.equal((await at(["--here", "--", "cargo test"], { COMPUTE_JOB_ID: "cj-parent" })).pcAdmit, undefined, "its parent holds the slot");
    assert.equal((await at(["--here", "--until-port", "5173", "--", "bun test --watch"])).pcAdmit, undefined);
    assert.equal((await at(["--", "cargo test"])).pcAdmit, undefined, "not --here: placement decides");
    assert.equal((await withPcAdmission(run(["--here", "--", "cargo test"], w), { platform: "linux", env: {} })).pcAdmit, undefined);
  } finally {
    rmSync(w, { recursive: true, force: true });
  }
});

test("the PC runs as many heavy jobs at once as one job's ceiling fits, at least one", () => {
  assert.equal(pcHeavySlots(24, 35), 1);
  assert.equal(pcHeavySlots(24, 100), 4);
  assert.equal(pcHeavySlots(8, 35), 1);
});

test("a slot waiter wakes when a holder lets go, not on a timer, and says once that it is waiting", async () => {
  const first = await tryLocalSlot("pin-test-slot", 1);
  assert.ok(first);
  let told = 0;
  const waiting = localSlot("pin-test-slot", 1, { onWait: () => told++ });
  let got = null;
  waiting.then((s) => (got = s));
  await new Promise((r) => setImmediate(r));
  assert.equal(got, null, "the only slot is held");
  first.release();
  const second = await waiting;
  assert.equal(second.slot, 0);
  assert.equal(told, 1);
  second.release();
  const ac = new AbortController();
  const held = await tryLocalSlot("pin-test-slot", 1);
  const cancelled = localSlot("pin-test-slot", 1, { signal: ac.signal });
  ac.abort();
  await assert.rejects(cancelled, /cancelled/);
  held.release();
});

test("three heavy --here jobs on one PC slot run one after another, not at once", async () => {
  const state = mkdtempSync(path.join(os.tmpdir(), "pin-queue-"));
  const PC = { local: true, cores: 8, cpuPct: 95, ramFreeGb: 40, activeGames: [], heavyLocal: [], gpuApps: [] };
  const SNAP = { vps: { reachable: false }, leases: [], colab: { available: false }, gcp: { available: false }, boat: { available: false }, pc: PC, fleetNodes: [] };
  // Each job holds a connection to the test until the test lets it go, so the test decides when each one ends.
  const conns = [];
  const arrived = [];
  const server = net.createServer((sock) => {
    conns.push(sock);
    arrived.shift()?.();
  }).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const hold = `require("node:net").connect(${server.address().port}, "127.0.0.1").on("close", () => process.exit(0)).on("error", () => process.exit(3))`;
  const nextArrival = () => new Promise((r) => arrived.push(r));
  const info = [];
  const watchers = [];
  const onInfo = (l) => {
    info.push(l);
    for (const w of [...watchers]) if (w.test()) watchers.splice(watchers.indexOf(w), 1), w.done();
  };
  const queuedLines = () => info.filter((l) => /queued: the PC runs 1 heavy job\(s\) at a time/.test(l)).length;
  const untilQueued = (n) => new Promise((done) => (queuedLines() >= n ? done() : watchers.push({ test: () => queuedLines() >= n, done })));
  const job = (label) =>
    runJob({
      need: parseNeed("cpu"), cmdParts: ["node", "-e", hold], outs: [], sync: false, cwd: state, history: false, supervise: false, here: true,
      pcAdmit: true, pcHeavySlots: 1, label, sink: { out: () => {}, err: onInfo },
      ledgerFile: path.join(state, "ledger.jsonl"), decisionsFile: path.join(state, "decisions.jsonl"), usageFile: path.join(state, "usage.jsonl"),
    }, SNAP);
  try {
    const firstIn = nextArrival();
    const jobs = [job("a"), job("b"), job("c")];
    await firstIn;
    // One runs; the other two say they are queued, and neither has started.
    await untilQueued(2);
    assert.equal(conns.length, 1, info.join(""));
    for (let i = 1; i < 3; i++) {
      const next = nextArrival();
      conns[i - 1].destroy();
      await next;
      assert.equal(conns.length, i + 1);
    }
    conns[2].destroy();
    const results = await Promise.all(jobs);
    assert.deepEqual(results.map((r) => [r.code, r.place]), [[0, "pc"], [0, "pc"], [0, "pc"]], info.join(""));
  } finally {
    for (const c of conns) c.destroy();
    server.close();
    rmSync(state, { recursive: true, force: true });
  }
});

test("the two 2026-12-21 02:56 misses, exactly as typed in the render workspace, stay on the Windows PC", async () => {
  // Both went to a Boat Linux VM and failed in the crate's build script (it reads the game's PDB): exit 101.
  const w = mkdtempSync(path.join(os.tmpdir(), "pin-render-"));
  try {
    mkdirSync(path.join(w, ".git"));
    const ws = path.join(w, "game-render");
    mkdirSync(path.join(ws, "crates", "game-render", "src"), { recursive: true });
    writeFileSync(path.join(ws, "Cargo.toml"), `[workspace]\nresolver = "3"\nmembers = ["crates/game-render"]\n`);
    writeFileSync(path.join(ws, "crates", "game-render", "Cargo.toml"), `[package]\nname = "game-render"\nversion = "0.1.0"\n\n[package.metadata.game-test]\ntest-os = ["windows"]\n`);
    writeFileSync(path.join(ws, "crates", "game-render", "src", "lib.rs"), "pub fn f() {}\n");
    for (const cmd of ["timeout 1500 cargo test --lib --profile fast -p game-render wheel::", "time cargo test -p game-render --lib --profile fast -- wheel:: pings::"]) {
      const o = await withPin(run(["--", cmd], ws), { platform: "win32", triple: WIN_TRIPLE });
      assert.equal(o.here, true, cmd);
      assert.match(o.pinned, /crate game-render has test-os = \["windows"\]/, cmd);
    }
  } finally {
    rmSync(w, { recursive: true, force: true });
  }
});
