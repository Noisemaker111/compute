// The worker's local control API (what the Give app drives) and its limit rules, checked against shared/types.ts.
import { afterEach, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { CPU_PCT_RANGE, GPU_PCT_RANGE, GPU_TEMP_RANGE, PROFILE_PRESETS, RAM_PCT_RANGE, cleanCpuModel, computePerCoreUtil, coreUtilChanged, effectiveRamGb, effectiveVramGb } from "../shared/types";
// @ts-expect-error plain-JS worker module, no types
import * as W from "./compute-worker.mjs";

describe("startup capability detection", () => {
  const vulkanCpu = "GPU0:\n\tdeviceType = PHYSICAL_DEVICE_TYPE_CPU\n\tdeviceName = llvmpipe";
  const rustHost = "release: 1.93.0\nhost: x86_64-unknown-linux-gnu";

  it("reports software Vulkan and installed cross toolchains in hello", async () => {
    const tools: Record<string, string> = {
      rustup: "x86_64-pc-windows-msvc\nx86_64-unknown-linux-gnu", rustc: rustHost,
      "x86_64-w64-mingw32-gcc": "x86_64-w64-mingw32", vulkaninfo: vulkanCpu,
    };
    const capabilities = await W.detectWorkerCapabilities({
      platform: "linux", skipGpu: false, hasRenderGpu: () => false,
      run: async (cmd: string) => ({ ok: Object.hasOwn(tools, cmd), stdout: tools[cmd] ?? "" }),
    });
    const hello = W.buildHelloMessage({ nodeId: "render", capabilities });
    expect(hello.capabilities).toEqual({
      os: "linux", gpuApis: ["vulkan"], gpuSoftware: true,
      crossTargets: ["x86_64-pc-windows-gnu", "x86_64-pc-windows-msvc"],
    });
  });

  it("distinguishes hardware Vulkan, CUDA, ROCm, D3D12 and Metal by probe results", async () => {
    const tools: Record<string, string> = {
      vulkaninfo: `${vulkanCpu}\nGPU1:\n\tdeviceType = PHYSICAL_DEVICE_TYPE_DISCRETE_GPU`,
      rocminfo: "  Name: gfx1100\n  Device Type: GPU", "powershell.exe": "",
      system_profiler: '{"SPDisplaysDataType":[{"spdisplays_metal":"spdisplays_metal3"}]}',
    };
    const run = async (cmd: string) => ({ ok: Object.hasOwn(tools, cmd), stdout: tools[cmd] ?? "" });
    expect(await W.detectWorkerCapabilities({ platform: "linux", nvidiaGpu: Promise.resolve(true), skipGpu: false, run }))
      .toEqual({ os: "linux", gpuApis: ["cuda", "vulkan", "rocm"], gpuSoftware: false, crossTargets: [] });
    expect(await W.detectWorkerCapabilities({ platform: "win32", skipGpu: false, run }))
      .toEqual({ os: "windows", gpuApis: ["vulkan", "d3d12"], gpuSoftware: false, crossTargets: [] });
    expect(await W.detectWorkerCapabilities({ platform: "darwin", skipGpu: false, run }))
      .toEqual({ os: "darwin", gpuApis: ["vulkan", "metal"], gpuSoftware: false, crossTargets: [] });
  });

  it("skips every GPU probe under the opt-out while keeping cross targets", async () => {
    const prev = process.env.PC_SANDBOX_NO_GPU_PROBE;
    process.env.PC_SANDBOX_NO_GPU_PROBE = "1";
    try {
      const invoked: string[] = [];
      const capabilities = await W.detectWorkerCapabilities({
        platform: "win32", nvidiaGpu: true,
        run: async (cmd: string) => {
          invoked.push(cmd);
          return { ok: true, stdout: cmd === "rustc" ? rustHost : "x86_64-pc-windows-gnu" };
        },
      });
      expect(invoked).toEqual(["rustup", "rustc"]);
      expect(capabilities).toEqual({ os: "windows", gpuApis: [], gpuSoftware: false, crossTargets: ["x86_64-pc-windows-gnu"] });
    } finally {
      if (prev === undefined) delete process.env.PC_SANDBOX_NO_GPU_PROBE;
      else process.env.PC_SANDBOX_NO_GPU_PROBE = prev;
    }
  });
});

describe("the worker's copies of the shared limit rules", () => {
  it("match shared/types.ts (the worker ships alone, so it keeps its own copy)", () => {
    expect(W.PROFILE_PRESETS).toEqual(PROFILE_PRESETS);
    expect(W.LIMIT_RANGES).toEqual({
      maxCpuPct: [CPU_PCT_RANGE.min, CPU_PCT_RANGE.max],
      maxRamPct: [RAM_PCT_RANGE.min, RAM_PCT_RANGE.max],
      maxGpuPct: [GPU_PCT_RANGE.min, GPU_PCT_RANGE.max],
      maxGpuTempC: [GPU_TEMP_RANGE.min, GPU_TEMP_RANGE.max],
    });
    for (const lim of [{ maxRamGb: 12, maxVramGb: 8 }, { maxRamGb: 12, maxRamPct: 25, maxVramGb: 8, maxGpuPct: 0 }, { maxRamGb: 2, maxRamPct: 90, maxVramGb: 8, maxGpuPct: 50 }]) {
      expect(W.effectiveRamGb(lim, 32)).toBe(effectiveRamGb(lim, 32));
      expect(W.effectiveVramGb(lim, 16)).toBe(effectiveVramGb(lim, 16));
    }
    for (const raw of ["AMD Ryzen 9 5900X 12-Core Processor", "Intel(R) Core(TM) i9-13900K CPU @ 3.00GHz", "Apple M3 Max"]) {
      expect(W.cleanCpuModel(raw)).toBe(cleanCpuModel(raw));
    }
    const prev = [{ times: { user: 0, nice: 0, sys: 0, idle: 100, irq: 0 } }, { times: { user: 10, nice: 0, sys: 10, idle: 80, irq: 0 } }];
    const next = [{ times: { user: 25, nice: 0, sys: 25, idle: 150, irq: 0 } }, { times: { user: 10, nice: 0, sys: 10, idle: 180, irq: 0 } }];
    expect(W.computePerCoreUtil(prev, next)).toEqual(computePerCoreUtil(prev, next));
    expect(W.coreUtilChanged([10, 20], [12, 20], 3)).toBe(coreUtilChanged([10, 20], [12, 20], 3));
    expect(W.coreUtilChanged([10, 20], [13, 20], 3)).toBe(coreUtilChanged([10, 20], [13, 20], 3));
    expect(W.formatSmbiosRam(26, 3600)).toBe("DDR4-3600");
    expect(W.formatSmbiosRam(34, 6000)).toBe("DDR5-6000");
    expect(W.formatSmbiosRam(26, 3200, true)).toBe("DDR4-3200 ECC");
    expect(W.formatSmbiosRam(0, 3200)).toBeNull();
    expect(W.TELEMETRY_INTERVAL_MS).toBe(1000);
    expect(W.KEEPALIVE_INTERVAL_MS).toBe(15_000);
    expect(
      W.parseLinuxDmiMemory(
        [
          "Handle 0x0010, DMI type 16, 23 bytes",
          "Physical Memory Array",
          "\tError Correction Type: Single-bit ECC",
          "",
          "Handle 0x0011, DMI type 17, 84 bytes",
          "Memory Device",
          "\tTotal Width: 72 bits",
          "\tData Width: 64 bits",
          "\tSize: 32 GB",
          "\tType: DDR4",
          "\tSpeed: 3200 MT/s",
          "\tConfigured Memory Speed: 3200 MT/s",
        ].join("\n"),
      ),
    ).toBe("DDR4-3200 ECC");
    expect(
      W.parseLinuxDmiMemory(
        [
          "Memory Device",
          "\tSize: No Module Installed",
          "\tType: Unknown",
          "",
          "Memory Device",
          "\tTotal Width: 64 bits",
          "\tData Width: 64 bits",
          "\tSize: 32 GB",
          "\tType: DDR5",
          "\tConfigured Memory Speed: 5600 MT/s",
        ].join("\n"),
      ),
    ).toBe("DDR5-5600");
    expect(
      W.parseLinuxPhysicalCores(
        "processor\t: 0\nphysical id\t: 0\ncore id\t: 0\n\nprocessor\t: 1\nphysical id\t: 0\ncore id\t: 1\n\nprocessor\t: 2\nphysical id\t: 0\ncore id\t: 0\n",
      ),
    ).toBe(2);
  });

  it("a profile applies its preset, a moved slider makes it custom, values are clamped", () => {
    const base = { enabled: true, maxCores: 4, maxRamGb: 8, profile: "away", maxCpuPct: 90 };
    expect(W.applyLimitPatch(base, { profile: "gaming" })).toMatchObject({ profile: "gaming", maxCpuPct: 10, maxRamPct: 15, maxGpuPct: 0, autoPauseOnGame: true });
    expect(W.applyLimitPatch(base, { maxCpuPct: 300 })).toMatchObject({ profile: "custom", maxCpuPct: 100 });
    expect(W.applyLimitPatch(base, { enabled: false })).toMatchObject({ profile: "away", enabled: false });
  });

  it("refuses unknown fields and wrong types instead of dropping them", () => {
    expect(() => W.parseLimitPatch({ maxCores: 99 })).toThrow("Unknown field maxCores");
    expect(() => W.parseLimitPatch({ maxCpuPct: "50" })).toThrow("must be a number");
    expect(() => W.parseLimitPatch({ profile: "turbo" })).toThrow("profile must be");
    expect(() => W.parseLimitPatch({})).toThrow("Nothing to change");
    expect(W.parseLimitPatch({ profile: "work", autoPauseOnGame: false })).toEqual({ profile: "work", autoPauseOnGame: false });
  });

  it("refuses an RAM-capped or game-paused job before it starts", async () => {
    const sent: Array<{ type: string; message?: string; code?: number }> = [];
    const ws = { readyState: 1, send: (s: string) => sent.push(JSON.parse(s)) };
    (globalThis as Record<string, unknown>).WebSocket ??= { OPEN: 1 };
    W.setLimits({ enabled: true, maxCores: 2, maxRamGb: 8, maxRamPct: 0, gpuMode: "off", maxVramGb: 0, maxDiskGb: 10, minFreeDiskGb: 0 });
    await W.runWorkerJob({ jobId: "j1", cmd: "echo hi" }, ws, null);
    expect(sent[0]).toMatchObject({ type: "job_error", message: "Refused by node limits: RAM slider is 0 GB" });
    expect(sent[1]).toMatchObject({ type: "job_exit", code: 125 });
    W.setLimits(null);
  });
});

describe("the local control API", () => {
  let server: Server | null = null;
  afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

  async function start() {
    const calls: unknown[] = [];
    let left = false;
    server = W.createControlServer({
      controlToken: "c".repeat(48),
      getStatus: async () => ({ connected: true, paused: false, hubUrl: "https://hub.example", nodeId: "n1", label: "L", hardware: {}, telemetry: {}, limits: {}, activeJobs: [] }),
      setLimits: async (patch: unknown) => (calls.push(patch), { ok: true, pushed: false, limits: patch }),
      stopJob: async (jobId: string | null) => (calls.push({ stop: jobId }), { ok: true, stopped: 0 }),
      leave: () => {
        left = true;
      },
    }) as Server;
    const port: number = await W.listenLocal(server, 0);
    const call = (path: string, init: RequestInit = {}, token = "c".repeat(48)) =>
      fetch(`http://127.0.0.1:${port}${path}`, { ...init, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init.headers as Record<string, string>) } });
    return { call, calls, left: () => left, port };
  }

  it("answers only on loopback with the control token, and never to a web page", async () => {
    const { call, port } = await start();
    expect(server!.address()).toMatchObject({ address: "127.0.0.1", port });
    expect((await call("/status", {}, "wrong")).status).toBe(401);
    expect((await call("/status", { headers: { Origin: "https://evil.example" } })).status).toBe(403);
    const ok = await call("/status");
    expect(ok.status).toBe(200);
    expect(Object.keys(await ok.json())).toEqual(["connected", "paused", "hubUrl", "nodeId", "label", "hardware", "telemetry", "limits", "activeJobs"]);
  });

  it("routes limits, pause, resume, stop-job and disconnect", async () => {
    const { call, calls, left } = await start();
    expect((await call("/limits", { method: "POST", body: JSON.stringify({ profile: "work" }) })).status).toBe(200);
    expect((await call("/limits", { method: "POST", body: JSON.stringify({ maxCores: 1 }) })).status).toBe(400);
    await call("/pause", { method: "POST" });
    await call("/resume", { method: "POST" });
    await call("/stop-job", { method: "POST", body: JSON.stringify({ jobId: "j9" }) });
    await call("/stop-job", { method: "POST" });
    expect(calls).toEqual([{ profile: "work" }, { enabled: false }, { enabled: true }, { stop: "j9" }, { stop: null }]);
    expect((await call("/disconnect", { method: "POST" })).status).toBe(200);
    await new Promise((r) => setImmediate(r));
    expect(left()).toBe(true);
    expect((await call("/nope")).status).toBe(404);
  });

  it("falls back to a random port when the saved one is taken", async () => {
    const { port } = await start();
    const other = W.createControlServer({ controlToken: "x".repeat(48), getStatus: async () => ({}), setLimits: async () => ({}), stopJob: async () => ({}), leave: () => {} }) as Server;
    const got: number = await W.listenLocal(other, port);
    expect(got).not.toBe(port);
    await new Promise<void>((r) => other.close(() => r()));
  });
});

describe("Gaming / Off (CPU 0%)", () => {
  it("round-trips 0% instead of clamping it to 5%, and refuses a CPU job before it starts", async () => {
    expect(W.applyLimitPatch({ enabled: true, maxCores: 4, maxRamGb: 8, profile: "away", maxCpuPct: 90 }, { maxCpuPct: 0 })).toMatchObject({ maxCpuPct: 0, profile: "custom" });
    expect(W.applyLimitPatch({ enabled: true, maxCores: 4, maxRamGb: 8, maxCpuPct: 90 }, { maxCpuPct: -3 })).toMatchObject({ maxCpuPct: 0 });
    const sent: Array<{ type: string; message?: string; code?: number }> = [];
    const ws = { readyState: 1, send: (s: string) => sent.push(JSON.parse(s)) };
    (globalThis as Record<string, unknown>).WebSocket ??= { OPEN: 1 };
    W.setLimits({ enabled: true, maxCores: 2, maxRamGb: 8, maxCpuPct: 0, gpuMode: "off", maxVramGb: 0, maxDiskGb: 10, minFreeDiskGb: 0 });
    await W.runWorkerJob({ jobId: "j0", cmd: "echo hi" }, ws, null);
    expect(sent[0]).toMatchObject({ type: "job_error", message: "Refused by node limits: CPU slider is at 0%" });
    expect(sent[1]).toMatchObject({ type: "job_exit", code: 125 });
    W.setLimits(null);
  });
});

describe("connect-time machine facts probe", () => {
  it("probes Linux via PROBE_SH and Windows via PROBE_PS1 -EncodedCommand, and attaches facts to hello", async () => {
    const calls: Array<{ cmd: string; args: string[]; hasInput: boolean }> = [];
    const run = async (cmd: string, args: string[], opts: { input?: string } = {}) => {
      calls.push({ cmd, args, hasInput: Boolean(opts.input) });
      return {
        ok: true,
        stdout: [
          `os ${cmd === "powershell.exe" ? "windows" : "linux"}`,
          "host cloud-box",
          "threads 12",
          "ramGb 47.0",
          "diskFreeGb 180",
          "systemdUser 1",
          "jdk 17 /home/user/.cache/compute/jdk/17/bin/java",
          "rustToolchain 1.99.1-x86_64-unknown-linux-gnu",
          "tool bun 1.4.5",
          "tool gradle -",
        ].join("\n"),
        stderr: "",
      };
    };
    const linuxFacts = await W.probeWorkerFacts({ platform: "linux", run, env: {} });
    expect(calls[0]).toEqual({ cmd: "bash", args: ["-s"], hasInput: true });
    expect(linuxFacts).toMatchObject({
      os: "linux",
      host: "cloud-box",
      systemdUser: true,
      jdks: [{ major: 17, path: "/home/user/.cache/compute/jdk/17/bin/java" }],
      rustToolchains: ["1.99.1-x86_64-unknown-linux-gnu"],
      tools: { bun: "1.4.5", gradle: null },
    });

    const winFacts = await W.probeWorkerFacts({ platform: "win32", run, env: {} });
    expect(calls[1].cmd).toBe("powershell.exe");
    expect(calls[1].args).toContain("-EncodedCommand");
    expect(calls[1].hasInput).toBe(false);
    expect(winFacts?.os).toBe("windows");

    const hello = W.buildHelloMessage({ nodeId: "cloud-box", facts: linuxFacts });
    expect(hello.facts).toEqual(linuxFacts);
    const without = W.buildHelloMessage({ nodeId: "cloud-box" });
    expect("facts" in without).toBe(false);
  });
});
