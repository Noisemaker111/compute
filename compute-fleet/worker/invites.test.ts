// Proof for Guest Give/View: guests see nothing private, Give codes make one-machine tokens, View codes show only their scope.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import worker, { FleetHub, type Env } from "./index";
import { buildViewState, generateCode, matchCode, RedeemLimiter } from "./invites";
import { clampLimits, checkNodeAllowance, normalizeViewScope, type PoolSummaryResponse } from "../shared/types";

const ORIGIN = "https://compute.example.com";
const ADMIN = { Authorization: "Bearer admin-secret" };

function makeStorage() {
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
  return { store, state: { storage } as unknown as DurableObjectState };
}

/** A real FleetHub behind the real Worker, with Access switched ON (an AUD is set) and no JWT anywhere. */
function makeHub() {
  const { store, state } = makeStorage();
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
  hub = new FleetHub(state, env);
  const viaWorker = (path: string, init?: RequestInit) => worker.fetch(new Request(ORIGIN + path, init), env);
  const asAdmin = (path: string, init: RequestInit = {}) =>
    hub.fetch(new Request(ORIGIN + path, { ...init, headers: { ...ADMIN, "Content-Type": "application/json", ...(init.headers as Record<string, string>) } }));
  return { hub, env, store, viaWorker, asAdmin };
}

const post = (body: unknown, ip = "203.0.113.7", extra: Record<string, string> = {}): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip, ...extra },
  body: JSON.stringify(body),
});

// Node can't build a 101 Response or a WebSocketPair; the same shim index.test.ts uses.
class MockSocket {
  peer: MockSocket | null = null;
  listeners = new Map<string, Array<(ev: { data?: unknown; code?: number }) => void>>();
  closed = false;
  closeCode: number | null = null;
  accept() {}
  addEventListener(type: string, fn: (ev: { data?: unknown }) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  send(data: unknown) {
    if (!this.peer || this.peer.closed) return;
    for (const fn of this.peer.listeners.get("message") ?? []) fn({ data });
  }
  close(code?: number) {
    this.closed = true;
    this.closeCode = code ?? null;
    for (const fn of this.listeners.get("close") ?? []) fn({ code });
  }
}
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

const HW = { hostname: "guest-box", platform: "win32", arch: "x64", cores: 8, ramTotalGb: 16, diskTotalGb: 500, gpuName: null, vramTotalGb: 0 };

describe("1. a guest gets nothing private", () => {
  it("/api/me says guest, and every admin API answers 401 through the real Worker gate", async () => {
    const { viaWorker } = makeHub();
    const me = await viaWorker("/api/me");
    expect(me.status).toBe(200);
    expect(await me.json()).toEqual({ role: "guest" });

    for (const [path, init] of [
      ["/api/pool", undefined],
      ["/api/fleet", undefined],
      ["/api/invites", undefined],
      ["/api/invites", post({ kind: "give" })],
      ["/api/leases", undefined],
      ["/api/nodes/any", undefined],
      ["/api/pool/trends", undefined],
    ] as const) {
      const res = await viaWorker(path, init);
      expect(res.status, `${path}`).toBe(401);
      expect(await res.text()).not.toMatch(/join-secret|admin-secret|joinToken|places/);
    }
  });

  it("FleetHub itself refuses the admin APIs without the admin token or a verified user (defence in depth)", async () => {
    const { hub } = makeHub();
    for (const path of ["/api/pool", "/api/fleet", "/api/invites"]) {
      const res = await hub.fetch(new Request(ORIGIN + path));
      expect(res.status, path).toBe(401);
    }
    const del = await hub.fetch(new Request(ORIGIN + "/api/invites/0123456789abcdef", { method: "DELETE" }));
    expect(del.status).toBe(401);
  });

  it("/admin needs Access, and a signed-in visit goes back to /", async () => {
    const { viaWorker, env } = makeHub();
    expect((await viaWorker("/admin")).status).toBe(401);
    const dev = await worker.fetch(new Request(ORIGIN + "/admin"), { ...env, CF_ACCESS_DISABLE: "1" });
    expect(dev.status).toBe(302);
    expect(dev.headers.get("Location")).toBe("/");
  });
});

describe("2. a Give code", () => {
  it("is single-use, locks out after 5 wrong tries, downloads only a one-machine token, and stops working once revoked", async () => {
    const { viaWorker, asAdmin, hub } = makeHub();
    const made = await asAdmin("/api/invites", { method: "POST", body: JSON.stringify({ kind: "give", label: "Sam's laptop" }) });
    expect(made.status).toBe(201);
    const invite = (await made.json()) as { id: string; code: string; expiresAt: string };
    expect(invite.code).toMatch(/^\d{6}$/);
    expect(Date.parse(invite.expiresAt) - Date.now()).toBeGreaterThan(9 * 60_000);

    // 5 wrong codes from one IP, then even the right code gets 429 with Retry-After.
    const wrong = invite.code === "000000" ? "000001" : "000000";
    for (let i = 0; i < 5; i++) {
      expect((await viaWorker("/api/give/redeem", post({ code: wrong }, "198.51.100.9"))).status).toBe(400);
    }
    const locked = await viaWorker("/api/give/redeem", post({ code: invite.code }, "198.51.100.9"));
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get("Retry-After"))).toBeGreaterThan(0);

    // The right code from another IP works once ("123 456" spacing allowed), then never again.
    const spaced = `${invite.code.slice(0, 3)} ${invite.code.slice(3)}`;
    const ok = await viaWorker("/api/give/redeem", post({ code: spaced, os: "win", label: "Sam's laptop" }));
    expect(ok.status).toBe(200);
    const redeemed = (await ok.json()) as { downloadUrl: string; filename: string; label: string };
    expect(redeemed.filename).toBe("Compute-Give.cmd");
    expect(redeemed.label).toBe("Sams laptop");
    expect((await viaWorker("/api/give/redeem", post({ code: invite.code }))).status).toBe(400);

    // The download is an attachment carrying only this machine's token, never the fleet join or admin token.
    const dl = await viaWorker(redeemed.downloadUrl);
    expect(dl.status).toBe(200);
    expect(dl.headers.get("Content-Disposition")).toBe('attachment; filename="Compute-Give.cmd"');
    const script = await dl.text();
    expect(script.startsWith("@echo off\r\n")).toBe(true);
    expect(script).not.toContain("join-secret");
    expect(script).not.toContain("admin-secret");
    const inviteToken = /\$inviteToken = '([0-9a-f]{32})'/.exec(script)?.[1];
    expect(inviteToken).toBeTruthy();
    expect(script).toContain("--invite-token");
    expect((await viaWorker(redeemed.downloadUrl)).status).toBe(410);

    // The token is no admin key.
    expect((await hub.fetch(new Request(ORIGIN + "/api/fleet", { headers: { Authorization: `Bearer ${inviteToken}` } }))).status).toBe(401);

    // /ws/worker takes it for one machine only.
    const connect = (id: string, token: string) =>
      viaWorker(`/ws/worker?id=${id}&token=${token}`, { headers: { Upgrade: "websocket" } }) as unknown as Promise<Response & { webSocket: MockSocket }>;
    const sock = await connect("guest-box-1", inviteToken!);
    expect(sock.status).toBe(101);
    sock.webSocket.send(JSON.stringify({ type: "hello", label: "Sams laptop", hardware: HW, ownerToken: "owner-token-0123456789", telemetry: null }));
    await new Promise((r) => setImmediate(r));
    expect((await connect("someone-else", inviteToken!)).status).toBe(403);
    expect((await connect("guest-box-1", "f".repeat(32))).status).toBe(401);

    const list = (await (await asAdmin("/api/invites")).json()) as { codes: unknown[]; grants: Array<{ id: string; nodeId: string; online: boolean }> };
    expect(list.codes).toHaveLength(0);
    expect(list.grants).toEqual([expect.objectContaining({ id: invite.id, nodeId: "guest-box-1", online: true })]);

    // Revoking closes its socket (4003), forgets the machine and refuses the token from then on.
    expect((await asAdmin(`/api/invites/${invite.id}`, { method: "DELETE" })).status).toBe(200);
    expect(sock.webSocket.peer!.closed).toBe(true);
    expect(sock.webSocket.peer!.closeCode).toBe(4003);
    const fleet = (await (await asAdmin("/api/fleet")).json()) as { nodes: Array<{ id: string }> };
    expect(fleet.nodes.map((n) => n.id)).not.toContain("guest-box-1");
    expect((await connect("guest-box-1", inviteToken!)).status).toBe(401);
  });

  it("cannot take over a machine id that is already in the fleet", async () => {
    const { viaWorker, asAdmin } = makeHub();
    const owners = (await viaWorker("/ws/worker?id=owner-box&token=join-secret", { headers: { Upgrade: "websocket" } })) as unknown as { webSocket: MockSocket };
    owners.webSocket.send(JSON.stringify({ type: "hello", label: "the owner box", hardware: HW, telemetry: null }));
    await new Promise((r) => setImmediate(r));
    const { code } = (await (await asAdmin("/api/invites", { method: "POST", body: JSON.stringify({ kind: "give" }) })).json()) as { code: string };
    const { downloadUrl } = (await (await viaWorker("/api/give/redeem", post({ code, os: "linux" }))).json()) as { downloadUrl: string };
    const sh = await (await viaWorker(downloadUrl)).text();
    const token = /INVITE_TOKEN='([0-9a-f]{32})'/.exec(sh)![1];
    expect((await viaWorker(`/ws/worker?id=owner-box&token=${token}`, { headers: { Upgrade: "websocket" } })).status).toBe(409);
  });

  it("lets a worker change only its own limits with its owner token, through the guest-reachable owner route", async () => {
    const { viaWorker } = makeHub();
    const w = (await viaWorker("/ws/worker?id=box-a&token=join-secret", { headers: { Upgrade: "websocket" } })) as unknown as { webSocket: MockSocket };
    w.webSocket.send(JSON.stringify({ type: "hello", label: "A", hardware: HW, ownerToken: "owner-token-aaaaaaaaaaaa", telemetry: null }));
    await new Promise((r) => setImmediate(r));
    const patch = (token: string) => viaWorker("/api/owner/box-a/limits", { method: "PATCH", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ profile: "work" }) });
    expect((await patch("owner-token-bbbbbbbbbbbb")).status).toBe(401);
    const res = await patch("owner-token-aaaaaaaaaaaa");
    expect(res.status).toBe(200);
    const { node } = (await res.json()) as { node: { limits: Record<string, unknown>; ownerUrl?: string } };
    expect(node.limits).toMatchObject({ profile: "work", maxCpuPct: 40, maxRamPct: 40, maxGpuPct: 0, autoPauseOnGame: true });
    expect(node.ownerUrl).toBeUndefined();
  });
});

describe("3. a View code", () => {
  it("shows only the machines and sections the owner picked, and stops working when revoked", async () => {
    const { viaWorker, asAdmin } = makeHub();
    await asAdmin("/api/pool/snapshot", {
      method: "POST",
      body: JSON.stringify({
        places: [
          { id: "pc", cpuPct: 14, ramFreeGb: 42, status: "ready", statusDetail: "Idle", billingSummary: "$0.99/h secret-cost" },
          { id: "vps", cpuPct: 50, status: "busy", statusDetail: "secret-vps-detail" },
        ],
        expiring: [{ id: "boat", label: "Boat plan", unit: "plan-h", remaining: 540.2, deadlineIso: "2027-01-01T00:00:00.000Z" }],
      }),
    });
    const scope = { machines: ["pc"], showHardware: true, showLiveUsage: true, showActivity: true, showCosts: false, showCommands: false, showPaidBalances: false, sessionTtlHours: 2 };
    const made = (await (await asAdmin("/api/invites", { method: "POST", body: JSON.stringify({ kind: "view", scope }) })).json()) as { id: string; code: string; scope: unknown };
    expect(made.scope).toEqual(scope);

    const res = await viaWorker("/api/view/redeem", post({ code: made.code }));
    expect(res.status).toBe(200);
    const cookie = res.headers.get("Set-Cookie")!;
    expect(cookie).toMatch(/^cf_view_session=[0-9a-f]{64}; Path=\/; Max-Age=7200; HttpOnly; Secure; SameSite=Lax$/);
    const session = cookie.split(";")[0];
    expect((await viaWorker("/api/view/redeem", post({ code: made.code }))).status).toBe(400);

    const me = (await (await viaWorker("/api/me", { headers: { Cookie: session } })).json()) as { role: string; viewId: string };
    expect(me).toMatchObject({ role: "viewer", viewId: made.id });

    const stateRes = await viaWorker("/api/view/state", { headers: { Cookie: session } });
    expect(stateRes.status).toBe(200);
    const raw = await stateRes.text();
    const state = JSON.parse(raw) as { machines: Array<Record<string, unknown>>; balances?: unknown };
    expect(state.machines.map((m) => m.id)).toEqual(["pc"]);
    expect(state.machines[0].hardware).toBeTruthy();
    expect(state.machines[0].live).toMatchObject({ cpuPct: 14 });
    expect(state.machines[0].cost).toBeUndefined();
    expect(state.balances).toBeUndefined();
    for (const secret of ["secret-cost", "secret-vps-detail", "Boat plan", "billingSummary", "joinToken", "join-secret", "ownerUrl", "hubUrl", "warmRepos", "capabilities"]) {
      expect(raw, secret).not.toContain(secret);
    }

    // The cookie is no admin key.
    expect((await viaWorker("/api/pool", { headers: { Cookie: session } })).status).toBe(401);

    expect((await asAdmin(`/api/invites/${made.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await viaWorker("/api/view/state", { headers: { Cookie: session } })).status).toBe(401);
    expect(await (await viaWorker("/api/me", { headers: { Cookie: session } })).json()).toEqual({ role: "guest" });
  });

  it("strips repos and commands from activity unless showCommands is on, and balances unless showPaidBalances is on", () => {
    const pool = {
      places: [
        { id: "pc", label: "PC", kind: "pc", online: true, status: "busy", statusDetail: "", platform: "win32", cpuCoresTotal: 16, ramTotalGb: 64, ramFreeGb: 30, vramTotalGb: 16, gpuName: "GPU", diskFreeGb: 100, diskTotalGb: 1000, cpuPct: 40, loadHistory: [1, 2], billingSummary: "$0", updatedAt: null },
        { id: "fleet:n2", fleetNodeId: "n2", label: "Other", kind: "fleet", online: true, status: "ready", statusDetail: "", platform: "linux", cpuCoresTotal: 4, ramTotalGb: 8, ramFreeGb: 4, vramTotalGb: 0, gpuName: null, diskFreeGb: 10, diskTotalGb: 50, cpuPct: 5, loadHistory: [], billingSummary: "$0", updatedAt: null },
      ],
      recentEvents: [
        { id: "1", nodeId: "pc", nodeLabel: "PC", jobNum: 1, phase: "start", kind: "cpu", ts: "2026-12-08T10:00:00.000Z", exitCode: null, durationMs: null, cores: 2, repo: "private-repo", cmd: "secret build cmd" },
        { id: "2", nodeId: "n2", nodeLabel: "Other", jobNum: 2, phase: "start", kind: "cpu", ts: "2026-12-08T10:00:00.000Z", exitCode: null, durationMs: null, cores: 2, repo: "other-repo", cmd: "other cmd" },
      ],
      runningJobs: [{ id: "j", source: "lease", repo: "private-repo", cmd: "secret build cmd", place: "pc", placeLabel: "PC", reason: "", startedAt: "2026-12-08T10:00:00.000Z", predP50Ms: null, predP90Ms: null, cores: 2, ramGb: 2, costLabel: "$0", stoppable: true }],
      expiring: [{ id: "boat", label: "Boat", unit: "plan-h", remaining: 5, deadlineIso: "2027-01-01T00:00:00.000Z", daysLeft: 20 }],
    } as unknown as PoolSummaryResponse;
    const base = normalizeViewScope({ machines: ["pc"], showActivity: true });
    const hidden = JSON.stringify(buildViewState(pool, base, "x"));
    expect(hidden).not.toContain("secret build cmd");
    expect(hidden).not.toContain("private-repo");
    expect(hidden).not.toContain("other cmd");
    expect(hidden).not.toContain("balances");
    const shown = buildViewState(pool, { ...base, showCommands: true, showPaidBalances: true }, "x");
    expect(shown.machines[0].activity).toEqual([expect.objectContaining({ cmd: "secret build cmd", repo: "private-repo" })]);
    expect(shown.machines[0].running).toEqual([expect.objectContaining({ cmd: "secret build cmd" })]);
    expect(shown.balances).toHaveLength(1);
    const fleetOnly = buildViewState(pool, normalizeViewScope({ machines: ["fleet:n2"], showActivity: true }), "x");
    expect(fleetOnly.machines.map((m) => m.id)).toEqual(["fleet:n2"]);
    expect(fleetOnly.machines[0].activity).toHaveLength(1);
  });
});

describe("code and limit helpers", () => {
  it("makes 6-digit codes that skip ones already in use, and matches only the exact code", () => {
    const taken = new Set(Array.from({ length: 999_990 }, (_, i) => String(i).padStart(6, "0")));
    const code = generateCode(taken);
    expect(Number(code)).toBeGreaterThanOrEqual(999_990);
    expect(matchCode([{ code: "123456" }, { code: "654321" }], "654321")).toEqual({ code: "654321" });
    expect(matchCode([{ code: "123456" }], "12345")).toBeNull();
  });

  it("limits wrong codes per IP and across all IPs, then forgets them after the window", () => {
    const l = new RedeemLimiter({ windowMs: 1000, perIp: 2, global: 3 });
    l.fail("a", 0);
    expect(l.blockedFor("a", 1)).toBeNull();
    l.fail("a", 10);
    expect(l.blockedFor("a", 20)).toBe(1);
    expect(l.blockedFor("b", 20)).toBeNull();
    l.fail("b", 30);
    expect(l.blockedFor("c", 40)).toBe(1);
    expect(l.blockedFor("a", 1100)).toBeNull();
  });

  it("applies profiles, keeps old nodes' limits unchanged, and honours the RAM/GPU % and game pause", () => {
    const old = clampLimits({}, HW);
    expect(old).not.toHaveProperty("maxRamPct");
    expect(old).not.toHaveProperty("profile");
    const gaming = clampLimits({ profile: "gaming" }, HW, old);
    expect(gaming).toMatchObject({ profile: "gaming", maxCpuPct: 10, maxRamPct: 15, maxGpuPct: 0, autoPauseOnGame: true });
    expect(clampLimits({ maxCpuPct: 55 }, HW, gaming).profile).toBe("custom");
    expect(clampLimits({ maxRamPct: 1, maxGpuPct: 400 }, HW, old)).toMatchObject({ maxRamPct: 5, maxGpuPct: 100 });
    const node = { online: true, hardware: HW, limits: { ...old, maxRamGb: 8, maxRamPct: 25, autoPauseOnGame: true }, telemetry: null };
    expect(checkNodeAllowance(node, { kind: "cpu", needRamGb: 6 }).reason).toContain("slider allows 4 GB");
    const playing = { ...node, telemetry: { cpuPct: 1, ramFreeGb: 8, diskFreeGb: 400, workspaceUsedGb: 0, gpuUtilPct: 0, vramUsedGb: 0, gpuTempC: null, activeGame: "SomeGame", activeJobs: [], updatedAt: "" } };
    expect(checkNodeAllowance(playing, { kind: "cpu" })).toEqual({ allowed: false, reason: "paused while SomeGame is running" });
  });
});
