// Layer-0 env/verify.ts readiness gate proof for FleetHub + compute-worker.mjs:
// 0 DO storage writes for envVerify, /api/fleet exposure, fail-closed requireEnvVerified + digest dispatch, and worker boot CAPS gating.
import { describe, expect, it } from "vitest";
import type { EnvVerifyStatus, FleetNode } from "../shared/types";
import { FleetHub, type Env } from "./index";
// @ts-expect-error plain-JS worker module, no types
import * as W from "../worker-agent/compute-worker.mjs";

const HUB = "https://compute.example.com";
const ADMIN = { Authorization: "Bearer admin-secret", "Content-Type": "application/json" };
const DIGEST_A = "sha256:0123456789abcdef";
const DIGEST_B = "sha256:fedcba9876543210";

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
  return { store, storage, stats, state: { storage } as unknown as DurableObjectState };
}

class MockSocket {
  peer: MockSocket | null = null;
  listeners = new Map<string, Array<(ev: { data?: unknown }) => void>>();
  received: unknown[] = [];
  closed = false;

  accept() {}
  addEventListener(type: string, fn: (ev: { data?: unknown }) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  send(data: unknown) {
    if (!this.peer || this.peer.closed) return;
    this.peer.received.push(data);
    for (const fn of this.peer.listeners.get("message") ?? []) fn({ data });
  }
  close() {
    this.closed = true;
    for (const fn of this.listeners.get("close") ?? []) fn({});
    if (this.peer && !this.peer.closed) {
      this.peer.closed = true;
      for (const fn of this.peer.listeners.get("close") ?? []) fn({});
    }
  }
}

async function withFakeSockets(fn: () => Promise<void>) {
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

const baseHardware = {
  hostname: "worker-box",
  platform: "linux",
  arch: "x64",
  cores: 8,
  ramTotalGb: 32,
  diskTotalGb: 200,
  gpuName: null,
  vramTotalGb: 0,
};

const baseTelemetry = () => ({
  cpuPct: 5,
  cpuTempC: 45,
  ramFreeGb: 24,
  diskFreeGb: 120,
  workspaceUsedGb: 0,
  gpuUtilPct: 0,
  vramUsedGb: 0,
  gpuTempC: null,
  frameDrops: 0,
  wakeP99Ms: 0.4,
  activeGame: null,
  activeJobs: [],
  updatedAt: new Date().toISOString(),
});

const verifiedStatus = (digest = DIGEST_A): EnvVerifyStatus => ({
  ok: true,
  digest,
  passed: 17,
  total: 17,
  failed: [],
  checkedAt: "2026-12-10T18:00:00.000Z",
});

const failingStatus = (digest = DIGEST_A): EnvVerifyStatus => ({
  ok: false,
  digest,
  passed: 15,
  total: 17,
  failed: ["python", "cargo"],
  checkedAt: "2026-12-10T18:00:00.000Z",
  reason: "failed tools: python, cargo",
});

async function connectWorker(hub: FleetHub, id: string, hello: Record<string, unknown>): Promise<MockSocket> {
  const res = (await hub.fetch(
    new Request(`${HUB}/ws/worker?id=${encodeURIComponent(id)}&token=join-secret`, {
      headers: { Upgrade: "websocket" },
    }),
  )) as unknown as { status: number; webSocket: MockSocket };
  expect(res.status).toBe(101);
  res.webSocket.send(JSON.stringify({ type: "hello", ...hello }));
  await new Promise((r) => setTimeout(r, 10));
  return res.webSocket;
}

describe("FleetHub Layer-0 envVerify readiness gate", () => {
  it("stores envVerify in memory only (0 DO storage writes for envVerify) and exposes it on /api/fleet", async () => {
    await withFakeSockets(async () => {
      const { store, state, stats } = makeMockStorage();
      const hub = new FleetHub(state, makeEnv());

      const ws = await connectWorker(hub, "worker-ok", {
        label: "Verified Box",
        hardware: baseHardware,
        telemetry: baseTelemetry(),
        caps: ["workspace", "outs", "binary-telemetry", "env-verified"],
        envVerify: verifiedStatus(DIGEST_A),
      });

      // Persisted node record in DO storage MUST NOT hold envVerify or volatile "env-verified" cap.
      const storedRow = store.get("node:worker-ok") as Record<string, unknown>;
      expect(storedRow).toBeDefined();
      expect("envVerify" in storedRow).toBe(false);
      expect(storedRow.caps).not.toContain("env-verified");

      const putsAfterFirstHello = stats.put;
      const readsAfterFirstHello = stats.get + stats.list;

      // /api/fleet exposes live envVerify + "env-verified" cap with 0 DO storage reads/writes.
      const fleet1 = (await (await hub.fetch(new Request(`${HUB}/api/fleet`, { headers: ADMIN }))).json()) as { nodes: FleetNode[] };
      const node1 = fleet1.nodes.find((n) => n.id === "worker-ok");
      expect(node1?.envVerify).toMatchObject({ ok: true, digest: DIGEST_A, passed: 17, total: 17, failed: [] });
      expect(node1?.caps).toContain("env-verified");

      // Subsequent hello toggling envVerify -> failing does strictly ZERO DO storage writes!
      ws.send(
        JSON.stringify({
          type: "hello",
          label: "Verified Box",
          hardware: baseHardware,
          telemetry: baseTelemetry(),
          caps: ["workspace", "outs", "binary-telemetry"],
          envVerify: failingStatus(DIGEST_A),
        }),
      );
      await new Promise((r) => setTimeout(r, 10));
      expect(stats.put).toBe(putsAfterFirstHello);

      const fleet2 = (await (await hub.fetch(new Request(`${HUB}/api/fleet`, { headers: ADMIN }))).json()) as { nodes: FleetNode[] };
      const node2 = fleet2.nodes.find((n) => n.id === "worker-ok");
      expect(node2?.envVerify).toMatchObject({ ok: false, digest: DIGEST_A, passed: 15, total: 17, failed: ["python", "cargo"] });
      expect(node2?.caps).not.toContain("env-verified");

      // Re-verifying via hello or env_verify message also does strictly ZERO DO storage writes!
      ws.send(JSON.stringify({ type: "env_verify", envVerify: verifiedStatus(DIGEST_B) }));
      await new Promise((r) => setTimeout(r, 10));
      expect(stats.put).toBe(putsAfterFirstHello);
      expect(stats.get + stats.list).toBe(readsAfterFirstHello);

      const fleet3 = (await (await hub.fetch(new Request(`${HUB}/api/fleet`, { headers: ADMIN }))).json()) as { nodes: FleetNode[] };
      const node3 = fleet3.nodes.find((n) => n.id === "worker-ok");
      expect(node3?.envVerify?.digest).toBe(DIGEST_B);
      expect(node3?.caps).toContain("env-verified");

      // Disconnecting clears live envVerify and strips "env-verified" from offline node caps.
      ws.close();
      await new Promise((r) => setTimeout(r, 10));
      const fleet4 = (await (await hub.fetch(new Request(`${HUB}/api/fleet`, { headers: ADMIN }))).json()) as { nodes: FleetNode[] };
      const node4 = fleet4.nodes.find((n) => n.id === "worker-ok");
      expect(node4?.online).toBe(false);
      expect(node4?.envVerify).toBeNull();
      expect(node4?.caps).not.toContain("env-verified");
      expect(stats.put).toBe(putsAfterFirstHello);
    });
  });

  it("strips spoofed env-verified cap when envVerify fails or counts are inconsistent", async () => {
    await withFakeSockets(async () => {
      const { state } = makeMockStorage();
      const hub = new FleetHub(state, makeEnv());

      await connectWorker(hub, "worker-liar", {
        label: "Liar Box",
        hardware: baseHardware,
        telemetry: baseTelemetry(),
        caps: ["workspace", "outs", "env-verified"],
        // Claims ok: true even though passed < total and failed is non-empty!
        envVerify: { ok: true, digest: DIGEST_A, passed: 16, total: 17, failed: ["go"], checkedAt: "2026-12-10T18:00:00.000Z" },
      });

      const fleet = (await (await hub.fetch(new Request(`${HUB}/api/fleet`, { headers: ADMIN }))).json()) as { nodes: FleetNode[] };
      const liar = fleet.nodes.find((n) => n.id === "worker-liar");
      expect(liar?.envVerify?.ok).toBe(false);
      expect(liar?.caps).not.toContain("env-verified");
    });
  });

  it("POST /api/nodes/:id/run enforces requireEnvVerified + requiredEnvDigest fail-closed while keeping unflagged jobs backward-compatible", async () => {
    await withFakeSockets(async () => {
      const { state } = makeMockStorage();
      const hub = new FleetHub(state, makeEnv());

      const wsVerified = await connectWorker(hub, "node-verified", {
        label: "Verified Node",
        hardware: baseHardware,
        telemetry: baseTelemetry(),
        caps: ["workspace", "outs", "binary-telemetry", "env-verified"],
        envVerify: verifiedStatus(DIGEST_A),
      });
      const wsFailed = await connectWorker(hub, "node-failed", {
        label: "Drifted Node",
        hardware: baseHardware,
        telemetry: baseTelemetry(),
        caps: ["workspace", "outs", "binary-telemetry"],
        envVerify: failingStatus(DIGEST_A),
      });
      const wsLegacy = await connectWorker(hub, "node-legacy", {
        label: "Friend Legacy Node",
        hardware: baseHardware,
        telemetry: baseTelemetry(),
        caps: ["workspace", "outs", "binary-telemetry"],
      });

      wsVerified.received.length = 0;
      wsFailed.received.length = 0;
      wsLegacy.received.length = 0;

      // 1. Unverified legacy node rejected when requireEnvVerified: true
      const rejLegacy = await hub.fetch(
        new Request(`${HUB}/api/nodes/node-legacy/run`, {
          method: "POST",
          headers: ADMIN,
          body: JSON.stringify({ cmd: "bun test", requireEnvVerified: true }),
        }),
      );
      expect(rejLegacy.status).toBe(409);
      expect(((await rejLegacy.json()) as { error: string }).error).toContain("env/verify.ts not reported");
      expect(wsLegacy.received).toHaveLength(0);

      // 2. Failing node rejected when requireEnvVerified: true
      const rejFailed = await hub.fetch(
        new Request(`${HUB}/api/nodes/node-failed/run`, {
          method: "POST",
          headers: ADMIN,
          body: JSON.stringify({ cmd: "bun test", requireEnvVerified: true }),
        }),
      );
      expect(rejFailed.status).toBe(409);
      expect(((await rejFailed.json()) as { error: string }).error).toContain("python, cargo");
      expect(wsFailed.received).toHaveLength(0);

      // 3. Verified node with wrong digest rejected when requiredEnvDigest mismatches
      const rejMismatch = await hub.fetch(
        new Request(`${HUB}/api/nodes/node-verified/run`, {
          method: "POST",
          headers: ADMIN,
          body: JSON.stringify({ cmd: "bun test", requireEnvVerified: true, requiredEnvDigest: DIGEST_B }),
        }),
      );
      expect(rejMismatch.status).toBe(409);
      expect(((await rejMismatch.json()) as { error: string }).error).toContain("manifest digest mismatch");
      expect(wsVerified.received).toHaveLength(0);

      // 4. Verified node with matching digest accepted and receives run_job
      const okVerified = await hub.fetch(
        new Request(`${HUB}/api/nodes/node-verified/run`, {
          method: "POST",
          headers: ADMIN,
          body: JSON.stringify({ cmd: "bun test", requireEnvVerified: true, requiredEnvDigest: DIGEST_A }),
        }),
      );
      expect(okVerified.status).toBe(200);
      expect(wsVerified.received.map((m) => JSON.parse(String(m)).type)).toContain("run_job");

      // 5. Backward compatibility: legacy node WITHOUT requireEnvVerified still accepts normal jobs
      const okLegacy = await hub.fetch(
        new Request(`${HUB}/api/nodes/node-legacy/run`, {
          method: "POST",
          headers: ADMIN,
          body: JSON.stringify({ cmd: "echo hello" }),
        }),
      );
      expect(okLegacy.status).toBe(200);
      expect(wsLegacy.received.map((m) => JSON.parse(String(m)).type)).toContain("run_job");
    });
  });

  it("/ws/lease place skips unverified and digest-mismatched fleet candidates when requireEnvVerified is set", async () => {
    await withFakeSockets(async () => {
      const { state } = makeMockStorage();
      const hub = new FleetHub(state, makeEnv());

      await connectWorker(hub, "n-legacy", {
        label: "Legacy",
        hardware: baseHardware,
        telemetry: baseTelemetry(),
        caps: ["workspace", "outs"],
      });
      await connectWorker(hub, "n-stale", {
        label: "Stale Digest",
        hardware: baseHardware,
        telemetry: baseTelemetry(),
        caps: ["workspace", "outs", "env-verified"],
        envVerify: verifiedStatus(DIGEST_B),
      });
      await connectWorker(hub, "n-good", {
        label: "Good Verified",
        hardware: baseHardware,
        telemetry: baseTelemetry(),
        caps: ["workspace", "outs", "env-verified"],
        envVerify: verifiedStatus(DIGEST_A),
      });

      const leaseRes = (await hub.fetch(
        new Request(`${HUB}/ws/lease?token=admin-secret`, { headers: { Upgrade: "websocket" } }),
      )) as unknown as { status: number; webSocket: MockSocket };
      expect(leaseRes.status).toBe(101);
      const leaseWs = leaseRes.webSocket;

      leaseWs.send(
        JSON.stringify({
          type: "place",
          requireEnvVerified: true,
          requiredEnvDigest: DIGEST_A,
          job: { id: "j-env-1", cmd: "bun test", need: "cpu" },
          candidates: [
            { place: "fleet:n-legacy", exclusive: false, cores: 2, capacityCores: 8 },
            { place: "fleet:n-stale", exclusive: false, cores: 2, capacityCores: 8 },
            { place: "fleet:n-good", exclusive: false, cores: 2, capacityCores: 8 },
          ],
        }),
      );

      const reply = JSON.parse(String(leaseWs.received.at(-1))) as {
        type: string;
        chosen?: { place: string };
        skipped: Array<{ place: string; reason: string }>;
      };
      expect(reply.type).toBe("placed");
      expect(reply.chosen?.place).toBe("fleet:n-good");
      expect(reply.skipped).toEqual([
        { place: "fleet:n-legacy", reason: "env/verify.ts not reported" },
        { place: "fleet:n-stale", reason: `manifest digest mismatch (got ${DIGEST_B}, want ${DIGEST_A})` },
      ]);
      leaseWs.close();
    });
  });
});

describe("compute-worker.mjs boot envVerify + CAPS gating", () => {
  it("only adds env-verified to CAPS when envVerify.ok === true, and respects COMPUTE_SKIP_ENV_VERIFY=1", async () => {
    try {
      // 1. Opt-out via COMPUTE_SKIP_ENV_VERIFY=1
      W.setEnvVerifyProbe(null);
      const skipped = await W.probeEnvVerify({ env: { COMPUTE_SKIP_ENV_VERIFY: "1" } });
      expect(skipped).toBeNull();

      // 2. Failing probe never adds env-verified
      W.setEnvVerifyProbe(async () => failingStatus(DIGEST_A));
      const failRes = await W.initEnvVerify();
      expect(failRes.ok).toBe(false);
      expect(W.CAPS).not.toContain("env-verified");

      const helloFail = W.buildHelloMessage({
        nodeId: "n1",
        label: "N1",
        ownerToken: "tok",
        hardware: baseHardware,
        telemetry: baseTelemetry(),
        caps: [...W.CAPS, "env-verified"],
        envVerify: failRes,
      });
      expect(helloFail.caps).not.toContain("env-verified");
      expect(helloFail.envVerify).toMatchObject({ ok: false, failed: ["python", "cargo"] });

      // 3. Passing probe adds env-verified and includes envVerify on hello
      W.setEnvVerifyProbe(async () => verifiedStatus(DIGEST_A));
      const okRes = await W.initEnvVerify();
      expect(okRes.ok).toBe(true);
      expect(W.CAPS).toContain("env-verified");

      const helloOk = W.buildHelloMessage({
        nodeId: "n1",
        label: "N1",
        ownerToken: "tok",
        hardware: baseHardware,
        telemetry: baseTelemetry(),
      });
      expect(helloOk.caps).toContain("env-verified");
      expect(helloOk.envVerify).toMatchObject({ ok: true, digest: DIGEST_A, passed: 17, total: 17 });
    } finally {
      // Reset module-level CAPS/probe so sibling tests see clean defaults.
      W.setEnvVerifyProbe(async () => null);
      await W.initEnvVerify();
      W.setEnvVerifyProbe(null);
    }
  });
});
