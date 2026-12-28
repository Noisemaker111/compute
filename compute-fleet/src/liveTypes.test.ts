import { describe, expect, it } from "vitest";
import { appendPoint, jobProject, MAX_HISTORY_POINTS, mergeHistories, summarizeCommand, type TelemetryPoint, telemetryHistoryOf } from "./liveTypes";
import { job, place } from "./testFixtures";

const b64 = (s: string) => Buffer.from(s).toString("base64");
const pt = (t: number, cpuPct = 10): TelemetryPoint => ({ t, cpuPct, ramUsedGb: 8, cpuTempC: 50, gpuUtilPct: null, gpuTempC: null, vramUsedGb: null });

describe("summarizeCommand", () => {
  it("decodes a base64 data: script into a readable summary instead of a wall", () => {
    const cmd = `node --input-type=module data:text/javascript;base64,${b64("import x from 'y';\n// gradle build for build-tools\nspawnSync('./gradlew', ['build']);")}`;
    const s = summarizeCommand(cmd);
    expect(s).toMatch(/^node inline script \(\d+(\.\d)? KB\): gradle build for build-tools$/);
    expect(s).not.toContain("base64");
  });

  it("describes an uncommented script by the program it spawns", () => {
    const cmd = `bun data:text/javascript;base64,${b64("import { spawnSync } from 'node:child_process';\nspawnSync('/usr/bin/cargo', ['test', '--release']);")}`;
    expect(summarizeCommand(cmd)).toContain("cargo test --release");
  });

  it("drops cd prefixes, shortens absolute paths and .exe", () => {
    expect(summarizeCommand("cd /srv/renderer && cargo build --release")).toBe("cargo build --release");
    expect(summarizeCommand("C:\\Users\\alice\\.bun\\bin\\bun.exe run test")).toBe("bun run test"); // public-leak: ok
  });

});

describe("jobProject", () => {
  it("keeps a real repo and recovers one the hub defaulted to pool", () => {
    expect(jobProject(job({ repo: "renderer" }))).toBe("renderer");
    expect(jobProject(job({ repo: "pool", cmd: "cd /srv/monitor && bun test" }))).toBe("monitor");
    const script = `node data:text/javascript;base64,${b64("spawnSync('x', [], { cwd: '/srv/build-tools' })")}`;
    expect(jobProject(job({ repo: "pool", cmd: script }))).toBe("build-tools");
    expect(jobProject(job({ repo: "pool", cmd: "bun run check" }))).toBe("pool");
  });
});

describe("telemetry history", () => {
  it("reads an optional hub history and merges by time without duplicates", () => {
    expect(telemetryHistoryOf(place())).toEqual([]);
    const a = [pt(1_000), pt(4_000)];
    const b = [pt(4_100, 99), pt(7_000)];
    const m = mergeHistories(a, b);
    expect(m.map((p) => p.t)).toEqual([1_000, 4_100, 7_000]);
    expect(m[1].cpuPct).toBe(99);
  });

  it("appends, replaces a repeat inside 1 s and caps at 180 points", () => {
    let h: TelemetryPoint[] = [];
    for (let i = 0; i < 200; i++) h = appendPoint(h, pt(i * 3000));
    expect(h).toHaveLength(MAX_HISTORY_POINTS);
    expect(h[h.length - 1].t).toBe(199 * 3000);
    const again = appendPoint(h, pt(199 * 3000 + 200, 77));
    expect(again).toHaveLength(MAX_HISTORY_POINTS);
    expect(again[again.length - 1].cpuPct).toBe(77);
    expect(appendPoint(h, { ...pt(1), cpuPct: Number.NaN })).toBe(h);
  });
});
