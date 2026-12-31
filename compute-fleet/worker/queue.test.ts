import { describe, expect, it, vi } from "vitest";
import type { FleetSnapshot, GpuServiceLease, QueueJob, QueueSummary } from "../shared/types";
import {
  BIT_ACTIVE_GAME,
  BIT_CPU_PCT,
  BIT_DISK_FREE_GB,
  BIT_GPU_TEMP_C,
  encodeTelemetryDelta,
} from "../shared/telemetry-wire";
import { FleetHub, type Env } from "./index";
import { nodeEligibilityForNeed, normalizeQueueNeed } from "../shared/queue";
import { defaultLimits, type NodeHardware } from "../shared/types";

const ORIGIN = "https://compute.example.com";
const ADMIN = { Authorization: "Bearer admin-secret" };
const ADMIN_JSON = { ...ADMIN, "Content-Type": "application/json" };

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    ASSETS: { fetch: async () => new Response("asset", { status: 200 }) } as unknown as Fetcher,
    FLEET_HUB: {} as unknown as DurableObjectNamespace,
    ADMIN_TOKEN: "admin-secret",
    JOIN_TOKEN: "join-secret",
    CF_ACCESS_DISABLE: "1",
    ...overrides,
  };
}

function makeMockStorage() {
  const store = new Map<string, unknown>();
  const stats = { get: 0, list: 0, put: 0, delete: 0, putKeys: [] as string[] };
  const storage = {
    async get<T>(key: string): Promise<T | undefined> {
      stats.get++;
      const v = store.get(key);
      return v === undefined ? undefined : (structuredClone(v) as T);
    },
    async put(key: string, val: unknown): Promise<void> {
      stats.put++;
      stats.putKeys.push(key);
      store.set(key, structuredClone(val));
    },
    async delete(key: string): Promise<boolean> {
      stats.delete++;
      return store.delete(key);
    },
    async list<T>(opts?: { prefix?: string }): Promise<Map<string, T>> {
      stats.list++;
      const out = new Map<string, T>();
      for (const [k, v] of store.entries()) {
        if (!opts?.prefix || k.startsWith(opts.prefix)) out.set(k, structuredClone(v) as T);
      }
      return out;
    },
  };
  return { store, storage, stats, state: { storage } as unknown as DurableObjectState };
}

class MockSocket {
  peer: MockSocket | null = null;
  listeners = new Map<string, Array<(ev: { data?: unknown }) => unknown>>();
  received: unknown[] = [];
  closed = false;

  accept() {}
  addEventListener(type: string, fn: (ev: { data?: unknown }) => unknown) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  send(data: unknown) {
    if (!this.peer || this.peer.closed) return;
    this.peer.received.push(data);
    for (const fn of this.peer.listeners.get("message") ?? []) {
      void fn({ data });
    }
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    for (const fn of this.listeners.get("close") ?? []) queueMicrotask(() => void fn({}));
    if (this.peer && !this.peer.closed) {
      this.peer.closed = true;
      for (const fn of this.peer.listeners.get("close") ?? []) queueMicrotask(() => void fn({}));
    }
  }
  parsedMessages(): Array<Record<string, unknown>> {
    return this.received
      .filter((m): m is string => typeof m === "string")
      .map((s) => JSON.parse(s) as Record<string, unknown>);
  }
}

function queueRunId(ws: MockSocket, jobId: string): string {
  const run = ws.parsedMessages().reverse().find((m) => m.type === "run_job" && String(m.jobId).startsWith(`${jobId}:`));
  if (typeof run?.jobId !== "string") throw new Error(`No dispatch for ${jobId}`);
  return run.jobId;
}

async function flushMicrotasks(turns = 12): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

async function withMockWebSockets<T>(fn: () => Promise<T>): Promise<T> {
  const prevWsPair = (globalThis as Record<string, unknown>).WebSocketPair;
  const prevResp = globalThis.Response;

  class FakeWebSocketPair {
    0: MockSocket;
    1: MockSocket;
    constructor() {
      const client = new MockSocket();
      const server = new MockSocket();
      client.peer = server;
      server.peer = client;
      this[0] = client;
      this[1] = server;
    }
  }

  (globalThis as Record<string, unknown>).WebSocketPair = FakeWebSocketPair;
  (globalThis as Record<string, unknown>).Response = class ShimResponse extends prevResp {
    declare readonly webSocket: WebSocket | null;
    constructor(body?: BodyInit | null, init?: ResponseInit & { webSocket?: MockSocket }) {
      if (init?.status === 101) {
        super(null, { status: 200 });
        Object.defineProperty(this, "webSocket", { value: init.webSocket ?? null });
        Object.defineProperty(this, "status", { value: 101 });
      } else {
        super(body, init);
      }
    }
  } as unknown as typeof Response;

  try {
    return await fn();
  } finally {
    (globalThis as Record<string, unknown>).WebSocketPair = prevWsPair;
    (globalThis as Record<string, unknown>).Response = prevResp;
  }
}

async function connectWorker(
  hub: FleetHub,
  opts: {
    id: string;
    label: string;
    cores?: number;
    ramTotalGb?: number;
    diskTotalGb?: number;
    diskFreeGb?: number;
    gpuName?: string | null;
    vramTotalGb?: number;
    gpuTempC?: number | null;
    activeGame?: string | null;
    caps?: string[];
    capabilities?: unknown;
    envVerify?: unknown;
  },
): Promise<MockSocket> {
  const res = (await hub.fetch(
    new Request(`${ORIGIN}/ws/worker?id=${encodeURIComponent(opts.id)}&token=join-secret`, {
      headers: { Upgrade: "websocket" },
    }),
  )) as unknown as { status: number; webSocket: MockSocket };
  expect(res.status).toBe(101);
  const ws = res.webSocket;
  ws.send(
    JSON.stringify({
      type: "hello",
      label: opts.label,
      hardware: {
        hostname: opts.id,
        platform: opts.gpuName ? "win32" : "linux",
        arch: "x64",
        cores: opts.cores ?? 8,
        ramTotalGb: opts.ramTotalGb ?? 32,
        diskTotalGb: opts.diskTotalGb ?? 500,
        gpuName: opts.gpuName ?? null,
        vramTotalGb: opts.vramTotalGb ?? 0,
      },
      caps: opts.caps ?? ["workspace", "outs", "binary-telemetry"],
      capabilities: opts.capabilities,
      envVerify: opts.envVerify,
      telemetry: {
        cpuPct: 10,
        cpuTempC: 45,
        ramFreeGb: 24,
        diskFreeGb: opts.diskFreeGb ?? 40,
        workspaceUsedGb: 0,
        gpuUtilPct: 4,
        vramUsedGb: 0.4,
        gpuTempC: opts.gpuTempC ?? (opts.gpuName ? 46 : null),
        frameDrops: 0,
        wakeP99Ms: 0.5,
        activeGame: opts.activeGame ?? null,
        activeJobs: [],
        updatedAt: new Date().toISOString(),
      },
    }),
  );
  await flushMicrotasks();
  return ws;
}

describe("FleetHub durable queue and remote GPU service leases", () => {
  it("refuses a retired pc-sandbox node as a queue target", () => {
    const hw = { hostname: "pc-sandbox", platform: "win32", arch: "x64", cores: 24, ramTotalGb: 64, diskTotalGb: 500, gpuName: null, vramTotalGb: 0 };
    const stale = {
      id: "pc-sandbox", label: "Owner's PC (Sandbox)", online: true, caps: ["pc-sandbox"], hardware: hw, limits: defaultLimits(hw),
      telemetry: { cpuPct: 1, ramFreeGb: 50, diskFreeGb: 300, workspaceUsedGb: 0, gpuUtilPct: 0, vramUsedGb: 0, gpuTempC: null, activeGame: null, activeJobs: [], updatedAt: new Date().toISOString() },
    };
    expect(nodeEligibilityForNeed(stale, { kind: "cpu" }, [], [])).toMatchObject({ ok: false, code: "retired-sandbox" });
  });

  it("validates capability constraints and reports why a node cannot satisfy them", () => {
    const target = "x86_64-pc-windows-gnu";
    const hardware: NodeHardware = { hostname: "linux", platform: "linux", arch: "x64", cores: 8, ramTotalGb: 16, diskTotalGb: 100, gpuName: null, vramTotalGb: 0 };
    const node = {
      id: "linux", label: "Linux", online: true, hardware, telemetry: null, limits: defaultLimits(hardware),
      capabilities: { gpuApis: ["vulkan" as const], gpuSoftware: true, crossTargets: [target] },
    };
    const check = (need: Partial<QueueJob["need"]>) => nodeEligibilityForNeed(node, { kind: "cpu", ...need }, [], []);
    expect(check({ os: "windows" })).toMatchObject({ ok: false, code: "os-mismatch" });
    expect(check({ os: "windows", crossTarget: target, gpuApi: "vulkan" }).ok).toBe(true);
    expect(check({ os: "windows", crossTarget: "x86_64-pc-windows-msvc" })).toMatchObject({ ok: false, code: "os-mismatch" });
    expect(check({ os: "linux", crossTarget: "x86_64-pc-windows-msvc" })).toMatchObject({ ok: false, code: "cross-target" });
    expect(check({ gpuApi: "d3d12" })).toMatchObject({ ok: false, code: "gpu-api" });
    expect(check({ gpuApi: "vulkan", requireEnvVerified: true })).toMatchObject({ ok: false, code: "env-unverified" });
    expect(check({ kind: "gpu", gpuApi: "vulkan" })).toMatchObject({ ok: false, code: "no-gpu" });
    expect(normalizeQueueNeed({ kind: "cpu", os: "Win32", gpuApi: " VULKAN ", crossTarget: target.toUpperCase(), requireEnvVerified: false }))
      .toEqual({ need: { kind: "cpu", os: "windows", gpuApi: "vulkan", crossTarget: target, requireEnvVerified: false } });
    for (const [field, value] of Object.entries({ os: "bsd", gpuApi: ["vulkan"], crossTarget: "--invalid", requireEnvVerified: "true" })) {
      expect(normalizeQueueNeed({ kind: "cpu", [field]: value })).toEqual({ error: expect.stringContaining(`need.${field}`) });
    }
  });

  it("waits across game preemption, ignores stale attempts and keeps only the last 16 KB of output in memory", async () => {
    await withMockWebSockets(async () => {
      const { state, store, stats } = makeMockStorage();
      const hub = new FleetHub(state, makeEnv());
      const target = "x86_64-pc-windows-gnu";
      const linux = await connectWorker(hub, {
        id: "linux", label: "Linux", capabilities: { gpuApis: ["vulkan"], gpuSoftware: true, crossTargets: [target] },
      });
      const other = await connectWorker(hub, {
        id: "windows", label: "Windows", gpuName: "RTX 3070", vramTotalGb: 8, capabilities: { gpuApis: ["vulkan"] },
        envVerify: { ok: true, passed: 1, total: 1 },
      });
      const request = (path: string, init?: RequestInit) => hub.fetch(new Request(`${ORIGIN}${path}`, { headers: ADMIN, ...init }));
      const need = { kind: "cpu", os: "windows", gpuApi: "vulkan", crossTarget: target, requireEnvVerified: true };
      const created = await request("/api/queue", { method: "POST", headers: ADMIN_JSON, body: JSON.stringify({ cmd: "echo ok", need }) });
      const { job } = (await created.json()) as { job: QueueJob };
      const path = `/api/queue/${job.id}`;
      expect(job).toMatchObject({ status: "queued", waitingReason: expect.stringContaining("env/verify.ts not reported") });
      let notified = false;
      const waiting = request(`${path}/wait`).then(async (res) => {
        notified = true;
        return res.json() as Promise<{ done: boolean; job: QueueJob; outputTail: string }>;
      });
      const secondWaiter = request(`${path}/wait`);
      await flushMicrotasks();

      linux.send(JSON.stringify({ type: "env_verify", envVerify: { ok: true, passed: 1, total: 1 } }));
      await flushMicrotasks();
      const firstRun = queueRunId(linux, job.id);
      expect(other.parsedMessages().filter((m) => m.type === "run_job")).toEqual([]);
      linux.send(encodeTelemetryDelta(0, BIT_ACTIVE_GAME, { activeGame: "TestGame" }));
      await flushMicrotasks();
      expect(linux.parsedMessages().find((m) => m.type === "cancel_job")).toEqual({ type: "cancel_job", jobId: firstRun });
      expect(await (await request(path)).json()).toMatchObject({ job: { status: "queued", attempts: 1, need } });
      expect(notified).toBe(false);

      linux.send(encodeTelemetryDelta(0, BIT_ACTIVE_GAME, { activeGame: null }));
      await flushMicrotasks();
      const secondRun = queueRunId(linux, job.id);
      expect(secondRun).not.toBe(firstRun);
      linux.send(JSON.stringify({ type: "job_exit", jobId: firstRun, code: 130 }));
      other.send(JSON.stringify({ type: "job_exit", jobId: secondRun, code: 1 }));
      await flushMicrotasks();
      expect(notified).toBe(false);
      const writes = stats.put;

      const multibyte = "🦀".repeat(4096);
      linux.send(JSON.stringify({ type: "job_chunk", jobId: secondRun, stream: "stdout", data: `discarded\n${multibyte}` }));
      linux.send(JSON.stringify({ type: "job_chunk", jobId: secondRun, stream: "stderr", data: "ok\n" }));
      other.send(JSON.stringify({ type: "job_chunk", jobId: secondRun, stream: "stdout", data: "discard another worker's output" }));
      const tail = "🦀".repeat(4095) + "ok\n";
      expect(await (await request(path)).json()).toMatchObject({ job: { status: "running" }, outputTail: tail });
      expect(stats.put).toBe(writes);
      linux.send(JSON.stringify({ type: "job_exit", jobId: secondRun, code: 0 }));
      const finished = await waiting;
      expect(finished).toMatchObject({ done: true, job: { id: job.id, status: "succeeded", attempts: 1 }, outputTail: tail });
      expect(await (await secondWaiter).json()).toEqual(finished);
      expect(await (await request(`${path}/wait`)).json()).toEqual(finished);
      expect(stats.putKeys.slice(writes)).toEqual(["queue:v1"]);
      expect(JSON.stringify(store.get("queue:v1"))).not.toContain("🦀");

      const rebooted = new FleetHub(state, makeEnv());
      const restored = await rebooted.fetch(new Request(`${ORIGIN}${path}/wait`, { headers: ADMIN }));
      expect(await restored.json()).toEqual({ ...finished, outputTail: "" });
      expect(stats.put).toBe(writes + 1);
    });
  });

  it("clamps wait timeouts, disposes aborted waiters and wakes on cancellation", async () => {
    vi.useFakeTimers();
    try {
      const { state, stats } = makeMockStorage();
      const hub = new FleetHub(state, makeEnv());
      const created = await hub.fetch(new Request(`${ORIGIN}/api/queue`, {
        method: "POST", headers: ADMIN_JSON, body: JSON.stringify({ cmd: "echo ok", need: { kind: "cpu" } }),
      }));
      const { job } = (await created.json()) as { job: QueueJob };
      const path = `/api/queue/${job.id}`;
      const request = (suffix: string, init?: RequestInit) => hub.fetch(new Request(`${ORIGIN}${path}${suffix}`, { headers: ADMIN, ...init }));
      const writes = stats.put;
      for (const [requested, clamped] of [[5, 100], [60_000, 25_000]]) {
        let done = false;
        const pending = request(`/wait?timeoutMs=${requested}`).then((res) => { done = true; return res.json(); });
        await flushMicrotasks();
        await vi.advanceTimersByTimeAsync(clamped - 1);
        expect(done).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(await pending).toEqual({ done: false, job, outputTail: "" });
      }
      const abort = new AbortController();
      const abortedWait = request("/wait", { signal: abort.signal });
      await flushMicrotasks();
      abort.abort();
      expect(await (await abortedWait).json()).toEqual({ done: false, job, outputTail: "" });
      expect(vi.getTimerCount()).toBe(0);
      expect(stats.put).toBe(writes);
      const cancelledWait = request("/wait");
      await flushMicrotasks();
      const cancelled = await request("/cancel", { method: "POST" });
      const cancelledBody = await cancelled.json() as { job: QueueJob };
      expect(await (await cancelledWait).json()).toEqual({ done: true, job: cancelledBody.job, outputTail: "" });
      expect(vi.getTimerCount()).toBe(0);
      expect(stats.put).toBe(writes + 1);
      for (const path of ["/api/queue/missing", "/api/queue/missing/wait"]) {
        expect((await hub.fetch(new Request(`${ORIGIN}${path}`, { headers: ADMIN }))).status).toBe(404);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("requires a fresh capability hello when a worker replaces its connection", async () => {
    await withMockWebSockets(async () => {
      const { state } = makeMockStorage();
      const hub = new FleetHub(state, makeEnv());
      const worker = await connectWorker(hub, { id: "node", label: "node", capabilities: { gpuApis: ["vulkan"] } });
      const created = await hub.fetch(new Request(`${ORIGIN}/api/queue`, {
        method: "POST", headers: ADMIN_JSON, body: JSON.stringify({ cmd: "echo ok", need: { kind: "cpu", gpuApi: "vulkan" } }),
      }));
      const { job } = await created.json() as { job: QueueJob };
      expect(job.status).toBe("running");
      queueRunId(worker, job.id);

      const replacement = await hub.fetch(new Request(`${ORIGIN}/ws/worker?id=node&token=join-secret`, { headers: { Upgrade: "websocket" } }));
      const ws = (replacement as unknown as { webSocket: MockSocket }).webSocket;
      const beforeHello = await hub.fetch(new Request(`${ORIGIN}/api/queue/${job.id}`, { headers: ADMIN }));
      expect(await beforeHello.json()).toMatchObject({ job: { status: "queued", attempts: 1 } });
      expect(ws.received).toEqual([]);

      const hardware = { hostname: "node", platform: "linux", arch: "x64", cores: 8, ramTotalGb: 16, diskTotalGb: 100, gpuName: null, vramTotalGb: 0 };
      ws.send(JSON.stringify({ type: "hello", hardware }));
      await flushMicrotasks();
      const afterHello = await hub.fetch(new Request(`${ORIGIN}/api/queue/${job.id}`, { headers: ADMIN }));
      expect(await afterHello.json()).toMatchObject({ job: { status: "queued", waitingReason: expect.stringContaining("GPU API vulkan") } });
      expect(ws.parsedMessages().map((msg) => msg.type)).toEqual(["limits"]);
    });
  });

  it("enforces admin auth on all queue and gpu-lease routes", async () => {
    const { state } = makeMockStorage();
    const hub = new FleetHub(state, makeEnv());

    const paths: Array<[string, string]> = [
      ["GET", "/api/queue"],
      ["POST", "/api/queue"],
      ["GET", "/api/queue/qj-12345678"],
      ["GET", "/api/queue/qj-12345678/wait"],
      ["POST", "/api/queue/qj-12345678/cancel"],
      ["POST", "/api/queue/qj-12345678/promote"],
      ["POST", "/api/queue/qj-12345678/retry"],
      ["GET", "/api/gpu-leases"],
      ["POST", "/api/gpu-leases"],
      ["POST", "/api/gpu-leases/gl-12345678/yield"],
      ["DELETE", "/api/gpu-leases/gl-12345678"],
    ];
    for (const [method, path] of paths) {
      const res = await hub.fetch(new Request(`${ORIGIN}${path}`, { method }));
      expect(res.status, `${method} ${path}`).toBe(401);
    }
  });

  it("supports queue enqueue, priority promote, cancel, retry, disk gating, and persists across DO reboot", async () => {
    await withMockWebSockets(async () => {
      const { state, store } = makeMockStorage();
      const hub = new FleetHub(state, makeEnv());

      // Connect a 4-allowed-core (8-core default 50%) CPU node with 100 GB disk (minFreeDiskGb=10) and 15 GB free (below 25 GB disk job).
      const cpuWs = await connectWorker(hub, {
        id: "game-host",
        label: "game-host",
        cores: 8,
        diskTotalGb: 100,
        diskFreeGb: 15,
      });
      cpuWs.received.length = 0;

      // First CPU job (4 cores) dispatches immediately.
      const r1 = await hub.fetch(
        new Request(`${ORIGIN}/api/queue`, {
          method: "POST",
          headers: ADMIN_JSON,
          body: JSON.stringify({ cmd: "cargo test", repo: "app", need: { kind: "cpu", cores: 4 }, requestedBy: "cli" }),
        }),
      );
      expect(r1.status).toBe(201);
      const j1 = (await r1.json()) as { job: QueueJob; dispatched: boolean };
      expect(j1.dispatched).toBe(true);
      expect(j1.job.status).toBe("running");
      expect(j1.job.assignedNodeId).toBe("game-host");
      const firstRun = queueRunId(cpuWs, j1.job.id);

      // Enqueue a normal job and a low job while CPU is full -> both queue.
      const r2 = await hub.fetch(
        new Request(`${ORIGIN}/api/queue`, {
          method: "POST",
          headers: ADMIN_JSON,
          body: JSON.stringify({ cmd: "bun run build", need: { kind: "cpu", cores: 4 }, priority: "normal" }),
        }),
      );
      const j2 = (await r2.json()) as { job: QueueJob; dispatched: boolean };
      expect(j2.dispatched).toBe(false);
      expect(j2.job.status).toBe("queued");

      const r3 = await hub.fetch(
        new Request(`${ORIGIN}/api/queue`, {
          method: "POST",
          headers: ADMIN_JSON,
          body: JSON.stringify({ cmd: "bun run lint", need: { kind: "cpu", cores: 4 }, priority: "low" }),
        }),
      );
      const j3 = (await r3.json()) as { job: QueueJob; dispatched: boolean };
      expect(j3.dispatched).toBe(false);

      // Enqueue a disk job needing 25 GB -> queues with honest disk waitingReason.
      const rDisk = await hub.fetch(
        new Request(`${ORIGIN}/api/queue`, {
          method: "POST",
          headers: ADMIN_JSON,
          body: JSON.stringify({ cmd: "tar -cf out.tar .", need: { kind: "disk", diskGb: 25 } }),
        }),
      );
      const jDisk = (await rDisk.json()) as { job: QueueJob; dispatched: boolean };
      expect(jDisk.dispatched).toBe(false);
      expect(jDisk.job.waitingReason).toContain("25 GB");

      // Promote j3 ("low" -> "high"). Still full until j1 exits.
      const promoteRes = await hub.fetch(
        new Request(`${ORIGIN}/api/queue/${j3.job.id}/promote`, { method: "POST", headers: ADMIN }),
      );
      expect(promoteRes.status).toBe(200);
      const promoted = (await promoteRes.json()) as { job: QueueJob; dispatched: boolean };
      expect(promoted.job.priority).toBe("high");
      expect(promoted.dispatched).toBe(false);

      // Finish j1 -> event-driven dispatcher wakes promoted high-priority j3 AHEAD of normal j2!
      cpuWs.received.length = 0;
      cpuWs.send(JSON.stringify({ type: "job_exit", jobId: firstRun, code: 0 }));
      await flushMicrotasks();

      const qAfterExit = (await (await hub.fetch(new Request(`${ORIGIN}/api/queue`, { headers: ADMIN }))).json()) as {
        jobs: QueueJob[];
        summary: QueueSummary;
      };
      expect(qAfterExit.jobs.find((j) => j.id === j1.job.id)?.status).toBe("succeeded");
      expect(qAfterExit.jobs.find((j) => j.id === j3.job.id)?.status).toBe("running");
      expect(qAfterExit.jobs.find((j) => j.id === j2.job.id)?.status).toBe("queued");
      expect(qAfterExit.summary).toEqual({ queued: 2, running: 1, cpu: 2, gpu: 0, disk: 1 });

      // Cancel running j3 -> sends cancel_job to worker AND wakes j2 immediately!
      const thirdRun = queueRunId(cpuWs, j3.job.id);
      cpuWs.received.length = 0;
      const cancelRes = await hub.fetch(
        new Request(`${ORIGIN}/api/queue/${j3.job.id}/cancel`, { method: "POST", headers: ADMIN }),
      );
      expect(cancelRes.status).toBe(200);
      expect(((await cancelRes.json()) as { job: QueueJob }).job.status).toBe("cancelled");
      expect(cpuWs.parsedMessages().find((m) => m.type === "cancel_job")).toEqual({ type: "cancel_job", jobId: thirdRun });
      queueRunId(cpuWs, j2.job.id);

      // Late job_exit for already-cancelled j3 must NOT resurrect or overwrite it!
      cpuWs.send(JSON.stringify({ type: "job_exit", jobId: thirdRun, code: 75 }));
      await flushMicrotasks();

      // Retry cancelled j3 -> resets to queued, and once j2 finishes, j3 dispatches!
      const retryRes = await hub.fetch(
        new Request(`${ORIGIN}/api/queue/${j3.job.id}/retry`, { method: "POST", headers: ADMIN }),
      );
      expect(retryRes.status).toBe(200);
      expect(((await retryRes.json()) as { job: QueueJob }).job.status).toBe("queued");

      // Connect a big-disk worker -> event-driven hello wakes jDisk immediately!
      const bigDiskWs = await connectWorker(hub, {
        id: "storage-box",
        label: "storage-box",
        cores: 8,
        diskFreeGb: 120,
      });
      queueRunId(bigDiskWs, jDisk.job.id);

      // Durable persistence check under compact key `queue:v1` across fresh FleetHub boot.
      expect(store.has("queue:v1")).toBe(true);
      const rebooted = new FleetHub(state, makeEnv());
      const afterBoot = (await (await rebooted.fetch(new Request(`${ORIGIN}/api/queue`, { headers: ADMIN }))).json()) as {
        jobs: QueueJob[];
      };
      expect(afterBoot.jobs.some((j) => j.id === jDisk.job.id)).toBe(true);
      expect(afterBoot.jobs.some((j) => j.id === j3.job.id)).toBe(true);
    });
  });

  it("reports a queued command's own 75 as terminal", async () => {
    await withMockWebSockets(async () => {
      const { state } = makeMockStorage();
      const hub = new FleetHub(state, makeEnv());
      const ws = await connectWorker(hub, { id: "runner", label: "runner", cores: 8 });
      const response = await hub.fetch(new Request(`${ORIGIN}/api/queue`, {
        method: "POST", headers: ADMIN_JSON,
        body: JSON.stringify({ cmd: "exit 75", need: { kind: "cpu" }, maxRetries: 2 }),
      }));
      const { job } = await response.json() as { job: QueueJob };
      const run = queueRunId(ws, job.id);
      ws.received.length = 0;
      ws.send(JSON.stringify({ type: "job_exit", jobId: run, code: 75 }));
      await flushMicrotasks();
      const list = await (await hub.fetch(new Request(`${ORIGIN}/api/queue`, { headers: ADMIN }))).json() as { jobs: QueueJob[] };
      expect(list.jobs.find((item) => item.id === job.id)).toMatchObject({ status: "failed", exitCode: 75 });
      expect(ws.received).toEqual([]);
    });
  });

  it("auto-requeues worker yields up to maxRetries and wakes immediately when activeGame transitions to null", async () => {
    await withMockWebSockets(async () => {
      const { state } = makeMockStorage();
      const hub = new FleetHub(state, makeEnv());

      // Workstation starts with an active game -> GPU job queues immediately with honest reason.
      const gpuWs = await connectWorker(hub, {
        id: "workstation",
        label: "workstation",
        cores: 8,
        gpuName: "RTX 3070",
        vramTotalGb: 8,
        activeGame: "Cyberpunk 2077",
      });
      gpuWs.received.length = 0;

      const enq = await hub.fetch(
        new Request(`${ORIGIN}/api/queue`, {
          method: "POST",
          headers: ADMIN_JSON,
          body: JSON.stringify({
            cmd: "python train.py",
            need: { kind: "gpu", vramGb: 4 },
            maxRetries: 2,
          }),
        }),
      );
      const created = (await enq.json()) as { job: QueueJob; dispatched: boolean };
      expect(created.dispatched).toBe(false);
      expect(created.job.status).toBe("queued");
      expect(created.job.waitingReason).toContain("gaming");

      // Game ends via binary telemetry delta -> event-driven wake dispatches GPU job immediately!
      gpuWs.send(encodeTelemetryDelta(0, BIT_ACTIVE_GAME, { activeGame: null }));
      await flushMicrotasks();
      const firstRun = queueRunId(gpuWs, created.job.id);

      // Worker exits with 75 (attempt 1 of 2 retries) -> requeues and re-dispatches since GPU is still eligible.
      gpuWs.received.length = 0;
      gpuWs.send(JSON.stringify({ type: "job_exit", jobId: firstRun, code: 75, yielded: true, error: "GPU temp spike" }));
      await flushMicrotasks();
      let list = (await (await hub.fetch(new Request(`${ORIGIN}/api/queue`, { headers: ADMIN }))).json()) as { jobs: QueueJob[] };
      let job = list.jobs.find((j) => j.id === created.job.id)!;
      expect(job.attempts).toBe(1);
      expect(job.status).toBe("running");

      // Worker exits with 75 (attempt 2 of 2 retries) -> still requeues.
      gpuWs.send(JSON.stringify({ type: "job_exit", jobId: queueRunId(gpuWs, created.job.id), code: 75, yielded: true }));
      await flushMicrotasks();
      list = (await (await hub.fetch(new Request(`${ORIGIN}/api/queue`, { headers: ADMIN }))).json()) as { jobs: QueueJob[] };
      job = list.jobs.find((j) => j.id === created.job.id)!;
      expect(job.attempts).toBe(2);
      expect(job.status).toBe("running");

      // Worker exits with 75 (attempt 3 > maxRetries 2) -> transitions cleanly to failed!
      const wait = hub.fetch(new Request(`${ORIGIN}/api/queue/${created.job.id}/wait`, { headers: ADMIN }));
      gpuWs.send(JSON.stringify({ type: "job_exit", jobId: queueRunId(gpuWs, created.job.id), code: 75, yielded: true }));
      expect(await (await wait).json()).toMatchObject({ done: true, job: { status: "failed", exitCode: 75 } });
      await flushMicrotasks();
      list = (await (await hub.fetch(new Request(`${ORIGIN}/api/queue`, { headers: ADMIN }))).json()) as { jobs: QueueJob[] };
      job = list.jobs.find((j) => j.id === created.job.id)!;
      expect(job.attempts).toBe(3);
      expect(job.status).toBe("failed");
      expect(job.exitCode).toBe(75);
      expect(job.finishedAt).toBeTruthy();
    });
  });

  it("enforces GPU service lease exclusivity, game preemption, yield wake, and DELETE cleanup", async () => {
    await withMockWebSockets(async () => {
      const { state } = makeMockStorage();
      const hub = new FleetHub(state, makeEnv());

      const gpuWs = await connectWorker(hub, {
        id: "gpu-box",
        label: "gpu-box",
        cores: 8,
        gpuName: "RTX 3070",
        vramTotalGb: 8,
      });
      gpuWs.received.length = 0;

      // 1. First GPU service lease activates immediately!
      const l1Res = await hub.fetch(
        new Request(`${ORIGIN}/api/gpu-leases`, {
          method: "POST",
          headers: ADMIN_JSON,
          body: JSON.stringify({
            lesseeHost: "game-host",
            serviceCmd: "ollama serve",
            localPort: 11434,
            vramGb: 4,
          }),
        }),
      );
      expect(l1Res.status).toBe(201);
      const l1 = (await l1Res.json()) as { lease: GpuServiceLease; activated: boolean };
      expect(l1.activated).toBe(true);
      expect(l1.lease.status).toBe("active");
      expect(l1.lease.nodeId).toBe("gpu-box");
      expect(l1.lease.gpuName).toBe("RTX 3070");
      expect(gpuWs.parsedMessages().some((m) => m.type === "start_gpu_lease" && m.leaseId === l1.lease.id)).toBe(true);

      // 2. Second GPU service lease AND a GPU job both queue (strict exclusivity!).
      const l2Res = await hub.fetch(
        new Request(`${ORIGIN}/api/gpu-leases`, {
          method: "POST",
          headers: ADMIN_JSON,
          body: JSON.stringify({
            lesseeHost: "my-vps",
            serviceCmd: "vllm serve",
            localPort: 8000,
            remotePort: 9000,
            vramGb: 6,
          }),
        }),
      );
      const l2 = (await l2Res.json()) as { lease: GpuServiceLease; activated: boolean };
      expect(l2.activated).toBe(false);
      expect(l2.lease.status).toBe("queued");
      expect(l2.lease.waitingReason).toContain("leased");

      // 3. Game starts on gpu-box -> hub IMMEDIATELY yields active lease l1 to queued & sends stop_gpu_lease!
      gpuWs.received.length = 0;
      gpuWs.send(encodeTelemetryDelta(0, BIT_ACTIVE_GAME, { activeGame: "Elden Ring" }));
      await flushMicrotasks();
      expect(gpuWs.parsedMessages().some((m) => m.type === "stop_gpu_lease" && m.leaseId === l1.lease.id)).toBe(true);
      let leases = ((await (await hub.fetch(new Request(`${ORIGIN}/api/gpu-leases`, { headers: ADMIN }))).json()) as { leases: GpuServiceLease[] }).leases;
      expect(leases.find((l) => l.id === l1.lease.id)?.status).toBe("queued");
      expect(leases.find((l) => l.id === l2.lease.id)?.status).toBe("queued");

      // 4. Game ends -> l1 wakes back up cleanly (FIFO) while l2 remains queued!
      gpuWs.received.length = 0;
      gpuWs.send(encodeTelemetryDelta(0, BIT_ACTIVE_GAME, { activeGame: null }));
      await flushMicrotasks();
      leases = ((await (await hub.fetch(new Request(`${ORIGIN}/api/gpu-leases`, { headers: ADMIN }))).json()) as { leases: GpuServiceLease[] }).leases;
      expect(leases.find((l) => l.id === l1.lease.id)?.status).toBe("active");
      expect(leases.find((l) => l.id === l2.lease.id)?.status).toBe("queued");

      // 5. Explicit yield on l1 -> stops l1 AND immediately activates queued l2!
      gpuWs.received.length = 0;
      const yieldRes = await hub.fetch(
        new Request(`${ORIGIN}/api/gpu-leases/${l1.lease.id}/yield`, { method: "POST", headers: ADMIN }),
      );
      expect(yieldRes.status).toBe(200);
      expect(((await yieldRes.json()) as { lease: GpuServiceLease }).lease.status).toBe("stopped");
      expect(gpuWs.parsedMessages().some((m) => m.type === "stop_gpu_lease" && m.leaseId === l1.lease.id)).toBe(true);
      expect(gpuWs.parsedMessages().some((m) => m.type === "start_gpu_lease" && m.leaseId === l2.lease.id)).toBe(true);

      // Idempotent second yield on l1 stays stopped.
      const yieldAgain = await hub.fetch(
        new Request(`${ORIGIN}/api/gpu-leases/${l1.lease.id}/yield`, { method: "POST", headers: ADMIN }),
      );
      expect(yieldAgain.status).toBe(200);
      expect(((await yieldAgain.json()) as { lease: GpuServiceLease }).lease.status).toBe("stopped");

      // 6. Queue a GPU job while l2 is active, then DELETE l2 -> GPU job immediately dispatches!
      const gpuJobRes = await hub.fetch(
        new Request(`${ORIGIN}/api/queue`, {
          method: "POST",
          headers: ADMIN_JSON,
          body: JSON.stringify({ cmd: "pytest --gpu", need: { kind: "gpu", vramGb: 4 } }),
        }),
      );
      const gpuJob = (await gpuJobRes.json()) as { job: QueueJob; dispatched: boolean };
      expect(gpuJob.dispatched).toBe(false);

      gpuWs.received.length = 0;
      const delRes = await hub.fetch(
        new Request(`${ORIGIN}/api/gpu-leases/${l2.lease.id}`, { method: "DELETE", headers: ADMIN }),
      );
      expect(delRes.status).toBe(200);
      expect(((await delRes.json()) as { lease: GpuServiceLease }).lease.status).toBe("stopped");
      expect(gpuWs.parsedMessages().some((m) => m.type === "stop_gpu_lease" && m.leaseId === l2.lease.id)).toBe(true);
      queueRunId(gpuWs, gpuJob.job.id);

      // Confirm l2 was removed cleanly from GET /api/gpu-leases.
      leases = ((await (await hub.fetch(new Request(`${ORIGIN}/api/gpu-leases`, { headers: ADMIN }))).json()) as { leases: GpuServiceLease[] }).leases;
      expect(leases.some((l) => l.id === l2.lease.id)).toBe(false);
    });
  });

  it("performs strictly ZERO DO storage writes on telemetry ticks and /api/fleet, /api/queue, /api/gpu-leases reads", async () => {
    await withMockWebSockets(async () => {
      const { state, stats } = makeMockStorage();
      const hub = new FleetHub(state, makeEnv());

      const ws = await connectWorker(hub, {
        id: "workstation",
        label: "workstation",
        cores: 8,
        gpuName: "RTX 3070",
        vramTotalGb: 8,
      });

      // Seed one queued/running job and one GPU lease so maps are non-empty.
      await hub.fetch(
        new Request(`${ORIGIN}/api/queue`, {
          method: "POST",
          headers: ADMIN_JSON,
          body: JSON.stringify({ cmd: "echo ok", need: { kind: "cpu", cores: 1 } }),
        }),
      );
      await hub.fetch(
        new Request(`${ORIGIN}/api/gpu-leases`, {
          method: "POST",
          headers: ADMIN_JSON,
          body: JSON.stringify({ lesseeHost: "game-host", serviceCmd: "ollama serve", localPort: 11434 }),
        }),
      );

      // Warm reads snapshot baseline counters.
      const readsBefore = stats.get + stats.list;
      const writesBefore = stats.put;
      const deletesBefore = stats.delete;

      // 20 binary telemetry ticks + 10 legacy JSON telemetry ticks (no activeGame transition).
      for (let i = 0; i < 20; i++) {
        ws.send(
          encodeTelemetryDelta(0, BIT_CPU_PCT | BIT_GPU_TEMP_C | BIT_DISK_FREE_GB, {
            cpuPct: 10 + i,
            gpuTempC: 48 + (i % 5),
            diskFreeGb: 40,
          }),
        );
      }
      for (let i = 0; i < 10; i++) {
        ws.send(
          JSON.stringify({
            type: "telemetry",
            telemetry: {
              cpuPct: 25 + i,
              ramFreeGb: 22,
              diskFreeGb: 40,
              workspaceUsedGb: 0,
              gpuUtilPct: 12,
              vramUsedGb: 1.0,
              gpuTempC: 52,
              activeGame: null,
              activeJobs: [],
              updatedAt: new Date().toISOString(),
            },
          }),
        );
      }
      await flushMicrotasks();

      // Repeated /api/fleet, /api/queue, and /api/gpu-leases reads.
      for (let i = 0; i < 5; i++) {
        const fleetRes = await hub.fetch(new Request(`${ORIGIN}/api/fleet`, { headers: ADMIN }));
        expect(fleetRes.status).toBe(200);
        const fleet = (await fleetRes.json()) as FleetSnapshot;
        expect(fleet.queue?.summary.running).toBe(1);
        expect(fleet.gpuLeases?.length).toBe(1);

        const qRes = await hub.fetch(new Request(`${ORIGIN}/api/queue`, { headers: ADMIN }));
        expect(qRes.status).toBe(200);

        const gRes = await hub.fetch(new Request(`${ORIGIN}/api/gpu-leases`, { headers: ADMIN }));
        expect(gRes.status).toBe(200);
      }

      // Strictly ZERO DO storage reads, writes, or deletes!
      expect(stats.get + stats.list).toBe(readsBefore);
      expect(stats.put).toBe(writesBefore);
      expect(stats.delete).toBe(deletesBefore);
    });
  });

  it("wakes queued jobs on PATCH /api/nodes/:id/limits when owner unpauses a machine", async () => {
    await withMockWebSockets(async () => {
      const { state } = makeMockStorage();
      const hub = new FleetHub(state, makeEnv());

      const ws = await connectWorker(hub, {
        id: "node-a",
        label: "node-a",
        cores: 8,
      });

      // Owner pauses node-a.
      const pauseRes = await hub.fetch(
        new Request(`${ORIGIN}/api/nodes/node-a/limits`, {
          method: "PATCH",
          headers: ADMIN_JSON,
          body: JSON.stringify({ enabled: false }),
        }),
      );
      expect(pauseRes.status).toBe(200);

      // Enqueue a CPU job -> stays queued because node-a is paused.
      const enq = await hub.fetch(
        new Request(`${ORIGIN}/api/queue`, {
          method: "POST",
          headers: ADMIN_JSON,
          body: JSON.stringify({ cmd: "bun test", need: { kind: "cpu", cores: 2 } }),
        }),
      );
      const { job, dispatched } = (await enq.json()) as { job: QueueJob; dispatched: boolean };
      expect(dispatched).toBe(false);
      expect(job.waitingReason).toContain("paused");

      // Owner unpauses node-a -> event-driven dispatch wakes the queued job immediately!
      ws.received.length = 0;
      const unpauseRes = await hub.fetch(
        new Request(`${ORIGIN}/api/nodes/node-a/limits`, {
          method: "PATCH",
          headers: ADMIN_JSON,
          body: JSON.stringify({ enabled: true }),
        }),
      );
      expect(unpauseRes.status).toBe(200);
      queueRunId(ws, job.id);
    });
  });

  it("refuses to dispatch queued pool jobs onto a fleet node serving doors", async () => {
    await withMockWebSockets(async () => {
      const { state } = makeMockStorage();
      const hub = new FleetHub(state, makeEnv());
      const doorWs = await connectWorker(hub, {
        id: "door-1",
        label: "door-box",
        cores: 12,
        caps: ["workspace", "door-runner"],
      });
      const poolWs = await connectWorker(hub, {
        id: "pool-1",
        label: "pool-box",
        cores: 8,
        caps: ["workspace"],
      });

      const enq = await hub.fetch(
        new Request(`${ORIGIN}/api/queue`, {
          method: "POST",
          headers: ADMIN_JSON,
          body: JSON.stringify({ cmd: "cargo test", need: { kind: "cpu", cores: 2 } }),
        }),
      );
      const { job, dispatched } = (await enq.json()) as { job: QueueJob; dispatched: boolean };
      expect(dispatched).toBe(true);
      expect(job.assignedNodeId).toBe("pool-1");
      expect(doorWs.parsedMessages().filter((m) => m.type === "run_job")).toEqual([]);
      queueRunId(poolWs, job.id);

      // Even targeting door-1 directly keeps the job queued with a door-runner waiting reason.
      const targeted = await hub.fetch(
        new Request(`${ORIGIN}/api/queue`, {
          method: "POST",
          headers: ADMIN_JSON,
          body: JSON.stringify({ cmd: "cargo build", need: { kind: "cpu", cores: 2 }, targetNodeId: "door-1" }),
        }),
      );
      const tBody = (await targeted.json()) as { job: QueueJob; dispatched: boolean };
      expect(tBody.dispatched).toBe(false);
      expect(tBody.job.waitingReason).toMatch(/serving doors/i);
    });
  });
});
