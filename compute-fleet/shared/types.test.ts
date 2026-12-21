import { describe, expect, it } from "vitest";
import {
  checkNodeAllowance,
  clampLimits,
  cleanCpuModel,
  computePerCoreUtil,
  coreUtilChanged,
  defaultLimits,
  normalizeCoreUtilPct,
  normalizeCrossTargets,
  normalizeGpuApis,
  normalizeOs,
  nodeCapabilitiesOf,
  type CpuTimesSample,
  type NodeHardware,
} from "./types";

const winGpu: NodeHardware = {
  hostname: "friend-rig",
  platform: "win32",
  arch: "x64",
  cores: 16,
  ramTotalGb: 32,
  diskTotalGb: 500,
  gpuName: "NVIDIA GeForce RTX 4080",
  vramTotalGb: 16,
};

const linuxCpu: NodeHardware = {
  hostname: "game-host",
  platform: "linux",
  arch: "x64",
  cores: 12,
  ramTotalGb: 47,
  diskTotalGb: 386,
  gpuName: null,
  vramTotalGb: 0,
};

describe("worker capability normalization", () => {
  it("canonicalizes supported values and fills old worker fields from hardware", () => {
    expect([" win32 ", "WINDOWS", "macOS", "darwin", "Linux", "freebsd", null].map(normalizeOs))
      .toEqual(["windows", "windows", "darwin", "darwin", "linux", undefined, undefined]);
    expect(normalizeGpuApis([" VULKAN ", "CUDA", "vulkan", "OpenCL", "Metal", "ROCM", "d3d12", false]))
      .toEqual(["cuda", "vulkan", "d3d12", "metal", "rocm"]);
    expect(normalizeCrossTargets([" X86_64-PC-WINDOWS-MSVC ", "x86_64-pc-windows-gnu", "x86_64-pc-windows-msvc", "bad target", ";command", null]))
      .toEqual(["x86_64-pc-windows-gnu", "x86_64-pc-windows-msvc"]);
    expect(nodeCapabilitiesOf({ hardware: winGpu })).toEqual({ os: "windows", gpuApis: [], gpuSoftware: false, crossTargets: [] });
  });

  it("keeps benchmark metrics and requires Vulkan on a CPU-only node for software rendering", () => {
    const capabilities = { os: "invalid", gpuApis: ["Vulkan"], gpuSoftware: true, crossTargets: {}, diskReadMBs: 300 };
    expect(nodeCapabilitiesOf({ hardware: linuxCpu, capabilities }))
      .toEqual({ os: "linux", gpuApis: ["vulkan"], gpuSoftware: true, crossTargets: [], diskReadMBs: 300 });
    expect(nodeCapabilitiesOf({ hardware: winGpu, capabilities }).gpuSoftware).toBe(false);
    expect(nodeCapabilitiesOf({ hardware: linuxCpu, capabilities: { ...capabilities, gpuApis: [] } }).gpuSoftware).toBe(false);
  });
});

describe("fleet node slider limits", () => {
  it("computes polite default sliders for GPU and CPU-only machines", () => {
    const g = defaultLimits(winGpu);
    expect(g.enabled).toBe(true);
    expect(g.maxCores).toBe(8);
    expect(g.maxRamGb).toBe(12);
    expect(g.gpuMode).toBe("idle");
    expect(g.maxVramGb).toBe(12);

    const c = defaultLimits(linuxCpu);
    expect(c.gpuMode).toBe("off");
    expect(c.maxVramGb).toBe(0);
    expect(c.maxCores).toBe(6);
  });

  it("clamps sliders to physical hardware bounds", () => {
    const clamped = clampLimits({ maxCores: 999, maxRamGb: -5, maxVramGb: 64, gpuMode: "always" }, winGpu);
    expect(clamped.maxCores).toBe(16);
    expect(clamped.maxRamGb).toBe(0);
    expect(clamped.maxVramGb).toBe(16);
    expect(clamped.gpuMode).toBe("always");

    const cpuClamped = clampLimits({ gpuMode: "always", maxVramGb: 8 }, linuxCpu);
    expect(cpuClamped.gpuMode).toBe("off");
    expect(cpuClamped.maxVramGb).toBe(0);
  });

  it("enforces paused state, gaming idle-only GPU yield, and free disk floor", () => {
    const base = {
      online: true,
      hardware: winGpu,
      limits: defaultLimits(winGpu),
      telemetry: {
        cpuPct: 10,
        ramFreeGb: 24,
        diskFreeGb: 200,
        workspaceUsedGb: 2,
        gpuUtilPct: 5,
        vramUsedGb: 1,
        gpuTempC: 45,
        activeGame: null,
        activeJobs: [],
        updatedAt: new Date().toISOString(),
      },
    };

    expect(checkNodeAllowance(base, { kind: "gpu" }).allowed).toBe(true);

    // Paused by owner
    expect(checkNodeAllowance({ ...base, limits: { ...base.limits, enabled: false } }, { kind: "cpu" }).allowed).toBe(false);

    // Gaming with GPU set to Idle only
    expect(
      checkNodeAllowance(
        { ...base, telemetry: { ...base.telemetry, activeGame: "Marathon" } },
        { kind: "gpu" }
      ).allowed
    ).toBe(false);

    // Gaming still allows CPU if owner didn't pause, unless GPU requested
    expect(
      checkNodeAllowance(
        { ...base, telemetry: { ...base.telemetry, activeGame: "Marathon" } },
        { kind: "cpu" }
      ).allowed
    ).toBe(true);

    // Free disk below floor
    expect(
      checkNodeAllowance(
        { ...base, telemetry: { ...base.telemetry, diskFreeGb: 10 } },
        { kind: "cpu" }
      ).allowed
    ).toBe(false);
  });
});

describe("hardware model cleaning and per-core CPU utilization", () => {
  it("cleans vendor trademark, core-count, and frequency bloat from CPU model names", () => {
    expect(cleanCpuModel("AMD Ryzen 9 5900X 12-Core Processor")).toBe("AMD Ryzen 9 5900X");
    expect(cleanCpuModel("Intel(R) Core(TM) i9-13900K CPU @ 3.00GHz")).toBe("Intel Core i9-13900K");
    expect(cleanCpuModel("Intel(R) Xeon(R) CPU E5-2680 v4 @ 2.40GHz")).toBe("Intel Xeon E5-2680 v4");
    expect(cleanCpuModel("AMD EPYC 7543P 32-Core Processor")).toBe("AMD EPYC 7543P");
    expect(cleanCpuModel("Apple M3 Max")).toBe("Apple M3 Max");
    expect(cleanCpuModel("  AMD   Ryzen 7  7800X3D   8-Core Processor  ")).toBe("AMD Ryzen 7 7800X3D");
    expect(cleanCpuModel("")).toBe("");
  });

  it("computes per-thread CPU utilization from os.cpus() tick deltas safely", () => {
    const cpu = (user: number, sys: number, idle: number, nice = 0, irq = 0): CpuTimesSample => ({
      times: { user, nice, sys, idle, irq },
    });

    // All idle -> 0%
    expect(
      computePerCoreUtil([cpu(100, 50, 1000), cpu(200, 50, 2000)], [cpu(100, 50, 2000), cpu(200, 50, 3000)]),
    ).toEqual([0, 0]);

    // 100% busy -> 100%
    expect(
      computePerCoreUtil([cpu(100, 50, 1000), cpu(200, 50, 2000)], [cpu(900, 250, 1000), cpu(1200, 50, 2000)]),
    ).toEqual([100, 100]);

    // Mixed per-core load: 0%, 25%, 50%, 100%
    const prev = [cpu(0, 0, 100), cpu(0, 0, 100), cpu(0, 0, 100), cpu(0, 0, 100)];
    const next = [cpu(0, 0, 200), cpu(20, 5, 175), cpu(40, 10, 150), cpu(80, 20, 100)];
    expect(computePerCoreUtil(prev, next)).toEqual([0, 25, 50, 100]);

    // Zero delta (identical snapshots) -> 0%, never NaN
    expect(computePerCoreUtil(prev, prev)).toEqual([0, 0, 0, 0]);

    // Counter reset / negative delta -> safe 0%, never negative or > 100
    expect(computePerCoreUtil([cpu(500, 100, 1000)], [cpu(100, 20, 200)])).toEqual([0]);

    // Empty / mismatched lengths
    expect(computePerCoreUtil([], [])).toEqual([]);
    expect(computePerCoreUtil([cpu(0, 0, 100)], [cpu(50, 0, 150), cpu(50, 0, 150)])).toEqual([50]);
  });

  it("normalizes and diffs per-core utilization arrays within bounds", () => {
    expect(normalizeCoreUtilPct(null)).toBeUndefined();
    expect(normalizeCoreUtilPct([])).toBeUndefined();
    expect(normalizeCoreUtilPct([-5, 12.4, 99.6, 150, Number.NaN])).toEqual([0, 12, 100, 100, 0]);
    expect(normalizeCoreUtilPct(Array.from({ length: 300 }, () => 42))).toHaveLength(256);

    expect(coreUtilChanged(null, [10, 20])).toBe(true);
    expect(coreUtilChanged([10, 20], [12, 18], 3)).toBe(false);
    expect(coreUtilChanged([10, 20], [13, 20], 3)).toBe(true);
    expect(coreUtilChanged([10, 20], [10, 20, 0], 3)).toBe(true);
    expect(coreUtilChanged([10, 20], [], 3)).toBe(false);
  });
});
