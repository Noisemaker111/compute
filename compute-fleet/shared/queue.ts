// Pure deterministic scheduler for FleetHub's event-driven durable queue (CPU, GPU, Disk) and remote GPU service leases.
import {
  effectiveRamGb, effectiveVramGb, evaluateEnvGate, GPU_APIS, GPU_TEMP_RANGE,
  isRetiredSandboxNode, nodeCapabilitiesOf, normalizeCrossTargets, normalizeGpuApis, normalizeOs,
  type FleetNode, type GpuApi, type NodeOs,
} from "./types";

export type QueueResourceKind = "cpu" | "gpu" | "disk";
export type QueuePriority = "high" | "normal" | "low";
export type QueueStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";
export type GpuLeaseStatus = "queued" | "active" | "yielding" | "stopped";

export interface QueueNeed {
  kind: QueueResourceKind;
  cores?: number;
  ramGb?: number;
  gpu?: boolean;
  vramGb?: number;
  diskGb?: number;
  os?: NodeOs;
  /** API availability. Use kind: gpu or gpu: true to also reserve a physical GPU. */
  gpuApi?: GpuApi;
  requireEnvVerified?: boolean;
  crossTarget?: string;
}

export interface QueueJob {
  id: string;                  // e.g. "qj-<8hex>"
  cmd: string;
  cwd?: string | null;
  repo?: string | null;
  need: QueueNeed;
  priority: QueuePriority;
  status: QueueStatus;
  attempts: number;
  maxRetries: number;          // default 3
  requestedBy: string;         // host/caller label
  targetNodeId?: string | null;
  assignedNodeId?: string | null;
  assignedNodeLabel?: string | null;
  waitingReason?: string | null;
  exitCode?: number | null;
  lastError?: string | null;
  createdAt: string;
  startedAt?: string | null;
  finishedAt?: string | null;
}

export interface GpuServiceLease {
  id: string;                  // e.g. "gl-<8hex>"
  nodeId: string;
  nodeLabel: string;
  gpuName: string;
  lesseeHost: string;          // e.g. "build-server" or "my-vps"
  serviceCmd: string;
  localPort: number;
  remotePort: number;
  vramGb: number;
  status: GpuLeaseStatus;
  waitingReason?: string | null;
  createdAt: string;
  startedAt?: string | null;
  stoppedAt?: string | null;
}

export interface QueueSummary {
  queued: number;
  running: number;
  cpu: number;
  gpu: number;
  disk: number;
}

export type QueueNodeView = Pick<FleetNode, "id" | "label" | "online" | "hardware" | "telemetry" | "limits" | "capabilities" | "envVerify" | "caps" | "role">;

export interface NodeEligibilityResult {
  ok: boolean;
  reason: string;
  code?: "offline" | "paused" | "gaming" | "disk" | "cpu" | "ram" | "no-gpu" | "gpu-off" | "vram" | "gpu-temp" | "gpu-busy" | "gpu-leased"
    | "os-mismatch" | "gpu-api" | "env-unverified" | "cross-target" | "door-runner" | "retired-sandbox";
}

export interface DispatchDecision {
  jobId: string;
  nodeId: string;
  nodeLabel: string;
}

export interface DispatchPlan {
  dispatches: DispatchDecision[];
  waitingReasons: Record<string, string>;
}

export interface GpuLeaseActivation {
  leaseId: string;
  nodeId: string;
  nodeLabel: string;
  gpuName: string;
}

export interface GpuLeasePlan {
  activations: GpuLeaseActivation[];
  waitingReasons: Record<string, string>;
}

export const QUEUE_RESOURCE_KINDS: readonly QueueResourceKind[] = ["cpu", "gpu", "disk"];
export const QUEUE_PRIORITIES: readonly QueuePriority[] = ["high", "normal", "low"];
export const QUEUE_PRIORITY_RANK: Record<QueuePriority, number> = { high: 0, normal: 1, low: 2 };
export const DEFAULT_MAX_RETRIES = 3;
export const MAX_RETRIES_LIMIT = 20;
export const MAX_QUEUE_FINISHED = 200;
export const MAX_GPU_LEASES_STOPPED = 64;

export function jobWantsGpu(need: QueueNeed): boolean {
  return need.kind === "gpu" || need.gpu === true;
}

function requestedCores(need: QueueNeed): number {
  if (typeof need.cores === "number" && Number.isFinite(need.cores) && need.cores > 0) {
    return Math.ceil(need.cores);
  }
  return need.kind === "cpu" ? 1 : 0;
}

function requestedRamGb(need: QueueNeed): number {
  return typeof need.ramGb === "number" && Number.isFinite(need.ramGb) && need.ramGb > 0 ? need.ramGb : 0;
}

function requestedDiskGb(need: QueueNeed): number {
  return typeof need.diskGb === "number" && Number.isFinite(need.diskGb) && need.diskGb > 0 ? need.diskGb : 0;
}

function requestedVramGb(need: QueueNeed): number {
  return typeof need.vramGb === "number" && Number.isFinite(need.vramGb) && need.vramGb > 0 ? need.vramGb : 0;
}

function effectiveAllowedCores(node: QueueNodeView, need: QueueNeed): number {
  if (node.limits.maxCores < 1) return 0;
  if (need.kind === "cpu" && node.limits.maxCpuPct === 0) return 0;
  const pct = Number.isFinite(node.limits.maxCpuPct) ? node.limits.maxCpuPct : 100;
  if (pct <= 0) return node.limits.maxCores;
  const pctCores = Math.max(1, Math.floor((Math.max(1, node.hardware.cores) * pct) / 100));
  return Math.min(node.limits.maxCores, pctCores);
}

/**
 * Pure deterministic eligibility check for placing a queued job onto one fleet node.
 * Checks: online, limits.enabled, activeGame, disk floor + requested diskGb, CPU/RAM headroom,
 * and GPU availability (hardware, gpuMode !== "off", VRAM, temperature, idle util, exclusivity vs running GPU jobs and active GPU leases).
 */
export function nodeEligibilityForNeed(
  node: QueueNodeView,
  need: QueueNeed,
  activeJobs: readonly QueueJob[],
  activeGpuLeases: readonly GpuServiceLease[],
): NodeEligibilityResult {
  if (isRetiredSandboxNode(node)) {
    return { ok: false, code: "retired-sandbox", reason: `${node.label} is the removed pc-sandbox` };
  }
  if (!node.online) {
    return { ok: false, code: "offline", reason: `${node.label} is offline` };
  }
  if (!node.limits.enabled) {
    return { ok: false, code: "paused", reason: `${node.label} is paused by owner` };
  }
  if (node.caps?.includes("door-runner") || node.role === "door-runner") {
    return { ok: false, code: "door-runner", reason: `${node.label} is serving doors (doors only; pool jobs stay off the active door runner)` };
  }

  if (need.os || need.gpuApi || need.crossTarget) {
    const caps = nodeCapabilitiesOf(node);
    const crossMatches = need.crossTarget != null && caps.crossTargets.includes(need.crossTarget);
    if (need.os && caps.os !== need.os && !crossMatches) {
      const crossHint = need.crossTarget ? ` or cross target ${need.crossTarget}` : "";
      return { ok: false, code: "os-mismatch", reason: `${node.label} needs OS ${need.os}${crossHint} (has ${caps.os ?? "unknown OS"})` };
    }
    if (need.crossTarget && !crossMatches) {
      return { ok: false, code: "cross-target", reason: `${node.label} does not advertise cross target ${need.crossTarget}` };
    }
    if (need.gpuApi && !caps.gpuApis.includes(need.gpuApi)) {
      return { ok: false, code: "gpu-api", reason: `${node.label} does not advertise GPU API ${need.gpuApi}` };
    }
  }
  if (need.requireEnvVerified) {
    const verified = evaluateEnvGate(node.envVerify);
    if (!verified.ok) return { ok: false, code: "env-unverified", reason: `${node.label}: ${verified.reason}` };
  }

  const wantsGpu = jobWantsGpu(need);
  const t = node.telemetry;

  // Owner gaming blocks GPU work unconditionally and blocks CPU/disk work unless explicitly opted out.
  if (t?.activeGame && (wantsGpu || node.limits.autoPauseOnGame !== false)) {
    return { ok: false, code: "gaming", reason: `Owner gaming on ${node.label}` };
  }

  const runningOnNode = activeJobs.filter((j) => j.status === "running" && j.assignedNodeId === node.id);

  // Disk floor and requested diskGb check (accounting for disk reserved by running jobs on this node).
  const wantDiskGb = requestedDiskGb(need);
  const minFloorGb = Math.max(0, node.limits.minFreeDiskGb ?? 0);
  const requiredDiskGb = Math.max(minFloorGb, wantDiskGb);
  const reservedDiskGb = runningOnNode.reduce((sum, j) => sum + requestedDiskGb(j.need), 0);

  if (t) {
    const effectiveFreeDiskGb = t.diskFreeGb - reservedDiskGb;
    if (t.diskFreeGb < requiredDiskGb || (reservedDiskGb > 0 && effectiveFreeDiskGb < requiredDiskGb)) {
      return {
        ok: false,
        code: "disk",
        reason: `${node.label} has ${Math.max(0, Math.round(effectiveFreeDiskGb))} GB free disk, needs >= ${requiredDiskGb} GB`,
      };
    }
    if (node.limits.maxDiskGb > 0 && t.workspaceUsedGb >= node.limits.maxDiskGb) {
      return {
        ok: false,
        code: "disk",
        reason: `${node.label} workspace (${t.workspaceUsedGb} GB) reached ${node.limits.maxDiskGb} GB limit`,
      };
    }
  } else if (wantDiskGb > 0 && node.hardware.diskTotalGb < wantDiskGb) {
    return {
      ok: false,
      code: "disk",
      reason: `${node.label} disk (${node.hardware.diskTotalGb} GB) below ${wantDiskGb} GB`,
    };
  }

  // CPU headroom check.
  const wantCores = requestedCores(need);
  const allowedCores = effectiveAllowedCores(node, need);
  if (need.kind === "cpu" && allowedCores < 1) {
    return { ok: false, code: "cpu", reason: `${node.label} CPU limit is 0` };
  }
  if (wantCores > 0) {
    const usedCores = runningOnNode.reduce((sum, j) => sum + requestedCores(j.need), 0);
    if (usedCores + wantCores > allowedCores) {
      return {
        ok: false,
        code: "cpu",
        reason: `${node.label} CPU busy (${usedCores}/${allowedCores} cores used, needs ${wantCores})`,
      };
    }
  }

  // RAM headroom check (slider budget + live free RAM).
  const allowedRamGb = effectiveRamGb(node.limits, node.hardware.ramTotalGb);
  if (allowedRamGb < 1) {
    return { ok: false, code: "ram", reason: `${node.label} RAM limit is 0 GB` };
  }
  const wantRamGb = requestedRamGb(need);
  if (wantRamGb > 0) {
    const usedRamGb = runningOnNode.reduce((sum, j) => sum + requestedRamGb(j.need), 0);
    if (usedRamGb + wantRamGb > allowedRamGb) {
      return {
        ok: false,
        code: "ram",
        reason: `${node.label} RAM busy (${usedRamGb}/${allowedRamGb} GB used, needs ${wantRamGb} GB)`,
      };
    }
    if (t && t.ramFreeGb < wantRamGb) {
      return {
        ok: false,
        code: "ram",
        reason: `${node.label} has ${t.ramFreeGb} GB free RAM, needs ${wantRamGb} GB`,
      };
    }
  }

  // GPU checks + strict exclusivity against running GPU jobs and active/yielding GPU service leases.
  if (wantsGpu) {
    if (!node.hardware.gpuName || node.hardware.vramTotalGb <= 0) {
      return { ok: false, code: "no-gpu", reason: `${node.label} has no GPU` };
    }
    if (node.limits.gpuMode === "off") {
      return { ok: false, code: "gpu-off", reason: `GPU disabled on ${node.label}` };
    }
    const allowedVramGb = effectiveVramGb(node.limits, node.hardware.vramTotalGb);
    const wantVramGb = requestedVramGb(need);
    if (allowedVramGb < 1 || (wantVramGb > 0 && allowedVramGb < wantVramGb)) {
      return {
        ok: false,
        code: "vram",
        reason: `${node.label} VRAM limit (${allowedVramGb} GB) below ${Math.max(1, wantVramGb)} GB`,
      };
    }
    if (t && wantVramGb > 0 && node.hardware.vramTotalGb - t.vramUsedGb < wantVramGb) {
      return {
        ok: false,
        code: "vram",
        reason: `${node.label} free VRAM (${Math.max(0, Number((node.hardware.vramTotalGb - t.vramUsedGb).toFixed(1)))} GB) below ${wantVramGb} GB`,
      };
    }
    const maxTempC = node.limits.maxGpuTempC ?? GPU_TEMP_RANGE.default;
    if (t?.gpuTempC != null && t.gpuTempC >= maxTempC) {
      return {
        ok: false,
        code: "gpu-temp",
        reason: `GPU over temp on ${node.label} (${t.gpuTempC}°C >= ${maxTempC}°C)`,
      };
    }
    const runningGpuJob = runningOnNode.find((j) => jobWantsGpu(j.need));
    if (runningGpuJob) {
      return {
        ok: false,
        code: "gpu-busy",
        reason: `GPU busy on ${node.label} (${runningGpuJob.id})`,
      };
    }
    const activeLease = activeGpuLeases.find(
      (l) => l.nodeId === node.id && (l.status === "active" || l.status === "yielding"),
    );
    if (activeLease) {
      return {
        ok: false,
        code: "gpu-leased",
        reason: `GPU leased on ${node.label} by ${activeLease.lesseeHost}`,
      };
    }
    if (node.limits.gpuMode === "idle" && t && t.gpuUtilPct >= 35) {
      return {
        ok: false,
        code: "gpu-busy",
        reason: `GPU busy on ${node.label} (${t.gpuUtilPct}%)`,
      };
    }
  }

  return { ok: true, reason: "eligible" };
}

/** Eligibility check for activating a GPU service lease on a node (shares exact GPU exclusivity & safety checks). */
export function nodeEligibilityForGpuLease(
  node: QueueNodeView,
  lease: Pick<GpuServiceLease, "nodeId" | "vramGb">,
  activeJobs: readonly QueueJob[],
  activeGpuLeases: readonly GpuServiceLease[],
): NodeEligibilityResult {
  return nodeEligibilityForNeed(
    node,
    { kind: "gpu", gpu: true, vramGb: lease.vramGb > 0 ? lease.vramGb : undefined },
    activeJobs,
    activeGpuLeases,
  );
}

/** Produces one concise, honest waitingReason from per-node rejections. */
export function summarizeWaitingReasons(
  rejections: readonly NodeEligibilityResult[],
  need: QueueNeed,
): string {
  if (rejections.length === 0) return "No nodes connected";
  if (rejections.length === 1) return rejections[0].reason;

  // For GPU jobs, prefer reasons from GPU-capable nodes over "has no GPU" nodes.
  const relevant = jobWantsGpu(need)
    ? rejections.filter((r) => r.code !== "no-gpu")
    : rejections;
  const pool = relevant.length > 0 ? relevant : rejections;

  if (need.diskGb && need.diskGb > 0 && pool.every((r) => r.code === "disk")) {
    return `No node with >= ${need.diskGb} GB free disk`;
  }

  // Prefer online-node reasons (gaming, busy, leased, temp, disk, cpu, ram, paused) over offline.
  const onlineReasons = pool.filter((r) => r.code !== "offline");
  const chosen = onlineReasons.length > 0 ? onlineReasons : pool;
  if (chosen.length === 1) return chosen[0].reason;

  const unique = Array.from(new Set(chosen.map((r) => r.reason)));
  return unique.slice(0, 2).join("; ");
}

/**
 * Pure deterministic dispatch planner:
 * - Orders queued jobs by priority (`high` > `normal` > `low`), FIFO within each priority.
 * - Never double-claims an exclusive GPU node or oversubscribes CPU/RAM/Disk within one sweep.
 * - Computes an honest `waitingReason` for every queued job that could not be dispatched.
 */
export function pickDispatchable(
  queue: readonly QueueJob[],
  nodes: readonly QueueNodeView[],
  activeGpuLeases: readonly GpuServiceLease[],
): DispatchPlan {
  const projectedRunning: QueueJob[] = queue.filter((j) => j.status === "running");
  const queued = queue
    .map((job, idx) => ({ job, idx }))
    .filter(({ job }) => job.status === "queued")
    .sort(
      (a, b) =>
        QUEUE_PRIORITY_RANK[a.job.priority] - QUEUE_PRIORITY_RANK[b.job.priority] ||
        a.job.createdAt.localeCompare(b.job.createdAt) ||
        a.idx - b.idx,
    );

  const dispatches: DispatchDecision[] = [];
  const waitingReasons: Record<string, string> = {};

  for (const { job } of queued) {
    const candidates = job.targetNodeId
      ? nodes.filter((n) => n.id === job.targetNodeId)
      : nodes;

    if (job.targetNodeId && candidates.length === 0) {
      waitingReasons[job.id] = `Target node "${job.targetNodeId}" not found`;
      continue;
    }

    let picked: QueueNodeView | null = null;
    const rejections: NodeEligibilityResult[] = [];
    for (const node of candidates) {
      const check = nodeEligibilityForNeed(node, job.need, projectedRunning, activeGpuLeases);
      if (check.ok) {
        picked = node;
        break;
      }
      rejections.push(check);
    }

    if (picked) {
      dispatches.push({ jobId: job.id, nodeId: picked.id, nodeLabel: picked.label });
      projectedRunning.push({
        ...job,
        status: "running",
        assignedNodeId: picked.id,
        assignedNodeLabel: picked.label,
      });
    } else {
      waitingReasons[job.id] = summarizeWaitingReasons(rejections, job.need);
    }
  }

  return { dispatches, waitingReasons };
}

/**
 * Pure deterministic GPU service lease activation planner:
 * - Processes queued GPU leases in FIFO order (`createdAt`, then array index).
 * - Never double-claims an exclusive GPU node against running GPU jobs or already-active/newly-activated leases.
 * - Computes an honest `waitingReason` for every queued lease that remains queued.
 */
export function pickActivatableGpuLeases(
  leases: readonly GpuServiceLease[],
  nodes: readonly QueueNodeView[],
  activeJobs: readonly QueueJob[],
): GpuLeasePlan {
  const projectedLeases: GpuServiceLease[] = leases.filter(
    (l) => l.status === "active" || l.status === "yielding",
  );
  const queued = leases
    .map((lease, idx) => ({ lease, idx }))
    .filter(({ lease }) => lease.status === "queued")
    .sort((a, b) => a.lease.createdAt.localeCompare(b.lease.createdAt) || a.idx - b.idx);

  const activations: GpuLeaseActivation[] = [];
  const waitingReasons: Record<string, string> = {};

  for (const { lease } of queued) {
    const pinnedId = lease.nodeId.trim();
    const candidates = pinnedId ? nodes.filter((n) => n.id === pinnedId) : nodes;

    if (pinnedId && candidates.length === 0) {
      waitingReasons[lease.id] = `Target GPU node "${pinnedId}" not found`;
      continue;
    }

    let picked: QueueNodeView | null = null;
    const rejections: NodeEligibilityResult[] = [];
    for (const node of candidates) {
      const check = nodeEligibilityForGpuLease(node, lease, activeJobs, projectedLeases);
      if (check.ok) {
        picked = node;
        break;
      }
      rejections.push(check);
    }

    if (picked) {
      const gpuName = picked.hardware.gpuName ?? "";
      activations.push({
        leaseId: lease.id,
        nodeId: picked.id,
        nodeLabel: picked.label,
        gpuName,
      });
      projectedLeases.push({
        ...lease,
        nodeId: picked.id,
        nodeLabel: picked.label,
        gpuName,
        status: "active",
      });
    } else {
      waitingReasons[lease.id] = summarizeWaitingReasons(rejections, {
        kind: "gpu",
        gpu: true,
        vramGb: lease.vramGb > 0 ? lease.vramGb : undefined,
      });
    }
  }

  return { activations, waitingReasons };
}

/**
 * Transitions a preempted running job (e.g. exit 75 or game start) back to `queued`,
 * or to `failed` once `attempts > maxRetries`. Pure function: returns a new QueueJob.
 */
export function requeuePreempted(
  job: QueueJob,
  reason: string,
  nowIso = new Date().toISOString(),
): QueueJob {
  const attempts = job.attempts + 1;
  const exhausted = attempts > job.maxRetries;
  const cleanReason = reason.trim() || "Preempted (exit 75)";
  return {
    ...job,
    attempts,
    status: exhausted ? "failed" : "queued",
    assignedNodeId: null,
    assignedNodeLabel: null,
    startedAt: null,
    waitingReason: exhausted ? null : cleanReason,
    exitCode: 75,
    lastError: cleanReason,
    finishedAt: exhausted ? nowIso : null,
  };
}

/** Counts active queue depth (queued, running, and active jobs per resource class). */
export function computeQueueSummary(jobs: Iterable<QueueJob>): QueueSummary {
  let queued = 0;
  let running = 0;
  let cpu = 0;
  let gpu = 0;
  let disk = 0;
  for (const j of jobs) {
    if (j.status !== "queued" && j.status !== "running") continue;
    if (j.status === "queued") queued++;
    else running++;
    if (j.need.kind === "gpu") gpu++;
    else if (j.need.kind === "disk") disk++;
    else cpu++;
  }
  return { queued, running, cpu, gpu, disk };
}

/** Stable display order: running first, then queued (priority + FIFO), then finished (newest first). */
export function sortQueueJobs(jobs: Iterable<QueueJob>): QueueJob[] {
  const statusOrder: Record<QueueStatus, number> = {
    running: 0,
    queued: 1,
    failed: 2,
    succeeded: 3,
    cancelled: 4,
  };
  return Array.from(jobs).sort((a, b) => {
    const sDiff = statusOrder[a.status] - statusOrder[b.status];
    if (sDiff !== 0) return sDiff;
    if (a.status === "queued") {
      return QUEUE_PRIORITY_RANK[a.priority] - QUEUE_PRIORITY_RANK[b.priority] || a.createdAt.localeCompare(b.createdAt);
    }
    if (a.status === "running") {
      return (a.startedAt ?? a.createdAt).localeCompare(b.startedAt ?? b.createdAt);
    }
    return (b.finishedAt ?? b.createdAt).localeCompare(a.finishedAt ?? a.createdAt);
  });
}

/** Stable display order for GPU service leases: active/yielding first, then queued FIFO, then stopped newest-first. */
export function sortGpuLeases(leases: Iterable<GpuServiceLease>): GpuServiceLease[] {
  const statusOrder: Record<GpuLeaseStatus, number> = {
    active: 0,
    yielding: 1,
    queued: 2,
    stopped: 3,
  };
  return Array.from(leases).sort((a, b) => {
    const sDiff = statusOrder[a.status] - statusOrder[b.status];
    if (sDiff !== 0) return sDiff;
    if (a.status === "stopped") {
      return (b.stoppedAt ?? b.createdAt).localeCompare(a.stoppedAt ?? a.createdAt);
    }
    return a.createdAt.localeCompare(b.createdAt);
  });
}

/** Keeps all queued/running jobs and bounds finished job history so `queue:v1` stays compact. */
export function pruneQueueJobs(jobs: Map<string, QueueJob>, maxFinished = MAX_QUEUE_FINISHED): void {
  const finished: QueueJob[] = [];
  for (const j of jobs.values()) {
    if (j.status !== "queued" && j.status !== "running") finished.push(j);
  }
  if (finished.length <= maxFinished) return;
  finished.sort((a, b) => (b.finishedAt ?? b.createdAt).localeCompare(a.finishedAt ?? a.createdAt));
  for (let i = maxFinished; i < finished.length; i++) {
    jobs.delete(finished[i].id);
  }
}

/** Keeps all active/yielding/queued GPU leases and bounds stopped history so `gpu-leases:v1` stays compact. */
export function pruneGpuLeases(leases: Map<string, GpuServiceLease>, maxStopped = MAX_GPU_LEASES_STOPPED): void {
  const stopped: GpuServiceLease[] = [];
  for (const l of leases.values()) {
    if (l.status === "stopped") stopped.push(l);
  }
  if (stopped.length <= maxStopped) return;
  stopped.sort((a, b) => (b.stoppedAt ?? b.createdAt).localeCompare(a.stoppedAt ?? a.createdAt));
  for (let i = maxStopped; i < stopped.length; i++) {
    leases.delete(stopped[i].id);
  }
}

export interface NormalizedEnqueueInput {
  cmd: string;
  cwd: string | null;
  repo: string | null;
  need: QueueNeed;
  priority: QueuePriority;
  maxRetries: number;
  requestedBy: string;
  targetNodeId: string | null;
}

export function normalizeQueueNeed(raw: unknown): { need: QueueNeed } | { error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { error: "need must be an object with kind: cpu | gpu | disk" };
  }
  const r = raw as Record<string, unknown>;
  if (typeof r.kind !== "string" || !QUEUE_RESOURCE_KINDS.includes(r.kind as QueueResourceKind)) {
    return { error: `need.kind must be one of ${QUEUE_RESOURCE_KINDS.join(", ")}` };
  }
  const optNum = (name: string, max: number): number | undefined | { error: string } => {
    const v = r[name];
    if (v === undefined || v === null) return undefined;
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > max) {
      return { error: `need.${name} must be a number between 0 and ${max}` };
    }
    return v;
  };
  const cores = optNum("cores", 1024);
  const ramGb = optNum("ramGb", 16384);
  const vramGb = optNum("vramGb", 1024);
  const diskGb = optNum("diskGb", 100_000);
  for (const x of [cores, ramGb, vramGb, diskGb]) {
    if (typeof x === "object" && x !== null && "error" in x) return x;
  }
  if (r.gpu !== undefined && typeof r.gpu !== "boolean") {
    return { error: "need.gpu must be true or false" };
  }
  const os = normalizeOs(r.os);
  if (r.os !== undefined && !os) return { error: "need.os must be linux, windows, or darwin" };
  const [gpuApi] = normalizeGpuApis([r.gpuApi]);
  if (r.gpuApi !== undefined && !gpuApi) return { error: `need.gpuApi must be one of ${GPU_APIS.join(", ")}` };
  if (r.requireEnvVerified !== undefined && typeof r.requireEnvVerified !== "boolean") {
    return { error: "need.requireEnvVerified must be true or false" };
  }
  const [crossTarget] = normalizeCrossTargets([r.crossTarget]);
  if (r.crossTarget !== undefined && !crossTarget) return { error: "need.crossTarget must be a target triple" };
  const kind = r.kind as QueueResourceKind;
  const need: QueueNeed = {
    kind,
    ...(os ? { os } : {}),
    ...(gpuApi ? { gpuApi } : {}),
    ...(typeof r.requireEnvVerified === "boolean" ? { requireEnvVerified: r.requireEnvVerified } : {}),
    ...(crossTarget ? { crossTarget } : {}),
  };
  if (typeof cores === "number" && cores > 0) need.cores = Math.ceil(cores);
  if (typeof ramGb === "number" && ramGb > 0) need.ramGb = ramGb;
  if (kind === "gpu" || r.gpu === true) need.gpu = true;
  if (typeof vramGb === "number" && vramGb > 0) need.vramGb = vramGb;
  if (typeof diskGb === "number" && diskGb > 0) need.diskGb = diskGb;
  return { need };
}

export function normalizeEnqueueInput(raw: unknown): { input: NormalizedEnqueueInput } | { error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { error: "Send a JSON object" };
  }
  const r = raw as Record<string, unknown>;
  const cmd = typeof r.cmd === "string" ? r.cmd.trim() : "";
  if (!cmd) return { error: "cmd is required" };
  if (cmd.length > 4000) return { error: "cmd is too long (max 4000 chars)" };

  const needRes = normalizeQueueNeed(r.need);
  if ("error" in needRes) return needRes;

  let priority: QueuePriority = "normal";
  if (r.priority !== undefined && r.priority !== null) {
    if (typeof r.priority !== "string" || !QUEUE_PRIORITIES.includes(r.priority as QueuePriority)) {
      return { error: `priority must be one of ${QUEUE_PRIORITIES.join(", ")}` };
    }
    priority = r.priority as QueuePriority;
  }

  let maxRetries = DEFAULT_MAX_RETRIES;
  if (r.maxRetries !== undefined && r.maxRetries !== null) {
    if (typeof r.maxRetries !== "number" || !Number.isInteger(r.maxRetries) || r.maxRetries < 0 || r.maxRetries > MAX_RETRIES_LIMIT) {
      return { error: `maxRetries must be an integer between 0 and ${MAX_RETRIES_LIMIT}` };
    }
    maxRetries = r.maxRetries;
  }

  const cwd = typeof r.cwd === "string" && r.cwd.trim() ? r.cwd.trim().slice(0, 500) : null;
  const repo = typeof r.repo === "string" && r.repo.trim() ? r.repo.trim().slice(0, 120) : null;
  const requestedBy = typeof r.requestedBy === "string" && r.requestedBy.trim() ? r.requestedBy.trim().slice(0, 120) : "admin";
  const targetNodeId = typeof r.targetNodeId === "string" && r.targetNodeId.trim() ? r.targetNodeId.trim().slice(0, 80) : null;

  return {
    input: {
      cmd,
      cwd,
      repo,
      need: needRes.need,
      priority,
      maxRetries,
      requestedBy,
      targetNodeId,
    },
  };
}

export interface NormalizedGpuLeaseInput {
  nodeId: string | null;
  lesseeHost: string;
  serviceCmd: string;
  localPort: number;
  remotePort: number;
  vramGb: number;
}

export function normalizeGpuLeaseInput(raw: unknown): { input: NormalizedGpuLeaseInput } | { error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { error: "Send a JSON object" };
  }
  const r = raw as Record<string, unknown>;
  const lesseeHost = typeof r.lesseeHost === "string" ? r.lesseeHost.trim() : "";
  if (!lesseeHost) return { error: "lesseeHost is required" };
  if (lesseeHost.length > 120) return { error: "lesseeHost is too long" };

  const serviceCmd = typeof r.serviceCmd === "string" ? r.serviceCmd.trim() : "";
  if (!serviceCmd) return { error: "serviceCmd is required" };
  if (serviceCmd.length > 2000) return { error: "serviceCmd is too long" };

  const localPort = r.localPort;
  if (typeof localPort !== "number" || !Number.isInteger(localPort) || localPort < 1 || localPort > 65535) {
    return { error: "localPort must be an integer between 1 and 65535" };
  }
  const remotePortRaw = r.remotePort ?? localPort;
  if (typeof remotePortRaw !== "number" || !Number.isInteger(remotePortRaw) || remotePortRaw < 1 || remotePortRaw > 65535) {
    return { error: "remotePort must be an integer between 1 and 65535" };
  }
  const vramRaw = r.vramGb ?? 0;
  if (typeof vramRaw !== "number" || !Number.isFinite(vramRaw) || vramRaw < 0 || vramRaw > 1024) {
    return { error: "vramGb must be a number between 0 and 1024" };
  }
  const nodeId = typeof r.nodeId === "string" && r.nodeId.trim() ? r.nodeId.trim().slice(0, 80) : null;

  return {
    input: {
      nodeId,
      lesseeHost,
      serviceCmd,
      localPort,
      remotePort: remotePortRaw,
      vramGb: vramRaw,
    },
  };
}
