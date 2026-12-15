import { describe, expect, it } from "vitest";
import {
  applyCoreUtilFrame,
  applyTelemetryDelta,
  BIT_ACTIVE_GAME,
  BIT_CPU_PCT,
  BIT_CPU_TEMP_C,
  BIT_DISK_FREE_GB,
  BIT_FRAME_DROPS,
  BIT_GPU_TEMP_C,
  BIT_GPU_UTIL_PCT,
  BIT_RAM_FREE_MB,
  BIT_VRAM_USED_MB,
  BIT_WAKE_P99_TENTHS_MS,
  CoreUtilDeltaEncoder,
  decodeCoreUtil,
  decodeNodeIndex,
  decodeProcessEvent,
  decodeTelemetryDelta,
  decodeWireFrame,
  DEFAULT_TELEMETRY_THRESHOLDS,
  encodeCoreUtilDelta,
  encodeCoreUtilFull,
  encodeNodeIndex,
  encodeProcessEvent,
  encodeTelemetryDelta,
  FRAME_CORE_UTIL,
  FRAME_NODE_INDEX,
  FRAME_PROCESS_EVENT,
  FRAME_TELEMETRY_DELTA,
  TelemetryDeltaEncoder,
  type TelemetrySample,
} from "./telemetry-wire";

const UTF8 = new TextEncoder();

function legacyJsonTelemetryBytes(s: TelemetrySample, activeJobs: Array<{ jobId: string; name: string; kind: string; cmd: string; startedAt: string }> = []): number {
  const payload = JSON.stringify({
    type: "telemetry",
    telemetry: {
      cpuPct: s.cpuPct,
      cpuTempC: s.cpuTempC,
      ramFreeGb: Number((s.ramFreeMb / 1024).toFixed(1)),
      diskFreeGb: s.diskFreeGb,
      workspaceUsedGb: Number(((s.workspaceUsedMb ?? 0) / 1024).toFixed(1)),
      gpuUtilPct: s.gpuUtilPct,
      vramUsedGb: Number((s.vramUsedMb / 1024).toFixed(2)),
      gpuTempC: s.gpuTempC,
      frameDrops: s.frameDrops,
      wakeP99Ms: Number((s.wakeP99TenthsMs / 10).toFixed(1)),
      activeGame: s.activeGame,
      activeJobs,
      updatedAt: "2026-12-08T23:15:00.000Z",
    },
  });
  return UTF8.encode(payload).length;
}

describe("ultra-compact binary telemetry wire codec", () => {
  it("round-trips full and partial telemetry deltas with exact integer fidelity", () => {
    const sample: TelemetrySample = {
      cpuPct: 47,
      cpuTempC: 64,
      gpuUtilPct: 82,
      gpuTempC: 71,
      vramUsedMb: 5120,
      ramFreeMb: 38912,
      diskFreeGb: 45,
      frameDrops: 3,
      wakeP99TenthsMs: 142,
      activeGame: "Marathon",
    };

    const fullMask =
      BIT_CPU_PCT |
      BIT_CPU_TEMP_C |
      BIT_GPU_UTIL_PCT |
      BIT_GPU_TEMP_C |
      BIT_VRAM_USED_MB |
      BIT_RAM_FREE_MB |
      BIT_DISK_FREE_GB |
      BIT_FRAME_DROPS |
      BIT_WAKE_P99_TENTHS_MS |
      BIT_ACTIVE_GAME;

    const buf = encodeTelemetryDelta(1, fullMask, sample);
    expect(buf.length).toBeLessThanOrEqual(24);
    const decoded = decodeWireFrame(buf);
    expect(decoded?.tag).toBe(FRAME_TELEMETRY_DELTA);
    if (!decoded || decoded.tag !== FRAME_TELEMETRY_DELTA) throw new Error("expected delta");

    expect(decoded.nodeSlot).toBe(1);
    expect(decoded.mask).toBe(fullMask);
    const merged = applyTelemetryDelta(null, decoded);
    expect(merged).toMatchObject(sample);

    // Custom unknown game name round-trips via custom sentinel
    const customBuf = encodeTelemetryDelta(2, BIT_ACTIVE_GAME, { activeGame: "Cyberpunk2077" });
    const customDec = decodeTelemetryDelta(customBuf);
    expect(customDec?.fields.activeGame).toBe("Cyberpunk2077");

    // Null temperature round-trips cleanly
    const nullTempBuf = encodeTelemetryDelta(2, BIT_CPU_TEMP_C | BIT_GPU_TEMP_C, { cpuTempC: null, gpuTempC: null });
    const nullTempDec = decodeTelemetryDelta(nullTempBuf);
    expect(nullTempDec?.fields.cpuTempC).toBeNull();
    expect(nullTempDec?.fields.gpuTempC).toBeNull();
  });

  it("suppresses unchanged ticks (0 bytes) and only encodes changed fields beyond deadband", () => {
    const enc = new TelemetryDeltaEncoder();
    const base: TelemetrySample = {
      cpuPct: 12,
      cpuTempC: 48,
      gpuUtilPct: 4,
      gpuTempC: 41,
      vramUsedMb: 640,
      ramFreeMb: 42000,
      diskFreeGb: 45,
      frameDrops: 0,
      wakeP99TenthsMs: 8,
      activeGame: null,
    };

    const first = enc.encode(1, base);
    expect(first).not.toBeNull();
    expect(first!.length).toBeLessThanOrEqual(22);

    // Minor jitter inside tighter deadband => 0 bytes!
    expect(DEFAULT_TELEMETRY_THRESHOLDS).toEqual({
      cpuPct: 1,
      cpuTempC: 1,
      gpuUtilPct: 1,
      gpuTempC: 1,
      vramUsedMb: 16,
      ramFreeMb: 32,
      diskFreeGb: 1,
      frameDrops: 1,
      wakeP99TenthsMs: 5,
      workspaceUsedMb: 32,
    });
    const noisy = enc.encode(1, {
      ...base,
      ramFreeMb: 41980, // -20 MB (< 32 MB threshold)
      vramUsedMb: 648, // +8 MB (< 16 MB threshold)
      wakeP99TenthsMs: 10, // +0.2 ms (< 0.5 ms threshold)
    });
    expect(noisy).toBeNull();

    // 1% CPU change now transmits immediately with tighter threshold (1%)
    const onePct = enc.encode(1, { ...base, cpuPct: 13 });
    expect(onePct).not.toBeNull();
    expect(onePct!.length).toBe(5);
    expect(decodeTelemetryDelta(onePct!)?.fields).toEqual({ cpuPct: 13 });

    // Real change on CPU + temp => tiny delta frame (~6-8 bytes)
    const changed = enc.encode(1, {
      ...base,
      cpuPct: 38,
      cpuTempC: 57,
    });
    expect(changed).not.toBeNull();
    expect(changed!.length).toBeLessThanOrEqual(10);
    const dec = decodeTelemetryDelta(changed!);
    expect(dec?.fields).toEqual({ cpuPct: 38, cpuTempC: 57 });
  });

  it("round-trips binary START, STOP, and EXIT process events within strict byte budgets", () => {
    const startBuf = encodeProcessEvent({
      nodeSlot: 1,
      phase: "start",
      kind: "cpu",
      jobNum: 17,
      tsDeltaMs: 12_450,
      cores: 4,
      repo: "4thwall",
      cmd: "bun run check",
    });
    expect(startBuf.length).toBeGreaterThanOrEqual(20);
    expect(startBuf.length).toBeLessThanOrEqual(50);

    const startDec = decodeWireFrame(startBuf);
    expect(startDec?.tag).toBe(FRAME_PROCESS_EVENT);
    if (!startDec || startDec.tag !== FRAME_PROCESS_EVENT) throw new Error("expected process event");
    expect(startDec).toMatchObject({
      nodeSlot: 1,
      phase: "start",
      kind: "cpu",
      jobNum: 17,
      tsDeltaMs: 12_450,
      cores: 4,
      repo: "4thwall",
      cmd: "bun run check",
      exitCode: null,
      durationMs: null,
    });

    const exitBuf = encodeProcessEvent({
      nodeSlot: 1,
      phase: "exit",
      kind: "cpu",
      jobNum: 17,
      tsDeltaMs: 24_800,
      exitCode: 0,
      durationMs: 12_350,
      // Labels deliberately omitted on EXIT even if passed
      repo: "4thwall",
      cmd: "bun run check",
    });
    expect(exitBuf.length).toBeLessThanOrEqual(20);
    const exitDec = decodeProcessEvent(exitBuf);
    expect(exitDec).toMatchObject({
      nodeSlot: 1,
      phase: "exit",
      kind: "cpu",
      jobNum: 17,
      tsDeltaMs: 24_800,
      exitCode: 0,
      durationMs: 12_350,
      repo: null,
      cmd: null,
    });

    const stopBuf = encodeProcessEvent({
      nodeSlot: 2,
      phase: "stop",
      kind: "gpu",
      jobNum: 18,
      tsDeltaMs: 31_000,
      exitCode: 75,
      durationMs: 6_200,
    });
    expect(stopBuf.length).toBeLessThanOrEqual(20);
    expect(decodeProcessEvent(stopBuf)?.exitCode).toBe(75);
  });

  it("round-trips NODE_INDEX frames cleanly", () => {
    const buf = encodeNodeIndex(1765238400, [
      { nodeSlot: 1, nodeId: "owner-pc-a1b2c3", label: "Owner's PC" },
      { nodeSlot: 2, nodeId: "worker-box", label: "build-box" },
    ]);
    const dec = decodeWireFrame(buf);
    expect(dec?.tag).toBe(FRAME_NODE_INDEX);
    expect(decodeNodeIndex(buf)).toEqual({
      tag: FRAME_NODE_INDEX,
      baseEpochSec: 1765238400,
      entries: [
        { nodeSlot: 1, nodeId: "owner-pc-a1b2c3", label: "Owner's PC" },
        { nodeSlot: 2, nodeId: "worker-box", label: "build-box" },
      ],
    });
  });

  it("benchmark: beats legacy JSON wire bytes across 60s idle and 60s busy traces within strict frame budgets", () => {
    // 1. 60-second idle trace (20 ticks @ 3 s) with realistic sub-threshold noise
    const idleEnc = new TelemetryDeltaEncoder();
    let idleJsonBytes = 0;
    let idleBinBytes = 0;
    let idleEmittedFrames = 0;
    let idleZeroByteTicks = 0;
    let idleMaxFrameBytes = 0;

    for (let tick = 0; tick < 20; tick++) {
      const sample: TelemetrySample = {
        cpuPct: 7, // steady idle
        cpuTempC: 44,
        gpuUtilPct: 2, // steady idle
        gpuTempC: 39,
        vramUsedMb: 710 + (tick % 3) * 5, // +-10 MB (within 16 MB deadband)
        ramFreeMb: 41_200 + (tick % 3) * 10, // +-20 MB (within 32 MB deadband)
        diskFreeGb: 45,
        frameDrops: 0,
        wakeP99TenthsMs: 7 + (tick % 3), // 0.7..0.9 ms (within 0.5 ms deadband)
        activeGame: null,
      };
      idleJsonBytes += legacyJsonTelemetryBytes(sample);
      const frame = idleEnc.encode(1, sample);
      if (frame) {
        idleBinBytes += frame.length;
        idleEmittedFrames++;
        idleMaxFrameBytes = Math.max(idleMaxFrameBytes, frame.length);
      } else {
        idleZeroByteTicks++;
      }
    }

    // Include one 30 s keepalive (4 bytes) so the idle benchmark matches real worker liveness behavior
    const keepaliveBytes = encodeTelemetryDelta(1, 0, {}).length;
    expect(keepaliveBytes).toBe(4);
    idleBinBytes += keepaliveBytes;

    expect(idleEmittedFrames).toBe(1);
    expect(idleZeroByteTicks).toBe(19);
    expect(idleMaxFrameBytes).toBeLessThanOrEqual(36);
    expect(idleBinBytes).toBeLessThan(idleJsonBytes * 0.02); // >98% wire reduction on idle

    // 2. 60-second busy trace (20 ticks @ 3 s) with 3 job starts + 2 exits + 1 stop
    const busyEnc = new TelemetryDeltaEncoder();
    let busyJsonBytes = 0;
    let busyBinBytes = 0;
    let busyDeltaFrames = 0;
    let busyMaxDeltaBytes = 0;
    let busyStartMaxBytes = 0;
    let busyStopExitMaxBytes = 0;

    const busyTrace: Array<{ sample: TelemetrySample; start?: { jobNum: number; kind: "cpu" | "gpu"; cores: number; repo: string; cmd: string }; finish?: { jobNum: number; kind: "cpu" | "gpu"; phase: "exit" | "stop"; exitCode: number; durationMs: number } }> = [
      { sample: { cpuPct: 12, cpuTempC: 46, gpuUtilPct: 4, gpuTempC: 40, vramUsedMb: 720, ramFreeMb: 41200, diskFreeGb: 45, frameDrops: 0, wakeP99TenthsMs: 8, activeGame: null }, start: { jobNum: 1, kind: "cpu", cores: 8, repo: "4thwall", cmd: "bun run check" } },
      { sample: { cpuPct: 58, cpuTempC: 61, gpuUtilPct: 4, gpuTempC: 40, vramUsedMb: 720, ramFreeMb: 39400, diskFreeGb: 45, frameDrops: 0, wakeP99TenthsMs: 16, activeGame: null } },
      { sample: { cpuPct: 74, cpuTempC: 68, gpuUtilPct: 5, gpuTempC: 41, vramUsedMb: 720, ramFreeMb: 38200, diskFreeGb: 45, frameDrops: 0, wakeP99TenthsMs: 24, activeGame: null } },
      { sample: { cpuPct: 76, cpuTempC: 70, gpuUtilPct: 5, gpuTempC: 41, vramUsedMb: 720, ramFreeMb: 38150, diskFreeGb: 45, frameDrops: 1, wakeP99TenthsMs: 42, activeGame: null } },
      { sample: { cpuPct: 42, cpuTempC: 63, gpuUtilPct: 4, gpuTempC: 40, vramUsedMb: 720, ramFreeMb: 40600, diskFreeGb: 45, frameDrops: 0, wakeP99TenthsMs: 14, activeGame: null }, finish: { jobNum: 1, kind: "cpu", phase: "exit", exitCode: 0, durationMs: 12_100 } },
      { sample: { cpuPct: 14, cpuTempC: 50, gpuUtilPct: 3, gpuTempC: 40, vramUsedMb: 720, ramFreeMb: 41100, diskFreeGb: 45, frameDrops: 0, wakeP99TenthsMs: 9, activeGame: null }, start: { jobNum: 2, kind: "gpu", cores: 4, repo: "ark-render", cmd: "cargo test --release" } },
      { sample: { cpuPct: 36, cpuTempC: 58, gpuUtilPct: 68, gpuTempC: 62, vramUsedMb: 4320, ramFreeMb: 37800, diskFreeGb: 45, frameDrops: 0, wakeP99TenthsMs: 18, activeGame: null } },
      { sample: { cpuPct: 41, cpuTempC: 62, gpuUtilPct: 89, gpuTempC: 71, vramUsedMb: 5840, ramFreeMb: 36900, diskFreeGb: 44, frameDrops: 2, wakeP99TenthsMs: 56, activeGame: null } },
      { sample: { cpuPct: 43, cpuTempC: 64, gpuUtilPct: 92, gpuTempC: 76, vramUsedMb: 6120, ramFreeMb: 36800, diskFreeGb: 44, frameDrops: 1, wakeP99TenthsMs: 48, activeGame: null }, finish: { jobNum: 2, kind: "gpu", phase: "stop", exitCode: 75, durationMs: 9_400 } },
      { sample: { cpuPct: 18, cpuTempC: 55, gpuUtilPct: 12, gpuTempC: 66, vramUsedMb: 1120, ramFreeMb: 40400, diskFreeGb: 44, frameDrops: 0, wakeP99TenthsMs: 12, activeGame: null } },
      { sample: { cpuPct: 15, cpuTempC: 51, gpuUtilPct: 4, gpuTempC: 56, vramUsedMb: 740, ramFreeMb: 41000, diskFreeGb: 44, frameDrops: 0, wakeP99TenthsMs: 9, activeGame: null }, start: { jobNum: 3, kind: "cpu", cores: 6, repo: "appforgutters", cmd: "bun run test" } },
      { sample: { cpuPct: 64, cpuTempC: 65, gpuUtilPct: 4, gpuTempC: 51, vramUsedMb: 740, ramFreeMb: 39100, diskFreeGb: 44, frameDrops: 0, wakeP99TenthsMs: 22, activeGame: null } },
      { sample: { cpuPct: 78, cpuTempC: 71, gpuUtilPct: 4, gpuTempC: 48, vramUsedMb: 740, ramFreeMb: 38400, diskFreeGb: 44, frameDrops: 0, wakeP99TenthsMs: 26, activeGame: null } },
      { sample: { cpuPct: 79, cpuTempC: 72, gpuUtilPct: 4, gpuTempC: 46, vramUsedMb: 740, ramFreeMb: 38360, diskFreeGb: 44, frameDrops: 0, wakeP99TenthsMs: 25, activeGame: null } },
      { sample: { cpuPct: 72, cpuTempC: 69, gpuUtilPct: 4, gpuTempC: 45, vramUsedMb: 740, ramFreeMb: 38900, diskFreeGb: 44, frameDrops: 0, wakeP99TenthsMs: 19, activeGame: null } },
      { sample: { cpuPct: 24, cpuTempC: 57, gpuUtilPct: 4, gpuTempC: 44, vramUsedMb: 740, ramFreeMb: 40900, diskFreeGb: 44, frameDrops: 0, wakeP99TenthsMs: 11, activeGame: null }, finish: { jobNum: 3, kind: "cpu", phase: "exit", exitCode: 0, durationMs: 15_200 } },
      { sample: { cpuPct: 11, cpuTempC: 49, gpuUtilPct: 3, gpuTempC: 42, vramUsedMb: 740, ramFreeMb: 41250, diskFreeGb: 45, frameDrops: 0, wakeP99TenthsMs: 8, activeGame: null } },
      { sample: { cpuPct: 10, cpuTempC: 47, gpuUtilPct: 3, gpuTempC: 41, vramUsedMb: 740, ramFreeMb: 41280, diskFreeGb: 45, frameDrops: 0, wakeP99TenthsMs: 8, activeGame: null } },
      { sample: { cpuPct: 10, cpuTempC: 46, gpuUtilPct: 3, gpuTempC: 41, vramUsedMb: 740, ramFreeMb: 41290, diskFreeGb: 45, frameDrops: 0, wakeP99TenthsMs: 8, activeGame: null } },
      { sample: { cpuPct: 10, cpuTempC: 46, gpuUtilPct: 3, gpuTempC: 41, vramUsedMb: 740, ramFreeMb: 41290, diskFreeGb: 45, frameDrops: 0, wakeP99TenthsMs: 8, activeGame: null } },
    ];

    const activeJobs = new Map<number, { jobId: string; name: string; kind: string; cmd: string; startedAt: string }>();

    for (let tick = 0; tick < busyTrace.length; tick++) {
      const step = busyTrace[tick];
      const tsDeltaMs = tick * 3000;

      if (step.start) {
        activeJobs.set(step.start.jobNum, {
          jobId: `job-${step.start.jobNum}`,
          name: step.start.repo,
          kind: step.start.kind,
          cmd: step.start.cmd,
          startedAt: "2026-12-08T23:15:00.000Z",
        });
        const startFrame = encodeProcessEvent({
          nodeSlot: 1,
          phase: "start",
          kind: step.start.kind,
          jobNum: step.start.jobNum,
          tsDeltaMs,
          cores: step.start.cores,
          repo: step.start.repo,
          cmd: step.start.cmd,
        });
        busyBinBytes += startFrame.length;
        busyStartMaxBytes = Math.max(busyStartMaxBytes, startFrame.length);
        // Legacy JSON also had to send job lifecycle message
        busyJsonBytes += UTF8.encode(
          JSON.stringify({
            type: "process_event",
            nodeId: "owner-pc-a1b2c3",
            phase: "start",
            jobId: `job-${step.start.jobNum}`,
            kind: step.start.kind,
            cores: step.start.cores,
            repo: step.start.repo,
            cmd: step.start.cmd,
            ts: "2026-12-08T23:15:00.000Z",
          }),
        ).length;
      }

      if (step.finish) {
        activeJobs.delete(step.finish.jobNum);
        const endFrame = encodeProcessEvent({
          nodeSlot: 1,
          phase: step.finish.phase,
          kind: step.finish.kind,
          jobNum: step.finish.jobNum,
          tsDeltaMs,
          exitCode: step.finish.exitCode,
          durationMs: step.finish.durationMs,
        });
        busyBinBytes += endFrame.length;
        busyStopExitMaxBytes = Math.max(busyStopExitMaxBytes, endFrame.length);
        busyJsonBytes += UTF8.encode(
          JSON.stringify({
            type: "process_event",
            nodeId: "owner-pc-a1b2c3",
            phase: step.finish.phase,
            jobId: `job-${step.finish.jobNum}`,
            kind: step.finish.kind,
            exitCode: step.finish.exitCode,
            durationMs: step.finish.durationMs,
            ts: "2026-12-08T23:15:30.000Z",
          }),
        ).length;
      }

      busyJsonBytes += legacyJsonTelemetryBytes(step.sample, Array.from(activeJobs.values()));
      const delta = busyEnc.encode(1, step.sample);
      if (delta) {
        busyBinBytes += delta.length;
        busyDeltaFrames++;
        busyMaxDeltaBytes = Math.max(busyMaxDeltaBytes, delta.length);
      }
    }

    const idleReductionPct = ((1 - idleBinBytes / idleJsonBytes) * 100).toFixed(1);
    const busyReductionPct = ((1 - busyBinBytes / busyJsonBytes) * 100).toFixed(1);
    const avgBusyDeltaBytes = (busyBinBytes / Math.max(1, busyDeltaFrames + 6)).toFixed(1);

    console.log(
      `[telemetry-wire benchmark] 60s idle: JSON ${idleJsonBytes} B vs binary ${idleBinBytes} B (${idleReductionPct}% saved; 1 initial ${idleMaxFrameBytes} B + 1 keepalive 4 B, ${idleZeroByteTicks} zero-byte ticks)`,
    );
    console.log(
      `[telemetry-wire benchmark] 60s busy: JSON ${busyJsonBytes} B vs binary ${busyBinBytes} B (${busyReductionPct}% saved; max delta ${busyMaxDeltaBytes} B, max START ${busyStartMaxBytes} B, max STOP/EXIT ${busyStopExitMaxBytes} B, avg frame ${avgBusyDeltaBytes} B)`,
    );

    // Budget assertions: fail if frames exceed target budgets
    expect(busyMaxDeltaBytes).toBeLessThanOrEqual(36);
    expect(busyStartMaxBytes).toBeLessThanOrEqual(50);
    expect(busyStopExitMaxBytes).toBeLessThanOrEqual(20);
    expect(busyBinBytes).toBeLessThan(busyJsonBytes * 0.12); // >88% reduction on busy trace
  });
});

describe("binary sparse-delta FRAME_CORE_UTIL (0x04)", () => {
  it("encodes 24-core full snapshots in exactly 28 bytes and sparse deltas in 9-15 bytes", () => {
    const base = Array.from({ length: 24 }, (_, i) => (i * 3) % 40);
    const fullBuf = encodeCoreUtilFull(1, base);
    expect(fullBuf.length).toBe(28); // 4-byte header + 24 u8 values
    const fullDec = decodeWireFrame(fullBuf);
    expect(fullDec?.tag).toBe(FRAME_CORE_UTIL);
    if (!fullDec || fullDec.tag !== FRAME_CORE_UTIL) throw new Error("expected core util frame");
    expect(fullDec).toEqual({
      tag: FRAME_CORE_UTIL,
      nodeSlot: 1,
      full: true,
      totalCores: 24,
      pcts: base,
    });
    expect(applyCoreUtilFrame(null, fullDec)).toEqual(base);

    // 2 changed cores -> 9 bytes (4 header + 1 count + 4 pair bytes), >10x smaller than ~130 B JSON
    const twoChanged = base.slice();
    twoChanged[3] = 88;
    twoChanged[19] = 42;
    const sparse2 = encodeCoreUtilDelta(1, base, twoChanged);
    expect(sparse2).not.toBeNull();
    expect(sparse2!.length).toBe(9);
    const dec2 = decodeCoreUtil(sparse2!);
    expect(dec2).toEqual({
      tag: FRAME_CORE_UTIL,
      nodeSlot: 1,
      full: false,
      totalCores: 24,
      changes: [[3, 88], [19, 42]],
    });
    expect(applyCoreUtilFrame(base, dec2!)).toEqual(twoChanged);

    // 5 changed cores -> 15 bytes (strictly <= 15 B)
    const fiveChanged = base.slice();
    fiveChanged[0] = 50;
    fiveChanged[2] = 61;
    fiveChanged[7] = 72;
    fiveChanged[12] = 83;
    fiveChanged[23] = 94;
    const sparse5 = encodeCoreUtilDelta(1, base, fiveChanged);
    expect(sparse5).not.toBeNull();
    expect(sparse5!.length).toBe(15);
    expect(applyCoreUtilFrame(base, decodeCoreUtil(sparse5!)!)).toEqual(fiveChanged);

    // 12+ changed cores on 24-core CPU -> automatically picks full snapshot (28 B < 29 B sparse)
    const manyChanged = base.map((v, i) => (i < 13 ? (v + 30) % 100 : v));
    const autoFull = encodeCoreUtilDelta(1, base, manyChanged);
    expect(autoFull).not.toBeNull();
    expect(autoFull!.length).toBe(28);
    expect(decodeCoreUtil(autoFull!)?.full).toBe(true);
    expect(applyCoreUtilFrame(base, decodeCoreUtil(autoFull!)!)).toEqual(manyChanged);
  });

  it("returns null (0 bytes) when idle and accumulates slow drift cleanly via CoreUtilDeltaEncoder", () => {
    const enc = new CoreUtilDeltaEncoder(2);
    const init = [10, 10, 10, 10, 10, 10, 10, 10];
    enc.seed(init);

    // Sub-threshold 1% jitter -> 0 bytes!
    expect(enc.encode(2, [11, 9, 10, 11, 10, 10, 9, 10])).toBeNull();

    // Core 0 drifts one more point to 12 (2% from lastSent=10) while core 1 stays at 11 (+1 from 10)
    const f1 = enc.encode(2, [12, 11, 10, 10, 10, 10, 10, 10]);
    expect(f1).not.toBeNull();
    expect(f1!.length).toBe(7); // 4 header + 1 count + 1 pair
    const d1 = decodeCoreUtil(f1!)!;
    expect(d1.changes).toEqual([[0, 12]]);

    // Receiver reconstructs [12, 10, 10, ...]; next tick core 1 reaches 12 (+2 from lastSent=10) -> transmits!
    let receiver = applyCoreUtilFrame(init, d1);
    expect(receiver).toEqual([12, 10, 10, 10, 10, 10, 10, 10]);

    const f2 = enc.encode(2, [12, 12, 10, 10, 10, 10, 10, 10]);
    expect(f2).not.toBeNull();
    receiver = applyCoreUtilFrame(receiver, decodeCoreUtil(f2!)!);
    expect(receiver).toEqual([12, 12, 10, 10, 10, 10, 10, 10]);

    // Rejects corrupted/truncated frames safely
    expect(decodeCoreUtil(new Uint8Array([FRAME_CORE_UTIL, 1, 1, 0]))).toBeNull();
    expect(decodeCoreUtil(new Uint8Array([FRAME_CORE_UTIL, 1, 1, 8, 10, 20]))).toBeNull();
    expect(decodeCoreUtil(new Uint8Array([FRAME_CORE_UTIL, 1, 0, 4, 1, 9, 50]))).toBeNull(); // idx >= totalCores
  });

  it("benchmark: beats legacy JSON core_util by >10x across 60s 1 Hz active trace", () => {
    const enc = new CoreUtilDeltaEncoder(2);
    const cores = new Array(24).fill(4);
    let jsonBytes = 0;
    let binBytes = 0;
    let emitted = 0;
    let receiver: number[] = [];

    for (let sec = 0; sec < 60; sec++) {
      const next = cores.slice();
      // Realistic mixed activity: 2-4 active cores move each second
      const activeCount = sec % 5 === 0 ? 0 : 2 + (sec % 3);
      for (let k = 0; k < activeCount; k++) {
        const idx = (sec * 3 + k) % 24;
        next[idx] = (next[idx] + 15 + k * 7) % 98;
      }
      cores.splice(0, 24, ...next);

      const jsonPayload = JSON.stringify({ type: "core_util", nodeId: "pc-sandbox", pcts: next });
      jsonBytes += UTF8.encode(jsonPayload).length;

      const frame = enc.encode(1, next);
      if (frame) {
        binBytes += frame.length;
        emitted++;
        receiver = applyCoreUtilFrame(receiver, decodeCoreUtil(frame)!);
      }
    }

    expect(receiver).toEqual(cores);
    const ratio = jsonBytes / Math.max(1, binBytes);
    console.log(
      `[core_util benchmark] 60s @ 1Hz (24c): JSON ${jsonBytes} B vs binary ${binBytes} B (${ratio.toFixed(1)}x smaller, ${emitted} frames, avg ${(binBytes / Math.max(1, emitted)).toFixed(1)} B/frame)`,
    );
    expect(ratio).toBeGreaterThan(10);
  });
});
