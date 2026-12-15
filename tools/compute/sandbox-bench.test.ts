// Tests for sandbox-bench: option limits, Windows quoting, fixture shapes, phase validation, the table, the cgroup helpers, and
// (on Windows with pc-probe.exe built) one real kill-on-close job whose detached child must be dead after the kill.
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { premise } from "../premise.mjs";
import os from "node:os";
import path from "node:path";
import {
  cmdLine, gamesFrom, MAX_CMD_MS, parseOpts, pct, type Phase, phaseProblem, populated, PROBE, probeArgs, quoteArg, type Ran, render,
  sandboxScript, table, WORKLOADS, writeFixtures,
} from "./sandbox-bench.ts";

const phase = (over: Partial<Phase> = {}): Phase => ({
  mode: "cmd", ms: 2000,
  wake: { periodMs: 10, n: 200, p50: 0.4, p95: 0.6, p99: 1.2, max: 3, prio: 8 },
  frames: { ok: true, hz: 60, caught: 120, dropped: 0, fps: 60, worstMs: 16.8, prio: 8 },
  cpu: { totalPct: 30, kernelPct: 3 },
  mem: { availMbBefore: 40000, availMbAfter: 39000, commitMbBefore: 20000, commitMbAfter: 21000 },
  dwm: { live: false, dropped: 0, missed: 0 }, idleCyclesG: 50,
  gpu: { tempStartC: 49, tempMaxC: 51, tempEndC: 50, utilAvgPct: 12.3, utilMaxPct: 30, vramStartMb: 1000, vramMaxMb: 1800, vramTotalMb: 8192 },
  cpuTempC: { before: null, after: null },
  cmd: { exitCode: 0, timedOut: false, wallMs: 2200, totalProcesses: 3, userS: 2, kernelS: 0.6, peakJobMb: 132, ioReadMb: 1, ioWriteMb: 2, survivors: [], activeAfterKill: 0, teardownMs: 0.2 },
  ...over,
});

describe("parseOpts", () => {
  test("defaults", () => {
    const o = parseOpts([]);
    expect(o.sandboxes).toBe(5);
    expect(o.files).toBe(2000);
    expect(o.only).toBeNull();
  });
  test("keeps sandboxes and store size in a sane range and rejects unknown names", () => {
    expect(parseOpts(["cow", "--sandboxes", "3", "--files", "50"])).toMatchObject({ kind: "cow", sandboxes: 3, files: 50 });
    expect(() => parseOpts(["--sandboxes", "0"])).toThrow();
    expect(() => parseOpts(["--sandboxes", "100"])).toThrow();
    expect(() => parseOpts(["--files", "5"])).toThrow();
    expect(() => parseOpts(["--only", "cargo-check,nope"])).toThrow(/unknown workload nope/);
    expect(() => parseOpts(["--bogus"])).toThrow(/unknown argument/);
    expect(parseOpts(["windows", "--only", "bun-test,java"]).only).toEqual(["bun-test", "java"]);
  });
});

test("every workload names a fixture, and cargo runs cold without the kache wrapper", () => {
  for (const w of WORKLOADS) expect(["bun", "rust", "java", "go"]).toContain(w.fixture);
  for (const w of WORKLOADS.filter((x) => x.needs.includes("cargo"))) {
    const env = w.env?.("C:\\t") ?? {};
    expect(env.RUSTC_WRAPPER).toBe("");
    expect(env.CARGO_BUILD_RUSTC_WRAPPER).toBe("");
    expect(env.CARGO_TARGET_DIR).toContain("target");
  }
  expect(new Set(WORKLOADS.map((w) => w.env?.("x")?.CARGO_TARGET_DIR).filter(Boolean)).size).toBe(WORKLOADS.filter((w) => w.env).length);
});

test("quoteArg and cmdLine follow MSVC quoting and send output to the log", () => {
  expect(quoteArg("cargo")).toBe("cargo");
  expect(quoteArg("a b")).toBe('"a b"');
  expect(quoteArg('say "hi"')).toBe('"say \\"hi\\""');
  expect(quoteArg("C:\\dir with space\\")).toBe('"C:\\dir with space\\\\"');
  expect(quoteArg("")).toBe('""');
  expect(cmdLine(["cargo", "check", "-j", "4"], "C:\\t\\x.log")).toBe('cmd.exe /d /s /c "cargo check -j 4 > C:\\t\\x.log 2>&1"');
  expect(cmdLine(["cmd.exe", "/d", "/c", "javac a && java Main"], "C:\\t\\j.log")).toBe('cmd.exe /d /s /c "javac a && java Main > C:\\t\\j.log 2>&1"');
  expect(probeArgs("C:\\w", "x")).toEqual(["bench", "--mode", "cmd", "--ms", String(MAX_CMD_MS), "--cwd", "C:\\w", "--cmd", "x"]);
  expect(MAX_CMD_MS).toBeLessThanOrEqual(15000);
});

test("writeFixtures writes every workload's files", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "sbx-test-"));
  try {
    const d = writeFixtures(root);
    expect(readdirSync(d.bun).filter((f) => f.endsWith(".test.ts")).length).toBe(60);
    expect(readdirSync(d.rust).filter((f) => /^c\d+$/.test(f)).length).toBe(12);
    expect(readdirSync(path.join(d.rust, "c0", "src")).length).toBe(9);
    expect(readdirSync(path.join(d.java, "src")).length).toBe(301);
    expect(existsSync(path.join(d.go, "go.mod"))).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("gamesFrom reads only games no agent started", () => {
  expect(gamesFrom('{"games":[{"name":"ShooterGame"}],"agentGames":[{"name":"x"}]}')).toEqual(["ShooterGame"]);
  expect(gamesFrom("not json")).toEqual([]);
});

describe("phaseProblem", () => {
  test("accepts a clean job", () => expect(phaseProblem(phase())).toBeNull());
  test("refuses numbers that would mislead or a job that left processes", () => {
    expect(phaseProblem(phase({ wake: { ...phase().wake, n: 0 } }))).toMatch(/no samples/);
    expect(phaseProblem(phase({ wake: { ...phase().wake, prio: 4 } }))).toMatch(/priority 4/);
    expect(phaseProblem(phase({ frames: { ok: false } }))).toMatch(/vertical blanks/);
    expect(phaseProblem(phase({ cmd: undefined }))).toMatch(/accounting/);
    expect(phaseProblem(phase({ cmd: { ...phase().cmd!, activeAfterKill: 2 } }))).toMatch(/2 process/);
    expect(phaseProblem(phase({ mode: "sample", cmd: undefined }))).toBeNull();
  });
});

test("table puts measures in rows and workloads in columns, skipping skipped ones", () => {
  const ran: Ran[] = [
    { name: "idle", what: "", phase: phase({ mode: "sample", cmd: undefined, gpu: null }) },
    { name: "cargo-test", what: "", phase: phase({ frames: { ok: true, fps: 56.2, dropped: 52, worstMs: 54.5 }, cmd: { ...phase().cmd!, survivors: [{ pid: 1, name: "x" }] } }) },
    { name: "go-test", what: "", skipped: "go not installed" },
  ];
  const t = table(ran);
  expect(t.heads).toEqual(["", "idle", "cargo-test"]);
  const row = (k: string) => t.rows.find((r) => r[0] === k)!;
  expect(row("frames dropped")).toEqual(["frames dropped", "0", "52"]);
  expect(row("job CPU-s")).toEqual(["job CPU-s", "-", "2.6"]);
  expect(row("left alive -> after kill")[2]).toBe("1->0");
  expect(row("GPU temp C start/max")).toEqual(["GPU temp C start/max", "-", "49/51"]);
  expect(row("CPU temp C")[1]).toBe("n/a");
  expect(render(t).split("\n")).toHaveLength(t.rows.length + 1);
});

test("cgroup and percentile helpers", () => {
  expect(populated("populated 1\nfrozen 0\n")).toBe(true);
  expect(populated("populated 0\nfrozen 0\n")).toBe(false);
  expect(pct([5, 1, 3, 2, 4], 50)).toBe(3);
  expect(pct([5, 1, 3, 2, 4], 100)).toBe(5);
  expect(Number.isNaN(pct([], 50))).toBe(true);
  const s = sandboxScript("90001.1");
  expect(s).toContain("setsid -f sleep 90001.1");
  expect(s).toContain("artifacts/a0.bin");
  expect(s.startsWith("set -e")).toBe(true);
});

// Needs a display: the probe measures frames on the primary monitor while the job runs (premise.mjs).
premise("os=windows,display", import.meta.url).gate(test)("a real job: exit code passes through and a detached child dies with the job", () => {
  // `start /b` leaves ping running after cmd exits, like a build daemon; the job kill must take it down.
  const out = execFileSync(PROBE, probeArgs(os.tmpdir(), "cmd.exe /d /c start /b ping -n 30 127.0.0.1 >nul & exit 3", 3000), { encoding: "utf8" });
  const p = JSON.parse(out.trim().split(/\r?\n/).pop()!) as Phase;
  expect(phaseProblem(p)).toBeNull();
  expect(p.cmd!.exitCode).toBe(3);
  expect(p.cmd!.timedOut).toBe(false);
  expect(p.cmd!.survivors.length).toBeGreaterThanOrEqual(1);
  expect(p.cmd!.activeAfterKill).toBe(0);
  for (const s of p.cmd!.survivors) expect(() => process.kill(s.pid, 0)).toThrow();
}, 20000); // not a guess: pc-probe ends the job itself at its 15 s hard cap (MAX_CMD_MS); this only outlasts that
