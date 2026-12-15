import { describe, expect, it } from "vitest";
import {
  appendPoint,
  commandIsAbbreviated,
  isPoolJob,
  jobCategory,
  jobDisplayCmd,
  jobGridCores,
  jobIsBackground,
  jobMemoryMb,
  jobProject,
  MAX_HISTORY_POINTS,
  mergeHistories,
  PROJECT_PALETTE,
  projectColor,
  summarizeCommand,
  type TelemetryPoint,
  telemetryHistoryOf,
} from "./liveTypes";
import { job, place, proc } from "./testFixtures";

const b64 = (s: string) => Buffer.from(s).toString("base64");
const pt = (t: number, cpuPct = 10): TelemetryPoint => ({ t, cpuPct, ramUsedGb: 8, cpuTempC: 50, gpuUtilPct: null, gpuTempC: null, vramUsedGb: null });

describe("summarizeCommand", () => {
  it("decodes a base64 data: script into a readable summary instead of a wall", () => {
    const cmd = `node --input-type=module data:text/javascript;base64,${b64("import x from 'y';\n// gradle build for modding-accelerator\nspawnSync('./gradlew', ['build']);")}`;
    const s = summarizeCommand(cmd);
    expect(s).toMatch(/^node inline script \(\d+(\.\d)? KB\): gradle build for modding-accelerator$/);
    expect(s).not.toContain("base64");
  });

  it("describes an uncommented script by the program it spawns", () => {
    const cmd = `bun data:text/javascript;base64,${b64("import { spawnSync } from 'node:child_process';\nspawnSync('/usr/bin/cargo', ['test', '--release']);")}`;
    expect(summarizeCommand(cmd)).toContain("cargo test --release");
  });

  it("drops cd prefixes, shortens absolute paths and .exe", () => {
    expect(summarizeCommand("cd /srv/ark-render && cargo build --release")).toBe("cargo build --release");
    expect(summarizeCommand("C:\\Users\\alice\\.bun\\bin\\bun.exe run test")).toBe("bun run test");
  });

  it("names a pc-sandbox process by its exe and truncates long commands", () => {
    expect(summarizeCommand("conhost.exe (5 MB)")).toBe("conhost.exe");
    expect(summarizeCommand("x".repeat(300), 40)).toHaveLength(40);
  });

  it("prefers the hub's displayCmd and flags abbreviated commands", () => {
    const j = { ...job({ cmd: `node data:text/javascript;base64,${b64("// hi")}` }), displayCmd: "custom summary" };
    expect(jobDisplayCmd(j)).toBe("custom summary");
    expect(commandIsAbbreviated(job({ cmd: "cargo build" }))).toBe(false);
    expect(commandIsAbbreviated(job({ cmd: "cd /srv/x && cargo build" }))).toBe(true);
  });
});

describe("process classification", () => {
  it("treats idle terminal hosts and shells as background with 0 grid cores", () => {
    for (const name of ["conhost.exe", "bash.exe", "cmd.exe", "ssh.exe", "OpenConsole.exe", "pwsh.exe"]) {
      const j = proc(100, name, 3);
      expect(jobIsBackground(j)).toBe(true);
      expect(jobCategory(j)).toBe("shell");
      expect(jobGridCores(j)).toBe(0);
    }
  });

  it("names primary workloads and reads their memory", () => {
    expect(jobCategory(proc(1, "claude.exe", 14))).toBe("agent");
    expect(jobCategory(proc(2, "kache.exe", 11))).toBe("build");
    expect(jobCategory(proc(3, "t3.exe", 409))).toBe("server");
    expect(jobMemoryMb(proc(3, "t3.exe", 409))).toBe(409);
    expect(isPoolJob(proc(3, "t3.exe", 409))).toBe(false);
    expect(jobGridCores(proc(3, "t3.exe", 409))).toBe(0);
  });

  it("keeps real pool jobs on the grid and honors hub-sent fields", () => {
    expect(isPoolJob(job())).toBe(true);
    expect(jobGridCores(job({ cores: 4 }))).toBe(4);
    const hubClassified = { ...job({ cmd: "weird" }), isBackground: true, category: "shell" as const, procMemoryMb: 7 };
    expect(jobIsBackground(hubClassified)).toBe(true);
    expect(jobMemoryMb(hubClassified)).toBe(7);
  });
});

describe("jobProject", () => {
  it("keeps a real repo and recovers one the hub defaulted to 4thwall", () => {
    expect(jobProject(job({ repo: "ark-render" }))).toBe("ark-render");
    expect(jobProject(job({ repo: "4thwall", cmd: "cd /srv/vigil && bun test" }))).toBe("vigil");
    const script = `node data:text/javascript;base64,${b64("spawnSync('x', [], { cwd: '/srv/modding-accelerator' })")}`;
    expect(jobProject(job({ repo: "4thwall", cmd: script }))).toBe("modding-accelerator");
    expect(jobProject(job({ repo: "4thwall", cmd: "bun run check" }))).toBe("4thwall");
  });
});

describe("projectColor", () => {
  it("is stable, distinct for known projects and never purple/violet", () => {
    expect(projectColor("ark-render")).toBe(projectColor("ark-render"));
    expect(projectColor("ark-render")).not.toBe(projectColor("modding-accelerator"));
    expect(PROJECT_PALETTE).toContain(projectColor("some-new-project"));
    for (const c of [...PROJECT_PALETTE, projectColor("4thwall")]) {
      const n = parseInt(c.slice(1), 16);
      const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
      // violet/purple = blue high with red also high and green low
      expect(r > 100 && b > 150 && g < 100).toBe(false);
    }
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
