import { describe, expect, it, vi } from "vitest";
import { defaultLimits, type FleetNode } from "../shared/types";
import { applyCoreUtilFrame, BIT_CPU_PCT, BIT_CPU_TEMP_C, BIT_DISK_FREE_GB, BIT_FRAME_DROPS, BIT_GPU_TEMP_C, BIT_VRAM_USED_MB, BIT_WAKE_P99_TENTHS_MS, decodeWireFrame, encodeCoreUtilDelta, encodeProcessEvent, encodeTelemetryDelta, FRAME_CORE_UTIL, FRAME_NODE_INDEX, FRAME_PROCESS_EVENT, FRAME_TELEMETRY_DELTA } from "../shared/telemetry-wire";
import worker, { FleetHub, LEASE_ORPHAN_GRACE_MS, type Env } from "./index";

function makeEnv(overrides: Partial<Env> = {}): Env {
  const stub = {
    fetch: async (req: Request) =>
      new Response(JSON.stringify({ ok: true, from: "do", verifiedUser: req.headers.get("X-CF-Verified-User") }), {
        status: 200,
      }),
  } as unknown as DurableObjectStub;
  return {
    ASSETS: { fetch: async () => new Response("asset", { status: 200 }) } as unknown as Fetcher,
    FLEET_HUB: {
      idFromName: () => "global" as unknown as DurableObjectId,
      get: () => stub,
    } as unknown as DurableObjectNamespace,
    ADMIN_TOKEN: "admin-secret",
    JOIN_TOKEN: "join-secret",
    CF_ACCESS_AUD: "test-aud-123",
    CF_ACCESS_TEAM_DOMAIN: "https://team.example.cloudflareaccess.com",
    ...overrides,
  };
}

function makeMockStorage() {
  const store = new Map<string, unknown>();
  const stats = { get: 0, list: 0, put: 0, delete: 0 };
  const storage = {
    async get<T>(key: string): Promise<T | undefined> {
      stats.get++;
      return store.get(key) as T | undefined;
    },
    async put(key: string, val: unknown): Promise<void> {
      stats.put++;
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
  return { storage, stats, state: { storage } as unknown as DurableObjectState };
}

describe("compute-fleet worker Access JWT guard", () => {
  it("fails closed with 503 on /api/* when CF_ACCESS_AUD is missing", async () => {
    const res = await worker.fetch(
      new Request("https://compute.example.com/api/fleet"),
      makeEnv({ CF_ACCESS_AUD: undefined }),
    );
    expect(res.status).toBe(503);
  });

  it("rejects /api/* and /ws/lease with 401 when no Access JWT (header or cookie) comes with them", async () => {
    const apiRes = await worker.fetch(
      new Request("https://compute.example.com/api/pool", { headers: { Authorization: "Bearer admin-secret" } }),
      makeEnv(),
    );
    expect(apiRes.status).toBe(401);

    const leaseRes = await worker.fetch(
      new Request("https://compute.example.com/ws/lease?token=admin-secret"),
      makeEnv(),
    );
    expect(leaseRes.status).toBe(401);
  });

  it("rejects a malformed Access JWT with 403, from the header or the CF_Authorization cookie", async () => {
    const viaHeader = await worker.fetch(
      new Request("https://compute.example.com/api/pool", { headers: { "Cf-Access-Jwt-Assertion": "not-a-jwt" } }),
      makeEnv(),
    );
    expect(viaHeader.status).toBe(403);
    const viaCookie = await worker.fetch(
      new Request("https://compute.example.com/api/fleet", { headers: { Cookie: "CF_Authorization=a.b" } }),
      makeEnv(),
    );
    expect(viaCookie.status).toBe(403);
  });

  it("strips spoofed X-CF-Verified-User headers before forwarding to FleetHub", async () => {
    const res = await worker.fetch(
      new Request("https://compute.example.com/api/pool", {
        headers: { "X-CF-Verified-User": "spoof@evil.com", Authorization: "Bearer admin-secret" },
      }),
      makeEnv({ CF_ACCESS_DISABLE: "1" }),
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as { verifiedUser: string | null };
    expect(data.verifiedUser).toBeNull();
  });

  it("serves public bootstrap scripts and forwards /ws/worker without Access JWT", async () => {
    const ps1 = await worker.fetch(new Request("https://compute.example.com/install.ps1"), makeEnv());
    expect(ps1.status).toBe(200);
    expect(await ps1.text()).toContain("https://compute.example.com");

    const wsWorker = await worker.fetch(
      new Request("https://compute.example.com/ws/worker?id=game-host&token=join-secret"),
      makeEnv(),
    );
    expect(wsWorker.status).toBe(200);
  });
});

describe("FleetHub Unified Pool API and minimal DO storage reads", () => {
  it("serves /api/pool from in-memory DO cache with zero storage reads after initial cold load", async () => {
    const { state, stats } = makeMockStorage();
    const hub = new FleetHub(state, makeEnv());
    const auth = { Authorization: "Bearer admin-secret" };

    // Push a snapshot + job batch
    const pushRes = await hub.fetch(
      new Request("https://compute.example.com/api/pool/snapshot", {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({
          expiring: [{ id: "boat", remaining: 540.2 }],
          places: [{ id: "pc", cpuPct: 14, ramFreeGb: 42, status: "ready", statusDetail: "Idle · no game" }],
          jobs: [
            {
              id: "j-live-1",
              ts: new Date().toISOString(),
              repo: "pool",
              cmd: "bun run check",
              place: "boat:bx_1 (large)",
              wallMs: 12400,
              billedMs: 12400,
              planH: 0.007,
              exitCode: 0,
            },
          ],
        }),
      }),
    );
    expect(pushRes.status).toBe(200);

    const readsAfterWarm = stats.get + stats.list;
    const writesAfterPush = stats.put;

    // Repeated dashboard polls do ZERO DO storage reads or writes!
    for (let i = 0; i < 5; i++) {
      const r = await hub.fetch(new Request("https://compute.example.com/api/pool", { headers: auth }));
      expect(r.status).toBe(200);
      const data = (await r.json()) as {
        hasLiveSnapshot: boolean;
        expiring: Array<{ id: string; remaining: number }>;
        recentJobs: Array<{ id: string }>;
      };
      expect(data.hasLiveSnapshot).toBe(true);
      expect(data.expiring.find((e) => e.id === "boat")?.remaining).toBe(540.2);
      expect(data.recentJobs[0]?.id).toBe("j-live-1");
    }

    expect(stats.get + stats.list).toBe(readsAfterWarm);
    expect(stats.put).toBe(writesAfterPush);
  });

  it("authorizes verified Cloudflare Access browser user on /api/pool without Bearer token", async () => {
    const { state } = makeMockStorage();
    const hub = new FleetHub(state, makeEnv());

    const unauth = await hub.fetch(new Request("https://compute.example.com/api/pool"));
    expect(unauth.status).toBe(401);

    const authed = await hub.fetch(
      new Request("https://compute.example.com/api/pool", {
        headers: { "X-CF-Verified-User": "owner@example.com" },
      }),
    );
    expect(authed.status).toBe(200);
  });

  it("streams binary telemetry deltas & process events from worker to /ws/dashboard with 0 DO storage reads/writes and hydrates ring buffer", async () => {
    class MockSocket {
      peer: MockSocket | null = null;
      listeners = new Map<string, Array<(ev: { data?: unknown }) => void>>();
      received: unknown[] = [];
      closed = false;

      accept() {}
      addEventListener(type: string, fn: (ev: { data?: unknown }) => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      send(data: unknown) {
        if (!this.peer || this.peer.closed) return;
        this.peer.received.push(data);
        const fns = this.peer.listeners.get("message") ?? [];
        for (const fn of fns) fn({ data });
      }
      close() {
        this.closed = true;
        for (const fn of this.listeners.get("close") ?? []) fn({});
      }
    }

    const prevWsPair = (globalThis as Record<string, unknown>).WebSocketPair;
    const prevResp = globalThis.Response;
    // In Node/Undici, `new Response(null, { status: 101 })` throws RangeError, so shim status 101 + WebSocketPair for this unit test.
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
      const { state, stats } = makeMockStorage();
      const hub = new FleetHub(state, makeEnv());
      const auth = { Authorization: "Bearer admin-secret", Upgrade: "websocket" };

      // Unauthenticated dashboard socket rejected
      const unauthDash = await hub.fetch(new Request("https://compute.example.com/ws/dashboard", { headers: { Upgrade: "websocket" } }));
      expect(unauthDash.status).toBe(401);

      // Connect worker socket + send hello
      const workerRes = (await hub.fetch(
        new Request("https://compute.example.com/ws/worker?id=game-host-1&token=join-secret", {
          headers: { Upgrade: "websocket" },
        }),
      )) as unknown as { status: number; webSocket: MockSocket };
      expect(workerRes.status).toBe(101);
      const workerClient = workerRes.webSocket;

      workerClient.send(
        JSON.stringify({
          type: "hello",
          label: "game-host",
          hardware: {
            hostname: "game-host",
            platform: "linux",
            arch: "x64",
            cores: 12,
            ramTotalGb: 47,
            diskTotalGb: 387,
            gpuName: "RTX 3070",
            vramTotalGb: 8,
          },
          caps: ["workspace", "outs", "binary-telemetry"],
          telemetry: {
            cpuPct: 12,
            cpuTempC: 48,
            ramFreeGb: 28,
            diskFreeGb: 45,
            workspaceUsedGb: 0,
            gpuUtilPct: 5,
            vramUsedGb: 0.6,
            gpuTempC: 42,
            frameDrops: 0,
            wakeP99Ms: 0.8,
            activeGame: null,
            activeJobs: [],
            updatedAt: new Date().toISOString(),
          },
        }),
      );
      await new Promise((r) => setTimeout(r, 10));

      // Connect live dashboard socket on /ws/dashboard
      const dashRes = (await hub.fetch(
        new Request("https://compute.example.com/ws/dashboard", { headers: auth }),
      )) as unknown as { status: number; webSocket: MockSocket };
      expect(dashRes.status).toBe(101);
      const dashClient = dashRes.webSocket;

      // Initial hydration must include NODE_INDEX + initial TELEMETRY_DELTA
      const initFrames = dashClient.received.map((m) => decodeWireFrame(m as Uint8Array)).filter(Boolean);
      expect(initFrames.some((f) => f?.tag === FRAME_NODE_INDEX)).toBe(true);
      expect(initFrames.some((f) => f?.tag === FRAME_TELEMETRY_DELTA)).toBe(true);

      const readsBefore = stats.get + stats.list;
      const writesBefore = stats.put;
      dashClient.received.length = 0;

      // Send binary telemetry delta from worker (slot 0 = self)
      const deltaBytes = encodeTelemetryDelta(
        0,
        BIT_CPU_PCT | BIT_CPU_TEMP_C | BIT_GPU_TEMP_C | BIT_VRAM_USED_MB | BIT_DISK_FREE_GB | BIT_FRAME_DROPS | BIT_WAKE_P99_TENTHS_MS,
        {
          cpuPct: 68,
          cpuTempC: 71,
          gpuTempC: 63,
          vramUsedMb: 3072,
          diskFreeGb: 44,
          frameDrops: 2,
          wakeP99TenthsMs: 34,
        },
      );
      workerClient.send(deltaBytes);

      // Send binary process START and EXIT frames from worker
      workerClient.send(
        encodeProcessEvent({
          nodeSlot: 0,
          phase: "start",
          kind: "cpu",
          jobNum: 9,
          tsDeltaMs: 100,
          cores: 6,
          repo: "pool",
          cmd: "bun run check",
        }),
      );
      workerClient.send(
        encodeProcessEvent({
          nodeSlot: 0,
          phase: "exit",
          kind: "cpu",
          jobNum: 9,
          tsDeltaMs: 4200,
          exitCode: 0,
          durationMs: 4100,
        }),
      );

      // Backward-compatible legacy JSON telemetry frame also broadcasts binary delta with 0 storage writes
      workerClient.send(
        JSON.stringify({
          type: "telemetry",
          telemetry: {
            cpuPct: 22,
            cpuTempC: 54,
            ramFreeGb: 30,
            diskFreeGb: 44,
            workspaceUsedGb: 0,
            gpuUtilPct: 4,
            vramUsedGb: 0.7,
            gpuTempC: 45,
            frameDrops: 0,
            wakeP99Ms: 0.9,
            activeGame: null,
            activeJobs: [],
            updatedAt: new Date().toISOString(),
          },
        }),
      );

      await new Promise((r) => setTimeout(r, 15));

      // Strictly ZERO DO storage reads or writes during telemetry + process event broadcasts!
      expect(stats.get + stats.list).toBe(readsBefore);
      expect(stats.put).toBe(writesBefore);

      const streamed = dashClient.received.map((m) => decodeWireFrame(m as Uint8Array)).filter(Boolean);
      const deltas = streamed.filter((f) => f?.tag === FRAME_TELEMETRY_DELTA);
      const events = streamed.filter((f) => f?.tag === FRAME_PROCESS_EVENT);
      expect(deltas.length).toBeGreaterThanOrEqual(2);
      expect(events.map((e) => e.phase)).toEqual(["start", "exit"]);
      expect(events[0].repo).toBe("pool");
      expect(events[0].cmd).toBe("bun run check");
      expect(events[1].exitCode).toBe(0);

      // Late-joining dashboard on /api/stream gets instant ring-buffer replay with 0 storage reads/writes
      const lateRes = (await hub.fetch(
        new Request("https://compute.example.com/api/stream", { headers: auth }),
      )) as unknown as { status: number; webSocket: MockSocket };
      expect(lateRes.status).toBe(101);
      const lateFrames = lateRes.webSocket.received.map((m) => decodeWireFrame(m as Uint8Array)).filter(Boolean);
      expect(lateFrames.filter((f) => f?.tag === FRAME_PROCESS_EVENT).map((e) => e.phase)).toEqual(["start", "exit"]);
      expect(stats.get + stats.list).toBe(readsBefore);
      expect(stats.put).toBe(writesBefore);
    } finally {
      (globalThis as Record<string, unknown>).WebSocketPair = prevWsPair;
      (globalThis as Record<string, unknown>).Response = prevResp;
    }
  });

  it("bundles standalone WORKER_MJS that loads cleanly in Node with all node:* imports intact", async () => {
    const { WORKER_MJS } = await import("./agent-bundle");
    const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { execFileSync } = await import("node:child_process");
    const os = await import("node:os");
    const path = await import("node:path");
    const { pathToFileURL } = await import("node:url");
    const dir = mkdtempSync(path.join(os.tmpdir(), "worker-bundle-check-"));
    try {
      const file = path.join(dir, "compute-worker.mjs");
      writeFileSync(file, WORKER_MJS, "utf8");
      const out = execFileSync(
        process.platform === "win32" ? "node.exe" : "node",
        ["--input-type=module", "-e", `const m = await import(${JSON.stringify(pathToFileURL(file).href)}); console.log(JSON.stringify(m.CAPS));`],
        { encoding: "utf8" },
      );
      expect(JSON.parse(out.trim())).toContain("workspace");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** Socket pair + status-101 Response shims so FleetHub's WebSocket routes run under Node/Vitest. */
async function withFakeSockets(fn: () => Promise<void>) {
  class MockSocket {
    peer: MockSocket | null = null;
    listeners = new Map<string, Array<(ev: { data?: unknown }) => void>>();
    received: unknown[] = [];
    closed = false;
    accept() {}
    addEventListener(type: string, f: (ev: { data?: unknown }) => void) {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), f]);
    }
    send(data: unknown) {
      if (!this.peer || this.peer.closed) return;
      this.peer.received.push(data);
      for (const f of this.peer.listeners.get("message") ?? []) f({ data });
    }
    // A close carries its code to both ends (1000 is the runner's "done"; none is a dropped connection).
    close(code?: number) {
      if (this.closed) return;
      this.closed = true;
      for (const f of this.listeners.get("close") ?? []) f({ code } as { data?: unknown });
      if (this.peer && !this.peer.closed) this.peer.close(code);
    }
  }
  const prevWsPair = (globalThis as Record<string, unknown>).WebSocketPair;
  const prevResp = globalThis.Response;
  (globalThis as Record<string, unknown>).WebSocketPair = class {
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
  };
  (globalThis as Record<string, unknown>).Response = class ShimResponse extends prevResp {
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
    await fn();
  } finally {
    (globalThis as Record<string, unknown>).WebSocketPair = prevWsPair;
    (globalThis as Record<string, unknown>).Response = prevResp;
  }
}

type FakeSocket = { send(d: unknown): void; close(code?: number): void; received: unknown[] };
const HUB = "https://compute.example.com";
const ADMIN = { Authorization: "Bearer admin-secret" };

async function joinWorker(hub: FleetHub, id: string, hello: Record<string, unknown>): Promise<FakeSocket> {
  const res = (await hub.fetch(new Request(`${HUB}/ws/worker?id=${id}&token=join-secret`, { headers: { Upgrade: "websocket" } }))) as unknown as { webSocket: FakeSocket };
  res.webSocket.send(JSON.stringify({ type: "hello", ...hello }));
  await new Promise((r) => setTimeout(r, 5));
  return res.webSocket;
}

const pcHardware = { hostname: "DESKTOP-TEST", platform: "win32", arch: "x64", cores: 24, ramTotalGb: 64, diskTotalGb: 1863, gpuName: "NVIDIA GeForce RTX 3070", vramTotalGb: 8 };
const pcTelemetry = (activeJobs: unknown[] = []) => ({
  cpuPct: 3, cpuTempC: null, ramFreeGb: 40, diskFreeGb: 500, workspaceUsedGb: 0, gpuUtilPct: 2, vramUsedGb: 1, gpuTempC: 41,
  frameDrops: 0, wakeP99Ms: 0, activeGame: null, activeJobs, updatedAt: new Date().toISOString(),
});

describe("FleetHub live telemetry history, stop-all and node removal", () => {
  it("serves matching normalized fleet and pool capabilities after a legacy benchmark snapshot", async () => {
    await withFakeSockets(async () => {
      const { state, stats } = makeMockStorage();
      const hub = new FleetHub(state, makeEnv());
      const caps = {
        os: "windows", gpuApis: ["cuda", "d3d12"], gpuSoftware: false,
        crossTargets: ["x86_64-unknown-linux-gnu"], singleMips: 739,
      };
      await joinWorker(hub, "render-pc", {
        hardware: pcHardware,
        capabilities: { os: "WIN32", gpuApis: ["D3D12", "Cuda", "CUDA", "unknown"], gpuSoftware: true, crossTargets: ["X86_64-UNKNOWN-LINUX-GNU", "invalid!"] },
      });
      const snap = await hub.fetch(new Request(`${HUB}/api/pool/snapshot`, {
        method: "POST", headers: ADMIN,
        body: JSON.stringify({ capabilities: { "render-pc": { singleMips: 739 } } }),
      }));
      expect(snap.status).toBe(200);
      const before = { ...stats };
      const fleet = await (await hub.fetch(new Request(`${HUB}/api/fleet`, { headers: ADMIN }))).json() as { nodes: FleetNode[] };
      expect(fleet.nodes.find((n) => n.id === "render-pc")?.capabilities).toEqual(caps);
      const pool = await (await hub.fetch(new Request(`${HUB}/api/pool`, { headers: ADMIN }))).json() as { places: { fleetNodeId?: string; capabilities: unknown }[] };
      expect(pool.places.find((p) => p.fleetNodeId === "render-pc")?.capabilities).toEqual(caps);
      expect(stats).toEqual(before);
    });
  });

  it("keeps a multi-metric telemetryHistory per node in memory from hello, binary deltas, keepalives and JSON ticks with 0 storage writes", async () => {
    await withFakeSockets(async () => {
      const { state, stats } = makeMockStorage();
      const hub = new FleetHub(state, makeEnv());
      let clock = Date.parse("2026-12-10T12:00:00Z");
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
      try {
        const ws = await joinWorker(hub, "owner-pc", { label: "Owner's PC", hardware: pcHardware, telemetry: pcTelemetry(), caps: ["binary-telemetry"] });
        const writesAfterHello = stats.put;
        const readsAfterHello = stats.get + stats.list;
        // 3 s ticks for 2 minutes: alternating real deltas, keepalives (mask 0) and legacy JSON telemetry.
        for (let i = 1; i <= 40; i++) {
          clock += 3000;
          if (i % 3 === 0) ws.send(encodeTelemetryDelta(0, 0, {}));
          else if (i % 3 === 1) ws.send(encodeTelemetryDelta(0, BIT_CPU_PCT | BIT_GPU_TEMP_C | BIT_VRAM_USED_MB, { cpuPct: 10 + i, gpuTempC: 50, vramUsedMb: 2048 }));
          else ws.send(JSON.stringify({ type: "telemetry", telemetry: { ...pcTelemetry(), cpuPct: 10 + i, ramFreeGb: 30 } }));
        }
        await new Promise((r) => setTimeout(r, 5));
        expect(stats.put).toBe(writesAfterHello);
        expect(stats.get + stats.list).toBe(readsAfterHello);

        const fleet = (await (await hub.fetch(new Request(`${HUB}/api/fleet`, { headers: ADMIN }))).json()) as { nodes: FleetNode[] };
        const hist = fleet.nodes[0].telemetryHistory!;
        // 120 s of ticks at <= 1 point / 10 s, plus the hello point.
        expect(hist.length).toBeGreaterThanOrEqual(11);
        expect(hist.length).toBeLessThanOrEqual(13);
        for (let i = 1; i < hist.length; i++) expect(hist[i].t - hist[i - 1].t).toBeGreaterThanOrEqual(10_000);
        expect(hist[0]).toMatchObject({ cpuPct: 3, ramUsedGb: 24, gpuTempC: 41, vramUsedGb: 1 });
        expect(hist.some((p) => p.gpuTempC === 50 && p.vramUsedGb === 2)).toBe(true);
        expect(hist.some((p) => p.ramUsedGb === 34)).toBe(true);
        expect(stats.put).toBe(writesAfterHello);

        // /api/pool keeps telemetryHistory on fleetNodes ONLY (never duplicated onto places).
        const pool = (await (await hub.fetch(new Request(`${HUB}/api/pool`, { headers: ADMIN }))).json()) as {
          fleetNodes: Array<{ id: string; telemetryHistory?: unknown[] }>;
          places: Array<{ fleetNodeId?: string; telemetryHistory?: unknown[] }>;
        };
        expect(pool.fleetNodes.find((n) => n.id === "owner-pc")?.telemetryHistory?.length).toBe(hist.length);
        expect(pool.places.find((p) => p.fleetNodeId === "owner-pc")?.telemetryHistory).toBeUndefined();
      } finally {
        nowSpy.mockRestore();
      }
    });
  });

  it("POST /api/nodes/:id/stop-all cancels every job and ends pending runner streams", async () => {
    await withFakeSockets(async () => {
      const { state } = makeMockStorage();
      const hub = new FleetHub(state, makeEnv());
      const procs = ["cargo build", "make", "bun test"].map((cmd, i) => ({
        jobId: `w-${10 + i}`, name: "owner-pc", kind: "cpu", cmd, startedAt: new Date().toISOString(),
      }));
      const ws = await joinWorker(hub, "owner-pc", { label: "Owner's PC", hardware: pcHardware, telemetry: pcTelemetry(procs), caps: ["binary-telemetry"] });

      // A runner waiting on a job on this node.
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
      (hub as unknown as { jobs: Map<string, unknown> }).jobs.set("job-abc", {
        nodeId: "owner-pc", jobNum: 1, kind: "cpu", repo: "pool", cmd: "make", startedAtMs: Date.now(), binaryWorker: false, writer: writable.getWriter(), encoder: new TextEncoder(), done: false,
      });
      const lines = new Response(readable).text();

      expect((await hub.fetch(new Request(`${HUB}/api/nodes/owner-pc/stop-all`, { method: "POST" }))).status).toBe(401);
      ws.received.length = 0;
      const res = await hub.fetch(new Request(`${HUB}/api/nodes/owner-pc/stop-all`, { method: "POST", headers: ADMIN }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, stopped: 4 });
      const cancels = ws.received.map((m) => JSON.parse(String(m)) as { type: string; jobId?: string }).filter((m) => m.type === "cancel_job").map((m) => m.jobId);
      expect(cancels.sort()).toEqual(["job-abc", "w-10", "w-11", "w-12"]);
      expect(await lines).toContain('"code":130');
      expect((hub as unknown as { jobs: Map<string, unknown> }).jobs.size).toBe(0);

      expect((await hub.fetch(new Request(`${HUB}/api/nodes/nope/stop-all`, { method: "POST", headers: ADMIN }))).status).toBe(404);
    });
  });

  it("DELETE /api/nodes/:id forgets the node, its history and, for a paired friend PC, the pairing", async () => {
    await withFakeSockets(async () => {
      const { state, storage } = makeMockStorage();
      const hub = new FleetHub(state, makeEnv());
      await joinWorker(hub, "friend-pc", { label: "Friend", hardware: pcHardware, telemetry: pcTelemetry() });
      const internals = hub as unknown as { pair: { devices: Map<string, unknown> }; telemetryRings: Map<string, unknown>; loadHistory: Map<string, unknown>; sockets: Map<string, unknown> };
      internals.pair.devices.set("friend-pc", { deviceId: "friend-pc", label: "Friend" });
      await storage.put("paired:friend-pc", { deviceId: "friend-pc" });
      expect(internals.telemetryRings.has("friend-pc")).toBe(true);

      const res = await hub.fetch(new Request(`${HUB}/api/nodes/friend-pc`, { method: "DELETE", headers: ADMIN }));
      expect(res.status).toBe(200);
      expect(internals.pair.devices.has("friend-pc")).toBe(false);
      expect(await storage.get("paired:friend-pc")).toBeUndefined();
      expect(await storage.get("node:friend-pc")).toBeUndefined();
      for (const m of [internals.telemetryRings, internals.loadHistory, internals.sockets]) expect(m.has("friend-pc")).toBe(false);
      const fleet = (await (await hub.fetch(new Request(`${HUB}/api/fleet`, { headers: ADMIN }))).json()) as { nodes: unknown[] };
      expect(fleet.nodes).toHaveLength(0);
    });
  });

  it("preserves hardware component names and streams core_util strictly in memory with 0 DO storage writes", async () => {
    await withFakeSockets(async () => {
      const { state, storage, stats } = makeMockStorage();
      const hub = new FleetHub(state, makeEnv());
      const richHw = {
        ...pcHardware,
        cpuModel: "AMD Ryzen 9 5900X",
        physicalCores: 12,
        ramModel: "DDR4-3600",
        diskModel: "WD Green SN350 2TB",
      };
      const ws = await joinWorker(hub, "owner-pc", {
        label: "Owner's PC",
        hardware: richHw,
        telemetry: { ...pcTelemetry(), coreUtilPct: [5, 10, 15, 20] },
        caps: ["binary-telemetry"],
      });

      const writesAfterHello = stats.put;
      const readsAfterHello = stats.get + stats.list;

      // Unchanged reconnect must do 0 DO storage writes
      ws.send(
        JSON.stringify({
          type: "hello",
          label: "Owner's PC",
          hardware: richHw,
          telemetry: { ...pcTelemetry(), coreUtilPct: [8, 12, 18, 22] },
          caps: ["binary-telemetry"],
        }),
      );
      await new Promise((r) => setTimeout(r, 5));
      expect(stats.put).toBe(writesAfterHello);

      // Persisted node record holds static hardware names, never volatile coreUtilPct
      const storedNode = (await storage.get("node:owner-pc")) as {
        hardware: Record<string, unknown>;
        telemetry?: Record<string, unknown> | null;
      };
      expect(storedNode.hardware).toMatchObject({
        cpuModel: "AMD Ryzen 9 5900X",
        physicalCores: 12,
        ramModel: "DDR4-3600",
        diskModel: "WD Green SN350 2TB",
      });
      expect(storedNode.telemetry?.coreUtilPct).toBeUndefined();

      // Lightweight core_util frames update memory with 0 DO storage writes, clamped & capped at 256
      const readsBeforeCoreUtil = stats.get + stats.list;
      ws.send(JSON.stringify({ type: "core_util", pcts: [-5, 12.6, 84, 150] }));
      await new Promise((r) => setTimeout(r, 5));
      expect(stats.put).toBe(writesAfterHello);
      expect(stats.get + stats.list).toBe(readsBeforeCoreUtil);

      const fleetRes = await hub.fetch(new Request(`${HUB}/api/fleet`, { headers: ADMIN }));
      const fleet = (await fleetRes.json()) as { nodes: FleetNode[] };
      expect(fleet.nodes[0].hardware).toMatchObject({
        cpuModel: "AMD Ryzen 9 5900X",
        physicalCores: 12,
        ramModel: "DDR4-3600",
        diskModel: "WD Green SN350 2TB",
      });
      expect(fleet.nodes[0].telemetry?.coreUtilPct).toEqual([0, 13, 84, 100]);

      const poolRes = await hub.fetch(new Request(`${HUB}/api/pool`, { headers: ADMIN }));
      const pool = (await poolRes.json()) as {
        places: Array<{
          fleetNodeId?: string;
          cpuModel?: string | null;
          physicalCores?: number | null;
          ramModel?: string | null;
          diskModel?: string | null;
          coreUtilPct?: number[];
        }>;
      };
      const place = pool.places.find((p) => p.fleetNodeId === "owner-pc")!;
      expect(place).toMatchObject({
        cpuModel: "AMD Ryzen 9 5900X",
        physicalCores: 12,
        ramModel: "DDR4-3600",
        diskModel: "WD Green SN350 2TB",
        coreUtilPct: [0, 13, 84, 100],
      });

      // Cap at 256 entries, still 0 DO writes
      ws.send(JSON.stringify({ type: "core_util", pcts: Array.from({ length: 300 }, () => 50) }));
      await new Promise((r) => setTimeout(r, 5));
      expect(stats.put).toBe(writesAfterHello);
      const cappedFleet = (await (await hub.fetch(new Request(`${HUB}/api/fleet`, { headers: ADMIN }))).json()) as {
        nodes: FleetNode[];
      };
      expect(cappedFleet.nodes[0].telemetry?.coreUtilPct).toHaveLength(256);

      // Disconnect clears coreUtilByNode from FleetHub memory with 0 DO writes
      const internals = hub as unknown as { coreUtilByNode: Map<string, number[]> };
      expect(internals.coreUtilByNode.has("owner-pc")).toBe(true);
      ws.close();
      await new Promise((r) => setTimeout(r, 5));
      expect(internals.coreUtilByNode.has("owner-pc")).toBe(false);
      expect(stats.put).toBe(writesAfterHello);
      expect(readsAfterHello).toBeGreaterThanOrEqual(0);
    });
  });

  it("relays binary FRAME_CORE_UTIL sparse deltas (< 15 B), upgrades legacy JSON core_util to binary, hydrates dashboards, and broadcasts queue_state with 0 storage writes on ticks", async () => {
    await withFakeSockets(async () => {
      const { state, stats } = makeMockStorage();
      const hub = new FleetHub(state, makeEnv());

      const initCores = Array.from({ length: 24 }, (_, i) => (i % 4) * 5);
      const workerWs = await joinWorker(hub, "owner-pc", {
        label: "Owner's PC",
        hardware: pcHardware,
        telemetry: { ...pcTelemetry(), coreUtilPct: initCores },
        caps: ["binary-telemetry"],
      });

      // Connecting dashboard immediately hydrates with NODE_INDEX + TELEMETRY_DELTA + full binary FRAME_CORE_UTIL
      const dashRes = (await hub.fetch(
        new Request(`${HUB}/ws/dashboard`, { headers: { ...ADMIN, Upgrade: "websocket" } }),
      )) as unknown as { status: number; webSocket: FakeSocket };
      expect(dashRes.status).toBe(101);
      const dashWs = dashRes.webSocket;
      const initFrames = dashWs.received
        .filter((m) => m instanceof Uint8Array || ArrayBuffer.isView(m) || m instanceof ArrayBuffer)
        .map((m) => decodeWireFrame(m as Uint8Array))
        .filter(Boolean);
      const hydratedCore = initFrames.find((f) => f?.tag === FRAME_CORE_UTIL);
      expect(hydratedCore).toBeDefined();
      expect(hydratedCore?.tag === FRAME_CORE_UTIL && hydratedCore.full).toBe(true);
      expect(hydratedCore?.tag === FRAME_CORE_UTIL ? hydratedCore.pcts : []).toEqual(initCores);

      const writesBefore = stats.put;
      const readsBefore = stats.get + stats.list;
      dashWs.received.length = 0;

      // Worker sends binary sparse delta (2 changed cores -> 9 bytes!)
      const nextCores = initCores.slice();
      nextCores[2] = 91;
      nextCores[14] = 64;
      const sparseIn = encodeCoreUtilDelta(0, initCores, nextCores, 2)!;
      expect(sparseIn.length).toBe(9);
      workerWs.send(sparseIn);
      await new Promise((r) => setTimeout(r, 5));

      // Strictly 0 DO storage reads/writes, and dashboard received a binary sparse FRAME_CORE_UTIL (< 15 B), never JSON
      expect(stats.put).toBe(writesBefore);
      expect(stats.get + stats.list).toBe(readsBefore);
      expect(dashWs.received).toHaveLength(1);
      const relayedBytes = dashWs.received[0] as Uint8Array;
      expect(relayedBytes).toBeInstanceOf(Uint8Array);
      expect(relayedBytes.length).toBe(9);
      const relayedFrame = decodeWireFrame(relayedBytes);
      expect(relayedFrame?.tag).toBe(FRAME_CORE_UTIL);
      if (!relayedFrame || relayedFrame.tag !== FRAME_CORE_UTIL) throw new Error("expected FRAME_CORE_UTIL");
      expect(relayedFrame.full).toBe(false);
      expect(relayedFrame.nodeSlot).toBeGreaterThan(0);
      expect(applyCoreUtilFrame(initCores, relayedFrame)).toEqual(nextCores);

      // Legacy JSON core_util from an older worker is ALWAYS relayed to dashboards as binary FRAME_CORE_UTIL (never JSON!)
      dashWs.received.length = 0;
      const legacyNext = nextCores.slice();
      legacyNext[7] = 77;
      workerWs.send(JSON.stringify({ type: "core_util", pcts: legacyNext }));
      await new Promise((r) => setTimeout(r, 5));
      expect(stats.put).toBe(writesBefore);
      expect(dashWs.received).toHaveLength(1);
      expect(typeof dashWs.received[0]).not.toBe("string");
      const upgradedBytes = dashWs.received[0] as Uint8Array;
      expect(upgradedBytes.length).toBe(7); // 1 changed core = 7 bytes!
      const upgradedFrame = decodeWireFrame(upgradedBytes);
      expect(upgradedFrame?.tag).toBe(FRAME_CORE_UTIL);
      if (!upgradedFrame || upgradedFrame.tag !== FRAME_CORE_UTIL) throw new Error("expected upgraded FRAME_CORE_UTIL");
      expect(applyCoreUtilFrame(nextCores, upgradedFrame)).toEqual(legacyNext);

      // Blob-wrapped binary frames (as delivered by workerd default binaryType="blob") decode & relay with 0 DO writes!
      dashWs.received.length = 0;
      const blobNext = legacyNext.slice();
      blobNext[11] = 88;
      const blobFrameBytes = encodeCoreUtilDelta(0, legacyNext, blobNext, 2)!;
      workerWs.send(new Blob([blobFrameBytes as unknown as BlobPart]));
      await new Promise((r) => setTimeout(r, 15));
      expect(stats.put).toBe(writesBefore);
      expect(dashWs.received).toHaveLength(1);
      const blobRelayed = decodeWireFrame(dashWs.received[0] as Uint8Array);
      expect(blobRelayed?.tag).toBe(FRAME_CORE_UTIL);
      if (!blobRelayed || blobRelayed.tag !== FRAME_CORE_UTIL) throw new Error("expected Blob-decoded FRAME_CORE_UTIL");
      expect(applyCoreUtilFrame(legacyNext, blobRelayed)).toEqual(blobNext);

      // Queue mutation broadcasts { type: "queue_state", queue, gpuLeases } over WS
      dashWs.received.length = 0;
      const enqRes = await hub.fetch(
        new Request(`${HUB}/api/queue`, {
          method: "POST",
          headers: { ...ADMIN, "Content-Type": "application/json" },
          body: JSON.stringify({ cmd: "bun test", need: { kind: "cpu", cores: 2 } }),
        }),
      );
      expect(enqRes.status).toBe(201);
      const textMsgs = dashWs.received
        .filter((m): m is string => typeof m === "string")
        .map((s) => JSON.parse(s) as { type?: string; queue?: { jobs: unknown[] }; gpuLeases?: unknown[] });
      const qMsg = textMsgs.find((m) => m.type === "queue_state");
      expect(qMsg).toBeDefined();
      expect(Array.isArray(qMsg?.queue?.jobs)).toBe(true);
      expect(Array.isArray(qMsg?.gpuLeases)).toBe(true);
    });
  });
});

describe("FleetHub routing priority (/api/routing)", () => {
  const url = "https://compute.example.com/api/routing";
  const auth = { Authorization: "Bearer admin-secret", "Content-Type": "application/json" };
  const put = (hub: FleetHub, body: unknown, headers: Record<string, string> = auth) =>
    hub.fetch(new Request(url, { method: "PUT", headers, body: typeof body === "string" ? body : JSON.stringify(body) }));

  it("is admin only: no token, a wrong token or a View-session cookie get 401; the Worker wants an Access JWT for it", async () => {
    const { state } = makeMockStorage();
    const hub = new FleetHub(state, makeEnv());
    expect((await hub.fetch(new Request(url))).status).toBe(401);
    expect((await hub.fetch(new Request(url, { headers: { Authorization: "Bearer join-secret" } }))).status).toBe(401);
    expect((await hub.fetch(new Request(url, { headers: { Cookie: `cf_view_session=${"a".repeat(64)}` } }))).status).toBe(401);
    expect((await put(hub, { cpuOrder: ["pc"] }, { "Content-Type": "application/json" })).status).toBe(401);
    expect((await hub.fetch(new Request(url, { headers: { "X-CF-Verified-User": "owner@example.com" } }))).status).toBe(200);
    expect((await worker.fetch(new Request(url, { headers: { Authorization: "Bearer admin-secret" } }), makeEnv())).status).toBe(401);
  });

  it("starts at the built-in order, saves a deduplicated policy, and a fresh hub on the same storage loads it", async () => {
    const { state, stats } = makeMockStorage();
    const hub = new FleetHub(state, makeEnv());
    const first = (await (await hub.fetch(new Request(url, { headers: auth }))).json()) as Record<string, unknown>;
    expect(first).toMatchObject({ cpuOrder: [], gpuOrder: [], disabled: [] });
    const res = await put(hub, { cpuOrder: ["fleet:friend-pc", "vps", "vps", "boat"], gpuOrder: ["fleet:friend-pc", "colab", "gcp"], disabled: ["boat"] });
    expect(res.status).toBe(200);
    const saved = (await res.json()) as { cpuOrder: string[]; updatedAt: string };
    expect(saved.cpuOrder).toEqual(["fleet:friend-pc", "vps", "boat"]);
    expect(Date.parse(saved.updatedAt)).toBeGreaterThan(0);
    expect(stats.put).toBe(1);

    // Warm reads (GET /api/routing, /api/pool) touch storage zero times.
    const reads = stats.get + stats.list;
    for (let i = 0; i < 3; i++) expect((await hub.fetch(new Request(url, { headers: auth }))).status).toBe(200);
    const pool = (await (await hub.fetch(new Request("https://compute.example.com/api/pool", { headers: auth }))).json()) as { routing: unknown };
    expect(pool.routing).toMatchObject({ cpuOrder: ["fleet:friend-pc", "vps", "boat"], disabled: ["boat"] });
    expect(stats.get + stats.list).toBe(reads);

    const again = new FleetHub(state, makeEnv());
    const loaded = (await (await again.fetch(new Request(url, { headers: auth }))).json()) as Record<string, unknown>;
    expect(loaded).toMatchObject({ cpuOrder: ["fleet:friend-pc", "vps", "boat"], gpuOrder: ["fleet:friend-pc", "colab", "gcp"], disabled: ["boat"] });
  });

  it("rejects a retired pc-sandbox route and never exposes a stale pc-sandbox node or key", async () => {
    const { state } = makeMockStorage();
    const hw = { hostname: "pc-sandbox", platform: "win32", arch: "x64", cores: 24, ramTotalGb: 64, diskTotalGb: 500, gpuName: null, vramTotalGb: 0 };
    const stale = {
      id: "pc-sandbox", label: "Owner's PC (Sandbox)", ownerToken: "owner-secret", connectedAt: null, lastSeenAt: "2026-12-27T00:00:00Z",
      hardware: hw, telemetry: null, caps: ["pc-sandbox"], limits: defaultLimits(hw),
    };
    await state.storage.put("node:pc-sandbox", stale);
    await state.storage.put("routing:policy", {
      cpuOrder: ["fleet:pc-sandbox", "boat"], gpuOrder: ["fleet:pc-sandbox", "colab"], disabled: ["fleet:pc-sandbox"], updatedAt: "2026-12-27T00:00:00Z",
    });
    const hub = new FleetHub(state, makeEnv());
    const auth = { Authorization: "Bearer admin-secret" };
    const fleet = (await (await hub.fetch(new Request("https://compute.example.com/api/fleet", { headers: auth }))).json()) as { nodes: Array<{ id: string }> };
    expect(fleet.nodes.map((n) => n.id)).not.toContain("pc-sandbox");
    const routing = (await (await hub.fetch(new Request(url, { headers: auth }))).json()) as { cpuOrder: string[]; gpuOrder: string[]; disabled: string[] };
    expect(routing.cpuOrder).toEqual(["boat"]);
    expect(routing.gpuOrder).toEqual(["colab"]);
    expect(routing.disabled).toEqual([]);
    expect((await put(hub, { cpuOrder: ["fleet:pc-sandbox"] })).status).toBe(400);
    expect((await put(hub, { cpuOrder: ["instabox", "boat"], disabled: ["instabox"] })).status).toBe(200);
  });

  it("rejects junk with 400 and keeps the saved policy", async () => {
    const { state } = makeMockStorage();
    const hub = new FleetHub(state, makeEnv());
    await put(hub, { cpuOrder: ["boat"] });
    for (const bad of [
      "not json",
      [],
      { cpuOrder: "vps" },
      { cpuOrder: ["vps", "aws"] },
      { gpuOrder: [42] },
      { disabled: ["fleet:"] },
      { disabled: ["fleet:has space"] },
      { cpuOrder: ["vps"], admin: true },
      { cpuOrder: Array.from({ length: 65 }, (_, i) => `fleet:n${i}`) },
    ]) {
      const r = await put(hub, bad);
      expect(r.status, JSON.stringify(bad)).toBe(400);
      expect(((await r.json()) as { error: string }).error.length).toBeGreaterThan(0);
    }
    expect((await hub.fetch(new Request(url, { method: "DELETE", headers: auth }))).status).toBe(405);
    const cur = (await (await hub.fetch(new Request(url, { headers: auth }))).json()) as { cpuOrder: string[] };
    expect(cur.cpuOrder).toEqual(["boat"]);
  });

  it("stores worker hello facts in memory (0 extra DO writes), returns them in /api/fleet, and clears them on disconnect", async () => {
    await withFakeSockets(async () => {
      const { state, stats } = makeMockStorage();
      const hub = new FleetHub(state, makeEnv());
      const auth = { Authorization: "Bearer admin-secret" };
      const wsRes = (await hub.fetch(
        new Request("https://compute.example.com/ws/worker?id=pool-box-1&token=join-secret", { headers: { Upgrade: "websocket" } }),
      )) as unknown as { status: number; webSocket: { sendFromClient: (m: string) => void; closeFromClient: () => void } };
      expect(wsRes.status).toBe(101);
      const sock = wsRes.webSocket as unknown as { send: (m: string) => void; close: () => void };
      sock.send(
        JSON.stringify({
          type: "hello",
          label: "pool-box",
          hardware: { hostname: "pool-box", platform: "linux", arch: "x64", cores: 12, ramTotalGb: 47, diskTotalGb: 200, gpuName: null, vramTotalGb: 0 },
          caps: ["workspace", "outs"],
          facts: {
            schema: 1,
            os: "linux",
            host: "pool-box",
            threads: 12,
            ramGb: 47,
            diskFreeGb: 180,
            diskPersists: true,
            systemdUser: true,
            jdks: [{ major: 17, path: "/root/.cache/compute/jdk/17/bin/java" }],
            tools: { git: "2.43.0", bun: "1.4.5" },
            gpu: null,
          },
        }),
      );
      await new Promise((r) => setTimeout(r, 20));
      const fleet1 = (await (await hub.fetch(new Request("https://compute.example.com/api/fleet", { headers: auth }))).json()) as {
        nodes: Array<{ id: string; facts?: { os: string; systemdUser: boolean; jdks: Array<{ major: number }> } }>;
      };
      const node1 = fleet1.nodes.find((n) => n.id === "pool-box-1");
      expect(node1?.facts).toMatchObject({ os: "linux", systemdUser: true, jdks: [{ major: 17 }] });

      // Live facts update incurs 0 DO storage writes.
      const putsBefore = stats.put;
      sock.send(
        JSON.stringify({
          type: "facts",
          facts: { os: "linux", systemdUser: true, jdks: [{ major: 17, path: "/a/bin/java" }, { major: 21, path: "/b/bin/java" }], tools: { git: "2.43.0" } },
        }),
      );
      await new Promise((r) => setTimeout(r, 15));
      expect(stats.put).toBe(putsBefore);
      const fleet2 = (await (await hub.fetch(new Request("https://compute.example.com/api/fleet", { headers: auth }))).json()) as {
        nodes: Array<{ id: string; facts?: { jdks: Array<{ major: number }> } }>;
      };
      expect(fleet2.nodes.find((n) => n.id === "pool-box-1")?.facts?.jdks.map((j) => j.major)).toEqual([17, 21]);

      sock.close();
      await new Promise((r) => setTimeout(r, 15));
      const fleet3 = (await (await hub.fetch(new Request("https://compute.example.com/api/fleet", { headers: auth }))).json()) as {
        nodes: Array<{ id: string; facts?: unknown }>;
      };
      expect(fleet3.nodes.find((n) => n.id === "pool-box-1")?.facts).toBeUndefined();
    });
  });
});

describe("FleetHub host guard policy & metrics (/api/guard-policy, /api/guard-metrics)", () => {
  const policyUrl = "https://compute.example.com/api/guard-policy";
  const metricsUrl = "https://compute.example.com/api/guard-metrics";
  const auth = { Authorization: "Bearer admin-secret", "Content-Type": "application/json" };

  it("defaults normalizerMode to active, persists hand-dialed policy, broadcasts on WS, and keeps metrics in-memory (0 DO writes)", async () => {
    const { state, stats } = makeMockStorage();
    const hub = new FleetHub(state, makeEnv());
    expect((await hub.fetch(new Request(policyUrl))).status).toBe(401);

    const def = (await (await hub.fetch(new Request(policyUrl, { headers: auth }))).json()) as { normalizerMode: string; hosts: Record<string, { cpuCapPct: number }> };
    expect(def.normalizerMode).toBe("active");
    expect(def.hosts.pc.cpuCapPct).toBe(70);

    const got: string[] = [];
    const sockets = (hub as unknown as { dashboardSockets: Set<unknown> }).dashboardSockets;
    sockets.add({ send: (m: string) => got.push(m) });

    const putRes = await hub.fetch(
      new Request(policyUrl, {
        method: "PUT",
        headers: auth,
        body: JSON.stringify({
          normalizerMode: "off",
          hosts: { pc: { cpuCapPct: 85, ramCapPct: 70, spillCpuPct: 80, spillRamPct: 80, threadCapPct: 75 } },
          pinnedLocal: ["cargo check --bin win-gui"],
        }),
      }),
    );
    expect(putRes.status).toBe(200);
    expect(stats.put).toBe(1);
    expect(JSON.parse(got[0])).toMatchObject({ type: "guard-policy", guardPolicy: { normalizerMode: "off" } });

    const bad = await hub.fetch(new Request(policyUrl, { method: "PUT", headers: auth, body: JSON.stringify({ normalizerMode: "magic" }) }));
    expect(bad.status).toBe(400);

    const putsBeforeMetrics = stats.put;
    const postRes = await hub.fetch(
      new Request(metricsUrl, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          updatedAt: "2026-12-15T06:30:00.000Z",
          windowHours: 48,
          totalJobs: 1090,
          clampedCount: 5,
          spilledCount: 28,
          normalizedCount: 0,
          envFailCount: 27,
          hostLoads: { pc: { host: "owner-pc", platform: "win32", cores: 24, cpuPct: 18, ramUsedPct: 40, at: 1 } },
          byPlace: [{ place: "boat", jobs: 669, failed: 142, envFailed: 12, syncP50Ms: 2611, wallP50Ms: 5184, wallP95Ms: 43836 }],
          recentAudit: [],
        }),
      }),
    );
    expect(postRes.status).toBe(200);
    expect(stats.put).toBe(putsBeforeMetrics); // 0 DO storage writes for metrics!

    const pool = (await (await hub.fetch(new Request("https://compute.example.com/api/pool", { headers: auth }))).json()) as {
      guardPolicy: { normalizerMode: string; hosts: { pc: { cpuCapPct: number } } };
      guardMetrics: { totalJobs: number };
    };
    expect(pool.guardPolicy.normalizerMode).toBe("off");
    expect(pool.guardPolicy.hosts.pc.cpuCapPct).toBe(85);
    expect(pool.guardMetrics.totalJobs).toBe(1090);
  });
});

describe("FleetHub pool leases survive a hub restart, a deploy or a dropped socket", () => {
  const X = { place: "boat:sbx1", exclusive: true };
  const openLeaseSocket = async (hub: FleetHub): Promise<FakeSocket> =>
    ((await hub.fetch(new Request(`${HUB}/ws/lease?token=admin-secret`, { headers: { Upgrade: "websocket" } }))) as unknown as { webSocket: FakeSocket }).webSocket;
  /** Sends a message and returns the hub's answer to it (the fake sockets deliver at once). */
  const ask = (ws: FakeSocket, msg: Record<string, unknown>) => {
    const before = ws.received.length;
    ws.send(JSON.stringify(msg));
    return JSON.parse(String(ws.received[before])) as Record<string, any>;
  };
  const place = (ws: FakeSocket, id: string, extra: Record<string, unknown> = {}) => ask(ws, { type: "place", job: { id, need: "cpu", cmd: id }, candidates: [X], ...extra });
  const leaseList = async (hub: FleetHub) => ((await (await hub.fetch(new Request(`${HUB}/api/leases`, { headers: ADMIN }))).json()) as { leases: { id: string; place: string; exclusive: boolean }[] }).leases;

  it("a restarted hub still holds every lease where it was, exclusive, until its runner resumes it", async () => {
    // Replays the bad sequence: a runs on exclusive X; the hub restarts (deploy) and loses its memory; b asks for X.
    await withFakeSockets(async () => {
      const { state } = makeMockStorage();
      const before = new FleetHub(state, makeEnv());
      const a = await openLeaseSocket(before);
      expect(place(a, "cj-a")).toMatchObject({ type: "placed", lease: { id: "cj-a", place: X.place, exclusive: true } });
      const after = new FleetHub(state, makeEnv()); // same storage, nothing in memory
      expect(await leaseList(after)).toMatchObject([{ id: "cj-a", place: X.place, exclusive: true }]);
      const b = await openLeaseSocket(after);
      expect(place(b, "cj-b")).toMatchObject({ type: "full" });
      // a's runner reconnects and takes its lease back as it was.
      const a2 = await openLeaseSocket(after);
      expect(place(a2, "cj-a", { resume: true, candidates: [X] })).toMatchObject({ type: "placed", resumed: true, lease: { id: "cj-a", exclusive: true } });
      expect(place(b, "cj-b")).toMatchObject({ type: "full" });
      a2.close(1000); // done
      expect(await leaseList(after)).toEqual([]);
      expect(place(b, "cj-b")).toMatchObject({ type: "placed" });
    });
  });

  it("a lease whose runner never comes back is let go once LEASE_ORPHAN_GRACE_MS has passed", async () => {
    await withFakeSockets(async () => {
      const { state } = makeMockStorage();
      let clock = Date.parse("2026-12-20T12:00:00Z");
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
      try {
        const a = await openLeaseSocket(new FleetHub(state, makeEnv()));
        place(a, "cj-a");
        const after = new FleetHub(state, makeEnv());
        const b = await openLeaseSocket(after);
        clock += LEASE_ORPHAN_GRACE_MS - 1000;
        expect(place(b, "cj-b")).toMatchObject({ type: "full" });
        clock += 2000;
        expect(place(b, "cj-b")).toMatchObject({ type: "placed" });
        expect((await leaseList(after)).map((l) => l.id)).toEqual(["cj-b"]);
        // And it is gone from storage: another restart does not bring it back.
        expect((await leaseList(new FleetHub(state, makeEnv()))).map((l) => l.id)).toEqual(["cj-b"]);
      } finally {
        nowSpy.mockRestore();
      }
    });
  });

  it("a socket that drops keeps its lease for its runner; a done close lets it go at once", async () => {
    await withFakeSockets(async () => {
      const { state } = makeMockStorage();
      const hub = new FleetHub(state, makeEnv());
      const a = await openLeaseSocket(hub);
      expect(place(a, "cj-a")).toMatchObject({ type: "placed", heartbeat: true });
      a.close(); // dropped: no "done"
      const b = await openLeaseSocket(hub);
      expect(place(b, "cj-b")).toMatchObject({ type: "full" });
      // A stop sent while a's runner is away reaches it once it is back.
      const stop = await (await hub.fetch(new Request(`${HUB}/api/leases/cj-a/stop`, { method: "POST", headers: ADMIN }))).json();
      expect(stop).toMatchObject({ ok: true, pending: true });
      const a2 = await openLeaseSocket(hub);
      expect(place(a2, "cj-a", { resume: true })).toMatchObject({ type: "placed", resumed: true });
      expect(a2.received.map((m) => JSON.parse(String(m)).type)).toEqual(["placed", "stop"]);
      expect(ask(a2, { type: "ping" })).toEqual({ type: "pong" });
      // The first socket's late close does not take the lease from the resumed one.
      a.close();
      expect(place(b, "cj-b")).toMatchObject({ type: "full" });
      a2.close(1000);
      expect(place(b, "cj-b")).toMatchObject({ type: "placed" });
    });
  });
});
