import { describe, expect, it } from "vitest";
import {
  BIT_CPU_PCT,
  encodeCoreUtilDelta,
  encodeCoreUtilFull,
  encodeNodeIndex,
  encodeProcessEvent,
  encodeTelemetryDelta,
  type TelemetrySample,
} from "../shared/telemetry-wire";
import type { PoolSummaryResponse } from "../shared/types";
import { appendPoint, MAX_HISTORY_POINTS, telemetryHistoryOf } from "./liveTypes";
import { node, place } from "./testFixtures";
import {
  accumulatePolled,
  createStreamProcessor,
  INITIAL_STREAM_STATE,
  mergeStreamIntoPool,
  placeToPoint,
  sampleToStreamPoint,
  type QueueStateUpdate,
  type StreamPoint,
  streamPointToTelemetry,
  type TelemetryStreamState,
} from "./useTelemetryStream";

const sample = (cpuPct: number): TelemetrySample => ({
  cpuPct,
  cpuTempC: 55,
  gpuUtilPct: 9,
  gpuTempC: 47,
  vramUsedMb: 1536,
  ramFreeMb: 54 * 1024,
  diskFreeGb: 160,
  frameDrops: 0,
  wakeP99TenthsMs: 5,
  activeGame: null,
});

function pool(): PoolSummaryResponse {
  return {
    hubUrl: "",
    joinToken: "",
    generatedAt: "2026-12-10T06:00:00.000Z",
    snapshotUpdatedAt: null,
    hasLiveSnapshot: false,
    resources: { cpu: { total: 0, inUse: 0, free: 0, heldForOwner: 0, segments: [] }, ram: { total: 0, inUse: 0, free: 0, heldForOwner: 0, segments: [] }, vram: { total: 0, inUse: 0, free: 0, heldForOwner: 0, segments: [] } },
    expiring: [],
    runningJobs: [],
    recentJobs: [],
    places: [place()],
    fleetNodes: [node()],
    trends: { days: [], byProjectTotals: [], byPlaceTotals: [], topCommands: [], totalJobs30d: 0, totalHours30d: 0 },
  };
}

/** What the hook's frame handler does for each FRAME_TELEMETRY_DELTA: one point per frame, capped. */
function streamWith(frames: number): TelemetryStreamState {
  const t0 = Date.parse("2026-12-10T05:55:00Z");
  let hist: StreamPoint[] = [];
  for (let i = 0; i < frames; i++) hist = appendPoint(hist, sampleToStreamPoint(sample(10 + (i % 7)), t0 + i * 3000)) as StreamPoint[];
  return {
    status: "open",
    historyByNode: { "pc-sandbox": hist },
    telemetryByNode: { "pc-sandbox": { nodeId: "pc-sandbox", label: "Owner's PC (Sandbox)", sample: sample(12), updatedAt: "2026-12-10T06:00:00.000Z", loadHistory: [12] } },
    coreUtilByNode: {},
    events: [],
    activeWireJobs: {},
    lastFrameAt: "2026-12-10T06:00:00.000Z",
  };
}

describe("telemetry history from the stream", () => {
  it("converts frames to points with RAM used from the machine total", () => {
    const p = streamPointToTelemetry(sampleToStreamPoint(sample(20), 1000), 64, true);
    expect(p).toMatchObject({ t: 1000, cpuPct: 20, ramUsedGb: 10, cpuTempC: 55, gpuUtilPct: 9, gpuTempC: 47, vramUsedGb: 1.5 });
    const noGpu = streamPointToTelemetry(sampleToStreamPoint(sample(20), 1000), 64, false);
    expect(noGpu.gpuUtilPct).toBeNull();
    expect(noGpu.vramUsedGb).toBeNull();
  });

  it("attaches the accumulated telemetryHistory to the node and the place", () => {
    const merged = mergeStreamIntoPool(pool(), streamWith(5));
    const h = telemetryHistoryOf(merged.places[0]);
    expect(h).toHaveLength(5);
    expect(h[1].t - h[0].t).toBe(3000);
    expect(h.every((p) => p.ramUsedGb === 10)).toBe(true);
    expect(telemetryHistoryOf(merged.fleetNodes[0])).toHaveLength(5);
  });

  it("keeps at most 180 points per node", () => {
    const merged = mergeStreamIntoPool(pool(), streamWith(250));
    expect(telemetryHistoryOf(merged.places[0])).toHaveLength(MAX_HISTORY_POINTS);
  });

  it("merges with a hub-sent history", () => {
    const p = pool();
    const hub = [{ t: Date.parse("2026-12-10T05:00:00Z"), cpuPct: 5, ramUsedGb: 9, cpuTempC: null, gpuUtilPct: null, gpuTempC: null, vramUsedGb: null }];
    (p.places[0] as typeof p.places[0] & { telemetryHistory: typeof hub }).telemetryHistory = hub;
    const merged = mergeStreamIntoPool(p, streamWith(3));
    const h = telemetryHistoryOf(merged.places[0]);
    expect(h).toHaveLength(4);
    expect(h[0].cpuPct).toBe(5);
  });
});

describe("history from pool readings", () => {
  it("adds one point per new reading and ignores repeats and offline places", () => {
    const p1 = place({ updatedAt: "2026-12-10T06:00:00Z" });
    let acc = accumulatePolled({}, [p1, place({ id: "vps", online: false })], 0);
    expect(Object.keys(acc)).toEqual(["pc"]);
    const same = accumulatePolled(acc, [p1], 0);
    expect(same).toBe(acc);
    acc = accumulatePolled(acc, [place({ updatedAt: "2026-12-10T06:00:03Z", cpuPct: 40 })], 0);
    expect(acc.pc.map((x) => x.cpuPct)).toEqual([12, 40]);
    expect(placeToPoint(place({ vramTotalGb: 0 }), 0)?.gpuUtilPct).toBeNull();
  });
});

describe("live FRAME_CORE_UTIL, queue_state, and frame-coalesced batching", () => {
  it("decodes binary FRAME_CORE_UTIL (full + sparse delta) and merges coreUtilPct + updatedAt onto fleetNodes and places", () => {
    let state: TelemetryStreamState = INITIAL_STREAM_STATE;
    const proc = createStreamProcessor({
      commit: (updater) => {
        state = updater(state);
      },
    });

    const t0 = Date.parse("2026-12-10T06:00:05.000Z");
    const t1 = Date.parse("2026-12-10T06:00:06.000Z");
    const initCores = [10, 20, 30, 40, 50, 60, 70, 80];
    const nextCores = [10, 95, 30, 40, 50, 12, 70, 80];

    proc.handleMessage(encodeNodeIndex(Math.floor(t0 / 1000), [{ nodeSlot: 1, nodeId: "pc-sandbox", label: "Owner's PC (Sandbox)" }]), t0);
    proc.handleMessage(encodeCoreUtilFull(1, initCores), t0);
    expect(state.coreUtilByNode["pc-sandbox"]).toEqual(initCores);

    // Sparse delta (< 15 B) updates only changed cores and advances updatedAt smoothly
    const sparse = encodeCoreUtilDelta(1, initCores, nextCores, 2)!;
    expect(sparse.length).toBe(9);
    proc.handleMessage(sparse, t1);
    expect(state.coreUtilByNode["pc-sandbox"]).toEqual(nextCores);

    const merged = mergeStreamIntoPool(pool(), state);
    expect(merged.fleetNodes[0].telemetry?.coreUtilPct).toEqual(nextCores);
    expect(merged.places[0].coreUtilPct).toEqual(nextCores);
    expect(merged.places[0].updatedAt).toBe("2026-12-10T06:00:06.000Z");
    expect(merged.fleetNodes[0].telemetry?.updatedAt).toBe("2026-12-10T06:00:06.000Z");

    // Legacy JSON core_util is also accepted cleanly
    const t2 = Date.parse("2026-12-10T06:00:07.000Z");
    proc.handleMessage(JSON.stringify({ type: "core_util", nodeId: "pc-sandbox", pcts: [1, 2, 3, 4] }), t2);
    expect(state.coreUtilByNode["pc-sandbox"]).toEqual([1, 2, 3, 4]);
    const mergedLegacy = mergeStreamIntoPool(pool(), state);
    expect(mergedLegacy.places[0].coreUtilPct).toEqual([1, 2, 3, 4]);
    expect(mergedLegacy.places[0].updatedAt).toBe("2026-12-10T06:00:07.000Z");
  });

  it("delivers queue_state (and legacy queue) updates to onQueueState with zero HTTP polling", () => {
    const received: QueueStateUpdate[] = [];
    const proc = createStreamProcessor({
      commit: () => {},
      onQueueState: (data) => received.push(data),
    });

    const payload = {
      type: "queue_state",
      queue: {
        jobs: [],
        summary: { queued: 1, running: 2, cpu: 2, gpu: 1, disk: 0 },
      },
      gpuLeases: [],
    };
    proc.handleMessage(JSON.stringify(payload));
    expect(received).toHaveLength(1);
    expect(received[0].queue.summary).toEqual({ queued: 1, running: 2, cpu: 2, gpu: 1, disk: 0 });
    expect(received[0].gpuLeases).toEqual([]);

    proc.handleMessage(JSON.stringify({ ...payload, type: "queue" }));
    expect(received).toHaveLength(2);
  });

  it("coalesces 20 burst hydration/tick binary frames into exactly 1 React state commit per animation frame", () => {
    let state: TelemetryStreamState = INITIAL_STREAM_STATE;
    let commits = 0;
    let scheduledCb: (() => void) | null = null;
    let nextId = 1;

    const proc = createStreamProcessor({
      commit: (updater) => {
        commits++;
        state = updater(state);
      },
      scheduler: {
        schedule: (cb) => {
          scheduledCb = cb;
          return nextId++;
        },
        cancel: () => {
          scheduledCb = null;
        },
      },
    });

    const baseMs = Date.parse("2026-12-10T06:10:00.000Z");
    const baseSec = Math.floor(baseMs / 1000);
    proc.handleMessage(
      encodeNodeIndex(baseSec, [
        { nodeSlot: 1, nodeId: "pc-sandbox", label: "Owner's PC (Sandbox)" },
        { nodeSlot: 2, nodeId: "game-host", label: "game-host" },
      ]),
      baseMs,
    );

    // Burst 20 binary frames within the same animation frame
    for (let i = 0; i < 8; i++) {
      proc.handleMessage(encodeTelemetryDelta(1, BIT_CPU_PCT, { cpuPct: 10 + i }), baseMs + i * 100);
      proc.handleMessage(encodeCoreUtilFull(1, [10 + i, 20 + i, 30 + i, 40 + i]), baseMs + i * 100);
    }
    for (let j = 1; j <= 4; j++) {
      proc.handleMessage(
        encodeProcessEvent({
          nodeSlot: 2,
          phase: "start",
          kind: "cpu",
          jobNum: j,
          tsDeltaMs: j * 100,
          cores: 4,
          repo: "compute",
          cmd: `job-${j}`,
        }),
        baseMs + j * 100,
      );
    }

    // Zero React commits before the animation frame fires
    expect(commits).toBe(0);
    expect(scheduledCb).not.toBeNull();

    // Firing the single animation frame commits ALL 20 frames in 1 state update!
    scheduledCb!();
    expect(commits).toBe(1);
    expect(state.telemetryByNode["pc-sandbox"]?.sample.cpuPct).toBe(17);
    expect(state.coreUtilByNode["pc-sandbox"]).toEqual([17, 27, 37, 47]);
    expect(state.events).toHaveLength(4);
    expect(Object.keys(state.activeWireJobs)).toHaveLength(4);
  });
});
