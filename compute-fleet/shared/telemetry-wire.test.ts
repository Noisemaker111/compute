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
      repo: "compute",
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
      repo: "compute",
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
      repo: "compute",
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
      { nodeSlot: 2, nodeId: "worker-west", label: "game-host" },
    ]);
    const dec = decodeWireFrame(buf);
    expect(dec?.tag).toBe(FRAME_NODE_INDEX);
    expect(decodeNodeIndex(buf)).toEqual({
      tag: FRAME_NODE_INDEX,
      baseEpochSec: 1765238400,
      entries: [
        { nodeSlot: 1, nodeId: "owner-pc-a1b2c3", label: "Owner's PC" },
        { nodeSlot: 2, nodeId: "worker-west", label: "game-host" },
      ],
    });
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

});
