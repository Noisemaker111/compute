// Tests for smoothness-bench: safety caps, phase validation, the before/after table, and (on Windows with pc-probe.exe built) one real 0.5 s idle window.
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { premise } from "../premise.mjs";
import { MAX_STRESS_MS, parseOpts, type Phase, phaseProblem, PROBE } from "./smoothness-bench.ts";

const phase = (mode: Phase["mode"], extra: Partial<Phase> = {}): Phase => ({
  mode,
  ms: 4000,
  selfClass: "normal",
  wake: { periodMs: 10, n: 390, p50: 0.2, p95: 0.6, p99: 1.1, max: 2.3, prio: 8 },
  frames: { ok: true, hz: 60, workMs: 3, caught: 240, dropped: 0, fps: 60, worstMs: 16.9, prio: 8 },
  cpu: { totalPct: 8, kernelPct: 2 },
  mem: { availMbBefore: 40000, availMbAfter: 39990, commitMbBefore: 34000, commitMbAfter: 34010, commitPeakMb: 90000 },
  dwm: { live: false, refreshes: 1, frames: 1, dropped: 0, missed: 0, late: 0 },
  idleCyclesG: 300,
  ...extra,
});
const workload = (cls: string, abs: number, iterationsM: number) => ({
  procs: 12, threads: 4, memMb: 32, spawnPerSecTarget: 20, spawned: 80, spawnFailed: 0, totalProcesses: 184, spawnPerS: 46,
  userS: 90, kernelS: 6, peakJobMb: 900, ioReadMb: 3, ioWriteMb: 0, cyclesG: 380, iterationsM, workerClass: cls, workerAbs: abs, stillRunningAtEnd: 0,
});

describe("parseOpts", () => {
  test("never lets a stress phase run past 5 s or blow up the PC", () => {
    expect(() => parseOpts(["--stress", "--ms", String(MAX_STRESS_MS + 1)])).toThrow(/5 s/);
    expect(() => parseOpts(["--procs", "200"])).toThrow(/procs/);
    expect(() => parseOpts(["--mem-mb", "4096"])).toThrow(/mem-mb/);
    expect(() => parseOpts(["--baseline", "--stress"])).toThrow(/one of/);
    expect(() => parseOpts(["--wat"])).toThrow(/unknown/);
  });
});

describe("phaseProblem", () => {
  test("accepts valid phases", () => {
    expect(phaseProblem(phase("sample"), "sample")).toBeNull();
    expect(phaseProblem(phase("below", { workload: workload("below_normal", 6, 5000) }), "below")).toBeNull();
    expect(phaseProblem(phase("normal", { workload: workload("normal", 8, 5000) }), "normal")).toBeNull();
  });
  test("refuses numbers that would mislead", () => {
    expect(phaseProblem(phase("below", { workload: workload("normal", 6, 5000) }), "below")).toMatch(/priority limit did not apply/);
    expect(phaseProblem(phase("sample", { wake: { ...phase("sample").wake, prio: 6 } }), "sample")).toMatch(/not 8/);
    expect(phaseProblem(phase("sample", { frames: { ok: false } }), "sample")).toMatch(/vertical blanks/);
    expect(phaseProblem(phase("normal"), "normal")).toMatch(/no workload/);
  });
});

// Needs a display: the frame canary waits on the primary monitor's vblanks (premise.mjs).
premise("os=windows,display", import.meta.url).gate(test)("pc-probe bench returns a valid idle window", () => {
  const out = execFileSync(PROBE, ["bench", "--mode", "sample", "--ms", "500"], { encoding: "utf8" });
  const p = JSON.parse(out) as Phase;
  expect(phaseProblem(p, "sample")).toBeNull();
  expect(p.frames.hz).toBeGreaterThan(20);
  expect(() => execFileSync(PROBE, ["bench", "--mode", "below", "--ms", "9000"], { stdio: "pipe" })).toThrow();
});
