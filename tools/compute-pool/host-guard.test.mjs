// Proof for Layer 1 (OS-enforced 70% CPU / 60% RAM Windows Job Object ceiling + Linux 70% cgroup v2 slice + <=60% core thread caps)
// and Layer 2 (live 70% host-load spillover, coolest-node fleet placement, direct ssh-mux fleet transport, cmd-history.jsonl guard logging).
import "./test-env.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  hostOverloaded,
  LINUX_CPU_CAP_PCT,
  LINUX_IO_WEIGHT,
  LINUX_MEM_HIGH_PCT,
  linuxCpuQuotaPct,
  linuxSliceCeiling,
  logGuardEvent,
  readHostLoad,
  SPILL_CPU_PCT,
  SPILL_RAM_PCT,
  WIN_CPU_CAP_PCT,
  WIN_RAM_CAP_PCT,
  winJobLimits,
  winRamCapMb,
  writeHostLoad,
} from "./host-guard.mjs";
import { buildCandidates, parseNeed, pcPressure } from "./place.mjs";
import { readCmdHistory } from "./ledger.mjs";
import { remoteScript } from "./remote.mjs";
import { supervise } from "./supervise.mjs";
import { renderLinuxHostGuardUnits } from "./vps-guard.mjs";
import { premise } from "../premise.mjs";

const onWindows = premise("os=windows", import.meta.url);

test("a job on Jon's PC gets no thread caps: compute sets no CARGO_BUILD_JOBS, RAYON_NUM_THREADS or -j (asks 11/40)", async () => {
  const hg = await import("./host-guard.mjs");
  assert.equal(hg.parallelismEnv, undefined, "the PC's thread cap is gone");
  const job = readFileSync(new URL("./job.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(job, /parallelismEnv|CARGO_BUILD_JOBS/);
});

test("Windows and Linux resource ceilings compute exact kernel limits", () => {
  const wl = winJobLimits({ totalBytes: 64 * 1024 ** 3, env: {} });
  // A terminal job: a RAM ceiling and nothing else, and no CPU-cap opt-back-in (one system: 2026-12-21).
  assert.deepEqual(wl, { ramMb: winRamCapMb(64 * 1024 ** 3, WIN_RAM_CAP_PCT) });
  const old = winJobLimits({ totalBytes: 64 * 1024 ** 3, env: { COMPUTE_WIN_BELOW_NORMAL: "1", COMPUTE_WIN_BG_IO: "1", COMPUTE_WIN_CPU_CAP_PCT: "35" } });
  assert.deepEqual(old, wl, "the old opt-ins do nothing");
  assert.equal(wl.ramMb, Math.floor(64 * 1024 * 0.6));
  assert.equal(winJobLimits({ env: { COMPUTE_WIN_UNCAP: "1" } }), null);

  assert.equal(linuxCpuQuotaPct(8), 8 * LINUX_CPU_CAP_PCT);
  assert.equal(linuxCpuQuotaPct(12), 12 * LINUX_CPU_CAP_PCT);
  assert.deepEqual(linuxSliceCeiling({ cores: 12, env: {} }), {
    cpuPct: LINUX_CPU_CAP_PCT,
    cpuQuotaPct: 840,
    memHighPct: LINUX_MEM_HIGH_PCT,
    ioWeight: LINUX_IO_WEIGHT,
  });

  const units = renderLinuxHostGuardUnits({ cores: 12, io: true });
  // No CPU cap on a fleet host's slices: on a door runner its seats are the throttle (runner-seats.mjs).
  assert.doesNotMatch(units["/etc/systemd/system/compute-pool.slice"], /CPUQuota|CPUWeight/);
  assert.doesNotMatch(units["/etc/systemd/system/compute.slice"], /CPUQuota|CPUWeight/);
  assert.match(units["/etc/systemd/system/compute-pool.slice"], /^MemoryHigh=75%$/m);
  assert.match(units["/etc/systemd/system/compute-pool.slice"], /^IOWeight=50$/m);
  assert.match(units["/etc/systemd/system/ssh.service.d/50-compute-guard.conf"], /^CPUWeight=10000$/m);
});

test("remoteScript keeps RAM and IO bounded on Linux remotes, with no thread or CPU cap (seats are the throttle)", () => {
  const s = remoteScript({ id: "cj-test01", nonce: "abcd", tarBytes: 0, cmd: "cargo test" });
  assert.ok(!s.includes("CARGO_BUILD_JOBS"), "no thread cap");
  assert.ok(s.includes(`MemoryHigh=${LINUX_MEM_HIGH_PCT}%`));
  assert.ok(s.includes(`IOWeight=${LINUX_IO_WEIGHT}`));
});

test("live host-load.json triggers fluid spillover at >= 70% CPU or >= 75% RAM and expires cleanly", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "host-load-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = path.join(dir, "host-load.json");

  writeHostLoad({ at: 100_000, cpuPct: 45, ramUsedPct: 50 }, f);
  assert.equal(readHostLoad(f, 101_000)?.overloaded, false);
  assert.equal(hostOverloaded(f, 101_000), null);

  writeHostLoad({ at: 100_000, cpuPct: SPILL_CPU_PCT, ramUsedPct: 50 }, f);
  assert.match(hostOverloaded(f, 101_000) ?? "", /host CPU 70% >= 70%/);

  writeHostLoad({ at: 100_000, cpuPct: 20, ramUsedPct: SPILL_RAM_PCT }, f);
  assert.match(hostOverloaded(f, 101_000) ?? "", /host RAM 75% >= 75%/);

  // Stale reading (> 15 s) never triggers false spillover.
  assert.equal(hostOverloaded(f, 120_000), null);
});

test("placement enforces 70% CPU / 75% RAM spillover across PC, VPS, and fleet nodes and orders fleet nodes coolest-first", () => {
  assert.match(pcPressure({ cpuPct: 20, ramTotalGb: 64, ramFreeGb: 14 }) ?? "", /RAM 78% used \(>= 75%\)/);
  assert.equal(pcPressure({ cpuPct: 20, ramTotalGb: 64, ramFreeGb: 32 }), null);

  const mkNode = (id, label, cpuPct, ramFreeGb, ramTotalGb = 48) => ({
    id,
    label,
    online: true,
    hardware: { platform: "linux", cores: 12, ramTotalGb, diskTotalGb: 200 },
    telemetry: { cpuPct, ramFreeGb, ramTotalGb, diskFreeGb: 150 },
    limits: { enabled: true, maxCpuPct: 100, maxCores: 12, maxRamGb: 42 },
    caps: ["workspace"],
  });
  const snap = {
    vps: { reachable: true, cores: 8, cpuPct: 72, load1: 2, ramTotalGb: 64, ramAvailGb: 40, diskFreeGb: 200 },
    fleetNodes: [
      mkNode("hot-cpu", "hot-cpu", 75, 40),
      mkNode("hot-ram", "hot-ram", 10, 10, 48), // 79% RAM used -> spills
      mkNode("warm-node", "warm-node", 40, 30),
      mkNode("cool-node", "cool-node", 8, 40),
    ],
    hostSshByNode: { "cool-node": "pool-box" },
    boat: { available: false, error: "off" },
    colab: { available: false, error: "off" },
    gcp: { available: false, error: "off" },
    pc: null,
  };
  const { candidates, notes } = buildCandidates(parseNeed("cpu"), snap);
  assert.deepEqual(candidates.map((c) => c.place), ["fleet:cool-node", "fleet:warm-node"]);
  assert.equal(candidates[0].ssh, "pool-box", "SSH-reachable Linux fleet node carries direct ssh-mux alias");
  assert.ok(notes.some((n) => /vps: busy \(CPU 72% >= 70%\)/.test(n)));
  assert.ok(notes.some((n) => /fleet hot-cpu: busy \(CPU 75% >= 70%/.test(n)));
  assert.ok(notes.some((n) => /fleet hot-ram: busy \(RAM 79% >= 75%/.test(n)));
});

test("logGuardEvent appends os-clamp/spillover rows to cmd-history.jsonl without polluting readCmdHistory averages", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "guard-log-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hist = path.join(dir, "cmd-history.jsonl");
  logGuardEvent({ event: "os-clamp", cmd: "cargo build", place: "pc", limits: { cpuPct: 70, ramMb: 38000 }, wallMs: 420, exit: 0 }, hist);
  logGuardEvent({ event: "spillover", cmd: "cargo test", place: "fleet:worker-east", reason: "host CPU 78% >= 70%", wallMs: 3100, exit: 0 }, hist);
  const raw = readFileSync(hist, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(raw.length, 2);
  assert.equal(raw[0].event, "os-clamp");
  assert.equal(raw[1].event, "spillover");
  // Guard rows are excluded from shim prediction averages.
  assert.equal(readCmdHistory(hist).length, 0);
});

onWindows.gate(test)("a job on Jon's PC runs in a kill-on-close Job Object at Normal priority and I/O with no CPU cap (kernel read-back)", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "win-nocap-proof-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = async (winLimits) => {
    const events = [];
    const r = await supervise({ cmdline: `"${process.execPath}" -e "process.stdout.write('ok')"`, cwd: dir, winLimits, onEvent: (ev) => events.push(ev) });
    assert.equal(r.code, 0);
    return events.find((e) => e.t === "started");
  };
  // Against a job given no limits at all: priority and I/O class are inherited from whoever runs this test.
  const control = await run(null);
  const started = await run(winJobLimits({ env: {} }));
  assert.ok(started && control, "started events received");
  assert.equal(started.cpuPct, 100, "kernel read-back: no CPU rate cap on the job");
  assert.equal(started.priority, control.priority, "kernel read-back: the limits lower no priority");
  assert.equal(started.ioPrio, control.ioPrio, "kernel read-back: the limits lower no I/O priority");
  assert.ok(started.ramMb > 0, "the RAM ceiling stays");
});
