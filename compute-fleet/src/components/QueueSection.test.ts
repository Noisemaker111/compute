// Unit tests for QueueSection, GpuLeasesSection, QueueSummaryBar, and FleetSnapshot queue/lease helpers:
// resource filtering, status grouping/sorting, empty states, enqueue payload construction, and admin action triggers.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { tabFromLocation } from "../App";
import {
  computeQueueSummary,
  gpuLeasesOf,
  queueStateOf,
  type GpuServiceLease,
  type QueueJob,
} from "../liveTypes";
import {
  availableLeaseActions,
  GpuLeasesSection,
  groupGpuLeases,
} from "./GpuLeasesSection";
import {
  availableJobActions,
  buildEnqueuePayload,
  DEFAULT_ENQUEUE_DRAFT,
  filterQueueJobs,
  formatNeedAsk,
  formatWaitingReason,
  groupQueueJobs,
  queueFilterCounts,
  QueueSection,
  QueueSummaryBar,
} from "./QueueSection";

function makeJob(over: Partial<QueueJob> = {}): QueueJob {
  return {
    id: "j-1",
    cmd: "cargo test --workspace",
    need: { kind: "cpu", cores: 4, ramGb: 8 },
    priority: "normal",
    status: "queued",
    attempts: 0,
    maxRetries: 2,
    requestedBy: "cli",
    createdAt: "2026-12-10T20:00:00.000Z",
    ...over,
  };
}

function makeLease(over: Partial<GpuServiceLease> = {}): GpuServiceLease {
  return {
    id: "lease-1",
    nodeId: "workstation-1",
    nodeLabel: "Local Workstation",
    gpuName: "RTX 4070",
    lesseeHost: "remote-host-1",
    serviceCmd: "llama-server --port 8081",
    localPort: 8081,
    remotePort: 18081,
    vramGb: 6.2,
    status: "active",
    createdAt: "2026-12-10T20:00:00.000Z",
    startedAt: "2026-12-10T20:00:05.000Z",
    ...over,
  };
}

describe("FleetSnapshot additive fallbacks", () => {
  it("degrades cleanly when an older hub omits queue and gpuLeases", () => {
    expect(queueStateOf(undefined)).toEqual({
      jobs: [],
      summary: { queued: 0, running: 0, cpu: 0, gpu: 0, disk: 0 },
    });
    expect(queueStateOf({})).toEqual({
      jobs: [],
      summary: { queued: 0, running: 0, cpu: 0, gpu: 0, disk: 0 },
    });
    expect(gpuLeasesOf(undefined)).toEqual([]);
    expect(gpuLeasesOf({})).toEqual([]);
  });

  it("computes queue summary from active jobs only", () => {
    const summary = computeQueueSummary([
      makeJob({ id: "a", status: "running", need: { kind: "cpu" } }),
      makeJob({ id: "b", status: "queued", need: { kind: "gpu", gpu: true, vramGb: 8 } }),
      makeJob({ id: "c", status: "queued", need: { kind: "disk", diskGb: 50 } }),
      makeJob({ id: "d", status: "succeeded", need: { kind: "cpu" } }),
      makeJob({ id: "e", status: "failed", need: { kind: "gpu", gpu: true } }),
    ]);
    expect(summary).toEqual({ queued: 2, running: 1, cpu: 1, gpu: 1, disk: 1 });
  });

  it("maps #queue hash to the queue tab", () => {
    expect(tabFromLocation("#queue", "/")).toBe("queue");
  });
});

describe("Queue resource filtering and counts", () => {
  const jobs: QueueJob[] = [
    makeJob({ id: "cpu-1", need: { kind: "cpu", cores: 4 } }),
    makeJob({ id: "gpu-1", need: { kind: "gpu", gpu: true, vramGb: 10 } }),
    makeJob({ id: "disk-1", need: { kind: "disk", diskGb: 100 } }),
    makeJob({ id: "cpu-2", need: { kind: "cpu", cores: 2 }, status: "succeeded" }),
  ];

  it("filters by All, CPU, GPU, and Disk", () => {
    expect(filterQueueJobs(jobs, "all").map((j) => j.id)).toEqual(["cpu-1", "gpu-1", "disk-1", "cpu-2"]);
    expect(filterQueueJobs(jobs, "cpu").map((j) => j.id)).toEqual(["cpu-1", "cpu-2"]);
    expect(filterQueueJobs(jobs, "gpu").map((j) => j.id)).toEqual(["gpu-1"]);
    expect(filterQueueJobs(jobs, "disk").map((j) => j.id)).toEqual(["disk-1"]);
  });

  it("returns accurate live filter counts with summary fallback when job list is empty", () => {
    expect(queueFilterCounts(jobs)).toEqual({ all: 4, cpu: 2, gpu: 1, disk: 1 });
    expect(queueFilterCounts([], { queued: 2, running: 1, cpu: 1, gpu: 2, disk: 0 })).toEqual({
      all: 3,
      cpu: 1,
      gpu: 2,
      disk: 0,
    });
  });
});

describe("Queue status grouping and sorting", () => {
  it("puts running jobs first, then queued by priority (high > normal > low) and FIFO, and recent newest first", () => {
    const jobs: QueueJob[] = [
      makeJob({ id: "q-low", status: "queued", priority: "low", createdAt: "2026-12-10T20:01:00Z" }),
      makeJob({ id: "done-old", status: "succeeded", finishedAt: "2026-12-10T19:00:00Z" }),
      makeJob({ id: "q-norm-2", status: "queued", priority: "normal", createdAt: "2026-12-10T20:05:00Z" }),
      makeJob({ id: "run-2", status: "running", startedAt: "2026-12-10T20:03:00Z" }),
      makeJob({ id: "q-high", status: "queued", priority: "high", createdAt: "2026-12-10T20:09:00Z" }),
      makeJob({ id: "fail-new", status: "failed", finishedAt: "2026-12-10T19:45:00Z" }),
      makeJob({ id: "q-norm-1", status: "queued", priority: "normal", createdAt: "2026-12-10T20:02:00Z" }),
      makeJob({ id: "run-1", status: "running", startedAt: "2026-12-10T20:01:00Z" }),
      makeJob({ id: "cancel-mid", status: "cancelled", finishedAt: "2026-12-10T19:20:00Z" }),
    ];
    const { active, recent } = groupQueueJobs(jobs);
    expect(active.map((j) => j.id)).toEqual(["run-1", "run-2", "q-high", "q-norm-1", "q-norm-2", "q-low"]);
    expect(recent.map((j) => j.id)).toEqual(["fail-new", "cancel-mid", "done-old"]);
  });

  it("groups GPU leases into live (active -> yielding -> queued) and stopped (newest first)", () => {
    const leases: GpuServiceLease[] = [
      makeLease({ id: "l-queued", status: "queued", createdAt: "2026-12-10T20:05:00Z" }),
      makeLease({ id: "l-stop-old", status: "stopped", stoppedAt: "2026-12-10T18:00:00Z" }),
      makeLease({ id: "l-yield", status: "yielding", startedAt: "2026-12-10T20:02:00Z" }),
      makeLease({ id: "l-active", status: "active", startedAt: "2026-12-10T20:01:00Z" }),
      makeLease({ id: "l-stop-new", status: "stopped", stoppedAt: "2026-12-10T19:30:00Z" }),
    ];
    const { live, stopped } = groupGpuLeases(leases);
    expect(live.map((l) => l.id)).toEqual(["l-active", "l-yield", "l-queued"]);
    expect(stopped.map((l) => l.id)).toEqual(["l-stop-new", "l-stop-old"]);
  });
});

describe("Enqueue payload construction", () => {
  it("builds CPU payload with optional cores and RAM", () => {
    const res = buildEnqueuePayload({
      ...DEFAULT_ENQUEUE_DRAFT,
      cmd: "  cargo test --release  ",
      kind: "cpu",
      cores: "8",
      ramGb: "16",
      priority: "normal",
    });
    expect(res).toEqual({
      ok: true,
      payload: {
        cmd: "cargo test --release",
        need: { kind: "cpu", cores: 8, ramGb: 16 },
        priority: "normal",
      },
    });
  });

  it("builds GPU payload with gpu:true and VRAM GB", () => {
    const res = buildEnqueuePayload({
      ...DEFAULT_ENQUEUE_DRAFT,
      cmd: "python train.py",
      kind: "gpu",
      vramGb: "10",
      priority: "high",
      requestedBy: "remote-host",
    });
    expect(res).toEqual({
      ok: true,
      payload: {
        cmd: "python train.py",
        need: { kind: "gpu", gpu: true, vramGb: 10 },
        priority: "high",
        requestedBy: "remote-host",
      },
    });
  });

  it.each([
    { os: "windows", gpuApi: "d3d12", expected: { os: "windows", gpuApi: "d3d12" } },
    { os: "linux", gpuApi: "", expected: { os: "linux" } },
    { os: "", gpuApi: "vulkan", expected: { gpuApi: "vulkan" } },
    { os: "", gpuApi: "", expected: {} },
  ] as const)("omits Any targets from the POST payload (OS '$os', API '$gpuApi')", ({ os, gpuApi, expected }) => {
    expect(buildEnqueuePayload({ ...DEFAULT_ENQUEUE_DRAFT, cmd: "cargo test", kind: "gpu", os, gpuApi })).toStrictEqual({
      ok: true,
      payload: { cmd: "cargo test", need: { kind: "gpu", gpu: true, ...expected }, priority: "normal" },
    });
  });

  it("builds Disk payload with Disk GB", () => {
    const res = buildEnqueuePayload({
      ...DEFAULT_ENQUEUE_DRAFT,
      cmd: "zstd -19 archive.tar",
      kind: "disk",
      diskGb: "120",
      priority: "low",
    });
    expect(res).toEqual({
      ok: true,
      payload: {
        cmd: "zstd -19 archive.tar",
        need: { kind: "disk", diskGb: 120 },
        priority: "low",
      },
    });
  });

  it("rejects empty commands and non-positive numeric limits", () => {
    expect(buildEnqueuePayload({ ...DEFAULT_ENQUEUE_DRAFT, cmd: "   " })).toEqual({
      ok: false,
      error: "Enter a command to enqueue.",
    });
    expect(buildEnqueuePayload({ ...DEFAULT_ENQUEUE_DRAFT, cmd: "echo ok", kind: "gpu", vramGb: "0" })).toEqual({
      ok: false,
      error: "VRAM (GB) must be a positive number.",
    });
    expect(buildEnqueuePayload({ ...DEFAULT_ENQUEUE_DRAFT, cmd: "echo ok", kind: "disk", diskGb: "-5" })).toEqual({
      ok: false,
      error: "Disk (GB) must be a positive number.",
    });
  });
});

describe("Admin action eligibility and formatting", () => {
  it("computes promote, cancel, and retry eligibility per job status and role", () => {
    expect(availableJobActions(makeJob({ status: "queued", priority: "normal" }), true)).toEqual(["promote", "cancel"]);
    expect(availableJobActions(makeJob({ status: "queued", priority: "high" }), true)).toEqual(["cancel"]);
    expect(availableJobActions(makeJob({ status: "running", priority: "normal" }), true)).toEqual(["cancel"]);
    expect(availableJobActions(makeJob({ status: "failed" }), true)).toEqual(["retry"]);
    expect(availableJobActions(makeJob({ status: "cancelled" }), true)).toEqual(["retry"]);
    expect(availableJobActions(makeJob({ status: "succeeded" }), true)).toEqual([]);
    expect(availableJobActions(makeJob({ status: "queued", priority: "normal" }), false)).toEqual([]);
  });

  it("computes yield and stop eligibility per GPU lease status and role", () => {
    expect(availableLeaseActions(makeLease({ status: "active" }), true)).toEqual(["yield", "stop"]);
    expect(availableLeaseActions(makeLease({ status: "queued" }), true)).toEqual(["stop"]);
    expect(availableLeaseActions(makeLease({ status: "yielding" }), true)).toEqual(["stop"]);
    expect(availableLeaseActions(makeLease({ status: "stopped" }), true)).toEqual([]);
    expect(availableLeaseActions(makeLease({ status: "active" }), false)).toEqual([]);
  });

  it("formats resource asks and waiting reasons without duplicating prefixes", () => {
    expect(formatNeedAsk({ kind: "cpu", cores: 6, ramGb: 12 })).toBe("6c · 12 GB");
    expect(formatNeedAsk({ kind: "gpu", gpu: true, vramGb: 10 })).toBe("10 GB VRAM");
    expect(formatNeedAsk({ kind: "disk", diskGb: 120 })).toBe("120 GB disk");
    expect(formatWaitingReason("owner gaming")).toBe("Waiting: owner gaming");
    expect(formatWaitingReason("Waiting: owner gaming")).toBe("Waiting: owner gaming");
  });
});

describe("Rendered views and empty states", () => {
  const noop = vi.fn();

  it("renders compact empty states and hides Overview summary bar / compact leases when empty", () => {
    const qHtml = renderToStaticMarkup(
      createElement(QueueSection, {
        jobs: [],
        isAdmin: true,
        onEnqueue: noop,
        onPromote: noop,
        onCancel: noop,
        onRetry: noop,
      }),
    );
    expect(qHtml).toContain("No queued or running jobs.");
    expect(qHtml).toContain("Enqueue job");

    const barHtml = renderToStaticMarkup(
      createElement(QueueSummaryBar, {
        summary: { queued: 0, running: 0, cpu: 0, gpu: 0, disk: 0 },
        onOpenQueue: noop,
      }),
    );
    expect(barHtml).toBe("");

    const leaseEmpty = renderToStaticMarkup(
      createElement(GpuLeasesSection, {
        leases: [],
        isAdmin: true,
        onYield: noop,
        onStop: noop,
      }),
    );
    expect(leaseEmpty).toContain("No active or queued remote GPU leases.");

    const leaseCompactEmpty = renderToStaticMarkup(
      createElement(GpuLeasesSection, {
        leases: [],
        isAdmin: true,
        compact: true,
        onYield: noop,
        onStop: noop,
      }),
    );
    expect(leaseCompactEmpty).toBe("");
  });

  it("renders queued/running/failed jobs with badges, waiting reasons, attempt counts, and admin action triggers", () => {
    const jobs: QueueJob[] = [
      makeJob({
        id: "j-run",
        cmd: "cargo build --release",
        need: { kind: "cpu", cores: 8, ramGb: 16, os: "linux", requireEnvVerified: true },
        status: "running",
        assignedNodeLabel: "Linux Build Box",
        startedAt: "2026-12-10T20:20:00.000Z",
      }),
      makeJob({
        id: "j-gpu",
        cmd: "python eval.py",
        need: { kind: "gpu", gpu: true, vramGb: 10, os: "windows", gpuApi: "d3d12", crossTarget: "aarch64-pc-windows-msvc" },
        priority: "normal",
        status: "queued",
        attempts: 2,
        maxRetries: 3,
        waitingReason: "Waiting: owner gaming",
      }),
      makeJob({
        id: "j-fail",
        cmd: "python train.py",
        need: { kind: "gpu", gpu: true, vramGb: 12 },
        status: "failed",
        attempts: 2,
        maxRetries: 2,
        exitCode: 137,
        lastError: "CUDA out of memory",
        finishedAt: "2026-12-10T19:50:00.000Z",
      }),
    ];

    const html = renderToStaticMarkup(
      createElement(QueueSection, {
        jobs,
        isAdmin: true,
        onEnqueue: noop,
        onPromote: noop,
        onCancel: noop,
        onRetry: noop,
      }),
    );
    expect(html).toContain("Linux Build Box");
    expect(html.match(/<li\b[^>]*data-testid="queue-job-j-run"[\s\S]*?<\/li>/)?.[0]).toMatch(
      /title="Target OS"[^>]*>LINUX<.*title="Requires a verified worker manifest"[^>]*>VERIFIED</,
    );
    expect(html.match(/<li\b[^>]*data-testid="queue-job-j-gpu"[\s\S]*?<\/li>/)?.[0]).toMatch(
      /title="Target OS"[^>]*>WIN<.*title="Required GPU API"[^>]*>D3D12<.*title="Cross-compilation target"[^>]*>aarch64-pc-windows-msvc</,
    );
    expect(html).toContain("Waiting: owner gaming");
    expect(html).toContain("attempt 2/3");
    expect(html).toContain('data-testid="promote-j-gpu"');
    expect(html).toContain('data-testid="cancel-j-run"');
    expect(html).toContain('data-testid="cancel-j-gpu"');
    expect(html).toContain("Recent completed &amp; failed (1)");

    // When only failed jobs exist, recent list is expanded by default and shows Retry
    const failedOnlyHtml = renderToStaticMarkup(
      createElement(QueueSection, {
        jobs: [jobs[2]],
        isAdmin: true,
        onEnqueue: noop,
        onPromote: noop,
        onCancel: noop,
        onRetry: noop,
      }),
    );
    expect(failedOnlyHtml).toContain('data-testid="retry-j-fail"');
    expect(failedOnlyHtml).toContain("CUDA out of memory");
    expect(failedOnlyHtml).toContain("exit 137");
  });

  it("keeps legacy and explicitly unverified requirements free of capability tags", () => {
    const html = renderToStaticMarkup(
      createElement(QueueSection, {
        jobs: [makeJob(), makeJob({ id: "j-unverified", need: { kind: "cpu", requireEnvVerified: false } })],
        isAdmin: false,
        onEnqueue: noop,
        onPromote: noop,
        onCancel: noop,
        onRetry: noop,
      }),
    );
    expect(html).toContain("4c · 8 GB");
    expect(html).not.toMatch(/title="(?:Target OS|Required GPU API|Requires a verified worker manifest|Cross-compilation target)"/);
  });

  it("renders remote GPU leases with ports, hardware, waiting reasons, and Yield/Stop controls", () => {
    const html = renderToStaticMarkup(
      createElement(GpuLeasesSection, {
        leases: [
          makeLease({ id: "l-1", status: "active" }),
          makeLease({
            id: "l-2",
            lesseeHost: "remote-host-2",
            status: "queued",
            localPort: 8082,
            remotePort: 18082,
            waitingReason: "Waiting: owner gaming",
          }),
        ],
        isAdmin: true,
        onYield: noop,
        onStop: noop,
      }),
    );
    expect(html).toContain("remote-host-1");
    expect(html).toContain("Local Workstation");
    expect(html).toContain("RTX 4070");
    expect(html).toContain("localhost:8081 → :18081");
    expect(html).toContain("Waiting: owner gaming");
    expect(html).toContain('data-testid="yield-l-1"');
    expect(html).toContain('data-testid="stop-l-1"');
    expect(html).toContain('data-testid="stop-l-2"');
    expect(html).not.toContain('data-testid="yield-l-2"');
  });

  it("renders Overview QueueSummaryBar when active jobs exist", () => {
    const html = renderToStaticMarkup(
      createElement(QueueSummaryBar, {
        summary: { queued: 3, running: 1, cpu: 2, gpu: 1, disk: 1 },
        onOpenQueue: noop,
      }),
    );
    expect(html).toContain("1 running · 3 queued");
    expect(html).toContain("2 CPU · 1 GPU · 1 Disk");
    expect(html).toContain("Manage queue →");
  });
});
