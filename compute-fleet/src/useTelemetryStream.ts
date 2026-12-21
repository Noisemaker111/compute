// Live WebSocket binary telemetry & process-event stream subscriber for the Compute Pool Dashboard.
// Decodes shared/telemetry-wire.ts frames directly into frame-coalesced React state with clean exponential backoff reconnect.

import { GAME_HOST, mentionsRole } from "../shared/machine-roles";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  applyCoreUtilFrame,
  applyTelemetryDelta,
  decodeWireFrame,
  FRAME_CORE_UTIL,
  FRAME_NODE_INDEX,
  FRAME_PROCESS_EVENT,
  FRAME_TELEMETRY_DELTA,
  type TelemetrySample,
} from "../shared/telemetry-wire";
import {
  normalizeCoreUtilPct,
  type FleetNode,
  type GpuServiceLease,
  type GuardMetricsSnapshot,
  type GuardPolicy,
  type PoolPlaceSummary,
  type PoolRunningJob,
  type PoolSummaryResponse,
  type ProcessEventRecord,
  type QueueState,
  type RoutingPolicy,
  type ServerOffer,
} from "../shared/types";

import { placeClassOf } from "./format";
import { appendPoint, MAX_HISTORY_POINTS, mergeHistories, telemetryHistoryOf, type TelemetryPoint } from "./liveTypes";

const MAX_FEED_EVENTS = 64;
const MAX_LOAD_POINTS = 24;

export type StreamStatus = "connecting" | "open" | "reconnecting";

export interface LiveNodePatch {
  nodeId: string;
  label: string;
  sample: TelemetrySample;
  updatedAt: string;
  loadHistory: number[];
}

/** A live point as the stream saw it; ramFreeGb is kept so RAM used can be recomputed once the machine total is known. */
export type StreamPoint = TelemetryPoint & { ramFreeGb: number };

export interface QueueStateUpdate {
  queue: QueueState;
  gpuLeases: GpuServiceLease[];
}

export interface TelemetryStreamState {
  status: StreamStatus;
  /** Rolling client-side history per node id (up to 180 points), appended on every telemetry delta frame. */
  historyByNode: Record<string, StreamPoint[]>;
  telemetryByNode: Record<string, LiveNodePatch>;
  /** Live per-core CPU utilization (0..100 integer %) per node id, decoded from binary FRAME_CORE_UTIL frames. */
  coreUtilByNode: Record<string, number[]>;
  /** Latest ISO timestamp per node id for FRAME_CORE_UTIL updates so place/node updatedAt moves smoothly. */
  coreUtilUpdatedAtByNode?: Record<string, string>;
  events: ProcessEventRecord[];
  activeWireJobs: Record<string, ProcessEventRecord>;
  lastFrameAt: string | null;
}

export const INITIAL_STREAM_STATE: TelemetryStreamState = {
  status: "connecting",
  historyByNode: {},
  telemetryByNode: {},
  coreUtilByNode: {},
  coreUtilUpdatedAtByNode: {},
  events: [],
  activeWireJobs: {},
  lastFrameAt: null,
};

/** Fallback when no place carries the node's id: a node labelled "vps" or by the game host's role name. */
function isVpsNodeId(id: string, label: string): boolean {
  const hay = `${id} ${label}`.toLowerCase();
  return mentionsRole(hay, GAME_HOST) || hay === "vps";
}

function isPcNodeId(id: string, label: string): boolean {
  const hay = `${id} ${label}`.toLowerCase();
  return hay.includes("owner-pc") || hay === "pc";
}

function pickLatestIso(a?: string | null, b?: string | null): string | null {
  if (!a) return b ?? null;
  if (!b) return a;
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isNaN(ta)) return b;
  if (Number.isNaN(tb)) return a;
  return tb > ta ? b : a;
}

function matchPatchForPlace(
  place: PoolPlaceSummary,
  byNode: Record<string, LiveNodePatch>,
): LiveNodePatch | null {
  if (place.fleetNodeId && byNode[place.fleetNodeId]) return byNode[place.fleetNodeId];
  if (byNode[place.id]) return byNode[place.id];
  for (const patch of Object.values(byNode)) {
    if (place.kind === "vps" && isVpsNodeId(patch.nodeId, patch.label)) return patch;
    if (place.kind === "pc" && isPcNodeId(patch.nodeId, patch.label)) return patch;
  }
  return null;
}

function matchCoreNodeIdForPlace(
  place: PoolPlaceSummary,
  coreUtilByNode: Record<string, number[]>,
  fleetNodes: readonly FleetNode[],
): string | null {
  if (place.fleetNodeId && coreUtilByNode[place.fleetNodeId]) return place.fleetNodeId;
  if (coreUtilByNode[place.id]) return place.id;
  for (const nodeId of Object.keys(coreUtilByNode)) {
    const label = fleetNodes.find((n) => n.id === nodeId)?.label ?? nodeId;
    if (place.kind === "vps" && isVpsNodeId(nodeId, label)) return nodeId;
    if (place.kind === "pc" && isPcNodeId(nodeId, label)) return nodeId;
  }
  return null;
}

export function sampleToStreamPoint(s: TelemetrySample, tMs: number): StreamPoint {
  const ramFreeGb = Number((s.ramFreeMb / 1024).toFixed(2));
  return {
    t: tMs,
    cpuPct: s.cpuPct,
    ramFreeGb,
    ramUsedGb: Number.NaN,
    cpuTempC: s.cpuTempC ?? null,
    gpuUtilPct: s.gpuUtilPct,
    gpuTempC: s.gpuTempC ?? null,
    vramUsedGb: Number((s.vramUsedMb / 1024).toFixed(2)),
  };
}

/** Finalizes a stream point once the machine is known: RAM used from its total, GPU fields null on a GPU-less machine. */
export function streamPointToTelemetry(p: StreamPoint, ramTotalGb: number | null, hasGpu: boolean | null): TelemetryPoint {
  const ramUsedGb = ramTotalGb && ramTotalGb > 0 ? Number(Math.max(0, ramTotalGb - p.ramFreeGb).toFixed(2)) : Number.isFinite(p.ramUsedGb) ? p.ramUsedGb : 0;
  const gpu = hasGpu !== false;
  return {
    t: p.t,
    cpuPct: p.cpuPct,
    ramUsedGb,
    cpuTempC: p.cpuTempC,
    gpuUtilPct: gpu ? p.gpuUtilPct : null,
    gpuTempC: gpu ? p.gpuTempC : null,
    vramUsedGb: gpu ? p.vramUsedGb : null,
  };
}

export function mergeStreamIntoPool(
  pool: PoolSummaryResponse,
  stream: TelemetryStreamState,
): PoolSummaryResponse {
  const coreUtilByNode = stream.coreUtilByNode ?? {};
  const coreUtilTs = stream.coreUtilUpdatedAtByNode ?? {};
  const hasTelemetry = Object.keys(stream.telemetryByNode).length > 0;
  const hasCoreUtil = Object.keys(coreUtilByNode).length > 0;
  const hasEvents = stream.events.length > 0 || (pool.recentEvents?.length ?? 0) > 0;

  const nodeRamTotal = new Map(pool.fleetNodes.map((n) => [n.id, n.hardware.ramTotalGb]));
  const nodeHasGpu = new Map(pool.fleetNodes.map((n) => [n.id, Boolean(n.hardware.gpuName && n.hardware.vramTotalGb > 0)]));
  const liveHistory = (nodeId: string | undefined, ramTotalGb: number | null, hasGpu: boolean | null): TelemetryPoint[] => {
    const pts = nodeId ? stream.historyByNode[nodeId] : undefined;
    if (!pts || pts.length === 0) return [];
    return pts.map((p) => streamPointToTelemetry(p, ramTotalGb, hasGpu));
  };

  // 1. Apply live binary telemetry & per-core utilization patches onto fleetNodes
  const fleetNodes: FleetNode[] =
    hasTelemetry || hasCoreUtil
      ? pool.fleetNodes.map((node) => {
          const patch = stream.telemetryByNode[node.id];
          const liveCores = coreUtilByNode[node.id];
          if (!patch && !liveCores) return node;
          const coreUpdatedAt = coreUtilTs[node.id] ?? (liveCores ? stream.lastFrameAt : null);

          if (!patch && liveCores) {
            const updatedAt = pickLatestIso(node.telemetry?.updatedAt ?? node.lastSeenAt, coreUpdatedAt) ?? node.lastSeenAt;
            const avgCpuPct = Math.round(liveCores.reduce((sum, v) => sum + v, 0) / Math.max(1, liveCores.length));
            return {
              ...node,
              online: true,
              lastSeenAt: updatedAt,
              telemetry: node.telemetry
                ? {
                    ...node.telemetry,
                    coreUtilPct: liveCores,
                    updatedAt,
                  }
                : {
                    cpuPct: avgCpuPct,
                    cpuTempC: null,
                    coreUtilPct: liveCores,
                    ramFreeGb: 0,
                    diskFreeGb: 0,
                    workspaceUsedGb: 0,
                    gpuUtilPct: 0,
                    vramUsedGb: 0,
                    gpuTempC: null,
                    activeGame: null,
                    activeJobs: [],
                    updatedAt,
                  },
            };
          }

          const p = patch!;
          const updatedAt = pickLatestIso(p.updatedAt, coreUpdatedAt) ?? p.updatedAt;
          const telemetryHistory = mergeHistories(
            telemetryHistoryOf(node),
            liveHistory(node.id, node.hardware.ramTotalGb, nodeHasGpu.get(node.id) ?? null),
          );
          const s = p.sample;
          const nextHistory =
            p.loadHistory.length > 0
              ? [...(node.loadHistory ?? []), ...p.loadHistory].slice(-MAX_LOAD_POINTS)
              : node.loadHistory;
          const mergedCores = liveCores ?? node.telemetry?.coreUtilPct;
          return {
            ...node,
            telemetryHistory,
            online: true,
            lastSeenAt: updatedAt,
            loadHistory: nextHistory,
            telemetry: {
              cpuPct: s.cpuPct,
              cpuTempC: s.cpuTempC,
              ...(mergedCores && mergedCores.length > 0 ? { coreUtilPct: mergedCores } : {}),
              ramFreeGb: Number((s.ramFreeMb / 1024).toFixed(1)),
              diskFreeGb: s.diskFreeGb,
              workspaceUsedGb: Number(((s.workspaceUsedMb ?? 0) / 1024).toFixed(1)),
              gpuUtilPct: s.gpuUtilPct,
              vramUsedGb: Number((s.vramUsedMb / 1024).toFixed(2)),
              gpuTempC: s.gpuTempC,
              frameDrops: s.frameDrops,
              wakeP99Ms: Number((s.wakeP99TenthsMs / 10).toFixed(1)),
              activeGame: s.activeGame,
              activeJobs: node.telemetry?.activeJobs ?? [],
              updatedAt,
            },
          };
        })
      : pool.fleetNodes;

  // 2. Apply live binary telemetry & per-core utilization patches onto places
  const places: PoolPlaceSummary[] =
    hasTelemetry || hasCoreUtil
      ? pool.places.map((place) => {
          const patch = matchPatchForPlace(place, stream.telemetryByNode);
          const coreNodeId = patch?.nodeId ?? matchCoreNodeIdForPlace(place, coreUtilByNode, pool.fleetNodes);
          const liveCores = coreNodeId ? coreUtilByNode[coreNodeId] : undefined;
          const coreUpdatedAt = coreNodeId ? (coreUtilTs[coreNodeId] ?? (liveCores ? stream.lastFrameAt : null)) : null;

          if (!patch && !liveCores) return place;

          if (!patch && liveCores) {
            return {
              ...place,
              online: true,
              coreUtilPct: liveCores,
              updatedAt: pickLatestIso(place.updatedAt, coreUpdatedAt),
            };
          }

          const p = patch!;
          const telemetryHistory = mergeHistories(
            telemetryHistoryOf(place),
            liveHistory(p.nodeId, place.ramTotalGb || nodeRamTotal.get(p.nodeId) || null, place.vramTotalGb > 0),
          );
          const s = p.sample;
          const totalCores = Math.max(1, place.cpuCoresTotal);
          const ramTotal = place.ramTotalGb;
          const ramFree = Math.min(ramTotal, Math.max(0, Number((s.ramFreeMb / 1024).toFixed(1))));
          const ramInUse = Math.max(0, Number((ramTotal - ramFree).toFixed(1)));
          const vramTotal = place.vramTotalGb;
          const vramInUse = Math.min(vramTotal, Math.max(0, Number((s.vramUsedMb / 1024).toFixed(2))));
          const gaming = Boolean(s.activeGame);

          let status = place.status;
          let statusDetail = place.statusDetail;
          if (gaming) {
            status = "held-for-owner";
            statusDetail = `Held · ${s.activeGame} open`;
          } else if (place.status !== "paused") {
            status = s.cpuPct >= 65 ? "busy" : "ready";
          }

          const cpuCoresInUse = gaming
            ? 0
            : Math.min(
                Math.max(0, totalCores - place.cpuCoresHeldForOwner),
                Number(((s.cpuPct / 100) * totalCores).toFixed(1)),
              );

          const mergedCores = liveCores ?? place.coreUtilPct;
          const updatedAt = pickLatestIso(p.updatedAt, coreUpdatedAt) ?? p.updatedAt;

          return {
            ...place,
            telemetryHistory,
            online: true,
            status,
            statusDetail,
            cpuPct: s.cpuPct,
            cpuTempC: s.cpuTempC,
            ...(mergedCores && mergedCores.length > 0 ? { coreUtilPct: mergedCores } : {}),
            cpuCoresInUse,
            ramFreeGb: ramFree,
            ramInUseGb: ramInUse,
            gpuUtilPct: s.gpuUtilPct,
            gpuTempC: s.gpuTempC,
            vramInUseGb: vramInUse,
            diskFreeGb: s.diskFreeGb,
            frameDrops: s.frameDrops,
            wakeP99Ms: Number((s.wakeP99TenthsMs / 10).toFixed(1)),
            loadHistory:
              p.loadHistory.length > 0
                ? [...place.loadHistory, ...p.loadHistory].slice(-MAX_LOAD_POINTS)
                : place.loadHistory,
            updatedAt,
          };
        })
      : pool.places;

  // 3. Merge live wire-started active jobs into runningJobs so START transitions appear instantaneously
  const runningJobs: PoolRunningJob[] = [...pool.runningJobs];
  const existingKeys = new Set<string>();
  for (const j of runningJobs) {
    if (j.nodeId) existingKeys.add(`${j.nodeId}:${j.cmd}`);
    existingKeys.add(`${j.place}:${j.cmd}`);
    existingKeys.add(`${placeClassOf(j.place)}:${j.cmd}`);
  }
  for (const ev of Object.values(stream.activeWireJobs)) {
    const cmd = ev.cmd || "job";
    const placeMatch = places.find((p) => p.fleetNodeId === ev.nodeId || p.id === ev.nodeId);
    const placeId = placeMatch?.id ?? (isVpsNodeId(ev.nodeId, ev.nodeLabel) ? "vps" : isPcNodeId(ev.nodeId, ev.nodeLabel) ? "pc" : `fleet:${ev.nodeId}`);
    const cls = placeClassOf(placeId);
    if (existingKeys.has(`${ev.nodeId}:${cmd}`) || existingKeys.has(`${placeId}:${cmd}`) || existingKeys.has(`${cls}:${cmd}`)) continue;
    existingKeys.add(`${ev.nodeId}:${cmd}`);
    existingKeys.add(`${placeId}:${cmd}`);
    existingKeys.add(`${cls}:${cmd}`);
    runningJobs.unshift({
      id: `wire-${ev.nodeId}-${ev.jobNum}`,
      source: ev.kind.startsWith("lease") ? "lease" : "node",
      nodeId: ev.kind.startsWith("lease") ? undefined : ev.nodeId,
      repo: ev.repo || "pool",
      cmd,
      place: placeId,
      placeLabel: placeMatch?.label ?? ev.nodeLabel,
      reason: `Running on ${placeMatch?.label ?? ev.nodeLabel}`,
      startedAt: ev.ts,
      predP50Ms: null,
      predP90Ms: null,
      cores: ev.cores || 2,
      ramGb: 2,
      costLabel: "$0",
      stoppable: false,
    });
  }

  // 4. Merge live binary events with HTTP-hydrated recentEvents (deduplicated, newest first)
  let recentEvents: ProcessEventRecord[] = pool.recentEvents ?? [];
  if (hasEvents) {
    const byKey = new Map<string, ProcessEventRecord>();
    for (const ev of pool.recentEvents ?? []) {
      byKey.set(`${ev.nodeId}:${ev.jobNum}:${ev.phase}`, ev);
    }
    for (const ev of stream.events) {
      byKey.set(`${ev.nodeId}:${ev.jobNum}:${ev.phase}`, ev);
    }
    recentEvents = Array.from(byKey.values())
      .sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts))
      .slice(0, MAX_FEED_EVENTS);
  }

  return {
    ...pool,
    generatedAt: stream.lastFrameAt && Date.parse(stream.lastFrameAt) > Date.parse(pool.generatedAt)
      ? stream.lastFrameAt
      : pool.generatedAt,
    fleetNodes,
    places,
    runningJobs,
    recentEvents,
  };
}

export interface FrameScheduler {
  schedule(cb: () => void): number;
  cancel(id: number): void;
}

export interface FrameBatcher {
  schedule(): void;
  flushNow(): void;
  cancel(): void;
}

/**
 * Coalesces burst WebSocket frames into a single React state commit per animation frame (~16 ms).
 * Falls back to synchronous flushing in non-browser / Vitest environments where `requestAnimationFrame` is absent.
 */
export function createFrameBatcher(onFlush: () => void, scheduler?: FrameScheduler | null): FrameBatcher {
  let scheduled = false;
  let handle: number | null = null;
  let usedTimer = false;

  const cancelHandle = () => {
    if (handle == null) return;
    const id = handle;
    handle = null;
    if (scheduler) {
      scheduler.cancel(id);
    } else if (usedTimer) {
      if (typeof window !== "undefined") window.clearTimeout(id);
    } else if (typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(id);
    }
    usedTimer = false;
  };

  const run = () => {
    scheduled = false;
    handle = null;
    usedTimer = false;
    onFlush();
  };

  return {
    schedule() {
      if (scheduled) return;
      if (scheduler) {
        scheduled = true;
        handle = scheduler.schedule(run);
        return;
      }
      if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
        scheduled = true;
        const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
        if (hidden) {
          usedTimer = true;
          handle = window.setTimeout(run, 16);
        } else {
          usedTimer = false;
          handle = window.requestAnimationFrame(run);
        }
        return;
      }
      // Non-browser / Vitest synchronous flush fallback
      onFlush();
    },
    flushNow() {
      cancelHandle();
      if (scheduled) {
        scheduled = false;
        onFlush();
      }
    },
    cancel() {
      scheduled = false;
      cancelHandle();
    },
  };
}

export interface StreamProcessorCallbacks {
  commit(updater: (prev: TelemetryStreamState) => TelemetryStreamState): void;
  onJobLifecycleChange?: () => void;
  onRouting?: (routing: RoutingPolicy) => void;
  onGuardPolicy?: (policy: GuardPolicy) => void;
  onGuardMetrics?: (metrics: GuardMetricsSnapshot) => void;
  onCatalog?: (offers: ServerOffer[]) => void;
  onQueueState?: (data: QueueStateUpdate) => void;
  onSnapshot?: () => void;
  scheduler?: FrameScheduler | null;
}

/**
 * Stateful WebSocket message decoder + frame-coalesced state accumulator.
 * Exported so both `useTelemetryStream` and Vitest unit tests run the exact same binary decode & batching path.
 */
export function createStreamProcessor(callbacks: StreamProcessorCallbacks) {
  const slotToNode = new Map<number, { nodeId: string; label: string }>();
  const samplesByNode = new Map<string, TelemetrySample>();
  const coreUtilMap = new Map<string, number[]>();
  const jobStartMeta = new Map<string, { repo: string | null; cmd: string | null; cores: number | null }>();
  let baseEpochSec = Math.floor(Date.now() / 1000);

  // Pending mutations coalesced into one commit per animation frame
  let dirty = false;
  let pendingLastFrameAt: string | null = null;
  const pendingTelemetry = new Map<string, { nodeId: string; label: string; sample: TelemetrySample; updatedAt: string; cpuPcts: number[] }>();
  const pendingHistory = new Map<string, StreamPoint[]>();
  const pendingCoreUtil = new Map<string, { pcts: number[]; updatedAt: string }>();
  const pendingEvents: ProcessEventRecord[] = [];
  const pendingActiveSet = new Map<string, ProcessEventRecord | null>();

  const flush = () => {
    if (!dirty) return;
    dirty = false;

    const telEntries = Array.from(pendingTelemetry.entries());
    const histEntries = Array.from(pendingHistory.entries());
    const coreEntries = Array.from(pendingCoreUtil.entries());
    const evEntries = pendingEvents.splice(0, pendingEvents.length);
    const activeEntries = Array.from(pendingActiveSet.entries());
    const lastFrameAt = pendingLastFrameAt;

    pendingTelemetry.clear();
    pendingHistory.clear();
    pendingCoreUtil.clear();
    pendingActiveSet.clear();
    pendingLastFrameAt = null;

    callbacks.commit((prev) => {
      let nextTelemetryByNode = prev.telemetryByNode;
      if (telEntries.length > 0) {
        nextTelemetryByNode = { ...prev.telemetryByNode };
        for (const [nodeId, upd] of telEntries) {
          const oldPatch = prev.telemetryByNode[nodeId];
          const nextLoad =
            upd.cpuPcts.length > 0
              ? [...(oldPatch?.loadHistory ?? []), ...upd.cpuPcts].slice(-MAX_LOAD_POINTS)
              : oldPatch?.loadHistory ?? [];
          nextTelemetryByNode[nodeId] = {
            nodeId: upd.nodeId,
            label: upd.label,
            sample: upd.sample,
            updatedAt: upd.updatedAt,
            loadHistory: nextLoad,
          };
        }
      }

      let nextHistoryByNode = prev.historyByNode;
      if (histEntries.length > 0) {
        nextHistoryByNode = { ...prev.historyByNode };
        for (const [nodeId, pts] of histEntries) {
          let h = prev.historyByNode[nodeId] ?? [];
          for (const pt of pts) {
            h = appendPoint(h, pt, MAX_HISTORY_POINTS) as StreamPoint[];
          }
          nextHistoryByNode[nodeId] = h;
        }
      }

      let nextCoreUtilByNode = prev.coreUtilByNode;
      let nextCoreUtilTs = prev.coreUtilUpdatedAtByNode ?? {};
      if (coreEntries.length > 0) {
        nextCoreUtilByNode = { ...prev.coreUtilByNode };
        nextCoreUtilTs = { ...(prev.coreUtilUpdatedAtByNode ?? {}) };
        for (const [nodeId, entry] of coreEntries) {
          nextCoreUtilByNode[nodeId] = entry.pcts;
          nextCoreUtilTs[nodeId] = entry.updatedAt;
        }
      }

      let nextActiveWireJobs = prev.activeWireJobs;
      if (activeEntries.length > 0) {
        nextActiveWireJobs = { ...prev.activeWireJobs };
        for (const [jobKey, rec] of activeEntries) {
          if (rec) nextActiveWireJobs[jobKey] = rec;
          else delete nextActiveWireJobs[jobKey];
        }
      }

      let nextEvents = prev.events;
      if (evEntries.length > 0) {
        const byKey = new Map<string, ProcessEventRecord>();
        for (const e of prev.events) byKey.set(`${e.nodeId}:${e.jobNum}:${e.phase}`, e);
        for (const e of evEntries) byKey.set(`${e.nodeId}:${e.jobNum}:${e.phase}`, e);
        nextEvents = Array.from(byKey.values())
          .sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts))
          .slice(0, MAX_FEED_EVENTS);
      }

      return {
        ...prev,
        lastFrameAt: lastFrameAt ?? prev.lastFrameAt,
        historyByNode: nextHistoryByNode,
        telemetryByNode: nextTelemetryByNode,
        coreUtilByNode: nextCoreUtilByNode,
        coreUtilUpdatedAtByNode: nextCoreUtilTs,
        events: nextEvents,
        activeWireJobs: nextActiveWireJobs,
      };
    });
  };

  const batcher = createFrameBatcher(flush, callbacks.scheduler);

  const markDirty = (nowIso: string) => {
    dirty = true;
    pendingLastFrameAt = nowIso;
    batcher.schedule();
  };

  const handleMessage = (data: string | ArrayBuffer | Uint8Array, nowMs = Date.now()): void => {
    const nowIso = new Date(nowMs).toISOString();

    if (typeof data === "string") {
      try {
        const msg = JSON.parse(data) as {
          type?: string;
          routing?: RoutingPolicy;
          guardPolicy?: GuardPolicy;
          guardMetrics?: GuardMetricsSnapshot;
          offers?: ServerOffer[];
          queue?: QueueState;
          gpuLeases?: GpuServiceLease[];
          nodeId?: string;
          pcts?: unknown;
        };
        if (msg.type === "routing" && msg.routing) callbacks.onRouting?.(msg.routing);
        if (msg.type === "guard-policy" && msg.guardPolicy) callbacks.onGuardPolicy?.(msg.guardPolicy);
        if (msg.type === "guard-metrics" && msg.guardMetrics) callbacks.onGuardMetrics?.(msg.guardMetrics);
        if (msg.type === "catalog" && Array.isArray(msg.offers)) callbacks.onCatalog?.(msg.offers);
        if ((msg.type === "queue_state" || msg.type === "queue") && msg.queue && Array.isArray(msg.gpuLeases)) {
          callbacks.onQueueState?.({ queue: msg.queue, gpuLeases: msg.gpuLeases });
        }
        if (msg.type === "snapshot") callbacks.onSnapshot?.();
        if (msg.type === "core_util" && typeof msg.nodeId === "string" && msg.nodeId) {
          const pcts = normalizeCoreUtilPct(msg.pcts);
          if (pcts) {
            coreUtilMap.set(msg.nodeId, pcts);
            pendingCoreUtil.set(msg.nodeId, { pcts, updatedAt: nowIso });
            markDirty(nowIso);
          }
        }
      } catch {}
      return;
    }

    if (!(data instanceof ArrayBuffer || data instanceof Uint8Array)) return;
    const frame = decodeWireFrame(data);
    if (!frame) return;

    if (frame.tag === FRAME_NODE_INDEX) {
      baseEpochSec = frame.baseEpochSec;
      for (const e of frame.entries) {
        slotToNode.set(e.nodeSlot, { nodeId: e.nodeId, label: e.label });
      }
      return;
    }

    if (frame.tag === FRAME_TELEMETRY_DELTA) {
      const meta = slotToNode.get(frame.nodeSlot);
      if (!meta) return;
      const prevSample = samplesByNode.get(meta.nodeId) ?? null;
      const merged = applyTelemetryDelta(prevSample, frame);
      samplesByNode.set(meta.nodeId, merged);

      const point: StreamPoint = sampleToStreamPoint(merged, nowMs);
      const pts = pendingHistory.get(meta.nodeId) ?? [];
      pts.push(point);
      pendingHistory.set(meta.nodeId, pts);

      const existingPending = pendingTelemetry.get(meta.nodeId);
      const cpuPcts = existingPending ? existingPending.cpuPcts : [];
      if (frame.mask !== 0) cpuPcts.push(merged.cpuPct);
      pendingTelemetry.set(meta.nodeId, {
        nodeId: meta.nodeId,
        label: meta.label,
        sample: merged,
        updatedAt: nowIso,
        cpuPcts,
      });
      markDirty(nowIso);
      return;
    }

    if (frame.tag === FRAME_CORE_UTIL) {
      const meta = slotToNode.get(frame.nodeSlot);
      if (!meta) return;
      const prevCores = coreUtilMap.get(meta.nodeId) ?? null;
      const nextCores = applyCoreUtilFrame(prevCores, frame);
      if (nextCores.length === 0) return;
      coreUtilMap.set(meta.nodeId, nextCores);
      pendingCoreUtil.set(meta.nodeId, { pcts: nextCores, updatedAt: nowIso });
      markDirty(nowIso);
      return;
    }

    if (frame.tag === FRAME_PROCESS_EVENT) {
      const meta = slotToNode.get(frame.nodeSlot) ?? {
        nodeId: `node-${frame.nodeSlot}`,
        label: `node-${frame.nodeSlot}`,
      };
      const jobKey = `${meta.nodeId}:${frame.jobNum}`;
      if (frame.phase === "start") {
        jobStartMeta.set(jobKey, { repo: frame.repo, cmd: frame.cmd, cores: frame.cores });
      }
      const startInfo = jobStartMeta.get(jobKey);
      if (frame.phase !== "start") {
        jobStartMeta.delete(jobKey);
      }

      const tsMs = baseEpochSec * 1000 + frame.tsDeltaMs;
      const tsIso = new Date(tsMs).toISOString();
      const rec: ProcessEventRecord = {
        id: `${frame.nodeSlot}:${frame.jobNum}:${frame.phase}:${tsMs}`,
        nodeId: meta.nodeId,
        nodeLabel: meta.label,
        jobNum: frame.jobNum,
        phase: frame.phase,
        kind: frame.kind,
        ts: tsIso,
        exitCode: frame.exitCode,
        durationMs: frame.durationMs,
        cores: frame.cores ?? startInfo?.cores ?? null,
        repo: frame.repo ?? startInfo?.repo ?? null,
        cmd: frame.cmd ?? startInfo?.cmd ?? null,
      };

      pendingEvents.push(rec);
      pendingActiveSet.set(jobKey, rec.phase === "start" ? rec : null);
      markDirty(nowIso);

      // Refresh full pool summary gently after exits so finished job costs/trends stay synced.
      if (frame.phase !== "start") {
        callbacks.onJobLifecycleChange?.();
      }
    }
  };

  return {
    handleMessage,
    flush: () => batcher.flushNow(),
    cancel: () => batcher.cancel(),
  };
}

export function useTelemetryStream(args: {
  enabled: boolean;
  token: string;
  onJobLifecycleChange?: () => void;
  /** the owner saved a new routing priority (this tab or another): the hub sends it as a JSON text message. */
  onRouting?: (routing: RoutingPolicy) => void;
  /** Hand-dialed guard policy changed (this tab, another tab, or CLI): pushed over WS. */
  onGuardPolicy?: (policy: GuardPolicy) => void;
  /** Fresh real guard/spillover measurements pushed over WS. */
  onGuardMetrics?: (metrics: GuardMetricsSnapshot) => void;
  /** The server catalog changed (added, edited, deleted, imported): the hub sends the whole list as a JSON text message. */
  onCatalog?: (offers: ServerOffer[]) => void;
  /** Live queue & GPU lease updates pushed over the existing WebSocket (0 HTTP polling). */
  onQueueState?: (data: QueueStateUpdate) => void;
  /** A CLI/job pushed a fresh cloud snapshot (GCP/Boat/Colab); refresh /api/pool once. */
  onSnapshot?: () => void;
}): TelemetryStreamState {
  const { enabled, token } = args;
  const onLifecycleRef = useRef(args.onJobLifecycleChange);
  onLifecycleRef.current = args.onJobLifecycleChange;
  const onRoutingRef = useRef(args.onRouting);
  onRoutingRef.current = args.onRouting;
  const onGuardPolicyRef = useRef(args.onGuardPolicy);
  onGuardPolicyRef.current = args.onGuardPolicy;
  const onGuardMetricsRef = useRef(args.onGuardMetrics);
  onGuardMetricsRef.current = args.onGuardMetrics;
  const onCatalogRef = useRef(args.onCatalog);
  onCatalogRef.current = args.onCatalog;
  const onQueueStateRef = useRef(args.onQueueState);
  onQueueStateRef.current = args.onQueueState;
  const onSnapshotRef = useRef(args.onSnapshot);
  onSnapshotRef.current = args.onSnapshot;

  const [state, setState] = useState<TelemetryStreamState>(INITIAL_STREAM_STATE);

  useEffect(() => {
    if (!enabled) return;

    let closed = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let backoffMs = 1000;

    const processor = createStreamProcessor({
      commit: (updater) => {
        if (!closed) setState(updater);
      },
      onJobLifecycleChange: () => onLifecycleRef.current?.(),
      onRouting: (r) => onRoutingRef.current?.(r),
      onGuardPolicy: (g) => onGuardPolicyRef.current?.(g),
      onGuardMetrics: (m) => onGuardMetricsRef.current?.(m),
      onCatalog: (o) => onCatalogRef.current?.(o),
      onQueueState: (q) => onQueueStateRef.current?.(q),
      onSnapshot: () => onSnapshotRef.current?.(),
    });

    const connect = () => {
      if (closed) return;
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const qs = token ? `?token=${encodeURIComponent(token)}` : "";
      const url = `${proto}//${window.location.host}/ws/dashboard${qs}`;

      try {
        ws = new WebSocket(url);
        ws.binaryType = "arraybuffer";
      } catch {
        scheduleReconnect();
        return;
      }

      ws.addEventListener("open", () => {
        if (closed) return;
        backoffMs = 1000;
        setState((prev) => ({ ...prev, status: "open" }));
      });

      ws.addEventListener("message", (ev) => {
        if (closed) return;
        if (typeof ev.data === "string" || ev.data instanceof ArrayBuffer || ev.data instanceof Uint8Array) {
          processor.handleMessage(ev.data);
        } else if (typeof Blob !== "undefined" && ev.data instanceof Blob) {
          void ev.data.arrayBuffer().then((buf) => {
            if (!closed) processor.handleMessage(buf);
          });
        }
      });

      ws.addEventListener("close", () => {
        if (closed) return;
        scheduleReconnect();
      });

      ws.addEventListener("error", () => {
        // close fires right after and schedules reconnect
      });
    };

    const scheduleReconnect = () => {
      if (closed) return;
      setState((prev) => ({ ...prev, status: "reconnecting" }));
      if (reconnectTimer != null) window.clearTimeout(reconnectTimer);
      reconnectTimer = window.setTimeout(() => {
        backoffMs = Math.min(15_000, backoffMs * 2);
        connect();
      }, backoffMs);
    };

    connect();

    return () => {
      closed = true;
      processor.cancel();
      if (reconnectTimer != null) window.clearTimeout(reconnectTimer);
      if (ws) {
        try {
          ws.close(1000, "unmount");
        } catch {}
      }
    };
  }, [enabled, token]);

  return state;
}

/** One history point from a place's current readings (what a pool poll or a merged live frame shows right now). */
export function placeToPoint(place: PoolPlaceSummary, fallbackMs: number): TelemetryPoint | null {
  if (!place.online || place.cpuPct == null || !Number.isFinite(place.cpuPct)) return null;
  const t = place.updatedAt ? Date.parse(place.updatedAt) : fallbackMs;
  const hasGpu = place.vramTotalGb > 0;
  return {
    t: Number.isFinite(t) ? t : fallbackMs,
    cpuPct: place.cpuPct,
    ramUsedGb: Number(Math.max(0, place.ramInUseGb).toFixed(2)),
    cpuTempC: place.cpuTempC ?? null,
    gpuUtilPct: hasGpu ? (place.gpuUtilPct ?? null) : null,
    gpuTempC: hasGpu ? (place.gpuTempC ?? null) : null,
    vramUsedGb: hasGpu ? place.vramInUseGb : null,
  };
}

/** Folds one pool reading per place into the polled histories; returns the same object when nothing changed. */
export function accumulatePolled(
  prev: Record<string, TelemetryPoint[]>,
  places: PoolPlaceSummary[],
  nowMs: number,
): Record<string, TelemetryPoint[]> {
  let next = prev;
  for (const place of places) {
    const pt = placeToPoint(place, nowMs);
    if (!pt) continue;
    const old = prev[place.id] ?? [];
    const last = old[old.length - 1];
    if (last && last.t === pt.t && last.cpuPct === pt.cpuPct) continue;
    if (next === prev) next = { ...prev };
    next[place.id] = appendPoint(old, pt);
  }
  return next;
}

/**
 * The history every chart and sparkline reads, per place id: the hub's telemetryHistory (when it sends one), the
 * stream's per-frame points, and one point per pool reading, so graphs fill even while the WebSocket is down.
 */
export function usePlaceHistory(pool: PoolSummaryResponse | undefined): Record<string, TelemetryPoint[]> {
  const [polled, setPolled] = useState<Record<string, TelemetryPoint[]>>({});

  useEffect(() => {
    if (!pool) return;
    setPolled((prev) => accumulatePolled(prev, pool.places, Date.now()));
  }, [pool]);

  return useMemo(() => {
    const out: Record<string, TelemetryPoint[]> = {};
    for (const place of pool?.places ?? []) {
      const node = place.fleetNodeId ? pool?.fleetNodes.find((n) => n.id === place.fleetNodeId) : undefined;
      const server = mergeHistories(telemetryHistoryOf(node), telemetryHistoryOf(place));
      out[place.id] = mergeHistories(server, polled[place.id] ?? []);
    }
    return out;
  }, [pool, polled]);
}
