// Concurrent model test (Tear, concurrency: 2) for FleetHub's durable queue & GPU service lease scheduler.
import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import {
  computeQueueSummary,
  jobWantsGpu,
  nodeEligibilityForNeed,
  pickActivatableGpuLeases,
  pickDispatchable,
  requeuePreempted,
  type GpuServiceLease,
  type QueueJob,
  type QueueNeed,
  type QueueNodeView,
  type QueuePriority,
  type QueueResourceKind,
  QUEUE_PRIORITY_RANK,
} from "./queue";
import { defaultLimits, GPU_TEMP_RANGE, type EnvVerifyStatus } from "./types";

type NodeId = "gpu-box" | "cpu-box";
type CapabilityNeed = Pick<QueueNeed, "os" | "gpuApi" | "requireEnvVerified" | "crossTarget">;

type Act =
  | { op: "enqueue"; kind: QueueResourceKind; priority: QueuePriority; cores?: number; diskGb?: number; vramGb?: number; maxRetries: number; capabilities?: CapabilityNeed }
  | { op: "promote"; jobId: string }
  | { op: "cancel"; jobId: string }
  | { op: "preempt75"; jobId: string }
  | { op: "complete"; jobId: string; ok: boolean }
  | { op: "createLease"; lesseeHost: string; vramGb: number }
  | { op: "yieldLease"; leaseId: string }
  | { op: "setGame"; nodeId: "gpu-box"; active: boolean }
  | { op: "setVerified"; nodeId: NodeId; verified: boolean }
  | { op: "setPaused"; nodeId: NodeId; paused: boolean }
  | { op: "setOverTemp"; nodeId: "gpu-box"; hot: boolean }
  | { op: "setDisk"; nodeId: NodeId; freeGb: number };

type Reply =
  | { op: "enqueue"; job: QueueJob }
  | { op: "promote"; job: QueueJob | null }
  | { op: "cancel"; job: QueueJob | null }
  | { op: "preempt75"; job: QueueJob | null }
  | { op: "complete"; job: QueueJob | null }
  | { op: "createLease"; lease: GpuServiceLease }
  | { op: "yieldLease"; lease: GpuServiceLease | null }
  | { op: "nodeChange"; nodeId: NodeId };

interface Snap {
  jobs: QueueJob[];
  leases: GpuServiceLease[];
  nodes: QueueNodeView[];
  priorityViolations: string[];
  eligibilityViolations: string[];
  gamingPreemptions: { before: QueueJob; after: QueueJob }[];
}

interface TestState {
  enqueuedIds: string[];
  cancelledIds: string[];
  yieldedLeaseIds: string[];
}

const VERIFIED: EnvVerifyStatus = {
  ok: true, digest: null, passed: 1, total: 1, failed: [], checkedAt: "2026-12-10T00:00:00.000Z",
};
const WINDOWS_GNU = "x86_64-pc-windows-gnu";

function makeInitialNodes(): Map<NodeId, QueueNodeView> {
  const gpuHw = {
    hostname: "gpu-box",
    platform: "win32",
    arch: "x64",
    cores: 8,
    ramTotalGb: 32,
    diskTotalGb: 500,
    gpuName: "RTX 3070",
    vramTotalGb: 8,
  };
  const cpuHw = {
    hostname: "cpu-box",
    platform: "linux",
    arch: "x64",
    cores: 8,
    ramTotalGb: 32,
    diskTotalGb: 500,
    gpuName: null,
    vramTotalGb: 0,
  };
  const gpuLimits = { ...defaultLimits(gpuHw), maxCores: 4, maxRamGb: 16, minFreeDiskGb: 10, maxGpuTempC: 75, maxCpuPct: 100 };
  const cpuLimits = { ...defaultLimits(cpuHw), maxCores: 4, maxRamGb: 16, minFreeDiskGb: 10, maxCpuPct: 100 };

  const gpuNode: QueueNodeView = {
    id: "gpu-box",
    label: "Workstation",
    online: true,
    hardware: gpuHw,
    capabilities: { os: "windows", gpuApis: ["cuda", "d3d12"] },
    envVerify: VERIFIED,
    limits: gpuLimits,
    telemetry: {
      cpuPct: 10,
      ramFreeGb: 24,
      diskFreeGb: 30,
      workspaceUsedGb: 1,
      gpuUtilPct: 5,
      vramUsedGb: 0.5,
      gpuTempC: 48,
      activeGame: null,
      activeJobs: [],
      updatedAt: "2026-12-10T00:00:00.000Z",
    },
  };
  const cpuNode: QueueNodeView = {
    id: "cpu-box",
    label: "DevBox",
    online: true,
    hardware: cpuHw,
    capabilities: { os: "linux", gpuApis: ["vulkan"], gpuSoftware: true, crossTargets: [WINDOWS_GNU] },
    limits: cpuLimits,
    telemetry: {
      cpuPct: 12,
      ramFreeGb: 24,
      diskFreeGb: 25,
      workspaceUsedGb: 1,
      gpuUtilPct: 0,
      vramUsedGb: 0,
      gpuTempC: null,
      activeGame: null,
      activeJobs: [],
      updatedAt: "2026-12-10T00:00:00.000Z",
    },
  };
  return new Map<NodeId, QueueNodeView>([
    ["cpu-box", cpuNode],
    ["gpu-box", gpuNode],
  ]);
}

class QueueSchedulerApp {
  private readonly nodes = makeInitialNodes();
  private readonly jobs = new Map<string, QueueJob>();
  private readonly leases = new Map<string, GpuServiceLease>();
  private readonly priorityViolations: string[] = [];
  private readonly eligibilityViolations: string[] = [];
  private readonly gamingPreemptions: Snap["gamingPreemptions"] = [];
  private tick = 0;
  private nextJob = 1;
  private nextLease = 1;

  private nowIso(): string {
    const ms = Date.UTC(2026, 11, 10, 0, 0, 0) + this.tick++ * 1000;
    return new Date(ms).toISOString();
  }

  private nodeList(): QueueNodeView[] {
    return Array.from(this.nodes.values());
  }

  private dispatch(): void {
    const now = this.nowIso();
    const nodes = this.nodeList();
    const allJobsBefore = Array.from(this.jobs.values(), (j) => ({ ...j }));
    const allLeasesBefore = Array.from(this.leases.values(), (l) => ({ ...l }));

    const plan = pickDispatchable(allJobsBefore, nodes, allLeasesBefore);

    // Verify priority ordering and node safety for every dispatch decision.
    const simRunning = allJobsBefore.filter((j) => j.status === "running");
    const dispatchedIds = new Set(plan.dispatches.map((d) => d.jobId));
    const remainingQueuedBefore = allJobsBefore.filter((j) => j.status === "queued" && !dispatchedIds.has(j.id));

    for (const d of plan.dispatches) {
      const job = this.jobs.get(d.jobId);
      const node = this.nodes.get(d.nodeId as NodeId);
      if (!job || !node) continue;

      // Must never dispatch onto offline, paused, gaming, over-temp, or low-disk node.
      const t = node.telemetry;
      const requiredDisk = Math.max(node.limits.minFreeDiskGb, job.need.diskGb ?? 0);
      if (!node.online) this.eligibilityViolations.push(`${job.id} dispatched to offline ${node.id}`);
      if (!node.limits.enabled) this.eligibilityViolations.push(`${job.id} dispatched to paused ${node.id}`);
      if (t?.activeGame) this.eligibilityViolations.push(`${job.id} dispatched to gaming ${node.id}`);
      const nativeOs = node.id === "gpu-box" ? "windows" : "linux";
      const crossMatch = node.id === "cpu-box" && job.need.crossTarget === WINDOWS_GNU;
      if (job.need.os && job.need.os !== nativeOs && !crossMatch) {
        this.eligibilityViolations.push(`${job.id} requiring ${job.need.os} dispatched to ${nativeOs} ${node.id}`);
      }
      if (job.need.crossTarget && !crossMatch) {
        this.eligibilityViolations.push(`${job.id} requiring ${job.need.crossTarget} dispatched to ${node.id} without that toolchain`);
      }
      const apis = node.id === "gpu-box" ? ["cuda", "d3d12"] : ["vulkan"];
      if (job.need.gpuApi && !apis.includes(job.need.gpuApi)) {
        this.eligibilityViolations.push(`${job.id} requiring ${job.need.gpuApi} dispatched to ${node.id} without that API`);
      }
      if (job.need.requireEnvVerified && node.envVerify?.ok !== true) {
        this.eligibilityViolations.push(`${job.id} dispatched to unverified ${node.id}`);
      }
      if (t && t.diskFreeGb < requiredDisk) {
        this.eligibilityViolations.push(`${job.id} dispatched to low-disk ${node.id} (${t.diskFreeGb} < ${requiredDisk})`);
      }
      if (jobWantsGpu(job.need)) {
        const maxTemp = node.limits.maxGpuTempC ?? GPU_TEMP_RANGE.default;
        if (t?.gpuTempC != null && t.gpuTempC >= maxTemp) {
          this.eligibilityViolations.push(`${job.id} dispatched to over-temp ${node.id} (${t.gpuTempC} >= ${maxTemp})`);
        }
      }

      // Check that no strictly higher-priority remaining queued job was also eligible on this node at this moment.
      for (const other of remainingQueuedBefore) {
        if (QUEUE_PRIORITY_RANK[other.priority] < QUEUE_PRIORITY_RANK[job.priority]) {
          const checkOther = nodeEligibilityForNeed(node, other.need, simRunning, allLeasesBefore);
          if (checkOther.ok) {
            this.priorityViolations.push(
              `${job.id} (${job.priority}) dispatched to ${node.id} ahead of eligible ${other.id} (${other.priority})`,
            );
          }
        }
      }

      job.status = "running";
      job.assignedNodeId = node.id;
      job.assignedNodeLabel = node.label;
      job.waitingReason = null;
      job.startedAt = now;
      job.finishedAt = null;
      job.exitCode = null;
      simRunning.push({ ...job });
    }

    for (const [jobId, reason] of Object.entries(plan.waitingReasons)) {
      const job = this.jobs.get(jobId);
      if (job && job.status === "queued") job.waitingReason = reason;
    }

    const leasePlan = pickActivatableGpuLeases(
      Array.from(this.leases.values()),
      nodes,
      Array.from(this.jobs.values()),
    );
    for (const act of leasePlan.activations) {
      const lease = this.leases.get(act.leaseId);
      const node = this.nodes.get(act.nodeId as NodeId);
      if (!lease || !node) continue;
      const t = node.telemetry;
      if (!node.online || !node.limits.enabled || t?.activeGame) {
        this.eligibilityViolations.push(`lease ${lease.id} activated on ineligible ${node.id}`);
      }
      const maxTemp = node.limits.maxGpuTempC ?? GPU_TEMP_RANGE.default;
      if (t?.gpuTempC != null && t.gpuTempC >= maxTemp) {
        this.eligibilityViolations.push(`lease ${lease.id} activated on over-temp ${node.id}`);
      }
      lease.nodeId = node.id;
      lease.nodeLabel = node.label;
      lease.gpuName = act.gpuName;
      lease.status = "active";
      lease.waitingReason = null;
      lease.startedAt = now;
      lease.stoppedAt = null;
    }
    for (const [leaseId, reason] of Object.entries(leasePlan.waitingReasons)) {
      const lease = this.leases.get(leaseId);
      if (lease && lease.status === "queued") lease.waitingReason = reason;
    }
  }

  enqueue(a: Extract<Act, { op: "enqueue" }>): Reply {
    const id = `qj-${String(this.nextJob++).padStart(4, "0")}`;
    const need: QueueNeed = {
      kind: a.kind,
      ...(a.cores ? { cores: a.cores } : {}),
      ...(a.diskGb ? { diskGb: a.diskGb } : {}),
      ...(a.kind === "gpu" ? { gpu: true, vramGb: a.vramGb ?? 4 } : {}),
      ...a.capabilities,
    };
    const job: QueueJob = {
      id,
      cmd: `run-${a.kind}-${id}`,
      need,
      priority: a.priority,
      status: "queued",
      attempts: 0,
      maxRetries: a.maxRetries,
      requestedBy: "caller",
      assignedNodeId: null,
      assignedNodeLabel: null,
      waitingReason: null,
      exitCode: null,
      lastError: null,
      createdAt: this.nowIso(),
      startedAt: null,
      finishedAt: null,
    };
    this.jobs.set(id, job);
    this.dispatch();
    return { op: "enqueue", job: { ...this.jobs.get(id)! } };
  }

  promote(jobId: string): Reply {
    const job = this.jobs.get(jobId);
    if (!job) return { op: "promote", job: null };
    if (job.status === "queued") {
      job.priority = "high";
      this.dispatch();
    }
    return { op: "promote", job: { ...this.jobs.get(jobId)! } };
  }

  cancel(jobId: string): Reply {
    const job = this.jobs.get(jobId);
    if (!job) return { op: "cancel", job: null };
    if (job.status === "queued" || job.status === "running") {
      job.status = "cancelled";
      job.waitingReason = null;
      job.finishedAt = this.nowIso();
      this.dispatch();
    }
    return { op: "cancel", job: { ...this.jobs.get(jobId)! } };
  }

  preempt75(jobId: string): Reply {
    const job = this.jobs.get(jobId);
    if (!job || job.status !== "running") return { op: "preempt75", job: job ? { ...job } : null };
    const next = requeuePreempted(job, "Preempted (exit 75)", this.nowIso());
    this.jobs.set(jobId, next);
    this.dispatch();
    return { op: "preempt75", job: { ...this.jobs.get(jobId)! } };
  }

  complete(jobId: string, ok: boolean): Reply {
    const job = this.jobs.get(jobId);
    if (!job || job.status !== "running") return { op: "complete", job: job ? { ...job } : null };
    job.status = ok ? "succeeded" : "failed";
    job.exitCode = ok ? 0 : 1;
    job.waitingReason = null;
    job.finishedAt = this.nowIso();
    this.dispatch();
    return { op: "complete", job: { ...this.jobs.get(jobId)! } };
  }

  createLease(lesseeHost: string, vramGb: number): Reply {
    const id = `gl-${String(this.nextLease++).padStart(4, "0")}`;
    const lease: GpuServiceLease = {
      id,
      nodeId: "",
      nodeLabel: "",
      gpuName: "",
      lesseeHost,
      serviceCmd: "serve-gpu",
      localPort: 8000,
      remotePort: 8000,
      vramGb,
      status: "queued",
      waitingReason: null,
      createdAt: this.nowIso(),
      startedAt: null,
      stoppedAt: null,
    };
    this.leases.set(id, lease);
    this.dispatch();
    return { op: "createLease", lease: { ...this.leases.get(id)! } };
  }

  yieldLease(leaseId: string): Reply {
    const lease = this.leases.get(leaseId);
    if (!lease) return { op: "yieldLease", lease: null };
    if (lease.status !== "stopped") {
      lease.status = "stopped";
      lease.waitingReason = null;
      lease.stoppedAt = this.nowIso();
      this.dispatch();
    }
    return { op: "yieldLease", lease: { ...this.leases.get(leaseId)! } };
  }

  setGame(nodeId: "gpu-box", active: boolean): Reply {
    const node = this.nodes.get(nodeId)!;
    const prev = node.telemetry!.activeGame;
    const next = active ? "TestGame" : null;
    node.telemetry = { ...node.telemetry!, activeGame: next };
    if (!prev && next) {
      const now = this.nowIso();
      for (const [id, j] of this.jobs.entries()) {
        if (j.status === "running" && j.assignedNodeId === nodeId && jobWantsGpu(j.need)) {
          const requeued = requeuePreempted(j, `Owner gaming on ${node.label}`, now);
          this.gamingPreemptions.push({ before: { ...j }, after: { ...requeued } });
          this.jobs.set(id, requeued);
        }
      }
      for (const l of this.leases.values()) {
        if (l.nodeId === nodeId && (l.status === "active" || l.status === "yielding")) {
          l.status = "queued";
          l.nodeId = "";
          l.nodeLabel = "";
          l.gpuName = "";
          l.startedAt = null;
          l.waitingReason = `Owner gaming on ${node.label}`;
        }
      }
    }
    this.dispatch();
    return { op: "nodeChange", nodeId };
  }

  setPaused(nodeId: NodeId, paused: boolean): Reply {
    const node = this.nodes.get(nodeId)!;
    node.limits = { ...node.limits, enabled: !paused };
    if (!paused) this.dispatch();
    return { op: "nodeChange", nodeId };
  }

  setVerified(nodeId: NodeId, verified: boolean): Reply {
    this.nodes.get(nodeId)!.envVerify = verified ? VERIFIED : null;
    if (verified) this.dispatch();
    return { op: "nodeChange", nodeId };
  }

  setOverTemp(nodeId: "gpu-box", hot: boolean): Reply {
    const node = this.nodes.get(nodeId)!;
    node.telemetry = { ...node.telemetry!, gpuTempC: hot ? 82 : 48 };
    if (!hot) this.dispatch();
    return { op: "nodeChange", nodeId };
  }

  setDisk(nodeId: NodeId, freeGb: number): Reply {
    const node = this.nodes.get(nodeId)!;
    node.telemetry = { ...node.telemetry!, diskFreeGb: freeGb };
    this.dispatch();
    return { op: "nodeChange", nodeId };
  }

  snapshot(): Snap {
    return {
      jobs: Array.from(this.jobs.values(), (j) => ({ ...j })),
      leases: Array.from(this.leases.values(), (l) => ({ ...l })),
      nodes: Array.from(this.nodes.values(), (n) => ({
        ...n,
        limits: { ...n.limits },
        telemetry: n.telemetry ? { ...n.telemetry } : null,
      })),
      priorityViolations: [...this.priorityViolations],
      eligibilityViolations: [...this.eligibilityViolations],
      gamingPreemptions: [...this.gamingPreemptions],
    };
  }
}

const hub = host<QueueSchedulerApp, Act, Reply, Snap>({
  open: () => new QueueSchedulerApp(),
  act: (app, a) => {
    switch (a.op) {
      case "enqueue":
        return app.enqueue(a);
      case "promote":
        return app.promote(a.jobId);
      case "cancel":
        return app.cancel(a.jobId);
      case "preempt75":
        return app.preempt75(a.jobId);
      case "complete":
        return app.complete(a.jobId, a.ok);
      case "createLease":
        return app.createLease(a.lesseeHost, a.vramGb);
      case "yieldLease":
        return app.yieldLease(a.leaseId);
      case "setGame":
        return app.setGame(a.nodeId, a.active);
      case "setVerified":
        return app.setVerified(a.nodeId, a.verified);
      case "setPaused":
        return app.setPaused(a.nodeId, a.paused);
      case "setOverTemp":
        return app.setOverTemp(a.nodeId, a.hot);
      case "setDisk":
        return app.setDisk(a.nodeId, a.freeGb);
    }
  },
  observe: (app) => app.snapshot(),
});

export default test<Act, TestState, { hub: typeof hub }>({
  id: "fleet-durable-queue",
  maxSteps: 16,
  concurrency: 2,
  hosts: { hub },
  state: () => ({ enqueuedIds: [], cancelledIds: [], yieldedLeaseIds: [] }),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.hub;
    const items: Choice<Act>[] = [
      choice<Act>({ op: "enqueue", kind: "cpu", priority: "low", cores: 2, maxRetries: 2 }, 2),
      choice<Act>({ op: "enqueue", kind: "cpu", priority: "normal", cores: 2, maxRetries: 2 }, 2),
      choice<Act>({ op: "enqueue", kind: "cpu", priority: "high", cores: 2, maxRetries: 2 }, 2),
      choice<Act>({ op: "enqueue", kind: "gpu", priority: "low", vramGb: 4, maxRetries: 2 }, 2),
      choice<Act>({ op: "enqueue", kind: "gpu", priority: "normal", vramGb: 4, maxRetries: 2 }, 2),
      choice<Act>({ op: "enqueue", kind: "gpu", priority: "high", vramGb: 4, maxRetries: 2 }, 2),
      choice<Act>({ op: "enqueue", kind: "disk", priority: "normal", diskGb: 20, maxRetries: 2 }, 2),
      choice<Act>({ op: "enqueue", kind: "cpu", priority: "normal", maxRetries: 2, capabilities: { os: "windows" } }, 3),
      choice<Act>({ op: "enqueue", kind: "cpu", priority: "normal", maxRetries: 2, capabilities: { gpuApi: "d3d12" } }, 3),
      choice<Act>({ op: "enqueue", kind: "cpu", priority: "high", maxRetries: 2, capabilities: { os: "linux", requireEnvVerified: true } }, 3),
      choice<Act>({ op: "enqueue", kind: "cpu", priority: "normal", maxRetries: 2, capabilities: { os: "windows", gpuApi: "vulkan", crossTarget: WINDOWS_GNU } }, 3),
      choice<Act>({ op: "enqueue", kind: "gpu", priority: "high", maxRetries: 1, capabilities: { os: "windows", gpuApi: "cuda", requireEnvVerified: true } }, 3),
      choice<Act>({ op: "setVerified", nodeId: "cpu-box", verified: true }, 2),
      choice<Act>({ op: "setVerified", nodeId: "gpu-box", verified: false }, 1),
      choice<Act>({ op: "setVerified", nodeId: "gpu-box", verified: true }, 2),
      choice<Act>({ op: "createLease", lesseeHost: "vps-a", vramGb: 4 }, 2),
      choice<Act>({ op: "createLease", lesseeHost: "vps-b", vramGb: 6 }, 2),
      choice<Act>({ op: "setGame", nodeId: "gpu-box", active: true }, 1),
      choice<Act>({ op: "setGame", nodeId: "gpu-box", active: false }, 2),
      choice<Act>({ op: "setPaused", nodeId: "gpu-box", paused: true }, 1),
      choice<Act>({ op: "setPaused", nodeId: "gpu-box", paused: false }, 2),
      choice<Act>({ op: "setOverTemp", nodeId: "gpu-box", hot: true }, 1),
      choice<Act>({ op: "setOverTemp", nodeId: "gpu-box", hot: false }, 2),
      choice<Act>({ op: "setDisk", nodeId: "cpu-box", freeGb: 8 }, 1),
      choice<Act>({ op: "setDisk", nodeId: "cpu-box", freeGb: 30 }, 2),
      choice<Act>({ op: "setDisk", nodeId: "gpu-box", freeGb: 8 }, 1),
      choice<Act>({ op: "setDisk", nodeId: "gpu-box", freeGb: 30 }, 2),
    ];

    for (const j of snap.jobs) {
      if (j.status === "queued") {
        items.push(choice<Act>({ op: "promote", jobId: j.id }, 2));
        items.push(choice<Act>({ op: "cancel", jobId: j.id }, 1));
      } else if (j.status === "running") {
        items.push(choice<Act>({ op: "preempt75", jobId: j.id }, 3));
        items.push(choice<Act>({ op: "complete", jobId: j.id, ok: true }, 2));
        items.push(choice<Act>({ op: "cancel", jobId: j.id }, 1));
      } else if (j.status === "cancelled") {
        // Re-cancelling & re-promoting cancelled jobs exercises idempotency.
        items.push(choice<Act>({ op: "cancel", jobId: j.id }, 1));
        items.push(choice<Act>({ op: "promote", jobId: j.id }, 1));
      }
    }

    for (const l of snap.leases) {
      items.push(choice<Act>({ op: "yieldLease", leaseId: l.id }, l.status === "active" ? 3 : 1));
    }

    return items;
  },
  act(w, a) {
    w.hosts.hub.send(a);
  },
  reply(w, sent, reply) {
    const r = reply as Reply;
    if (r.op === "enqueue") {
      if (!w.state.enqueuedIds.includes(r.job.id)) {
        w.state.enqueuedIds.push(r.job.id);
      }
    }
    if (r.op === "cancel" && r.job && r.job.status === "cancelled") {
      if (!w.state.cancelledIds.includes(r.job.id)) {
        w.state.cancelledIds.push(r.job.id);
      }
    }
    if (r.op === "promote" && r.job && sent.action.op === "promote") {
      if (r.job.status === "queued") {
        expect(r.job.priority, "promote-sets-high").toEqual("high");
      }
    }
    if (r.op === "yieldLease" && r.lease && r.lease.status === "stopped") {
      if (!w.state.yieldedLeaseIds.includes(r.lease.id)) {
        w.state.yieldedLeaseIds.push(r.lease.id);
      }
    }
  },
  check(w) {
    const snap = w.snapshots.hub;

    // 1. High priority always dispatches ahead of normal and low.
    assert(
      snap.priorityViolations.length === 0,
      "high-priority-first",
      snap.priorityViolations.join(" | "),
    );

    // 2. Never dispatches onto gaming, paused, over-temp, or low-disk nodes.
    assert(
      snap.eligibilityViolations.length === 0,
      "never-dispatch-ineligible-node",
      snap.eligibilityViolations.join(" | "),
    );

    for (const { before, after } of snap.gamingPreemptions) {
      expect(after.attempts, "gaming-consumes-one-attempt").toEqual(before.attempts + 1);
      expect(after.assignedNodeId, "gaming-releases-node").toEqual(null);
      expect(after.need, "gaming-keeps-capability-constraints").toEqual(before.need);
      expect(after.status, "gaming-requeues-until-retries-exhausted").toEqual(before.attempts < before.maxRetries ? "queued" : "failed");
    }

    // 3. Never double-claims an exclusive GPU node (across GPU jobs and GPU service leases).
    for (const node of snap.nodes) {
      const gpuJobs = snap.jobs.filter((j) => j.status === "running" && j.assignedNodeId === node.id && jobWantsGpu(j.need));
      const gpuLeases = snap.leases.filter(
        (l) => l.nodeId === node.id && (l.status === "active" || l.status === "yielding"),
      );
      assert(
        gpuJobs.length + gpuLeases.length <= 1,
        "no-gpu-double-claim",
        `${node.id} has ${gpuJobs.length} GPU job(s) and ${gpuLeases.length} active GPU lease(s)`,
      );

      // No GPU job or active GPU lease may remain active while a game is running on that node.
      if (node.telemetry?.activeGame) {
        assert(
          gpuJobs.length === 0 && gpuLeases.length === 0,
          "no-gpu-while-gaming",
          `${node.id} is gaming (${node.telemetry.activeGame}) with ${gpuJobs.length} GPU jobs and ${gpuLeases.length} leases`,
        );
      }
    }

    // 4. Zero dropped or duplicated jobs, and exit 75 retry cap respected.
    const uniqueJobIds = new Set(snap.jobs.map((j) => j.id));
    expect(uniqueJobIds.size, "no-duplicate-jobs").toEqual(snap.jobs.length);
    expect(snap.jobs.length, "no-dropped-jobs").toEqual(w.state.enqueuedIds.length);
    for (const id of w.state.enqueuedIds) {
      assert(uniqueJobIds.has(id), "enqueued-job-present", `missing enqueued job ${id}`);
    }
    for (const j of snap.jobs) {
      assert(
        j.attempts <= j.maxRetries + 1,
        "retry-bound-not-exceeded",
        `${j.id} attempts ${j.attempts} > maxRetries+1 (${j.maxRetries + 1})`,
      );
      if (j.attempts > j.maxRetries) {
        assert(
          j.status === "failed" || j.status === "cancelled",
          "exhausted-retries-terminal",
          `${j.id} has attempts=${j.attempts} > maxRetries=${j.maxRetries} but status=${j.status}`,
        );
      }
      if (j.status === "queued") {
        assert(
          typeof j.waitingReason === "string" && j.waitingReason.length > 0,
          "queued-job-has-waiting-reason",
          `${j.id} is queued with no waitingReason`,
        );
      }
    }

    // 5. Cancel and yield are atomic and idempotent (never resurrected).
    for (const cid of w.state.cancelledIds) {
      const job = snap.jobs.find((j) => j.id === cid);
      assert(job != null && job.status === "cancelled", "cancelled-stays-cancelled", `${cid} changed to ${job?.status}`);
    }
    for (const yid of w.state.yieldedLeaseIds) {
      const lease = snap.leases.find((l) => l.id === yid);
      assert(lease != null && lease.status === "stopped", "yielded-lease-stays-stopped", `${yid} changed to ${lease?.status}`);
    }

    // 6. Queue summary agrees with live queue state.
    const summary = computeQueueSummary(snap.jobs);
    const activeJobs = snap.jobs.filter((j) => j.status === "queued" || j.status === "running");
    expect(summary.queued + summary.running, "summary-active-total").toEqual(activeJobs.length);
    expect(summary.cpu + summary.gpu + summary.disk, "summary-kind-total").toEqual(activeJobs.length);
  },
});
