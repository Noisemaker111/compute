// Proof for "Allow resource usage" pairing: admin-only 2-minute codes, single use, 3-strike burn, per-IP 429, hashed
// per-device tokens pinned to their own machine id, no admin access for a device token, and 1-click revoke (4003).
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import worker, { FleetHub, type Env } from "./index";
import { PAIR_MAX_ACTIVE, PairBook, sha256Hex } from "./pair";

const ORIGIN = "https://compute.example.com";
const ADMIN = { Authorization: "Bearer admin-secret", "Content-Type": "application/json" };

class MockSocket {
  peer: MockSocket | null = null;
  listeners = new Map<string, Array<(ev: { data?: unknown; code?: number; reason?: string }) => void>>();
  closed = false;
  closeCode: number | null = null;
  closeReason: string | null = null;
  received: unknown[] = [];
  accept() {}
  addEventListener(type: string, fn: (ev: { data?: unknown }) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  send(data: unknown) {
    if (!this.peer || this.peer.closed) return;
    this.peer.received.push(data);
    for (const fn of this.peer.listeners.get("message") ?? []) fn({ data });
  }
  close(code?: number, reason?: string) {
    this.closed = true;
    this.closeCode = code ?? null;
    this.closeReason = reason ?? null;
    for (const fn of this.listeners.get("close") ?? []) fn({ code, reason });
  }
}
type WsResponse = Response & { webSocket: MockSocket };

const g = globalThis as Record<string, unknown>;
const prevPair = g.WebSocketPair;
const prevResponse = globalThis.Response;
beforeAll(() => {
  g.WebSocketPair = class {
    0: MockSocket;
    1: MockSocket;
    constructor() {
      const c = new MockSocket();
      const s = new MockSocket();
      c.peer = s;
      s.peer = c;
      this[0] = c;
      this[1] = s;
    }
  };
  g.Response = class extends prevResponse {
    constructor(body?: BodyInit | null, init?: ResponseInit & { webSocket?: MockSocket }) {
      if (init?.status === 101) {
        super(null, { status: 200 });
        Object.defineProperty(this, "webSocket", { value: init.webSocket ?? null });
        Object.defineProperty(this, "status", { value: 101 });
      } else super(body, init);
    }
  };
});
afterAll(() => {
  g.WebSocketPair = prevPair;
  g.Response = prevResponse;
});
afterEach(() => vi.useRealTimers());

/** A real FleetHub behind the real Worker, with Access ON (an AUD is set) and no JWT anywhere. */
function makeHub() {
  const store = new Map<string, unknown>();
  const storage = {
    async get<T>(key: string) { return store.get(key) as T | undefined; },
    async put(key: string, val: unknown) { store.set(key, structuredClone(val)); },
    async delete(key: string) { return store.delete(key); },
    async list<T>(opts?: { prefix?: string }) {
      const out = new Map<string, T>();
      for (const [k, v] of store) if (!opts?.prefix || k.startsWith(opts.prefix)) out.set(k, structuredClone(v) as T);
      return out;
    },
  };
  let hub: FleetHub;
  const env: Env = {
    ASSETS: { fetch: async () => new Response("<!doctype html>", { headers: { "Content-Type": "text/html" } }) } as unknown as Fetcher,
    FLEET_HUB: {
      idFromName: () => "global" as unknown as DurableObjectId,
      get: () => ({ fetch: (r: Request) => hub.fetch(r) }) as unknown as DurableObjectStub,
    } as unknown as DurableObjectNamespace,
    ADMIN_TOKEN: "admin-secret",
    JOIN_TOKEN: "join-secret",
    CF_ACCESS_AUD: "test-aud-123",
    CF_ACCESS_TEAM_DOMAIN: "https://team.example.cloudflareaccess.com",
  };
  hub = new FleetHub({ storage } as unknown as DurableObjectState, env);
  const viaWorker = (path: string, init?: RequestInit) => worker.fetch(new Request(ORIGIN + path, init), env);
  // the owner as the hub sees him after the Worker checked his Access JWT (the ADMIN_TOKEN path inside FleetHub).
  const asAdmin = (path: string, init: RequestInit = {}) => hub.fetch(new Request(ORIGIN + path, { ...init, headers: { ...ADMIN, ...(init.headers as Record<string, string>) } }));
  const mint = async () => {
    const res = await asAdmin("/api/pair/mint", { method: "POST", body: "{}" });
    expect(res.status).toBe(200);
    return (await res.json()) as { code: string; expiresAt: string; ttlSeconds: number; maxAttempts: number };
  };
  const redeem = (code: unknown, ip = "203.0.113.7", extra: Record<string, unknown> = {}) =>
    viaWorker("/api/pair/redeem", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip },
      body: JSON.stringify({ code, ...extra }),
    });
  const pair = async (name = "Sam PC") => {
    const { code } = await mint();
    const res = await redeem(code, `198.51.100.${Math.floor(Math.random() * 200)}`, { deviceName: name });
    expect(res.status).toBe(200);
    return (await res.json()) as { deviceId: string; deviceToken: string; hubUrl: string; label: string };
  };
  const connect = (token: string, id?: string) =>
    viaWorker(`/ws/worker?${id ? `id=${id}&` : ""}token=${encodeURIComponent(token)}`, { headers: { Upgrade: "websocket" } }) as unknown as Promise<WsResponse>;
  return { hub, env, store, viaWorker, asAdmin, mint, redeem, pair, connect };
}

const HW = { hostname: "friend-box", platform: "win32", arch: "x64", cores: 8, ramTotalGb: 16, diskTotalGb: 500, gpuName: null, vramTotalGb: 0 };
const tick = () => new Promise((r) => setImmediate(r));
const wrongOf = (code: string) => (code === "000000" ? "000001" : "000000");

describe("minting a code", () => {
  it("is admin only: no Access JWT, no admin token, or a device token all get 401", async () => {
    const { viaWorker, hub, pair } = makeHub();
    expect((await viaWorker("/api/pair/mint", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status).toBe(401);
    expect((await hub.fetch(new Request(ORIGIN + "/api/pair/mint", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }))).status).toBe(401);
    const { deviceToken } = await pair();
    for (const call of [
      () => viaWorker("/api/pair/mint", { method: "POST", headers: { Authorization: `Bearer ${deviceToken}`, "Content-Type": "application/json" }, body: "{}" }),
      () => hub.fetch(new Request(ORIGIN + "/api/pair/mint", { method: "POST", headers: { Authorization: `Bearer ${deviceToken}`, "Content-Type": "application/json" }, body: "{}" })),
    ]) expect((await call()).status).toBe(401);
  });

  it("returns a uniform 6-digit code good for 120 s and 3 wrong tries, and refuses a non-JSON (cross-site form) post", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-09T23:00:00.000Z"));
    const { mint, asAdmin } = makeHub();
    const m = await mint();
    expect(m.code).toMatch(/^[0-9]{6}$/);
    expect(m).toMatchObject({ ttlSeconds: 120, maxAttempts: 3, expiresAt: "2026-12-09T23:02:00.000Z" });
    expect((await asAdmin("/api/pair/mint", { method: "POST", headers: { "Content-Type": "text/plain" }, body: "{}" })).status).toBe(415);
  });

  it("keeps at most 3 live codes (the oldest is burned)", () => {
    const book = new PairBook();
    const made = Array.from({ length: PAIR_MAX_ACTIVE + 2 }, (_, i) => book.mint(1_000 + i).code);
    expect([...book.codes.values()].map((c) => c.id)).toEqual(made.slice(-PAIR_MAX_ACTIVE).map((c) => c.id));
    expect(book.attempt(made[0].code, 2_000)).toMatchObject({ ok: false, status: 410 });
  });
});

describe("redeeming a code", () => {
  it("gives a per-device cg_ token, stores only its SHA-256, and burns the code at once", async () => {
    const { mint, redeem, store } = makeHub();
    const { code } = await mint();
    const res = await redeem(`${code.slice(0, 3)}-${code.slice(3)}`, "203.0.113.7", {
      deviceName: "Sam's <b>PC</b>",
      hardware: { cpuModel: "Ryzen 7 <script>", cores: 16, ramTotalGb: 32, gpuName: "RTX 4070", vramTotalGb: 12, evil: "x" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { deviceId: string; deviceToken: string; hubUrl: string; label: string };
    expect(body.deviceId).toMatch(/^friend-[0-9a-f]{8}$/);
    expect(body.deviceToken).toMatch(/^cg_[A-Za-z0-9_-]{43}$/);
    expect(body.hubUrl).toBe(ORIGIN);
    expect(body.label).toBe("Sams bPCb");
    expect(JSON.stringify(body)).not.toMatch(/join-secret|admin-secret/);

    const dump = JSON.stringify([...store.entries()]);
    expect(dump).not.toContain(body.deviceToken);
    expect(dump).not.toContain(body.deviceToken.slice(3));
    const saved = store.get(`paired:${body.deviceId}`) as Record<string, unknown>;
    expect(saved).toEqual({
      deviceId: body.deviceId,
      tokenHash: await sha256Hex(body.deviceToken),
      label: "Sams bPCb",
      createdAt: expect.any(String),
      hardware: { cpuModel: "Ryzen 7 script", cores: 16, ramTotalGb: 32, gpuName: "RTX 4070", vramTotalGb: 12 },
    });
    expect([...store.keys()].filter((k) => k.startsWith("paircode:"))).toEqual([]);

    const again = await redeem(code, "203.0.113.8");
    expect(again.status).toBe(410);
  });

  it("rejects a code redeemed at +121 s (expired: 410), but takes one at +119 s", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.parse("2026-12-09T23:00:00.000Z");
    const { mint, redeem } = makeHub();
    vi.setSystemTime(t0);
    const late = await mint();
    vi.setSystemTime(t0 + 121_000);
    expect((await redeem(late.code)).status).toBe(410);

    vi.setSystemTime(t0 + 200_000);
    const onTime = await mint();
    vi.setSystemTime(t0 + 200_000 + 119_000);
    expect((await redeem(onTime.code, "203.0.113.9")).status).toBe(200);
  });

  it("3 wrong guesses (from anyone) burn the live code, so even the real code fails on try 4", async () => {
    const { mint, redeem, store } = makeHub();
    const { code } = await mint();
    const wrong = wrongOf(code);
    expect((await redeem(wrong, "192.0.2.1")).status).toBe(401);
    expect((await redeem(wrong, "192.0.2.2")).status).toBe(401);
    expect([...store.values()].some((v) => (v as { wrongAttempts?: number }).wrongAttempts === 2)).toBe(true);
    expect((await redeem(wrong, "192.0.2.3")).status).toBe(401);
    expect([...store.keys()].filter((k) => k.startsWith("paircode:"))).toEqual([]);
    expect((await redeem(code, "192.0.2.4")).status).toBe(410);
  });

  it("locks one IP out with 429 + Retry-After on its 6th wrong guess, while other IPs still get through", async () => {
    const { mint, redeem } = makeHub();
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) statuses.push((await redeem("111111", "198.51.100.9")).status);
    expect(statuses.every((s) => s === 401 || s === 410)).toBe(true);
    const { code } = await mint();
    const sixth = await redeem(code, "198.51.100.9");
    expect(sixth.status).toBe(429);
    expect(Number(sixth.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect((await redeem(code, "198.51.100.10")).status).toBe(200);
  });

  it("refuses bodies over 8 KB (413) and anything that is not 6 ASCII digits (400)", async () => {
    const { viaWorker, redeem, mint } = makeHub();
    const { code } = await mint();
    const big = await viaWorker("/api/pair/redeem", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.50" },
      body: JSON.stringify({ code, deviceName: "x".repeat(9000) }),
    });
    expect(big.status).toBe(413);
    for (const [i, bad] of ["12345", "1234567", "12a456", "１２３４５６", 123456, null].entries()) {
      expect((await redeem(bad, `203.0.113.${60 + i}`)).status, String(bad)).toBe(400);
    }
    // Malformed input never counts against the live code.
    expect((await redeem(code, "203.0.113.52")).status).toBe(200);
  });
});

describe("a device token", () => {
  it("connects /ws/worker only as its own deviceId and cannot pose as vps, pc-sandbox or another name", async () => {
    const { pair, connect, asAdmin } = makeHub();
    const dev = await pair("Sam PC");
    expect((await connect(dev.deviceToken, "vps")).status).toBe(403);
    expect((await connect(dev.deviceToken, "pc-sandbox")).status).toBe(403);
    expect((await connect(dev.deviceToken, "friend-00000000")).status).toBe(403);
    expect((await connect("cg_" + "A".repeat(43), dev.deviceId)).status).toBe(401);

    const sock = await connect(dev.deviceToken);
    expect(sock.status).toBe(101);
    sock.webSocket.send(JSON.stringify({ type: "hello", label: "game-host", hardware: HW, ownerToken: "owner-token-0123456789", telemetry: null, caps: ["workspace"] }));
    await tick();
    const fleet = (await (await asAdmin("/api/fleet")).json()) as { nodes: Array<{ id: string; label: string; pairedFriend?: boolean }> };
    expect(fleet.nodes).toEqual([expect.objectContaining({ id: dev.deviceId, label: "Sam PC", pairedFriend: true })]);
  });

  it("gets 401 on every admin endpoint, through the Worker gate and at FleetHub itself", async () => {
    const { pair, viaWorker, hub } = makeHub();
    const { deviceToken } = await pair();
    const bearer = { Authorization: `Bearer ${deviceToken}` };
    const calls: Array<[string, RequestInit]> = [
      ["/api/fleet", {}],
      ["/api/pool", {}],
      ["/api/leases", {}],
      ["/api/routing", {}],
      ["/api/catalog", {}],
      ["/api/invites", {}],
      ["/api/pair/devices", {}],
      ["/api/pair/mint", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }],
      ["/ws/lease", { headers: { Upgrade: "websocket" } }],
      ["/ws/dashboard", { headers: { Upgrade: "websocket" } }],
    ];
    for (const [path, init] of calls) {
      const headers = { ...(init.headers as Record<string, string>), ...bearer };
      const viaGate = await viaWorker(path, { ...init, headers });
      expect(viaGate.status, `worker ${path}`).toBe(401);
      const atHub = await hub.fetch(new Request(ORIGIN + path, { ...init, headers }));
      expect(atHub.status, `hub ${path}`).toBe(401);
      const asQuery = await hub.fetch(new Request(`${ORIGIN}${path}?token=${encodeURIComponent(deviceToken)}`, { ...init, headers: init.headers }));
      expect(asQuery.status, `hub ?token ${path}`).toBe(401);
    }
  });

  it("only gets jobs once its worker reports the wall, and every job it gets is marked wall: true", async () => {
    const { pair, connect, asAdmin } = makeHub();
    const dev = await pair();
    const sock = await connect(dev.deviceToken);
    const hello = (caps: string[]) => sock.webSocket.send(JSON.stringify({ type: "hello", hardware: HW, telemetry: null, caps }));
    hello(["workspace", "outs"]);
    await tick();
    const run = () => asAdmin(`/api/nodes/${dev.deviceId}/run`, { method: "POST", body: JSON.stringify({ cmd: "echo hi" }) });
    const refused = await run();
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("without the sandbox wall");
    hello(["workspace", "outs", "wall"]);
    await tick();
    const ok = await run();
    expect(ok.status).toBe(200);
    const job = sock.webSocket.received.map((d) => JSON.parse(String(d))).find((m) => m.type === "run_job");
    expect(job).toMatchObject({ type: "run_job", cmd: "echo hi", wall: true });
  });
});

describe("revoking a paired PC", () => {
  it("by the friend's own token: closes its socket with 4003 Revoked, refuses reconnects, and cannot touch another device", async () => {
    const { pair, connect, viaWorker, asAdmin } = makeHub();
    const mine = await pair("Mine");
    const other = await pair("Other");
    const sock = await connect(mine.deviceToken);
    sock.webSocket.send(JSON.stringify({ type: "hello", hardware: HW, telemetry: null }));
    await tick();

    expect((await viaWorker("/api/pair/revoke", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ deviceId: mine.deviceId }) })).status).toBe(401);

    const res = await viaWorker("/api/pair/revoke", {
      method: "POST",
      headers: { Authorization: `Bearer ${mine.deviceToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: other.deviceId }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, revoked: mine.deviceId });
    expect(sock.webSocket.peer!.closeCode).toBe(4003);
    expect(sock.webSocket.peer!.closeReason).toBe("Revoked");
    expect((await connect(mine.deviceToken)).status).toBe(401);

    const { devices } = (await (await asAdmin("/api/pair/devices")).json()) as { devices: Array<Record<string, unknown>> };
    expect(devices.map((d) => d.deviceId)).toEqual([other.deviceId]);
    const fleet = (await (await asAdmin("/api/fleet")).json()) as { nodes: Array<{ id: string }> };
    expect(fleet.nodes.map((n) => n.id)).not.toContain(mine.deviceId);
  });

  it("by the owner (admin): 1 click closes the socket with 4003, ends its running job, and the token never works again", async () => {
    const { pair, connect, asAdmin, hub } = makeHub();
    const dev = await pair("Sam PC");
    const sock = await connect(dev.deviceToken);
    sock.webSocket.send(JSON.stringify({ type: "hello", hardware: HW, telemetry: null, caps: ["wall"] }));
    await tick();

    const listed = await (await asAdmin("/api/pair/devices")).text();
    expect(JSON.parse(listed).devices).toEqual([expect.objectContaining({ deviceId: dev.deviceId, label: "Sam PC", online: true })]);
    expect(listed).not.toMatch(/tokenHash|cg_/);

    const job = await asAdmin(`/api/nodes/${dev.deviceId}/run`, { method: "POST", body: JSON.stringify({ cmd: "sleep-forever" }) });
    const reader = job.body!.getReader();

    const res = await asAdmin("/api/pair/revoke", { method: "POST", body: JSON.stringify({ deviceId: dev.deviceId }) });
    expect(await res.json()).toEqual({ ok: true, revoked: dev.deviceId });
    expect(sock.webSocket.peer!.closeCode).toBe(4003);
    let text = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    expect(text).toContain('"code":137');
    expect((await connect(dev.deviceToken)).status).toBe(401);
    expect((await asAdmin("/api/pair/revoke", { method: "POST", body: JSON.stringify({ deviceId: dev.deviceId }) })).status).toBe(404);
    // A revoke from a signed-in browser must be JSON (a cross-site form cannot set that without a CORS preflight).
    expect((await hub.fetch(new Request(ORIGIN + "/api/pair/revoke", { method: "POST", headers: { Authorization: "Bearer admin-secret", "Content-Type": "text/plain" }, body: "{}" }))).status).toBe(415);
  });

  it("survives a Durable Object restart: paired devices and live codes reload from storage", async () => {
    const h = makeHub();
    const dev = await h.pair();
    const { code } = await h.mint();
    const fresh = new FleetHub({ storage: { get: async (k: string) => h.store.get(k), put: async () => {}, delete: async () => true, list: async (o?: { prefix?: string }) => new Map([...h.store].filter(([k]) => !o?.prefix || k.startsWith(o.prefix))) } } as unknown as DurableObjectState, h.env);
    const sock = (await fresh.fetch(new Request(`${ORIGIN}/ws/worker?token=${encodeURIComponent(dev.deviceToken)}`, { headers: { Upgrade: "websocket" } }))) as WsResponse;
    expect(sock.status).toBe(101);
    const r = await fresh.fetch(new Request(ORIGIN + "/api/pair/redeem", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) }));
    expect(r.status).toBe(200);
  });

  it("timed host access: strictly validates duration, runs unsandboxed only while active, and enforces expiry (auto-revoke & sandbox fallback)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T20:00:00Z"));
    const { hub, viaWorker, asAdmin, mint, connect } = makeHub();

    // Rejects missing / zero / infinite / excessive durations without burning the code.
    const { code } = await mint();
    for (const bad of [
      { enabled: true },
      { enabled: true, durationSec: 30 },
      { enabled: true, durationSec: 999999 },
      { enabled: true, durationSec: 120.5 },
    ]) {
      const r = await viaWorker("/api/pair/redeem", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, deviceName: "Neighbor PC", hostAccess: bad }),
      });
      expect(r.status).toBe(400);
    }

    // Valid 15-minute host access grant with autoRevoke=false (falls back to sandbox at expiry).
    const redeemed = await viaWorker("/api/pair/redeem", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, deviceName: "Neighbor PC", hostAccess: { enabled: true, durationSec: 900, autoRevoke: false } }),
    });
    expect(redeemed.status).toBe(200);
    const dev = (await redeemed.json()) as { deviceId: string; deviceToken: string; hostAccessExpiresAt: string; hostAccessAutoRevoke: boolean };
    expect(dev.hostAccessExpiresAt).toBe("2026-12-16T20:15:00.000Z");
    expect(dev.hostAccessAutoRevoke).toBe(false);

    const sock = await connect(dev.deviceToken);
    expect(sock.status).toBe(101);
    const ownerToken = "owner-tok-host-access-test-00001"; // public-leak: ok
    sock.webSocket.send(JSON.stringify({
      type: "hello",
      nodeId: dev.deviceId,
      label: "Neighbor PC",
      ownerToken,
      hardware: { hostname: "n", platform: "win32", arch: "x64", cores: 8, ramTotalGb: 16, diskTotalGb: 256, gpuName: null, vramTotalGb: 0 },
      caps: ["workspace", "outs", "wall", "host-access"],
    }));
    await new Promise((r) => queueMicrotask(r));

    // Active timer: hostAccess=true dispatches with wall:false & hostAccess:true.
    const runRes = await asAdmin(`/api/nodes/${dev.deviceId}/run`, {
      method: "POST",
      body: JSON.stringify({ cmd: "ipconfig /all", hostAccess: true }),
    });
    expect(runRes.status).toBe(200);
    const sentRun = sock.webSocket.received.find((s): s is string => typeof s === "string" && s.includes('"run_job"'));
    expect(sentRun).toBeTruthy();
    expect(JSON.parse(sentRun!)).toMatchObject({ type: "run_job", wall: false, hostAccess: true });

    // Advance past 15 minutes: DO alarm fires -> kills in-flight unsandboxed job, clears host-access, refuses new hostAccess jobs (403).
    vi.advanceTimersByTime(901_000);
    await hub.alarm();
    const expiredRun = await asAdmin(`/api/nodes/${dev.deviceId}/run`, {
      method: "POST",
      body: JSON.stringify({ cmd: "ipconfig /all", hostAccess: true }),
    });
    expect(expiredRun.status).toBe(403);
    // Sandboxed wall jobs still work when autoRevoke=false.
    const walledRun = await asAdmin(`/api/nodes/${dev.deviceId}/run`, {
      method: "POST",
      body: JSON.stringify({ cmd: "echo ok" }),
    });
    expect(walledRun.status).toBe(200);

    // Owner (with ownerToken) can re-enable with a strict timer; admin CANNOT via owner route.
    const adminAttempt = await asAdmin(`/api/owner/${dev.deviceId}/host-access`, {
      method: "PATCH",
      body: JSON.stringify({ enabled: true, durationSec: 300, autoRevoke: true }),
    });
    expect(adminAttempt.status).toBe(401);
    const ownerGrant = await hub.fetch(new Request(`${ORIGIN}/api/owner/${dev.deviceId}/host-access`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true, durationSec: 300, autoRevoke: true }),
    }));
    expect(ownerGrant.status).toBe(200);

    // Advance past 5 minutes with autoRevoke=true: alarm revokes the entire device (socket 4003, token rejected).
    vi.advanceTimersByTime(301_000);
    await hub.alarm();
    expect(sock.webSocket.peer!.closeCode).toBe(4003);
    expect((await connect(dev.deviceToken)).status).toBe(401);
  });
});
