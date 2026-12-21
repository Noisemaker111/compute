import {
  checkNodeAllowance,
  clampLimits,
  dedicatedLimits,
  defaultGuardPolicy,
  defaultLimits,
  defaultRoutingPolicy,
  evaluateEnvGate,
  nodeCapabilitiesOf,
  normalizeCoreUtilPct,
  normalizeEnvVerify,
  normalizeGuardPolicy,
  normalizeNodeFacts,
  normalizeRoutingPolicy,
  type EnvVerifyStatus,
  type GuardMetricsSnapshot,
  type GuardPolicy,
  type NodeFacts,
  type FleetSnapshot,
  type GpuServiceLease,
  type QueueJob,
  type QueueSummary,
  type RoutingPolicy,
  CATALOG_MAX_OFFERS,
  normalizeCatalogImport,
  normalizeServerOffer,
  sortCatalog,
  type ServerOffer,
  type FinishedJobRecord,
  type FleetNode,
  type NodeCapabilities,
  type NodeHardware,
  type NodeLimits,
  type NodeTelemetry,
  type PoolSnapshotInput,
  type ProcessEventRecord,
  normalizeViewScope,
  type InviteCodeInfo,
  type InviteKind,
  type InvitesResponse,
  type MeResponse,
  type PairedDeviceInfo,
  type PairMintResponse,
  type PairRedeemResponse,
  type ViewScope,
} from "../shared/types";
import {
  computeQueueSummary,
  jobWantsGpu,
  normalizeEnqueueInput,
  normalizeGpuLeaseInput,
  pickActivatableGpuLeases,
  pickDispatchable,
  pruneGpuLeases,
  pruneQueueJobs,
  requeuePreempted,
  sortGpuLeases,
  sortQueueJobs,
} from "../shared/queue";
import {
  buildViewState,
  cleanCodeInput,
  cleanLabel,
  cleanOs,
  CODE_TTL_MS,
  constantTimeEqual,
  generateCode,
  matchCode,
  randomHex,
  readCookie,
  RedeemLimiter,
  TICKET_TTL_MS,
  VIEW_COOKIE,
  type GiveOs,
} from "./invites";
import {
  applyCoreUtilFrame,
  applyTelemetryDelta,
  decodeWireFrame,
  diffTelemetrySample,
  encodeCoreUtilDelta,
  encodeCoreUtilFull,
  encodeNodeIndex,
  encodeProcessEvent,
  encodeTelemetryDelta,
  FRAME_CORE_UTIL,
  FRAME_PROCESS_EVENT,
  FRAME_TELEMETRY_DELTA,
  type NodeIndexEntry,
  type ProcessKind,
  type ProcessPhase,
  type TelemetrySample,
} from "../shared/telemetry-wire";
import { choosePlace, type Candidate, type Lease } from "../shared/lease";
import { WORKER_EXEC_CS, WORKER_MJS } from "./agent-bundle";
import { basicPageResponse } from "./basic-page";
import { renderGiveCmd, renderGiveSh, renderInstallPs1, renderInstallSh, renderUninstallPs1, renderUninstallSh } from "./installers";
import {
  buildPoolSummary,
  buildTrends,
  classifyProcess,
  cleanRepoName,
  emptyHistory,
  emptyTelemetryRing,
  isPcSandboxNode,
  MAX_LOAD_HISTORY,
  mergeJobHistory,
  parseSandboxProcess,
  placeClassOf,
  pushTelemetryPoint,
  telemetryHistoryOf,
  telemetryPointFrom,
  type StoredPoolHistory,
  type StoredPoolSnapshot,
  type TelemetryRing,
} from "./pool";
import { loadCfAuth, verifyAccessJwt } from "../shared/cf-auth";
import { nodeRole, parseMachineRoles, type MachineRoles } from "../shared/machine-roles";
import {
  CLOSE_REVOKED,
  cleanDeviceLabel,
  cleanPairCode,
  cleanPairHardware,
  DEVICE_TOKEN_PREFIX,
  isDeviceTokenShape,
  isHostAccessActive,
  newDeviceToken,
  PAIR_CODE_TTL_MS,
  PAIR_MAX_ATTEMPTS,
  PAIR_MAX_BODY_BYTES,
  PAIR_RATE,
  PairBook,
  parseHostAccessRequest,
  readBodyCapped,
  sha256Hex,
  type PairedDevice,
  type StoredPairCode,
} from "./pair";
import { handleRuns, RUN_MAX_BYTES, RUN_UPLOAD_PREFIX } from "./runs";

const VERIFIED_USER_HEADER = "X-CF-Verified-User";

/** Guest endpoints: reachable without Cloudflare Access; each one checks its own code, cookie or token inside FleetHub. */
const GUEST_API_PATHS = new Set([
  "/api/me",
  "/api/give/redeem",
  "/api/view/redeem",
  "/api/view/state",
  "/api/view/logout",
  // Pairing: redeem takes a 2-minute code; revoke takes the device's own token, or the owner's verified Access JWT.
  "/api/pair/redeem",
  "/api/pair/revoke",
]);
/** A worker's own machine (its ownerToken, never the admin's): limits, cancel, leave. */
const OWNER_API_PREFIX = "/api/owner/";

export interface Env {
  ASSETS: Fetcher;
  FLEET_HUB: DurableObjectNamespace;
  ADMIN_TOKEN: string;
  JOIN_TOKEN: string;
  CF_ACCESS_AUD?: string;
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_ALLOWED_EMAILS?: string;
  CF_ACCESS_AUTOMATION_CLIENT_ID?: string;
  CF_ACCESS_DISABLE?: string;
  /** Role -> the owner's real machine name, JSON (alchemy.run.ts reads it from the untracked machines.json at deploy). */
  MACHINE_ROLES?: string;
}

interface StoredNode {
  id: string;
  label: string;
  ownerToken: string;
  connectedAt: string | null;
  lastSeenAt: string;
  hardware: NodeHardware;
  telemetry: NodeTelemetry | null;
  limits: NodeLimits;
  caps?: string[];
  capabilities?: NodeCapabilities | null;
  /** Joined with a paired device token: pinned to its deviceId, jobs only inside the Windows wall. */
  pairedFriend?: boolean;
}

/** A 6-digit code the owner made; deleted the moment it is redeemed or expires. */
interface StoredInvite {
  id: string;
  kind: InviteKind;
  code: string;
  createdAt: string;
  expiresAt: string;
  label: string | null;
  scope?: ViewScope;
}

/** A redeemed Give code: one machine's invite token (32 hex), bound to the first node id that connects with it. */
interface StoredGrant {
  id: string;
  inviteToken: string;
  label: string;
  nodeId: string | null;
  createdAt: string;
}

/** A redeemed View code: one browser's session cookie and what it may see. */
interface StoredViewSession {
  id: string;
  sessionToken: string;
  scope: ViewScope;
  createdAt: string;
  expiresAt: string;
}

/** A one-time, 5-minute link to download the Give launcher for a grant. */
interface StoredTicket {
  ticket: string;
  grantId: string;
  os: GiveOs;
  expiresAt: string;
}

/** Base64 characters per WebSocket message when a workspace or --out bundle is relayed (a multiple of 4, so each decodes alone). */
const RELAY_CHUNK = 512 * 1024;

const MAX_PROCESS_EVENTS = 64;

/**
 * A pool lease whose runner's socket dropped without saying it was done (a hub restart or deploy, a network blip) is
 * held this long for the runner to resume it, then let go. Leases are kept in storage ("lease:<id>"), so a restart
 * restores them and they keep their places. A runner resumes within seconds of the hub answering again, and one that
 * cannot reach the hub stops a job on an exclusive place by itself after LEASE_HOLD_MS (tools/compute-pool/hub.mjs:
 * 8 min, with a ping every 20 s), well inside this, so an exclusive place is never let go under a job still on it.
 */
export const LEASE_ORPHAN_GRACE_MS = 10 * 60_000;

/** What "lease:<id>" holds in storage. */
interface StoredLease {
  lease: Lease;
  jobNum: number;
  startedAtMs: number;
}

function telemetryToSample(t: NodeTelemetry): TelemetrySample {
  return {
    cpuPct: t.cpuPct,
    cpuTempC: t.cpuTempC ?? null,
    gpuUtilPct: t.gpuUtilPct,
    gpuTempC: t.gpuTempC ?? null,
    vramUsedMb: Math.round((t.vramUsedGb || 0) * 1024),
    ramFreeMb: Math.round((t.ramFreeGb || 0) * 1024),
    diskFreeGb: Math.round(t.diskFreeGb || 0),
    frameDrops: Math.round(t.frameDrops || 0),
    wakeP99TenthsMs: Math.round((t.wakeP99Ms || 0) * 10),
    activeGame: t.activeGame ?? null,
    workspaceUsedMb: Math.round((t.workspaceUsedGb || 0) * 1024),
  };
}

function sampleToTelemetry(s: TelemetrySample, prev: NodeTelemetry | null, nowIso: string): NodeTelemetry {
  return {
    cpuPct: s.cpuPct,
    cpuTempC: s.cpuTempC,
    ramFreeGb: Number((s.ramFreeMb / 1024).toFixed(1)),
    diskFreeGb: s.diskFreeGb,
    workspaceUsedGb: Number(((s.workspaceUsedMb ?? 0) / 1024).toFixed(1)),
    gpuUtilPct: s.gpuUtilPct,
    vramUsedGb: Number((s.vramUsedMb / 1024).toFixed(2)),
    gpuTempC: s.gpuTempC,
    frameDrops: s.frameDrops,
    wakeP99Ms: Number((s.wakeP99TenthsMs / 10).toFixed(1)),
    activeGame: s.activeGame,
    activeJobs: prev?.activeJobs ?? [],
    updatedAt: nowIso,
  };
}

async function toBinaryPayload(data: unknown): Promise<Uint8Array | null> {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (typeof Blob !== "undefined" && data instanceof Blob) {
    return new Uint8Array(await data.arrayBuffer());
  }
  return null;
}

interface PendingJob {
  nodeId: string;
  jobNum: number;
  kind: "cpu" | "gpu";
  repo: string;
  cmd: string;
  startedAtMs: number;
  binaryWorker: boolean;
  hostAccess?: boolean;
  writer: WritableStreamDefaultWriter<Uint8Array>;
  encoder: TextEncoder;
  done: boolean;
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

const QUEUE_OUTPUT_BYTES = 16 * 1024;
const queueOutputEncoder = new TextEncoder();
const queueOutputDecoder = new TextDecoder("utf-8", { ignoreBOM: true });
type QueueWaitResult = { done: boolean; job: QueueJob; outputTail: string };
type QueueWaiter = (result: QueueWaitResult) => void;

function queueJobDone(job: QueueJob): boolean {
  return job.status === "succeeded" || job.status === "failed" || job.status === "cancelled";
}

/** The Access JWT the edge injected, or the CF_Authorization cookie Access set when the owner signed in at /admin. */
function accessJwtOf(req: Request): string {
  return (req.headers.get("Cf-Access-Jwt-Assertion") || readCookie(req.headers.get("Cookie"), "CF_Authorization") || "").trim();
}

function getAuthToken(req: Request): string {
  const auth = req.headers.get("Authorization") || "";
  if (auth.startsWith("Bearer ")) return auth.slice(7).trim();
  const url = new URL(req.url);
  return (url.searchParams.get("token") || "").trim();
}

export class FleetHub {
  private state: DurableObjectState;
  private env: Env;
  private sockets = new Map<string, WebSocket>();
  private dashboardSockets = new Set<WebSocket>();
  private jobs = new Map<string, PendingJob>();
  // Pool leases, kept in storage too: one lives while its runner's socket does, or (ws null: the socket dropped, or a
  // restart restored it) for LEASE_ORPHAN_GRACE_MS waiting for the runner to resume it.
  private leases = new Map<string, { lease: Lease; ws: WebSocket | null; jobNum: number; startedAtMs: number; orphanSinceMs: number | null; stopPending?: boolean }>();
  // In-memory state populated once on cold wake so dashboard streams and 3 s telemetry ticks do 0 DO storage reads/writes.
  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private nodes = new Map<string, StoredNode>();
  private loadHistory = new Map<string, number[]>();
  /** Per-node multi-metric history (10 s fine + 5 min coarse tiers): memory only, never written to DO storage. */
  private telemetryRings = new Map<string, TelemetryRing>();
  /** Per-node live Layer-0 env/verify.ts status: memory only, never written to DO storage. */
  private envVerify = new Map<string, EnvVerifyStatus>();
  /** Per-node live probed machine facts (facts.mjs schema): memory only, never written to DO storage. */
  private nodeFacts = new Map<string, NodeFacts>();
  /** Per-node live per-thread CPU utilization (0..100 ints): memory only, never written to DO storage. */
  private coreUtilByNode = new Map<string, number[]>();
  private nodeSlots = new Map<string, number>();
  private slotMeta = new Map<number, { nodeId: string; label: string }>();
  private nextNodeSlot = 1;
  private nextJobNum = 1;
  private streamBaseEpochSec = Math.floor(Date.now() / 1000);
  private processEvents: ProcessEventRecord[] = [];
  private workerJobMeta = new Map<string, { repo: string | null; cmd: string | null; cores: number | null; startedAtMs: number; kind: ProcessKind }>();
  private snapshot: StoredPoolSnapshot | null = null;
  private history: StoredPoolHistory = emptyHistory();
  private invites = new Map<string, StoredInvite>();
  private grants = new Map<string, StoredGrant>();
  private viewSessions = new Map<string, StoredViewSession>();
  private tickets = new Map<string, StoredTicket>();
  private limiter = new RedeemLimiter();
  /** "Allow resource usage" pairing codes and paired friend PCs ("paircode:<id>", "paired:<deviceId>"). */
  private pair = new PairBook();
  private pairLimiter = new RedeemLimiter(PAIR_RATE);
  /** the owner's routing priority ("routing:policy"), read once with everything else in ensureLoaded. */
  private routing: RoutingPolicy = defaultRoutingPolicy();
  /** the owner's hand-dialed host guard & spillover policy ("guard:policy"), read once in ensureLoaded. */
  private guardPolicy: GuardPolicy = defaultGuardPolicy();
  /** Latest real measurements pushed by machines/CLI (in-memory only, 0 DO storage writes). */
  private guardMetrics: GuardMetricsSnapshot | null = null;
  /** Server catalog ("catalog:<id>"), read once in ensureLoaded; telemetry never touches it. */
  private catalog = new Map<string, ServerOffer>();
  /** Durable event-driven queue ("queue:v1") and remote GPU service leases ("gpu-leases:v1"); read once on boot, persisted only on real mutations. */
  private queueJobs = new Map<string, QueueJob>();
  private queueRunIds = new Map<string, string>();
  private queueOutputTails = new Map<string, Uint8Array>();
  private queueWaiters = new Map<string, Set<QueueWaiter>>();
  private disconnectWorker = new WeakMap<WebSocket, () => Promise<void>>();
  private registeredWorkers = new WeakSet<WebSocket>();
  private gpuLeases = new Map<string, GpuServiceLease>();
  private pinnedLeaseNodes = new Map<string, string>();

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (!this.loadPromise) {
      this.loadPromise = (async () => {
        const [nodeMap, snap, hist, inviteMap, grantMap, viewMap, ticketMap, routing, guardPolicy, catalogMap, pairCodeMap, pairedMap, storedQueue, storedGpuLeases, storedLeases] = await Promise.all([
          this.state.storage.list<StoredNode>({ prefix: "node:" }),
          this.state.storage.get<StoredPoolSnapshot>("pool:snapshot"),
          this.state.storage.get<StoredPoolHistory>("pool:history"),
          this.state.storage.list<StoredInvite>({ prefix: "invite:" }),
          this.state.storage.list<StoredGrant>({ prefix: "grant:" }),
          this.state.storage.list<StoredViewSession>({ prefix: "view:" }),
          this.state.storage.list<StoredTicket>({ prefix: "ticket:" }),
          this.state.storage.get<RoutingPolicy>("routing:policy"),
          this.state.storage.get<GuardPolicy>("guard:policy"),
          this.state.storage.list<ServerOffer>({ prefix: "catalog:" }),
          this.state.storage.list<StoredPairCode>({ prefix: "paircode:" }),
          this.state.storage.list<PairedDevice>({ prefix: "paired:" }),
          this.state.storage.get<QueueJob[]>("queue:v1"),
          this.state.storage.get<GpuServiceLease[]>("gpu-leases:v1"),
          this.state.storage.list<StoredLease>({ prefix: "lease:" }),
        ]);
        // Pool leases from before a restart: each keeps its place, waiting for its runner to resume it.
        const restoredAt = Date.now();
        for (const l of storedLeases.values()) {
          if (!l?.lease?.id || this.leases.has(l.lease.id)) continue;
          this.leases.set(l.lease.id, { lease: l.lease, ws: null, jobNum: l.jobNum, startedAtMs: l.startedAtMs, orphanSinceMs: restoredAt });
          this.nextJobNum = Math.max(this.nextJobNum, (Number(l.jobNum) || 0) + 1);
        }
        for (const c of pairCodeMap.values()) this.pair.codes.set(c.id, c);
        for (const d of pairedMap.values()) this.pair.devices.set(d.deviceId, d);
        if (routing) this.routing = { ...defaultRoutingPolicy(), ...routing };
        if (guardPolicy) {
          const norm = normalizeGuardPolicy(guardPolicy, guardPolicy.updatedAt || new Date().toISOString(), this.machineRoles());
          if ("policy" in norm) this.guardPolicy = norm.policy;
        }
        for (const o of catalogMap.values()) this.catalog.set(o.id, o);
        for (const i of inviteMap.values()) this.invites.set(i.id, i);
        for (const g of grantMap.values()) this.grants.set(g.id, g);
        for (const v of viewMap.values()) this.viewSessions.set(v.id, v);
        for (const t of ticketMap.values()) this.tickets.set(t.ticket, t);
        if (Array.isArray(storedQueue)) {
          for (const q of storedQueue) {
            if (q && typeof q.id === "string") this.queueJobs.set(q.id, q);
          }
        }
        if (Array.isArray(storedGpuLeases)) {
          for (const l of storedGpuLeases) {
            if (l && typeof l.id === "string") {
              this.gpuLeases.set(l.id, l);
              if (l.status === "queued" && l.nodeId) this.pinnedLeaseNodes.set(l.id, l.nodeId);
            }
          }
        }
        for (const n of nodeMap.values()) {
          this.nodes.set(n.id, n);
          if (n.telemetry) {
            this.loadHistory.set(n.id, [n.telemetry.cpuPct]);
          }
        }
        if (snap) this.snapshot = snap;
        if (hist) this.history = hist;
        this.loaded = true;
      })();
    }
    await this.loadPromise;
  }

  private isAdmin(token: string): boolean {
    return Boolean(this.env.ADMIN_TOKEN && token && token === this.env.ADMIN_TOKEN);
  }

  private isAdminRequest(req: Request, token: string): boolean {
    return this.isAdmin(token) || Boolean(req.headers.get(VERIFIED_USER_HEADER));
  }

  private findGrant(token: string): StoredGrant | null {
    if (!/^[0-9a-f]{32}$/.test(token)) return null;
    let found: StoredGrant | null = null;
    for (const g of this.grants.values()) {
      if (constantTimeEqual(g.inviteToken, token) && !found) found = g;
    }
    return found;
  }

  /** Drops codes, tickets and View sessions past their time (memory and storage). */
  private async pruneExpired(nowMs = Date.now()): Promise<void> {
    const gone: string[] = [];
    for (const [id, i] of this.invites) if (Date.parse(i.expiresAt) <= nowMs) { this.invites.delete(id); gone.push(`invite:${id}`); }
    for (const [t, tk] of this.tickets) if (Date.parse(tk.expiresAt) <= nowMs) { this.tickets.delete(t); gone.push(`ticket:${t}`); }
    for (const [id, v] of this.viewSessions) if (Date.parse(v.expiresAt) <= nowMs) { this.viewSessions.delete(id); gone.push(`view:${id}`); }
    await Promise.all(gone.map((k) => this.state.storage.delete(k)));
  }

  /** Revokes a code, the machine its Give code joined (socket closed with 4003, node forgotten) or the View session it opened. */
  private async revokeInvite(id: string): Promise<boolean> {
    let hit = false;
    const writes: Promise<unknown>[] = [];
    if (this.invites.delete(id)) { hit = true; writes.push(this.state.storage.delete(`invite:${id}`)); }
    const g = this.grants.get(id);
    if (g) {
      hit = true;
      this.grants.delete(id);
      writes.push(this.state.storage.delete(`grant:${id}`));
      for (const [t, tk] of this.tickets) if (tk.grantId === id) { this.tickets.delete(t); writes.push(this.state.storage.delete(`ticket:${t}`)); }
      if (g.nodeId) {
        const sock = this.sockets.get(g.nodeId);
        if (sock) {
          try { sock.close(4003, "invite revoked"); } catch {}
          this.sockets.delete(g.nodeId);
        }
        this.forgetNodeMemory(g.nodeId);
        writes.push(this.state.storage.delete(`node:${g.nodeId}`));
      }
    }
    if (this.viewSessions.delete(id)) { hit = true; writes.push(this.state.storage.delete(`view:${id}`)); }
    await Promise.all(writes);
    return hit;
  }

  /** Schedules the Durable Object alarm for the earliest active host-access expiry across all paired PCs. */
  private async scheduleHostAccessAlarm(): Promise<void> {
    if (typeof this.state.storage.setAlarm !== "function") return;
    let earliest: number | null = null;
    for (const d of this.pair.devices.values()) {
      if (!d.hostAccessExpiresAt) continue;
      const ts = Date.parse(d.hostAccessExpiresAt);
      if (Number.isFinite(ts) && (earliest === null || ts < earliest)) earliest = ts;
    }
    if (earliest !== null) {
      try {
        await this.state.storage.setAlarm(earliest);
      } catch {}
    }
  }

  /** Kills every in-flight unsandboxed host-access job on `deviceId` immediately. */
  private async cancelUnsandboxedJobs(deviceId: string, reason: string): Promise<void> {
    const sock = this.sockets.get(deviceId);
    for (const [jobId, pending] of this.jobs) {
      if (pending.nodeId === deviceId && pending.hostAccess) {
        try { sock?.send(JSON.stringify({ type: "cancel_job", jobId })); } catch {}
        void this.finishJob(jobId, { type: "exit", code: 137, error: reason });
      }
    }
  }

  /** Enforces an expired host-access grant: revokes the whole device if autoRevoke, else drops back to sandbox wall. */
  private async expireHostAccessDevice(device: PairedDevice, reason = "host access timer expired"): Promise<void> {
    if (device.hostAccessAutoRevoke) {
      await this.revokeDevice(device.deviceId, reason);
      return;
    }
    device.hostAccessExpiresAt = null;
    device.hostAccessAutoRevoke = false;
    const writes: Promise<unknown>[] = [this.state.storage.put(`paired:${device.deviceId}`, device)];
    const stored = this.nodes.get(device.deviceId);
    if (stored) {
      stored.caps = (stored.caps ?? []).filter((c) => c !== "host-access");
      writes.push(this.persistNode(stored));
    }
    await this.cancelUnsandboxedJobs(device.deviceId, reason);
    try { this.sockets.get(device.deviceId)?.send(JSON.stringify({ type: "host_access_expired", reason })); } catch {}
    await Promise.all(writes);
  }

  /** Sweeps any paired devices whose host-access timer has elapsed; safe to call on every request and from DO alarm(). */
  private async enforceHostAccessExpiry(nowMs = Date.now()): Promise<boolean> {
    let changed = false;
    for (const d of [...this.pair.devices.values()]) {
      if (d.hostAccessExpiresAt && !isHostAccessActive(d.hostAccessExpiresAt, nowMs)) {
        await this.expireHostAccessDevice(d);
        changed = true;
      }
    }
    if (changed) await this.scheduleHostAccessAlarm();
    return changed;
  }

  /** Durable Object alarm: fires right at the earliest host-access timer deadline even when idle. */
  async alarm(): Promise<void> {
    await this.ensureLoaded();
    await this.enforceHostAccessExpiry(Date.now());
    await this.scheduleHostAccessAlarm();
  }

  /** Forgets a paired PC: its record, its node, any job it was running (137), and its socket (4003 "Revoked"). */
  private async revokeDevice(deviceId: string, reason = "Revoked"): Promise<boolean> {
    if (!this.pair.devices.delete(deviceId)) return false;
    const sock = this.sockets.get(deviceId);
    this.sockets.delete(deviceId);
    if (sock) {
      try { sock.close(CLOSE_REVOKED, reason); } catch {}
    }
    this.forgetNodeMemory(deviceId);
    // Not awaited: a runner that is not reading its stream must never hold up the revoke.
    for (const [jobId, pending] of this.jobs) if (pending.nodeId === deviceId) void this.finishJob(jobId, { type: "exit", code: 137, error: reason === "Revoked" ? "device revoked" : reason });
    await Promise.all([this.state.storage.delete(`paired:${deviceId}`), this.state.storage.delete(`node:${deviceId}`)]);
    await this.scheduleHostAccessAlarm();
    return true;
  }

  private async pairedDeviceFor(token: string): Promise<PairedDevice | null> {
    if (!isDeviceTokenShape(token)) return null;
    return this.pair.findByHash(await sha256Hex(token));
  }

  /** "Allow resource usage": admin mint/devices, public redeem (rate-limited, 3-strike burn), revoke by device or admin. */
  private async handlePairRoutes(req: Request, url: URL, token: string): Promise<Response | null> {
    const p = url.pathname;
    if (!p.startsWith("/api/pair/")) return null;
    // A JSON content type forces a CORS preflight, so no other site can make a signed-in browser mint or revoke.
    const sentJson = (req.headers.get("Content-Type") || "").toLowerCase().startsWith("application/json");

    if (p === "/api/pair/mint") {
      if (!this.isAdminRequest(req, token)) return jsonResponse({ error: "Unauthorized" }, 401);
      if (req.method !== "POST") return jsonResponse({ error: "Use POST" }, 405);
      if (!sentJson) return jsonResponse({ error: "Send Content-Type: application/json" }, 415);
      await this.ensureLoaded();
      const { code, removed } = this.pair.mint(Date.now());
      await Promise.all([...removed.map((id) => this.state.storage.delete(`paircode:${id}`)), this.state.storage.put(`paircode:${code.id}`, code)]);
      return jsonResponse({ code: code.code, expiresAt: code.expiresAt, ttlSeconds: PAIR_CODE_TTL_MS / 1000, maxAttempts: PAIR_MAX_ATTEMPTS } satisfies PairMintResponse);
    }

    if (p === "/api/pair/devices") {
      if (!this.isAdminRequest(req, token)) return jsonResponse({ error: "Unauthorized" }, 401);
      if (req.method !== "GET") return jsonResponse({ error: "Use GET" }, 405);
      await this.ensureLoaded();
      const nowMs = Date.now();
      await this.enforceHostAccessExpiry(nowMs);
      const devices: PairedDeviceInfo[] = Array.from(this.pair.devices.values(), (d) => {
        const active = isHostAccessActive(d.hostAccessExpiresAt, nowMs);
        return {
          deviceId: d.deviceId,
          label: d.label,
          createdAt: d.createdAt,
          online: this.sockets.has(d.deviceId),
          ...(d.hardware ? { hardware: d.hardware } : {}),
          ...(active ? { hostAccessExpiresAt: d.hostAccessExpiresAt, hostAccessAutoRevoke: Boolean(d.hostAccessAutoRevoke) } : {}),
        };
      }).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return jsonResponse({ devices });
    }

    if (p === "/api/pair/redeem") {
      if (req.method !== "POST") return jsonResponse({ error: "Use POST" }, 405);
      const ip = req.headers.get("CF-Connecting-IP") || "unknown";
      const wait = this.pairLimiter.blockedFor(ip);
      if (wait != null) {
        return new Response(JSON.stringify({ error: `Too many wrong codes. Try again in ${Math.ceil(wait / 60)} min.` }), {
          status: 429,
          headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "Retry-After": String(wait) },
        });
      }
      const raw = await readBodyCapped(req, PAIR_MAX_BODY_BYTES);
      if (!raw) return jsonResponse({ error: "Request too large" }, 413);
      let body: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(new TextDecoder().decode(raw));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
      } catch {}
      await this.ensureLoaded();
      const code = cleanPairCode(body.code);
      if (!code) {
        this.pairLimiter.fail(ip);
        return jsonResponse({ error: "Enter the 6-digit code from the pool owner." }, 400);
      }
      const hostAccessParsed = parseHostAccessRequest(body.hostAccess);
      if (!hostAccessParsed.ok) {
        return jsonResponse({ error: hostAccessParsed.error }, 400);
      }
      const nowMs = Date.now();
      // Decided with no await: a match is burned (and a miss counted) before anything else runs in this object.
      const r = this.pair.attempt(code, nowMs);
      const writes: Promise<unknown>[] = r.removed.map((id) => this.state.storage.delete(`paircode:${id}`));
      if (!r.ok) {
        this.pairLimiter.fail(ip);
        for (const c of r.updated) writes.push(this.state.storage.put(`paircode:${c.id}`, c));
        await Promise.all(writes);
        return jsonResponse({ error: r.status === 410 ? "That code was used, burned or expired. Ask the pool owner for a new one." : "That code is wrong." }, r.status);
      }
      const deviceToken = newDeviceToken();
      const tokenHash = await sha256Hex(deviceToken);
      const deviceId = this.pair.newDeviceId((id) => this.nodes.has(id));
      const hardware = cleanPairHardware(body.hardware);
      const hostAccessExpiresAt = hostAccessParsed.grant ? new Date(nowMs + hostAccessParsed.grant.durationSec * 1000).toISOString() : null;
      const hostAccessAutoRevoke = hostAccessParsed.grant ? hostAccessParsed.grant.autoRevoke : false;
      const device: PairedDevice = {
        deviceId,
        tokenHash,
        label: cleanDeviceLabel(body.deviceName),
        createdAt: new Date(nowMs).toISOString(),
        ...(hardware ? { hardware } : {}),
        ...(hostAccessExpiresAt ? { hostAccessExpiresAt, hostAccessAutoRevoke } : {}),
      };
      this.pair.devices.set(deviceId, device);
      writes.push(this.state.storage.put(`paired:${deviceId}`, device));
      await Promise.all(writes);
      if (hostAccessExpiresAt) await this.scheduleHostAccessAlarm();
      return jsonResponse({
        deviceId,
        deviceToken,
        hubUrl: url.origin,
        label: device.label,
        ...(hostAccessExpiresAt ? { hostAccessExpiresAt, hostAccessAutoRevoke } : {}),
      } satisfies PairRedeemResponse);
    }

    if (p === "/api/pair/revoke") {
      if (req.method !== "POST") return jsonResponse({ error: "Use POST" }, 405);
      await this.ensureLoaded();
      // The friend's own PC: its token revokes exactly its own deviceId, whatever the body says.
      if (token.startsWith(DEVICE_TOKEN_PREFIX)) {
        const device = await this.pairedDeviceFor(token);
        if (!device) return jsonResponse({ error: "Unknown or already revoked device" }, 401);
        await this.revokeDevice(device.deviceId);
        return jsonResponse({ ok: true, revoked: device.deviceId });
      }
      if (!this.isAdminRequest(req, token)) return jsonResponse({ error: "Unauthorized" }, 401);
      if (!sentJson) return jsonResponse({ error: "Send Content-Type: application/json" }, 415);
      const raw = await readBodyCapped(req, PAIR_MAX_BODY_BYTES);
      if (!raw) return jsonResponse({ error: "Request too large" }, 413);
      let deviceId = "";
      try {
        const b = JSON.parse(new TextDecoder().decode(raw)) as { deviceId?: unknown };
        if (typeof b?.deviceId === "string") deviceId = b.deviceId;
      } catch {}
      if (!deviceId) return jsonResponse({ error: "Send { deviceId }" }, 400);
      if (!(await this.revokeDevice(deviceId))) return jsonResponse({ error: "No such paired device" }, 404);
      return jsonResponse({ ok: true, revoked: deviceId });
    }

    if (!this.isAdminRequest(req, token)) return jsonResponse({ error: "Unauthorized" }, 401);
    return jsonResponse({ error: "Not found" }, 404);
  }

  private viewSessionFor(req: Request): StoredViewSession | null {
    const raw = readCookie(req.headers.get("Cookie"), VIEW_COOKIE) || "";
    if (!/^[0-9a-f]{64}$/.test(raw)) return null;
    const now = Date.now();
    let found: StoredViewSession | null = null;
    for (const v of this.viewSessions.values()) {
      if (constantTimeEqual(v.sessionToken, raw) && !found && Date.parse(v.expiresAt) > now) found = v;
    }
    return found;
  }

  private buildSummary(origin: string) {
    const fleetNodes = Array.from(this.nodes.values())
      .sort((a, b) => a.label.localeCompare(b.label))
      .map((n) => this.toPublicNode(n, true, origin));
    return buildPoolSummary({
      hubUrl: origin,
      joinToken: this.env.JOIN_TOKEN,
      fleetNodes,
      leases: Array.from(this.leases.values(), (v) => v.lease),
      snapshot: this.snapshot,
      history: this.history,
      recentEvents: this.processEvents,
    });
  }

  /** Shared front door for both redeem endpoints: the limiter runs before the code is even looked at. */
  private async redeemCode(req: Request, kind: InviteKind): Promise<{ invite: StoredInvite; body: Record<string, unknown> } | Response> {
    const ip = req.headers.get("CF-Connecting-IP") || "unknown";
    const wait = this.limiter.blockedFor(ip);
    if (wait != null) {
      return new Response(JSON.stringify({ error: `Too many wrong codes. Try again in ${Math.ceil(wait / 60)} min.` }), {
        status: 429,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "Retry-After": String(wait) },
      });
    }
    let body: Record<string, unknown> = {};
    try { body = (await req.json()) as Record<string, unknown>; } catch {}
    await this.pruneExpired();
    const code = cleanCodeInput(body.code);
    const active = Array.from(this.invites.values()).filter((i) => i.kind === kind);
    const invite = code ? matchCode(active, code) : null;
    if (!invite) {
      this.limiter.fail(ip);
      return jsonResponse({ error: "That code is wrong or has expired." }, 400);
    }
    // Single use: gone from memory before any await, so a second redeem of the same code cannot also win.
    this.invites.delete(invite.id);
    await this.state.storage.delete(`invite:${invite.id}`);
    return { invite, body };
  }

  private async handleInviteRoutes(req: Request, url: URL, token: string): Promise<Response | null> {
    const p = url.pathname;

    if (req.method === "GET" && p === "/api/me") {
      await this.ensureLoaded();
      const email = req.headers.get(VERIFIED_USER_HEADER);
      if (email) return jsonResponse({ role: "admin", email } satisfies MeResponse);
      if (this.isAdmin(token)) return jsonResponse({ role: "admin", email: "admin-token" } satisfies MeResponse);
      const v = this.viewSessionFor(req);
      if (v) return jsonResponse({ role: "viewer", viewId: v.id, scope: v.scope, expiresAt: v.expiresAt } satisfies MeResponse);
      return jsonResponse({ role: "guest" } satisfies MeResponse);
    }

    if (p === "/api/invites" && (req.method === "GET" || req.method === "POST")) {
      if (!this.isAdminRequest(req, token)) return jsonResponse({ error: "Unauthorized" }, 401);
      await this.ensureLoaded();
      await this.pruneExpired();
      if (req.method === "POST") {
        let body: Record<string, unknown> = {};
        try { body = (await req.json()) as Record<string, unknown>; } catch {}
        const kind: InviteKind = body.kind === "view" ? "view" : "give";
        const now = Date.now();
        const invite: StoredInvite = {
          id: randomHex(8),
          kind,
          code: generateCode(new Set(Array.from(this.invites.values(), (i) => i.code))),
          createdAt: new Date(now).toISOString(),
          expiresAt: new Date(now + CODE_TTL_MS).toISOString(),
          label: typeof body.label === "string" && body.label.trim() ? cleanLabel(body.label, "") || null : null,
          ...(kind === "view" ? { scope: normalizeViewScope(body.scope) } : {}),
        };
        this.invites.set(invite.id, invite);
        await this.state.storage.put(`invite:${invite.id}`, invite);
        return jsonResponse(invite satisfies InviteCodeInfo, 201);
      }
      const res: InvitesResponse = {
        codes: Array.from(this.invites.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
        grants: Array.from(this.grants.values(), (g) => ({
          id: g.id,
          label: g.label,
          nodeId: g.nodeId,
          online: Boolean(g.nodeId && this.sockets.has(g.nodeId)),
          createdAt: g.createdAt,
        })),
        sessions: Array.from(this.viewSessions.values(), (v) => ({ id: v.id, scope: v.scope, createdAt: v.createdAt, expiresAt: v.expiresAt })),
      };
      return jsonResponse(res);
    }

    const inviteDel = /^\/api\/invites\/([0-9a-f]{16})$/.exec(p);
    if (req.method === "DELETE" && inviteDel) {
      if (!this.isAdminRequest(req, token)) return jsonResponse({ error: "Unauthorized" }, 401);
      await this.ensureLoaded();
      const hit = await this.revokeInvite(inviteDel[1]);
      return hit ? jsonResponse({ ok: true }) : jsonResponse({ error: "No such code, machine or session" }, 404);
    }
    if (p.startsWith("/api/invites")) {
      if (!this.isAdminRequest(req, token)) return jsonResponse({ error: "Unauthorized" }, 401);
      return jsonResponse({ error: "Not found" }, 404);
    }

    if (req.method === "POST" && p === "/api/give/redeem") {
      await this.ensureLoaded();
      const r = await this.redeemCode(req, "give");
      if (r instanceof Response) return r;
      const os = cleanOs(r.body.os);
      const grant: StoredGrant = {
        id: r.invite.id,
        inviteToken: randomHex(16),
        label: cleanLabel(r.body.label, r.invite.label || "Guest machine"),
        nodeId: null,
        createdAt: new Date().toISOString(),
      };
      const ticket: StoredTicket = { ticket: randomHex(16), grantId: grant.id, os, expiresAt: new Date(Date.now() + TICKET_TTL_MS).toISOString() };
      this.grants.set(grant.id, grant);
      this.tickets.set(ticket.ticket, ticket);
      await Promise.all([this.state.storage.put(`grant:${grant.id}`, grant), this.state.storage.put(`ticket:${ticket.ticket}`, ticket)]);
      return jsonResponse({
        downloadUrl: `/download/give?ticket=${ticket.ticket}&os=${os}`,
        filename: os === "win" ? "Compute-Give.cmd" : "compute-give.sh",
        label: grant.label,
      });
    }

    if (req.method === "GET" && p === "/download/give") {
      await this.ensureLoaded();
      await this.pruneExpired();
      const t = (url.searchParams.get("ticket") || "").trim();
      const ticket = /^[0-9a-f]{32}$/.test(t) ? this.tickets.get(t) : undefined;
      const grant = ticket ? this.grants.get(ticket.grantId) : undefined;
      if (!ticket || !grant) {
        return new Response("This download link has expired or was already used. Ask the pool owner for a new code.", {
          status: 410,
          headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
        });
      }
      this.tickets.delete(t);
      await this.state.storage.delete(`ticket:${t}`);
      const win = ticket.os === "win";
      const filename = win ? "Compute-Give.cmd" : "compute-give.sh";
      const script = win ? renderGiveCmd(url.origin, grant) : renderGiveSh(url.origin, grant);
      return new Response(script, {
        headers: {
          "Content-Type": win ? "application/octet-stream" : "text/x-shellscript; charset=utf-8",
          "Content-Disposition": `attachment; filename="${filename}"`,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    if (req.method === "POST" && p === "/api/view/redeem") {
      await this.ensureLoaded();
      const r = await this.redeemCode(req, "view");
      if (r instanceof Response) return r;
      const scope = r.invite.scope ?? normalizeViewScope({});
      const now = Date.now();
      const session: StoredViewSession = {
        id: r.invite.id,
        sessionToken: randomHex(32),
        scope,
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + (scope.sessionTtlHours ?? 24) * 3600_000).toISOString(),
      };
      this.viewSessions.set(session.id, session);
      await this.state.storage.put(`view:${session.id}`, session);
      const maxAge = Math.floor((Date.parse(session.expiresAt) - now) / 1000);
      return new Response(JSON.stringify({ ok: true, scope, expiresAt: session.expiresAt }), {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
          "Set-Cookie": `${VIEW_COOKIE}=${session.sessionToken}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`,
        },
      });
    }

    if (req.method === "GET" && p === "/api/view/state") {
      await this.ensureLoaded();
      const v = this.viewSessionFor(req);
      if (!v) return jsonResponse({ error: "No view session" }, 401);
      return jsonResponse(buildViewState(this.buildSummary(url.origin), v.scope, v.expiresAt));
    }

    if (req.method === "POST" && p === "/api/view/logout") {
      await this.ensureLoaded();
      const v = this.viewSessionFor(req);
      if (v) {
        this.viewSessions.delete(v.id);
        await this.state.storage.delete(`view:${v.id}`);
      }
      return new Response(JSON.stringify({ ok: true }), {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
          "Set-Cookie": `${VIEW_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`,
        },
      });
    }

    // A worker's own machine, by its ownerToken alone (guests' workers have no Access login).
    const owner = /^\/api\/owner\/([^/]+)(\/limits|\/cancel|\/host-access)?$/.exec(p);
    if (owner) {
      const id = decodeURIComponent(owner[1]);
      const stored = await this.getStored(id);
      if (!stored || !token || !constantTimeEqual(token, stored.ownerToken)) {
        return jsonResponse({ error: "Unauthorized" }, 401);
      }
      const sub = owner[2] || "";
      if (req.method === "GET" && !sub) return jsonResponse({ role: "owner", node: this.toPublicNode(stored, false, url.origin) });
      if (req.method === "PATCH" && sub === "/limits") {
        const patch = (await req.json()) as Partial<NodeLimits>;
        stored.limits = clampLimits(patch, stored.hardware, stored.limits);
        await this.persistNode(stored);
        try { this.sockets.get(id)?.send(JSON.stringify({ type: "limits", limits: stored.limits })); } catch {}
        await this.tryDispatchQueue();
        return jsonResponse({ ok: true, node: this.toPublicNode(stored, false, url.origin) });
      }
      if (req.method === "PATCH" && sub === "/host-access") {
        const device = this.pair.devices.get(id);
        if (!device) return jsonResponse({ error: "Only paired friend PCs use timed host access" }, 404);
        let body: unknown = {};
        try { body = await req.json(); } catch { return jsonResponse({ error: "Send JSON" }, 400); }
        const parsed = parseHostAccessRequest(body);
        if (!parsed.ok) return jsonResponse({ error: parsed.error }, 400);
        if (!parsed.grant) {
          device.hostAccessExpiresAt = null;
          device.hostAccessAutoRevoke = false;
          stored.caps = (stored.caps ?? []).filter((c) => c !== "host-access");
          await this.cancelUnsandboxedJobs(id, "host access disabled by owner");
          await Promise.all([this.state.storage.put(`paired:${id}`, device), this.persistNode(stored)]);
          await this.scheduleHostAccessAlarm();
          return jsonResponse({ ok: true, hostAccess: { enabled: false, expiresAt: null, autoRevoke: false }, node: this.toPublicNode(stored, false, url.origin) });
        }
        const expiresAt = new Date(Date.now() + parsed.grant.durationSec * 1000).toISOString();
        device.hostAccessExpiresAt = expiresAt;
        device.hostAccessAutoRevoke = parsed.grant.autoRevoke;
        const baseCaps = (stored.caps ?? []).filter((c) => c !== "host-access");
        stored.caps = [...baseCaps, "host-access"];
        await Promise.all([this.state.storage.put(`paired:${id}`, device), this.persistNode(stored)]);
        await this.scheduleHostAccessAlarm();
        return jsonResponse({ ok: true, hostAccess: { enabled: true, expiresAt, autoRevoke: device.hostAccessAutoRevoke }, node: this.toPublicNode(stored, false, url.origin) });
      }
      if (req.method === "POST" && sub === "/cancel") {
        const body = (await req.json()) as { jobId?: string };
        if (body.jobId) try { this.sockets.get(id)?.send(JSON.stringify({ type: "cancel_job", jobId: body.jobId })); } catch {}
        return jsonResponse({ ok: true });
      }
      if (req.method === "DELETE" && !sub) {
        try { this.sockets.get(id)?.close(4001, "machine left"); } catch {}
        this.sockets.delete(id);
        this.forgetNodeMemory(id);
        const writes: Promise<unknown>[] = [this.state.storage.delete(`node:${id}`)];
        // A guest machine that leaves on its own also gives its invite back.
        for (const g of this.grants.values()) if (g.nodeId === id) { this.grants.delete(g.id); writes.push(this.state.storage.delete(`grant:${g.id}`)); }
        // ...and a paired friend PC that leaves unpairs: its device token stops working too.
        if (this.pair.devices.delete(id)) writes.push(this.state.storage.delete(`paired:${id}`));
        await Promise.all(writes);
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ error: "Not found" }, 404);
    }

    return null;
  }

  private async getAllStored(): Promise<StoredNode[]> {
    await this.ensureLoaded();
    return Array.from(this.nodes.values()).sort((a, b) => a.label.localeCompare(b.label));
  }

  private async getStored(id: string): Promise<StoredNode | null> {
    await this.ensureLoaded();
    return this.nodes.get(id) ?? null;
  }

  private pushLoadSample(nodeId: string, cpuPct: number) {
    const clean = Math.max(0, Math.min(100, Math.round(Number(cpuPct) || 0)));
    const arr = this.loadHistory.get(nodeId) ?? [];
    arr.push(clean);
    if (arr.length > MAX_LOAD_HISTORY) arr.splice(0, arr.length - MAX_LOAD_HISTORY);
    this.loadHistory.set(nodeId, arr);
  }

  /** One telemetry tick into the node's multi-metric ring (throttled to 1 point / 10 s); memory only, 0 storage writes. */
  private pushTelemetryHistory(node: StoredNode, nowMs: number) {
    if (!node.telemetry || !node.hardware) return;
    let ring = this.telemetryRings.get(node.id);
    if (!ring) this.telemetryRings.set(node.id, (ring = emptyTelemetryRing()));
    pushTelemetryPoint(ring, telemetryPointFrom(node.hardware, node.telemetry, nowMs));
  }

  /** Persists a node record without volatile verification claims or live per-core util (memory-only). */
  private persistNode(node: StoredNode): Promise<void> {
    const persistedCaps = (node.caps ?? []).filter((c) => c !== "env-verified");
    const persistedTelemetry = node.telemetry
      ? (() => {
          const { coreUtilPct: _c, ...rest } = node.telemetry;
          return rest;
        })()
      : null;
    return this.state.storage.put(`node:${node.id}`, { ...node, telemetry: persistedTelemetry, caps: persistedCaps });
  }

  /** Drops everything the hub holds in memory for a node (record, sparkline, history ring, envVerify, coreUtil). */
  private forgetNodeMemory(id: string) {
    this.nodes.delete(id);
    this.loadHistory.delete(id);
    this.telemetryRings.delete(id);
    this.envVerify.delete(id);
    this.nodeFacts.delete(id);
    this.coreUtilByNode.delete(id);
  }

  private broadcastBinary(frame: Uint8Array): void {
    if (this.dashboardSockets.size === 0) return;
    for (const ws of this.dashboardSockets) {
      try {
        ws.send(frame);
      } catch {
        this.dashboardSockets.delete(ws);
      }
    }
  }

  private ensureNodeSlot(nodeId: string, label: string): number {
    const existingSlot = this.nodeSlots.get(nodeId);
    if (existingSlot != null) {
      const meta = this.slotMeta.get(existingSlot);
      if (meta && label && meta.label !== label) {
        meta.label = label;
        this.broadcastBinary(encodeNodeIndex(this.streamBaseEpochSec, [{ nodeSlot: existingSlot, nodeId, label }]));
      }
      return existingSlot;
    }
    const slot = this.nextNodeSlot++;
    this.nodeSlots.set(nodeId, slot);
    this.slotMeta.set(slot, { nodeId, label });
    this.broadcastBinary(encodeNodeIndex(this.streamBaseEpochSec, [{ nodeSlot: slot, nodeId, label }]));
    return slot;
  }

  /** Saves a pool lease (not awaited: the Durable Object's output gate holds its replies until the write lands). */
  private persistLease(id: string): void {
    const cur = this.leases.get(id);
    if (!cur) return;
    const stored: StoredLease = { lease: cur.lease, jobNum: cur.jobNum, startedAtMs: cur.startedAtMs };
    void this.state.storage.put(`lease:${id}`, stored).catch(() => {});
  }

  /** A pool lease is over: gone from memory and storage, and its end recorded for the dashboard. */
  private endLease(id: string, phase: "exit" | "stop", exitCode: number | null): void {
    const cur = this.leases.get(id);
    if (!cur) return;
    this.leases.delete(id);
    void this.state.storage.delete(`lease:${id}`).catch(() => {});
    const cls = placeClassOf(cur.lease.place);
    const nodeId = cls === "fleet" ? cur.lease.place.slice(6) : cls;
    const nodeLabel = this.nodes.get(nodeId)?.label ?? cur.lease.place;
    const kind: ProcessKind = /gpu|vram|rtx|l4|a100|h100/i.test(cur.lease.need) ? "lease-gpu" : "lease-cpu";
    this.recordProcessEvent({
      nodeId,
      nodeLabel,
      jobNum: cur.jobNum,
      phase,
      kind,
      exitCode,
      durationMs: Math.max(0, Date.now() - cur.startedAtMs),
      repo: cleanRepoName(cur.lease.repo, cur.lease.cmd),
      cmd: cur.lease.cmd,
    });
  }

  /** Lets go of leases whose runner has not resumed them within LEASE_ORPHAN_GRACE_MS. */
  private expireOrphanLeases(now = Date.now()): void {
    for (const [id, cur] of this.leases) {
      if (!cur.ws && cur.orphanSinceMs != null && now - cur.orphanSinceMs > LEASE_ORPHAN_GRACE_MS) this.endLease(id, "stop", null);
    }
  }

  private recordProcessEvent(args: {
    nodeId: string;
    nodeLabel: string;
    jobNum: number;
    phase: ProcessPhase;
    kind: ProcessKind;
    tsMs?: number;
    exitCode?: number | null;
    durationMs?: number | null;
    cores?: number | null;
    repo?: string | null;
    cmd?: string | null;
  }): void {
    const tsMs = args.tsMs ?? Date.now();
    const slot = this.ensureNodeSlot(args.nodeId, args.nodeLabel);
    const tsDeltaMs = Math.max(0, Math.round(tsMs - this.streamBaseEpochSec * 1000));
    const rec: ProcessEventRecord = {
      id: `${slot}:${args.jobNum}:${args.phase}:${tsMs}`,
      nodeId: args.nodeId,
      nodeLabel: args.nodeLabel,
      jobNum: args.jobNum,
      phase: args.phase,
      kind: args.kind,
      ts: new Date(tsMs).toISOString(),
      exitCode: args.phase === "start" ? null : (args.exitCode ?? 0),
      durationMs: args.phase === "start" ? null : (args.durationMs ?? null),
      cores: args.cores ?? null,
      repo: args.repo ?? null,
      cmd: args.cmd ?? null,
    };
    this.processEvents.push(rec);
    if (this.processEvents.length > MAX_PROCESS_EVENTS) {
      this.processEvents.splice(0, this.processEvents.length - MAX_PROCESS_EVENTS);
    }
    const frame = encodeProcessEvent({
      nodeSlot: slot,
      phase: args.phase,
      kind: args.kind,
      jobNum: args.jobNum,
      tsDeltaMs,
      exitCode: rec.exitCode,
      durationMs: rec.durationMs,
      cores: args.phase === "start" ? rec.cores : null,
      repo: args.phase === "start" ? rec.repo : null,
      cmd: args.phase === "start" ? rec.cmd : null,
    });
    this.broadcastBinary(frame);
  }

  private hydrateDashboardSocket(ws: WebSocket): void {
    const entries: NodeIndexEntry[] = [];
    for (const n of this.nodes.values()) {
      this.ensureNodeSlot(n.id, n.label);
    }
    for (const [slot, meta] of this.slotMeta.entries()) {
      entries.push({ nodeSlot: slot, nodeId: meta.nodeId, label: meta.label });
    }
    // Use the earliest buffered event or streamBaseEpochSec so every replayed delta is >= 0.
    const oldestEvMs = this.processEvents.length > 0 ? Date.parse(this.processEvents[0].ts) : Date.now();
    const baseSec = Math.min(this.streamBaseEpochSec, Math.floor(oldestEvMs / 1000));
    this.streamBaseEpochSec = baseSec;
    try {
      ws.send(encodeNodeIndex(baseSec, entries));
      for (const n of this.nodes.values()) {
        if (!this.sockets.has(n.id)) continue;
        const slot = this.nodeSlots.get(n.id);
        if (slot == null) continue;
        if (n.telemetry) {
          const { mask, fields } = diffTelemetrySample(null, telemetryToSample(n.telemetry));
          if (mask !== 0) {
            ws.send(encodeTelemetryDelta(slot, mask, fields));
          }
        }
        const coreUtil = this.coreUtilByNode.get(n.id);
        if (coreUtil && coreUtil.length > 0) {
          const coreFrame = encodeCoreUtilFull(slot, coreUtil);
          if (coreFrame.length > 0) ws.send(coreFrame);
        }
      }
      for (const ev of this.processEvents) {
        const slot = this.ensureNodeSlot(ev.nodeId, ev.nodeLabel);
        const tsDeltaMs = Math.max(0, Math.round(Date.parse(ev.ts) - baseSec * 1000));
        ws.send(
          encodeProcessEvent({
            nodeSlot: slot,
            phase: ev.phase,
            kind: ev.kind,
            jobNum: ev.jobNum,
            tsDeltaMs,
            exitCode: ev.exitCode,
            durationMs: ev.durationMs,
            cores: ev.phase === "start" ? ev.cores : null,
            repo: ev.phase === "start" ? ev.repo : null,
            cmd: ev.phase === "start" ? ev.cmd : null,
          }),
        );
      }
    } catch {
      this.dashboardSockets.delete(ws);
    }
  }

  private roles: MachineRoles | null = null;
  /** Role -> real machine name from MACHINE_ROLES (empty when the hub was deployed without machines.json). */
  private machineRoles(): MachineRoles {
    return (this.roles ??= parseMachineRoles(this.env.MACHINE_ROLES ?? ""));
  }

  private toPublicNode(n: StoredNode, includeOwnerUrl: boolean, origin: string): FleetNode {
    const socket = this.sockets.get(n.id);
    const online = Boolean(socket && this.registeredWorkers.has(socket));
    const snapCaps = this.snapshot?.capabilities?.[n.id] ?? null;
    const liveEnvVerify = online ? (this.envVerify.get(n.id) ?? null) : null;
    const liveFacts = online ? (this.nodeFacts.get(n.id) ?? null) : null;
    const liveCoreUtil = online ? this.coreUtilByNode.get(n.id) : undefined;
    const rawCaps = n.caps ?? [];
    const device = n.pairedFriend ? this.pair.devices.get(n.id) : undefined;
    const hostAccessActive = Boolean(device && isHostAccessActive(device.hostAccessExpiresAt));
    const caps = rawCaps.filter((c) => {
      if (c === "env-verified") return online && liveEnvVerify?.ok === true;
      if (c === "host-access") return hostAccessActive;
      return true;
    });
    const hostAccess = device
      ? hostAccessActive
        ? { enabled: true, expiresAt: device.hostAccessExpiresAt ?? null, autoRevoke: Boolean(device.hostAccessAutoRevoke) }
        : { enabled: false, expiresAt: null, autoRevoke: false }
      : undefined;
    const telemetry: NodeTelemetry | null =
      online && n.telemetry
        ? liveCoreUtil
          ? { ...n.telemetry, coreUtilPct: liveCoreUtil }
          : n.telemetry
        : null;
    const history = telemetryHistoryOf(this.telemetryRings.get(n.id));
    const role = nodeRole(n, this.machineRoles());
    return {
      id: n.id,
      label: n.label,
      online,
      connectedAt: n.connectedAt,
      lastSeenAt: n.lastSeenAt,
      hardware: n.hardware,
      telemetry,
      limits: n.limits,
      caps,
      capabilities: nodeCapabilitiesOf({ hardware: n.hardware, capabilities: { ...snapCaps, ...n.capabilities } }),
      envVerify: liveEnvVerify,
      ...(liveFacts ? { facts: liveFacts } : {}),
      loadHistory: this.loadHistory.get(n.id) ?? (online && n.telemetry ? [n.telemetry.cpuPct] : []),
      ...(history.length > 0 ? { telemetryHistory: history } : {}),
      ...(n.pairedFriend ? { pairedFriend: true } : {}),
      ...(hostAccess ? { hostAccess } : {}),
      ...(role ? { role } : {}),
      ...(includeOwnerUrl
        ? { ownerUrl: `${origin}/node/${encodeURIComponent(n.id)}?token=${encodeURIComponent(n.ownerToken)}` }
        : {}),
    };
  }

  /** One NDJSON line to the runner; if the runner is gone, the job is cancelled on its machine. */
  private emit(jobId: string, lineObj: Record<string, unknown>) {
    const pending = this.jobs.get(jobId);
    if (!pending || pending.done) return;
    pending.writer.write(pending.encoder.encode(JSON.stringify(lineObj) + "\n")).catch(() => {
      if (pending.done) return;
      pending.done = true;
      this.jobs.delete(jobId);
      try {
        this.sockets.get(pending.nodeId)?.send(JSON.stringify({ type: "cancel_job", jobId }));
      } catch {}
    });
  }

  private async finishJob(jobId: string, lineObj: Record<string, unknown>) {
    const pending = this.jobs.get(jobId);
    if (!pending || pending.done) return;
    pending.done = true;
    this.jobs.delete(jobId);
    try {
      await pending.writer.write(pending.encoder.encode(JSON.stringify(lineObj) + "\n"));
    } catch {}
    try {
      await pending.writer.close();
    } catch {}
  }

  /** Tells every open admin dashboard the whole catalog (text frame; telemetry stays binary). */
  private broadcastCatalog(): ServerOffer[] {
    const offers = sortCatalog(this.catalog.values());
    const msg = JSON.stringify({ type: "catalog", offers });
    for (const ws of this.dashboardSockets) {
      try {
        ws.send(msg);
      } catch {
        this.dashboardSockets.delete(ws);
      }
    }
    return offers;
  }

  /** Saves offers; one marked isCurrent clears the flag on every other offer (one baseline server). */
  private async saveOffers(offers: ServerOffer[]): Promise<void> {
    const writes: Promise<unknown>[] = [];
    const current = offers.find((o) => o.isCurrent);
    if (current) {
      for (const o of this.catalog.values()) {
        if (o.isCurrent && o.id !== current.id && !offers.some((x) => x.id === o.id)) {
          const cleared = { ...o };
          delete cleared.isCurrent;
          this.catalog.set(o.id, cleared);
          writes.push(this.state.storage.put(`catalog:${o.id}`, cleared));
        }
      }
    }
    for (const o of offers) {
      this.catalog.set(o.id, o);
      writes.push(this.state.storage.put(`catalog:${o.id}`, o));
    }
    await Promise.all(writes);
  }

  /** Admin-only server catalog: GET list, POST upsert, PATCH /:id, DELETE /:id, POST /import. Warm reads touch no storage. */
  private async handleCatalog(req: Request, path: string): Promise<Response> {
    const readBody = async (): Promise<{ body: unknown } | Response> => {
      try {
        return { body: await req.json() };
      } catch {
        return jsonResponse({ error: "Send JSON" }, 400);
      }
    };

    if (path === "/api/catalog") {
      if (req.method === "GET") return jsonResponse({ offers: sortCatalog(this.catalog.values()) });
      if (req.method !== "POST") return jsonResponse({ error: "Use GET or POST" }, 405);
      const b = await readBody();
      if (b instanceof Response) return b;
      const r = normalizeServerOffer(b.body);
      if ("error" in r) return jsonResponse({ error: r.error }, 400);
      if (!this.catalog.has(r.offer.id) && this.catalog.size >= CATALOG_MAX_OFFERS) {
        return jsonResponse({ error: `The catalog holds at most ${CATALOG_MAX_OFFERS} offers` }, 400);
      }
      const created = !this.catalog.has(r.offer.id);
      await this.saveOffers([r.offer]);
      this.broadcastCatalog();
      return jsonResponse({ offer: r.offer, created }, created ? 201 : 200);
    }

    if (path === "/api/catalog/import") {
      if (req.method !== "POST") return jsonResponse({ error: "Use POST" }, 405);
      const b = await readBody();
      if (b instanceof Response) return b;
      const r = normalizeCatalogImport(b.body);
      if ("error" in r) return jsonResponse({ error: r.error }, 400);
      const incoming = new Set(r.offers.map((o) => o.id));
      const gone = r.replace ? [...this.catalog.keys()].filter((id) => !incoming.has(id)) : [];
      const after = this.catalog.size - gone.length + r.offers.filter((o) => !this.catalog.has(o.id)).length;
      if (after > CATALOG_MAX_OFFERS) return jsonResponse({ error: `The catalog holds at most ${CATALOG_MAX_OFFERS} offers` }, 400);
      const added = r.offers.filter((o) => !this.catalog.has(o.id)).length;
      for (const id of gone) this.catalog.delete(id);
      await Promise.all(gone.map((id) => this.state.storage.delete(`catalog:${id}`)));
      await this.saveOffers(r.offers);
      this.broadcastCatalog();
      return jsonResponse({ imported: r.offers.length, added, updated: r.offers.length - added, removed: gone.length, total: this.catalog.size });
    }

    const m = /^\/api\/catalog\/([a-z0-9][a-z0-9-]{0,79})$/.exec(path);
    if (!m) return jsonResponse({ error: "Not found" }, 404);
    const id = m[1];
    const existing = this.catalog.get(id);
    if (!existing) return jsonResponse({ error: `No offer ${id}` }, 404);

    if (req.method === "GET") return jsonResponse({ offer: existing });
    if (req.method === "DELETE") {
      this.catalog.delete(id);
      await this.state.storage.delete(`catalog:${id}`);
      this.broadcastCatalog();
      return jsonResponse({ deleted: id, total: this.catalog.size });
    }
    if (req.method !== "PATCH") return jsonResponse({ error: "Use GET, PATCH or DELETE" }, 405);
    const b = await readBody();
    if (b instanceof Response) return b;
    if (!b.body || typeof b.body !== "object" || Array.isArray(b.body)) return jsonResponse({ error: "Send the fields to change as a JSON object" }, 400);
    const patch = b.body as Record<string, unknown>;
    if (patch.id !== undefined && patch.id !== id) return jsonResponse({ error: "id cannot change; add a new offer instead" }, 400);
    const merged: Record<string, unknown> = { ...existing, ...patch, id };
    // A patch sends null to clear an optional field (isCurrent: false clears the baseline too).
    for (const k of Object.keys(merged)) if (merged[k] === null && !["pingMs", "boostGhz"].includes(k)) delete merged[k];
    if (merged.isCurrent === false) delete merged.isCurrent;
    const r = normalizeServerOffer(merged);
    if ("error" in r) return jsonResponse({ error: r.error }, 400);
    await this.saveOffers([r.offer]);
    this.broadcastCatalog();
    return jsonResponse({ offer: r.offer });
  }

  /** Persists the bounded durable queue under compact key `queue:v1`. Only called on real queue mutations. */
  private persistQueue(): Promise<void> {
    pruneQueueJobs(this.queueJobs);
    for (const id of this.queueOutputTails.keys()) {
      if (!this.queueJobs.has(id)) this.queueOutputTails.delete(id);
    }
    return this.state.storage.put("queue:v1", Array.from(this.queueJobs.values()));
  }

  private queueJobResult(job: QueueJob): QueueWaitResult {
    return {
      done: queueJobDone(job),
      job: { ...job },
      outputTail: queueOutputDecoder.decode(this.queueOutputTails.get(job.id)),
    };
  }

  private setQueueJob(job: QueueJob): void {
    this.queueJobs.set(job.id, job);
    if (job.status !== "running") this.queueRunIds.delete(job.id);
    const waiters = this.queueWaiters.get(job.id);
    if (waiters && queueJobDone(job)) {
      const result = this.queueJobResult(job);
      for (const wake of waiters) wake(result);
    }
  }

  private runningQueueJob(nodeId: string, runId: string): QueueJob | undefined {
    const job = this.queueJobs.get(runId.split(":", 1)[0]);
    if (job?.status === "running" && job.assignedNodeId === nodeId && this.queueRunIds.get(job.id) === runId) return job;
  }

  private appendQueueOutput(jobId: string, data: string): void {
    // Keep a suffix before encoding large worker messages, then trim on a UTF-8 boundary.
    const chunk = queueOutputEncoder.encode(data.slice(-QUEUE_OUTPUT_BYTES));
    const previous = this.queueOutputTails.get(jobId);
    const keep = Math.min(previous?.length ?? 0, Math.max(0, QUEUE_OUTPUT_BYTES - chunk.length));
    const tail = new Uint8Array(Math.min(QUEUE_OUTPUT_BYTES, keep + chunk.length));
    if (keep && previous) tail.set(previous.subarray(previous.length - keep));
    tail.set(chunk.subarray(Math.max(0, chunk.length - QUEUE_OUTPUT_BYTES)), keep);
    let start = 0;
    while ((tail[start] & 0xc0) === 0x80) start++;
    this.queueOutputTails.set(jobId, tail.subarray(start));
  }

  private waitForQueueJob(job: QueueJob, timeoutMs: number, signal: AbortSignal): Promise<QueueWaitResult> {
    if (queueJobDone(job) || signal.aborted) return Promise.resolve(this.queueJobResult(job));
    let waiters = this.queueWaiters.get(job.id);
    if (!waiters) this.queueWaiters.set(job.id, waiters = new Set());
    const pending = waiters;
    return new Promise((resolve) => {
      const wake = (result: QueueWaitResult) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", expire);
        pending.delete(wake);
        if (pending.size === 0) this.queueWaiters.delete(job.id);
        resolve(result);
      };
      const expire = () => wake(this.queueJobResult(this.queueJobs.get(job.id) ?? job));
      const timer = setTimeout(expire, timeoutMs);
      pending.add(wake);
      signal.addEventListener("abort", expire, { once: true });
    });
  }

  /** Persists remote GPU service leases under compact key `gpu-leases:v1`. Only called on real lease mutations. */
  private persistGpuLeases(): Promise<void> {
    pruneGpuLeases(this.gpuLeases);
    return this.state.storage.put("gpu-leases:v1", Array.from(this.gpuLeases.values()));
  }

  private getQueueSnapshot(): { jobs: QueueJob[]; summary: QueueSummary } {
    return {
      jobs: sortQueueJobs(this.queueJobs.values()),
      summary: computeQueueSummary(this.queueJobs.values()),
    };
  }

  private getGpuLeasesSnapshot(): GpuServiceLease[] {
    return sortGpuLeases(this.gpuLeases.values());
  }

  private broadcastQueueState(): void {
    if (this.dashboardSockets.size === 0) return;
    const msg = JSON.stringify({
      type: "queue_state",
      queue: this.getQueueSnapshot(),
      gpuLeases: this.getGpuLeasesSnapshot(),
    });
    for (const ws of this.dashboardSockets) {
      try {
        ws.send(msg);
      } catch {
        this.dashboardSockets.delete(ws);
      }
    }
  }

  private getDispatchNodeViews(): FleetNode[] {
    return Array.from(this.nodes.values())
      .filter((n) => !isPcSandboxNode(n))
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((n) => this.toPublicNode(n, false, ""));
  }

  /**
   * Event-driven queue & GPU lease dispatcher (never polled or timed):
   * Wakes on enqueue, promote, retry, job exit/cancel, GPU lease create/yield/delete,
   * worker hello, limits update, and activeGame transitions.
   * Writes to DO storage ONLY when at least one job dispatches or lease activates (0 writes on no-op).
   */
  private async tryDispatchQueue(opts: { persist?: boolean } = {}): Promise<{ dispatchedJobIds: string[]; activatedLeaseIds: string[] }> {
    let hasQueuedJob = false;
    for (const j of this.queueJobs.values()) {
      if (j.status === "queued") { hasQueuedJob = true; break; }
    }
    let hasQueuedLease = false;
    for (const l of this.gpuLeases.values()) {
      if (l.status === "queued") { hasQueuedLease = true; break; }
    }
    if (!hasQueuedJob && !hasQueuedLease) {
      return { dispatchedJobIds: [], activatedLeaseIds: [] };
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const nodes = this.getDispatchNodeViews();
    const dispatchedJobIds: string[] = [];
    const activatedLeaseIds: string[] = [];

    if (hasQueuedJob) {
      const plan = pickDispatchable(
        Array.from(this.queueJobs.values()),
        nodes,
        Array.from(this.gpuLeases.values()),
      );
      for (const decision of plan.dispatches) {
        const job = this.queueJobs.get(decision.jobId);
        const stored = this.nodes.get(decision.nodeId);
        const sock = this.sockets.get(decision.nodeId);
        if (!job || job.status !== "queued" || !stored || !sock) continue;
        job.status = "running";
        job.assignedNodeId = decision.nodeId;
        job.assignedNodeLabel = decision.nodeLabel;
        job.waitingReason = null;
        job.startedAt = nowIso;
        job.finishedAt = null;
        job.exitCode = null;
        const runId = `${job.id}:${crypto.randomUUID()}`;
        this.queueRunIds.set(job.id, runId);
        dispatchedJobIds.push(job.id);
        const workerKind: "cpu" | "gpu" = jobWantsGpu(job.need) ? "gpu" : "cpu";
        try {
          sock.send(
            JSON.stringify({
              type: "run_job",
              jobId: runId,
              name: job.repo || job.id,
              kind: workerKind,
              cmd: job.cmd,
              ...(job.cwd ? { cwd: job.cwd } : {}),
              rel: "",
              outs: [],
              wsChunks: 0,
              queued: true,
              need: job.need,
              ...(stored.pairedFriend ? { wall: true } : {}),
            }),
          );
        } catch {
          job.status = "failed";
          job.finishedAt = nowIso;
          job.lastError = `Could not dispatch to ${decision.nodeLabel}`;
          this.setQueueJob(job);
          continue;
        }
        if (!(stored.caps ?? []).includes("binary-telemetry")) {
          this.recordProcessEvent({
            nodeId: decision.nodeId,
            nodeLabel: decision.nodeLabel,
            jobNum: this.nextJobNum++,
            phase: "start",
            kind: workerKind,
            tsMs: nowMs,
            cores: job.need.cores ?? Math.min(stored.limits.maxCores, 4),
            repo: cleanRepoName(job.repo ?? undefined, job.cmd),
            cmd: job.cmd,
          });
        }
      }
      for (const [jobId, reason] of Object.entries(plan.waitingReasons)) {
        const job = this.queueJobs.get(jobId);
        if (job && job.status === "queued") {
          job.waitingReason = reason;
        }
      }
    }

    if (hasQueuedLease) {
      const leasePlan = pickActivatableGpuLeases(
        Array.from(this.gpuLeases.values()),
        nodes,
        Array.from(this.queueJobs.values()),
      );
      for (const act of leasePlan.activations) {
        const lease = this.gpuLeases.get(act.leaseId);
        const sock = this.sockets.get(act.nodeId);
        if (!lease || lease.status !== "queued" || !sock) continue;
        lease.nodeId = act.nodeId;
        lease.nodeLabel = act.nodeLabel;
        lease.gpuName = act.gpuName;
        lease.status = "active";
        lease.waitingReason = null;
        lease.startedAt = nowIso;
        lease.stoppedAt = null;
        try {
          sock.send(
            JSON.stringify({
              type: "start_gpu_lease",
              leaseId: lease.id,
              lesseeHost: lease.lesseeHost,
              serviceCmd: lease.serviceCmd,
              localPort: lease.localPort,
              remotePort: lease.remotePort,
              vramGb: lease.vramGb,
            }),
          );
        } catch {}
        activatedLeaseIds.push(lease.id);
      }
      for (const [leaseId, reason] of Object.entries(leasePlan.waitingReasons)) {
        const lease = this.gpuLeases.get(leaseId);
        if (lease && lease.status === "queued") {
          lease.waitingReason = reason;
        }
      }
    }

    if (opts.persist !== false) {
      const writes: Promise<unknown>[] = [];
      if (dispatchedJobIds.length > 0) writes.push(this.persistQueue());
      if (activatedLeaseIds.length > 0) writes.push(this.persistGpuLeases());
      if (writes.length > 0) {
        await Promise.all(writes);
        this.broadcastQueueState();
      }
    }

    return { dispatchedJobIds, activatedLeaseIds };
  }

  /**
   * Handles activeGame edge transitions (null -> game preempts GPU jobs/leases; game -> null wakes queue).
   * Steady-state telemetry ticks where activeGame does not change exit immediately with 0 DO writes.
   */
  private async handleActiveGameTransition(
    node: StoredNode,
    prevGame: string | null,
    nextGame: string | null,
    nowIso: string,
  ): Promise<void> {
    if (prevGame === nextGame) return;

    if (!prevGame && nextGame) {
      const reason = `Owner gaming on ${node.label}`;
      const sock = this.sockets.get(node.id);
      let queueChanged = false;
      let leasesChanged = false;

      for (const job of this.queueJobs.values()) {
        if (job.status !== "running" || job.assignedNodeId !== node.id) continue;
        if (!jobWantsGpu(job.need) && node.limits.autoPauseOnGame === false) continue;
        const runId = this.queueRunIds.get(job.id);
        if (sock && runId) {
          try { sock.send(JSON.stringify({ type: "cancel_job", jobId: runId })); } catch {}
        }
        this.setQueueJob(requeuePreempted(job, reason, nowIso));
        queueChanged = true;
      }

      for (const lease of this.gpuLeases.values()) {
        if (lease.nodeId !== node.id) continue;
        if (lease.status !== "active" && lease.status !== "yielding") continue;
        if (sock) {
          try { sock.send(JSON.stringify({ type: "stop_gpu_lease", leaseId: lease.id, reason })); } catch {}
        }
        lease.status = "queued";
        lease.startedAt = null;
        lease.waitingReason = reason;
        if (!this.pinnedLeaseNodes.has(lease.id)) {
          lease.nodeId = "";
          lease.nodeLabel = "";
          lease.gpuName = "";
        }
        leasesChanged = true;
      }

      if (queueChanged || leasesChanged) {
        const { dispatchedJobIds, activatedLeaseIds } = await this.tryDispatchQueue({ persist: false });
        const writes: Promise<unknown>[] = [];
        if (queueChanged || dispatchedJobIds.length > 0) writes.push(this.persistQueue());
        if (leasesChanged || activatedLeaseIds.length > 0) writes.push(this.persistGpuLeases());
        if (writes.length > 0) await Promise.all(writes);
        this.broadcastQueueState();
      }
      return;
    }

    if (prevGame && !nextGame) {
      await this.tryDispatchQueue();
    }
  }

  /** Admin REST API for the durable queue (`/api/queue*`) and remote GPU service leases (`/api/gpu-leases*`). */
  private async handleQueueRoutes(req: Request, url: URL, token: string): Promise<Response | null> {
    const p = url.pathname;
    const isQueue = p === "/api/queue" || p.startsWith("/api/queue/");
    const isGpuLeases = p === "/api/gpu-leases" || p.startsWith("/api/gpu-leases/");
    if (!isQueue && !isGpuLeases) return null;

    if (!this.isAdminRequest(req, token)) return jsonResponse({ error: "Unauthorized" }, 401);
    await this.ensureLoaded();

    if (p === "/api/queue") {
      if (req.method === "GET") {
        return jsonResponse(this.getQueueSnapshot());
      }
      if (req.method !== "POST") return jsonResponse({ error: "Use GET or POST" }, 405);
      let raw: unknown;
      try {
        raw = await req.json();
      } catch {
        return jsonResponse({ error: "Send JSON" }, 400);
      }
      const parsed = normalizeEnqueueInput(raw);
      if ("error" in parsed) return jsonResponse({ error: parsed.error }, 400);
      const { input } = parsed;
      const nowIso = new Date().toISOString();
      const job: QueueJob = {
        id: `qj-${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`,
        cmd: input.cmd,
        cwd: input.cwd,
        repo: input.repo,
        need: input.need,
        priority: input.priority,
        status: "queued",
        attempts: 0,
        maxRetries: input.maxRetries,
        requestedBy: input.requestedBy,
        targetNodeId: input.targetNodeId,
        assignedNodeId: null,
        assignedNodeLabel: null,
        waitingReason: null,
        exitCode: null,
        lastError: null,
        createdAt: nowIso,
        startedAt: null,
        finishedAt: null,
      };
      this.queueJobs.set(job.id, job);
      const { dispatchedJobIds, activatedLeaseIds } = await this.tryDispatchQueue({ persist: false });
      const writes: Promise<unknown>[] = [this.persistQueue()];
      if (activatedLeaseIds.length > 0) writes.push(this.persistGpuLeases());
      await Promise.all(writes);
      this.broadcastQueueState();
      return jsonResponse({ job, dispatched: job.status === "running" && dispatchedJobIds.includes(job.id) }, 201);
    }

    const qRead = /^\/api\/queue\/([^/]+)(\/wait)?$/.exec(p);
    if (qRead) {
      if (req.method !== "GET") return jsonResponse({ error: "Use GET" }, 405);
      let id: string;
      try { id = decodeURIComponent(qRead[1]); } catch { return jsonResponse({ error: "Invalid queue job ID" }, 400); }
      const job = this.queueJobs.get(id);
      if (!job) return jsonResponse({ error: `Queue job "${id}" not found` }, 404);
      if (!qRead[2]) {
        const { outputTail } = this.queueJobResult(job);
        return jsonResponse({ job, outputTail });
      }
      const rawTimeout = Number(url.searchParams.get("timeoutMs") ?? 25_000);
      const timeoutMs = Number.isNaN(rawTimeout) ? 25_000 : Math.max(100, Math.min(25_000, rawTimeout));
      return jsonResponse(await this.waitForQueueJob(job, timeoutMs, req.signal));
    }

    const qAction = /^\/api\/queue\/([^/]+)\/(cancel|promote|retry)$/.exec(p);
    if (qAction) {
      if (req.method !== "POST") return jsonResponse({ error: "Use POST" }, 405);
      const id = decodeURIComponent(qAction[1]);
      const action = qAction[2];
      const job = this.queueJobs.get(id);
      if (!job) return jsonResponse({ error: `Queue job "${id}" not found` }, 404);

      if (action === "cancel") {
        if (job.status === "cancelled" || job.status === "succeeded" || job.status === "failed") {
          return jsonResponse({ job });
        }
        const wasRunningNode = job.status === "running" ? job.assignedNodeId : null;
        const runId = this.queueRunIds.get(job.id);
        job.status = "cancelled";
        job.waitingReason = null;
        job.finishedAt = new Date().toISOString();
        this.setQueueJob(job);
        if (wasRunningNode && runId) {
          try { this.sockets.get(wasRunningNode)?.send(JSON.stringify({ type: "cancel_job", jobId: runId })); } catch {}
        }
        const { activatedLeaseIds } = await this.tryDispatchQueue({ persist: false });
        const writes: Promise<unknown>[] = [this.persistQueue()];
        if (activatedLeaseIds.length > 0) writes.push(this.persistGpuLeases());
        await Promise.all(writes);
        this.broadcastQueueState();
        return jsonResponse({ job });
      }

      if (action === "promote") {
        if (job.status !== "queued") {
          return jsonResponse({ job, dispatched: false });
        }
        const changedPriority = job.priority !== "high";
        job.priority = "high";
        const { dispatchedJobIds, activatedLeaseIds } = await this.tryDispatchQueue({ persist: false });
        const writes: Promise<unknown>[] = [];
        if (changedPriority || dispatchedJobIds.length > 0) writes.push(this.persistQueue());
        if (activatedLeaseIds.length > 0) writes.push(this.persistGpuLeases());
        if (writes.length > 0) {
          await Promise.all(writes);
          this.broadcastQueueState();
        }
        return jsonResponse({ job, dispatched: this.queueRunIds.has(job.id) && dispatchedJobIds.includes(job.id) });
      }

      if (action === "retry") {
        if (job.status !== "failed" && job.status !== "cancelled") {
          return jsonResponse({ error: `Cannot retry job in status "${job.status}"`, job }, 409);
        }
        job.status = "queued";
        job.attempts = 0;
        job.assignedNodeId = null;
        job.assignedNodeLabel = null;
        job.waitingReason = null;
        job.exitCode = null;
        job.lastError = null;
        job.startedAt = null;
        job.finishedAt = null;
        const { dispatchedJobIds, activatedLeaseIds } = await this.tryDispatchQueue({ persist: false });
        const writes: Promise<unknown>[] = [this.persistQueue()];
        if (activatedLeaseIds.length > 0) writes.push(this.persistGpuLeases());
        await Promise.all(writes);
        this.broadcastQueueState();
        return jsonResponse({ job, dispatched: this.queueRunIds.has(job.id) && dispatchedJobIds.includes(job.id) });
      }
    }

    if (p === "/api/gpu-leases") {
      if (req.method === "GET") {
        return jsonResponse({ leases: this.getGpuLeasesSnapshot() });
      }
      if (req.method !== "POST") return jsonResponse({ error: "Use GET or POST" }, 405);
      let raw: unknown;
      try {
        raw = await req.json();
      } catch {
        return jsonResponse({ error: "Send JSON" }, 400);
      }
      const parsed = normalizeGpuLeaseInput(raw);
      if ("error" in parsed) return jsonResponse({ error: parsed.error }, 400);
      const { input } = parsed;
      const nowIso = new Date().toISOString();
      const targetNode = input.nodeId ? this.nodes.get(input.nodeId) : undefined;
      const lease: GpuServiceLease = {
        id: `gl-${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`,
        nodeId: input.nodeId ?? "",
        nodeLabel: targetNode?.label ?? (input.nodeId ?? ""),
        gpuName: targetNode?.hardware.gpuName ?? "",
        lesseeHost: input.lesseeHost,
        serviceCmd: input.serviceCmd,
        localPort: input.localPort,
        remotePort: input.remotePort,
        vramGb: input.vramGb,
        status: "queued",
        waitingReason: null,
        createdAt: nowIso,
        startedAt: null,
        stoppedAt: null,
      };
      if (input.nodeId) this.pinnedLeaseNodes.set(lease.id, input.nodeId);
      this.gpuLeases.set(lease.id, lease);
      const { dispatchedJobIds, activatedLeaseIds } = await this.tryDispatchQueue({ persist: false });
      const writes: Promise<unknown>[] = [this.persistGpuLeases()];
      if (dispatchedJobIds.length > 0) writes.push(this.persistQueue());
      await Promise.all(writes);
      this.broadcastQueueState();
      return jsonResponse({ lease, activated: activatedLeaseIds.includes(lease.id) }, 201);
    }

    const leaseYield = /^\/api\/gpu-leases\/([^/]+)\/yield$/.exec(p);
    if (leaseYield) {
      if (req.method !== "POST") return jsonResponse({ error: "Use POST" }, 405);
      const id = decodeURIComponent(leaseYield[1]);
      const lease = this.gpuLeases.get(id);
      if (!lease) return jsonResponse({ error: `GPU lease "${id}" not found` }, 404);
      if (lease.status === "stopped") {
        return jsonResponse({ lease });
      }
      const wasActiveNode = lease.status === "active" || lease.status === "yielding" ? lease.nodeId : null;
      lease.status = "stopped";
      lease.waitingReason = null;
      lease.stoppedAt = new Date().toISOString();
      this.pinnedLeaseNodes.delete(id);
      if (wasActiveNode) {
        try { this.sockets.get(wasActiveNode)?.send(JSON.stringify({ type: "stop_gpu_lease", leaseId: lease.id, reason: "Yielded" })); } catch {}
      }
      const { dispatchedJobIds } = await this.tryDispatchQueue({ persist: false });
      const writes: Promise<unknown>[] = [this.persistGpuLeases()];
      if (dispatchedJobIds.length > 0) writes.push(this.persistQueue());
      await Promise.all(writes);
      this.broadcastQueueState();
      return jsonResponse({ lease });
    }

    const leaseDel = /^\/api\/gpu-leases\/([^/]+)$/.exec(p);
    if (leaseDel) {
      if (req.method !== "DELETE") return jsonResponse({ error: "Use DELETE" }, 405);
      const id = decodeURIComponent(leaseDel[1]);
      const lease = this.gpuLeases.get(id);
      if (!lease) return jsonResponse({ error: `GPU lease "${id}" not found` }, 404);
      const wasActiveNode = lease.status === "active" || lease.status === "yielding" ? lease.nodeId : null;
      const stoppedLease: GpuServiceLease = {
        ...lease,
        status: "stopped",
        waitingReason: null,
        stoppedAt: lease.stoppedAt ?? new Date().toISOString(),
      };
      this.gpuLeases.delete(id);
      this.pinnedLeaseNodes.delete(id);
      if (wasActiveNode) {
        try { this.sockets.get(wasActiveNode)?.send(JSON.stringify({ type: "stop_gpu_lease", leaseId: lease.id, reason: "Stopped" })); } catch {}
      }
      const { dispatchedJobIds } = await this.tryDispatchQueue({ persist: false });
      const writes: Promise<unknown>[] = [this.persistGpuLeases()];
      if (dispatchedJobIds.length > 0) writes.push(this.persistQueue());
      await Promise.all(writes);
      this.broadcastQueueState();
      return jsonResponse({ lease: stoppedLease });
    }

    return jsonResponse({ error: "Not found" }, 404);
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const token = getAuthToken(req);

    // Run bundles (runs.ts): a remote job's output kept for `compute collect`, uploaded by its place or its daemon.
    if (url.pathname === "/api/runs" || url.pathname.startsWith("/api/runs/") || url.pathname.startsWith(RUN_UPLOAD_PREFIX)) {
      const body = req.method === "PUT" ? await req.arrayBuffer() : null;
      const res = await handleRuns(req, url, this.state.storage, { admin: this.isAdminRequest(req, token), body });
      if (res) return res;
    }

    // 1. Worker WebSocket endpoint
    if (url.pathname === "/ws/worker") {
      // the owner's machines use the fleet join token; a guest's machine uses the invite token its Give code made,
      // which only ever connects the one node id it first joined as.
      // A paired friend PC uses its own device token (only its SHA-256 is stored), pinned to its deviceId.
      let grant: StoredGrant | null = null;
      let device: PairedDevice | null = null;
      if (!(this.env.JOIN_TOKEN && token && constantTimeEqual(token, this.env.JOIN_TOKEN))) {
        await this.ensureLoaded();
        await this.enforceHostAccessExpiry(Date.now());
        if (token.startsWith(DEVICE_TOKEN_PREFIX)) {
          device = await this.pairedDeviceFor(token);
          if (!device) return new Response("Unknown or revoked device token", { status: 401 });
        } else {
          grant = this.findGrant(token);
          if (!grant) return new Response("Invalid join token", { status: 401 });
        }
      }
      const upgrade = req.headers.get("Upgrade");
      if (upgrade?.toLowerCase() !== "websocket") {
        return new Response("Expected WebSocket", { status: 426 });
      }
      let nodeId = (url.searchParams.get("id") || "").trim();
      if (device) {
        // It can never claim "vps", "pc-sandbox" or any machine but its own.
        if (nodeId && nodeId !== device.deviceId) return new Response("This device token only connects its own machine id", { status: 403 });
        nodeId = device.deviceId;
      }
      if (!nodeId || nodeId.length > 80) {
        return new Response("Missing node id", { status: 400 });
      }
      if (grant) {
        if (grant.nodeId && grant.nodeId !== nodeId) return new Response("This invite belongs to another machine", { status: 403 });
        if (!grant.nodeId) {
          // Never let an invite take over a machine that is already in the fleet.
          if (this.nodes.has(nodeId)) return new Response("That machine id is taken", { status: 409 });
          grant.nodeId = nodeId;
          await this.state.storage.put(`grant:${grant.id}`, grant);
        }
      }
      const grantId = grant?.id ?? null;
      const deviceId = device?.deviceId ?? null;

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      server.accept();
      // Prefer zero-copy ArrayBuffer frames when supported (workerd >= 2025 defaults WebSocket binaryType to "blob").
      try {
        (server as unknown as { binaryType?: string }).binaryType = "arraybuffer";
      } catch {}

      // Replace any older socket for this nodeId cleanly
      const old = this.sockets.get(nodeId);
      if (old && old !== server) {
        // Requeue work assigned to the old connection before making the new one eligible.
        void this.disconnectWorker.get(old)?.();
        try {
          old.close(1000, "replaced");
        } catch {}
      }
      this.sockets.set(nodeId, server);

      server.addEventListener("message", async (ev) => {
        if (this.sockets.get(nodeId) !== server) return;
        if (grantId && !this.grants.has(grantId)) {
          try { server.close(4003, "invite revoked"); } catch {}
          return;
        }
        if (deviceId) {
          const curDev = this.pair.devices.get(deviceId);
          if (curDev?.hostAccessExpiresAt && !isHostAccessActive(curDev.hostAccessExpiresAt, Date.now())) {
            await this.expireHostAccessDevice(curDev);
          }
          if (!this.pair.devices.has(deviceId)) {
            try { server.close(CLOSE_REVOKED, "Revoked"); } catch {}
            return;
          }
        }
        const nowMs = Date.now();
        const now = new Date(nowMs).toISOString();

        // Fast path: ultra-compact binary telemetry delta, core util & process lifecycle frames (0 DO storage reads/writes).
        // Synchronous zero-await for ArrayBuffer/Uint8Array; async fallback for Blob (workerd default binaryType="blob").
        if (typeof ev.data !== "string") {
          const binBytes =
            ev.data instanceof ArrayBuffer
              ? new Uint8Array(ev.data)
              : ArrayBuffer.isView(ev.data)
                ? new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength)
                : await toBinaryPayload(ev.data);
          if (!binBytes) return;
          const frame = decodeWireFrame(binBytes);
          if (!frame) return;
          const existing = this.nodes.get(nodeId) ?? (await this.getStored(nodeId));
          if (!existing) return;
          const slot = this.ensureNodeSlot(nodeId, existing.label);

          if (frame.tag === FRAME_TELEMETRY_DELTA) {
            const prevGame = existing.telemetry?.activeGame ?? null;
            const prevSample = existing.telemetry ? telemetryToSample(existing.telemetry) : null;
            const merged = applyTelemetryDelta(prevSample, frame);
            existing.telemetry = sampleToTelemetry(merged, existing.telemetry, now);
            existing.lastSeenAt = now;
            // Keepalives (mask 0) count too: an unchanged machine still has a point every 10 s in its history.
            this.pushTelemetryHistory(existing, nowMs);
            if (frame.mask !== 0) {
              this.pushLoadSample(nodeId, existing.telemetry.cpuPct);
              this.broadcastBinary(encodeTelemetryDelta(slot, frame.mask, frame.fields));
            }
            const nextGame = existing.telemetry.activeGame ?? null;
            if (prevGame !== nextGame) {
              await this.handleActiveGameTransition(existing, prevGame, nextGame, now);
            }
            return;
          }

          if (frame.tag === FRAME_CORE_UTIL) {
            const prev = this.coreUtilByNode.get(nodeId) ?? null;
            const next = applyCoreUtilFrame(prev, frame);
            if (next.length > 0) {
              this.coreUtilByNode.set(nodeId, next);
              existing.lastSeenAt = now;
              const outFrame =
                frame.full || !prev || prev.length !== next.length
                  ? encodeCoreUtilFull(slot, next)
                  : encodeCoreUtilDelta(slot, prev, next, 0);
              if (outFrame && outFrame.length > 0) {
                this.broadcastBinary(outFrame);
              }
            }
            return;
          }

          if (frame.tag === FRAME_PROCESS_EVENT) {
            const metaKey = `${nodeId}:${frame.jobNum}`;
            if (frame.phase === "start") {
              this.workerJobMeta.set(metaKey, {
                repo: frame.repo,
                cmd: frame.cmd,
                cores: frame.cores,
                startedAtMs: nowMs,
                kind: frame.kind,
              });
              if (existing.telemetry) {
                const wireJobId = `w-${frame.jobNum}`;
                if (!existing.telemetry.activeJobs.some((j) => j.jobId === wireJobId)) {
                  existing.telemetry.activeJobs = [
                    ...existing.telemetry.activeJobs,
                    {
                      jobId: wireJobId,
                      name: frame.repo || wireJobId,
                      kind: frame.kind === "gpu" || frame.kind === "lease-gpu" ? "gpu" : "cpu",
                      cmd: frame.cmd || "job",
                      startedAt: now,
                      ...(frame.cores != null ? { cores: frame.cores } : {}),
                    },
                  ];
                }
              }
              this.recordProcessEvent({
                nodeId,
                nodeLabel: existing.label,
                jobNum: frame.jobNum,
                phase: "start",
                kind: frame.kind,
                tsMs: nowMs,
                cores: frame.cores,
                repo: frame.repo,
                cmd: frame.cmd,
              });
            } else {
              const savedMeta = this.workerJobMeta.get(metaKey);
              this.workerJobMeta.delete(metaKey);
              if (existing.telemetry) {
                const wireJobId = `w-${frame.jobNum}`;
                existing.telemetry.activeJobs = existing.telemetry.activeJobs.filter((j) => j.jobId !== wireJobId);
              }
              this.recordProcessEvent({
                nodeId,
                nodeLabel: existing.label,
                jobNum: frame.jobNum,
                phase: frame.phase,
                kind: frame.kind,
                tsMs: nowMs,
                exitCode: frame.exitCode ?? 0,
                durationMs: frame.durationMs ?? (savedMeta ? Math.max(0, nowMs - savedMeta.startedAtMs) : null),
                cores: savedMeta?.cores ?? null,
                repo: savedMeta?.repo ?? null,
                cmd: savedMeta?.cmd ?? null,
              });
            }
            existing.lastSeenAt = now;
            return;
          }
          return;
        }

        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(typeof ev.data === "string" ? ev.data : "");
        } catch {
          return;
        }

        if (msg.type === "hello") {
          const hwRaw = msg.hardware as NodeHardware;
          const cleanOptStr = (v: unknown, max = 120): string | null | undefined => {
            if (v === undefined) return undefined;
            if (v === null || typeof v !== "string") return null;
            const s = v.replace(/\s+/g, " ").trim().slice(0, max);
            return s || null;
          };
          const cleanOptPosInt = (v: unknown, max = 1024): number | null | undefined => {
            if (v === undefined) return undefined;
            if (v === null) return null;
            const n = Number(v);
            return Number.isInteger(n) && n >= 1 && n <= max ? n : null;
          };
          const cpuModel = cleanOptStr(hwRaw?.cpuModel);
          const physicalCores = cleanOptPosInt(hwRaw?.physicalCores);
          const ramModel = cleanOptStr(hwRaw?.ramModel);
          const diskModel = cleanOptStr(hwRaw?.diskModel);
          const hw: NodeHardware = {
            ...hwRaw,
            ...(cpuModel !== undefined ? { cpuModel } : {}),
            ...(physicalCores !== undefined ? { physicalCores } : {}),
            ...(ramModel !== undefined ? { ramModel } : {}),
            ...(diskModel !== undefined ? { diskModel } : {}),
          };
          const existing = await this.getStored(nodeId);
          if (this.sockets.get(nodeId) !== server) return;
          // Only the owner's own join token may say "dedicated" (a rented server joining with the whole machine); a guest's is ignored.
          const limits = existing ? clampLimits({}, hw, existing.limits) : msg.dedicated === true && !grantId && !deviceId ? dedicatedLimits(hw) : defaultLimits(hw);
          const rawTel = (msg.telemetry as NodeTelemetry) || null;
          const helloCoreUtil = normalizeCoreUtilPct(rawTel?.coreUtilPct);
          if (helloCoreUtil) this.coreUtilByNode.set(nodeId, helloCoreUtil);
          else this.coreUtilByNode.delete(nodeId);
          const tel: NodeTelemetry | null = rawTel
            ? (() => {
                const { coreUtilPct: _c, ...rest } = rawTel;
                return rest;
              })()
            : null;
          const paired = deviceId ? this.pair.devices.get(deviceId) : undefined;
          const pairedHostActive = Boolean(paired && isHostAccessActive(paired.hostAccessExpiresAt, nowMs));
          const rawCaps = (Array.isArray(msg.caps) ? (msg.caps as unknown[]).filter((c): c is string => typeof c === "string").slice(0, 16) : []).filter(
            (c) => c !== "host-access" || pairedHostActive,
          );
          const envVerify = normalizeEnvVerify(msg.envVerify);
          if (envVerify) this.envVerify.set(nodeId, envVerify);
          else this.envVerify.delete(nodeId);
          const facts = normalizeNodeFacts(msg.facts);
          if (facts) this.nodeFacts.set(nodeId, facts);
          else this.nodeFacts.delete(nodeId);
          const persistedCaps = rawCaps.filter((c) => c !== "env-verified");
          const liveCaps = envVerify?.ok === true && rawCaps.includes("env-verified") ? [...persistedCaps, "env-verified"] : persistedCaps;
          const { os: _os, gpuApis: _apis, gpuSoftware: _software, crossTargets: _targets, ...previousMetrics } = existing?.capabilities ?? {};
          const advertised = msg.capabilities && typeof msg.capabilities === "object" && !Array.isArray(msg.capabilities) ? msg.capabilities : {};
          const stored: StoredNode = {
            id: nodeId,
            // A friend PC shows the name it paired with; it cannot rename itself to look like one of the owner's machines.
            label: paired ? paired.label : typeof msg.label === "string" && msg.label.trim() ? msg.label.trim() : hw.hostname,
            ownerToken:
              typeof msg.ownerToken === "string" && msg.ownerToken.length >= 16
                ? msg.ownerToken
                : existing?.ownerToken || crypto.randomUUID().replace(/-/g, ""),
            connectedAt: now,
            lastSeenAt: now,
            hardware: hw,
            telemetry: tel,
            limits,
            caps: liveCaps,
            capabilities: nodeCapabilitiesOf({ hardware: hw, capabilities: { ...previousMetrics, ...advertised } }),
            ...(deviceId ? { pairedFriend: true } : {}),
          };
          const needsPersist =
            !existing ||
            existing.label !== stored.label ||
            existing.ownerToken !== stored.ownerToken ||
            Boolean(existing.pairedFriend) !== Boolean(stored.pairedFriend) ||
            JSON.stringify(existing.hardware) !== JSON.stringify(stored.hardware) ||
            JSON.stringify(existing.limits) !== JSON.stringify(stored.limits) ||
            JSON.stringify((existing.caps ?? []).filter((c) => c !== "env-verified")) !== JSON.stringify(persistedCaps) ||
            JSON.stringify(existing.capabilities ?? null) !== JSON.stringify(stored.capabilities ?? null);
          this.nodes.set(nodeId, stored);
          this.registeredWorkers.add(server);
          const slot = this.ensureNodeSlot(nodeId, stored.label);
          if (tel) {
            this.pushLoadSample(nodeId, tel.cpuPct);
            this.pushTelemetryHistory(stored, nowMs);
            const { mask, fields } = diffTelemetrySample(null, telemetryToSample(tel));
            if (mask !== 0) this.broadcastBinary(encodeTelemetryDelta(slot, mask, fields));
          }
          if (helloCoreUtil && helloCoreUtil.length > 0) {
            const coreFrame = encodeCoreUtilFull(slot, helloCoreUtil);
            if (coreFrame.length > 0) this.broadcastBinary(coreFrame);
          }
          if (needsPersist) await this.persistNode(stored);
          if (this.sockets.get(nodeId) !== server) return;
          server.send(JSON.stringify({ type: "limits", limits: stored.limits }));
          if (tel?.activeGame) {
            await this.handleActiveGameTransition(stored, null, tel.activeGame, now);
          } else {
            await this.tryDispatchQueue();
          }
          return;
        }

        if (msg.type === "host_access" && deviceId) {
          // Worker reporting local host-access disable/expiry: hub can only narrow/clear over WS, never extend without owner PATCH.
          const dev = this.pair.devices.get(deviceId);
          if (dev && msg.enabled === false) {
            dev.hostAccessExpiresAt = null;
            dev.hostAccessAutoRevoke = false;
            const existing = this.nodes.get(deviceId);
            if (existing) {
              existing.caps = (existing.caps ?? []).filter((c) => c !== "host-access");
              existing.lastSeenAt = now;
              await this.persistNode(existing);
            }
            await this.cancelUnsandboxedJobs(deviceId, "host access disabled by owner");
            await this.state.storage.put(`paired:${deviceId}`, dev);
            await this.scheduleHostAccessAlarm();
          }
          return;
        }

        if (msg.type === "facts") {
          // Live machine facts update: memory only, 0 DO storage writes.
          const facts = normalizeNodeFacts(msg.facts);
          if (facts) this.nodeFacts.set(nodeId, facts);
          else this.nodeFacts.delete(nodeId);
          const existing = this.nodes.get(nodeId);
          if (existing) existing.lastSeenAt = now;
          return;
        }

        if (msg.type === "env_verify") {
          // Live Layer-0 env/verify.ts update: memory only, 0 DO storage writes.
          const existing = this.nodes.get(nodeId) ?? (await this.getStored(nodeId));
          if (existing) {
            const wasVerified = this.envVerify.get(nodeId)?.ok === true;
            const envVerify = normalizeEnvVerify(msg.envVerify);
            if (envVerify) this.envVerify.set(nodeId, envVerify);
            else this.envVerify.delete(nodeId);
            const baseCaps = (existing.caps ?? []).filter((c) => c !== "env-verified");
            existing.caps = envVerify?.ok === true ? [...baseCaps, "env-verified"] : baseCaps;
            existing.lastSeenAt = now;
            if (envVerify?.ok && !wasVerified) await this.tryDispatchQueue();
          }
          return;
        }

        if (msg.type === "core_util") {
          // Legacy JSON per-thread CPU utilization: strictly in FleetHub memory (0 DO storage writes); always relay binary FRAME_CORE_UTIL!
          const pcts = normalizeCoreUtilPct(msg.pcts);
          if (pcts) {
            const prev = this.coreUtilByNode.get(nodeId) ?? null;
            this.coreUtilByNode.set(nodeId, pcts);
            const existing = this.nodes.get(nodeId);
            if (existing) existing.lastSeenAt = now;
            if (this.dashboardSockets.size > 0) {
              const slot = this.ensureNodeSlot(nodeId, existing?.label ?? nodeId);
              const outFrame =
                prev && prev.length === pcts.length
                  ? encodeCoreUtilDelta(slot, prev, pcts, 0)
                  : encodeCoreUtilFull(slot, pcts);
              if (outFrame && outFrame.length > 0) {
                this.broadcastBinary(outFrame);
              }
            }
          }
          return;
        }

        if (msg.type === "telemetry") {
          // Legacy JSON telemetry path (backward-compatible during rollout): 0 DO storage reads/writes, broadcasts binary delta.
          const existing = this.nodes.get(nodeId) ?? (await this.getStored(nodeId));
          if (existing) {
            const prevGame = existing.telemetry?.activeGame ?? null;
            const prevSample = existing.telemetry ? telemetryToSample(existing.telemetry) : null;
            const rawTel = msg.telemetry as NodeTelemetry;
            const telCoreUtil = normalizeCoreUtilPct(rawTel?.coreUtilPct);
            const prevCoreUtil = this.coreUtilByNode.get(nodeId) ?? null;
            if (telCoreUtil) this.coreUtilByNode.set(nodeId, telCoreUtil);
            const tel = rawTel
              ? (() => {
                  const { coreUtilPct: _c, ...rest } = rawTel;
                  return rest as NodeTelemetry;
                })()
              : rawTel;
            existing.telemetry = tel;
            existing.lastSeenAt = now;
            if (tel) {
              this.pushLoadSample(nodeId, tel.cpuPct);
              this.pushTelemetryHistory(existing, nowMs);
              const { mask, fields } = diffTelemetrySample(prevSample, telemetryToSample(tel));
              if (mask !== 0) {
                const slot = this.ensureNodeSlot(nodeId, existing.label);
                this.broadcastBinary(encodeTelemetryDelta(slot, mask, fields));
              }
            }
            if (telCoreUtil && this.dashboardSockets.size > 0) {
              const slot = this.ensureNodeSlot(nodeId, existing.label);
              const outFrame =
                prevCoreUtil && prevCoreUtil.length === telCoreUtil.length
                  ? encodeCoreUtilDelta(slot, prevCoreUtil, telCoreUtil, 0)
                  : encodeCoreUtilFull(slot, telCoreUtil);
              if (outFrame && outFrame.length > 0) this.broadcastBinary(outFrame);
            }
            const nextGame = existing.telemetry?.activeGame ?? null;
            if (prevGame !== nextGame) {
              await this.handleActiveGameTransition(existing, prevGame, nextGame, now);
            }
          }
          return;
        }

        if (msg.type === "capabilities") {
          const existing = await this.getStored(nodeId);
          if (existing && msg.capabilities && typeof msg.capabilities === "object" && !Array.isArray(msg.capabilities)) {
            const capabilities = nodeCapabilitiesOf({
              hardware: existing.hardware, capabilities: { ...existing.capabilities, ...msg.capabilities },
            });
            if (JSON.stringify(existing.capabilities) === JSON.stringify(capabilities)) return;
            existing.capabilities = capabilities;
            existing.lastSeenAt = now;
            await this.persistNode(existing);
            await this.tryDispatchQueue();
          }
          return;
        }

        if (msg.type === "job_chunk") {
          const runId = String(msg.jobId || "");
          const data = String(msg.data || "");
          const queuedJob = this.runningQueueJob(nodeId, runId);
          if (queuedJob && data) this.appendQueueOutput(queuedJob.id, data);
          this.emit(runId, { type: msg.stream === "stderr" ? "stderr" : "stdout", data });
          return;
        }
        if (msg.type === "job_synced") {
          this.emit(String(msg.jobId || ""), { type: "synced" });
          return;
        }
        if (msg.type === "job_output") {
          this.emit(String(msg.jobId || ""), { type: "out", data: String(msg.data || "") });
          return;
        }

        if (msg.type === "job_error") {
          this.emit(String(msg.jobId || ""), { type: "error", message: String(msg.message || "") });
          return;
        }

        if (msg.type === "gpu_lease_yielding") {
          const leaseId = String(msg.leaseId || "");
          const lease = this.gpuLeases.get(leaseId);
          if (lease && lease.nodeId === nodeId && lease.status === "active") {
            lease.status = "yielding";
            await this.persistGpuLeases();
            this.broadcastQueueState();
          }
          return;
        }

        if (msg.type === "gpu_lease_stopped") {
          const leaseId = String(msg.leaseId || "");
          const lease = this.gpuLeases.get(leaseId);
          if (lease && lease.nodeId === nodeId && (lease.status === "active" || lease.status === "yielding")) {
            lease.status = "stopped";
            lease.waitingReason = null;
            lease.stoppedAt = now;
            this.pinnedLeaseNodes.delete(leaseId);
            const { dispatchedJobIds } = await this.tryDispatchQueue({ persist: false });
            const writes: Promise<unknown>[] = [this.persistGpuLeases()];
            if (dispatchedJobIds.length > 0) writes.push(this.persistQueue());
            await Promise.all(writes);
            this.broadcastQueueState();
          }
          return;
        }

        if (msg.type === "job_exit") {
          const jid = String(msg.jobId || "");
          const pending = this.jobs.get(jid);
          const code = Number(msg.code ?? 1);
          const yielded = code === 75 && msg.yielded === true;
          if (pending && !pending.binaryWorker) {
            const n = this.nodes.get(pending.nodeId);
            this.recordProcessEvent({
              nodeId: pending.nodeId,
              nodeLabel: n?.label ?? pending.nodeId,
              jobNum: pending.jobNum,
              phase: code === 130 || yielded ? "stop" : "exit",
              kind: pending.kind,
              tsMs: nowMs,
              exitCode: code,
              durationMs: Math.max(0, nowMs - pending.startedAtMs),
              repo: pending.repo,
              cmd: pending.cmd,
            });
          }
          const qj = this.runningQueueJob(nodeId, jid);
          if (qj) {
            if (yielded) {
              const errMsg = typeof msg.error === "string" && msg.error.trim()
                ? msg.error.trim()
                : `Preempted on ${qj.assignedNodeLabel ?? nodeId} (exit 75)`;
              this.setQueueJob(requeuePreempted(qj, errMsg, now));
            } else {
              qj.status = code === 0 ? "succeeded" : "failed";
              qj.exitCode = code;
              qj.lastError = code === 0 ? null : String(msg.error || `Exited with code ${code}`);
              qj.finishedAt = now;
              qj.waitingReason = null;
              this.setQueueJob(qj);
            }
            const { activatedLeaseIds } = await this.tryDispatchQueue({ persist: false });
            const writes: Promise<unknown>[] = [this.persistQueue()];
            if (activatedLeaseIds.length > 0) writes.push(this.persistGpuLeases());
            await Promise.all(writes);
            this.broadcastQueueState();
          }
          await this.finishJob(jid, { type: "exit", code, ...(yielded && { yielded }), ...(msg.poolFailure === true && { poolFailure: true }) });
        }
      });

      const onDrop = async () => {
        if (!this.disconnectWorker.delete(server)) return;
        const current = this.sockets.get(nodeId);
        if (current && current !== server) return;
        this.sockets.delete(nodeId);
        this.envVerify.delete(nodeId);
        this.nodeFacts.delete(nodeId);
        this.coreUtilByNode.delete(nodeId);
        const pendingJobs = Array.from(this.jobs.entries()).filter(([, job]) => job.nodeId === nodeId);
        const dropIso = new Date().toISOString();
        const nodeLabel = this.nodes.get(nodeId)?.label ?? nodeId;
        let queueChanged = false;
        let leasesChanged = false;
        for (const qj of this.queueJobs.values()) {
          if (qj.status === "running" && qj.assignedNodeId === nodeId) {
            this.setQueueJob(requeuePreempted(qj, `Worker ${nodeLabel} disconnected`, dropIso));
            queueChanged = true;
          }
        }
        for (const lease of this.gpuLeases.values()) {
          if (lease.nodeId === nodeId && (lease.status === "active" || lease.status === "yielding")) {
            lease.status = "queued";
            lease.startedAt = null;
            lease.waitingReason = `Worker ${nodeLabel} disconnected`;
            if (!this.pinnedLeaseNodes.has(lease.id)) {
              lease.nodeId = "";
              lease.nodeLabel = "";
              lease.gpuName = "";
            }
            leasesChanged = true;
          }
        }
        if (queueChanged || leasesChanged) {
          const { dispatchedJobIds, activatedLeaseIds } = await this.tryDispatchQueue({ persist: false });
          const writes: Promise<unknown>[] = [];
          if (queueChanged || dispatchedJobIds.length > 0) writes.push(this.persistQueue());
          if (leasesChanged || activatedLeaseIds.length > 0) writes.push(this.persistGpuLeases());
          if (writes.length > 0) await Promise.all(writes);
          this.broadcastQueueState();
        }
        for (const [jobId] of pendingJobs) {
          await this.finishJob(jobId, { type: "exit", code: 137, error: "worker disconnected" });
        }
      };
      this.disconnectWorker.set(server, onDrop);
      server.addEventListener("close", onDrop);
      server.addEventListener("error", onDrop);

      return new Response(null, { status: 101, webSocket: client });
    }

    const pairRes = await this.handlePairRoutes(req, url, token);
    if (pairRes) return pairRes;

    const inviteRes = await this.handleInviteRoutes(req, url, token);
    if (inviteRes) return inviteRes;

    const queueRes = await this.handleQueueRoutes(req, url, token);
    if (queueRes) return queueRes;

    // 1a. Live binary telemetry + process-event stream for dashboard clients (0 DO storage writes).
    if (url.pathname === "/ws/dashboard" || url.pathname === "/api/stream") {
      if (!this.isAdminRequest(req, token)) return new Response("Unauthorized", { status: 401 });
      if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("Expected WebSocket", { status: 426 });
      }
      await this.ensureLoaded();
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      server.accept();
      // Prefer zero-copy ArrayBuffer frames when supported (workerd >= 2025 defaults WebSocket binaryType to "blob").
      try {
        (server as unknown as { binaryType?: string }).binaryType = "arraybuffer";
      } catch {}
      this.dashboardSockets.add(server);
      this.hydrateDashboardSocket(server);
      const drop = () => {
        this.dashboardSockets.delete(server);
      };
      server.addEventListener("close", drop);
      server.addEventListener("error", drop);
      return new Response(null, { status: 101, webSocket: client });
    }

    // 1b. Pool lease socket (admin): `place` chooses and takes a place in one synchronous step; a "done" close (1000)
    // or `release` lets it go. A socket that just drops leaves its lease for the runner to resume (`place` with
    // resume: true, or the same job id), kept in storage across a restart; LEASE_ORPHAN_GRACE_MS later it goes.
    if (url.pathname === "/ws/lease") {
      if (!this.isAdminRequest(req, token)) return new Response("Unauthorized", { status: 401 });
      if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("Expected WebSocket", { status: 426 });
      }
      // Restored leases count before the first place after a restart.
      await this.ensureLoaded();
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      server.accept();
      // Prefer zero-copy ArrayBuffer frames when supported (workerd >= 2025 defaults WebSocket binaryType to "blob").
      try {
        (server as unknown as { binaryType?: string }).binaryType = "arraybuffer";
      } catch {}
      let leaseId: string | null = null;
      // Only this socket's own lease: one a runner resumed on a newer socket is that socket's.
      const own = () => (leaseId && this.leases.get(leaseId)?.ws === server ? leaseId : null);
      const release = () => {
        const id = own();
        if (id) this.endLease(id, "exit", 0);
        leaseId = null;
      };
      // Dropped without a "done": the lease waits for its runner to resume it.
      const dropped = () => {
        const id = own();
        const cur = id ? this.leases.get(id) : null;
        if (cur) {
          cur.ws = null;
          cur.orphanSinceMs = Date.now();
        }
        leaseId = null;
      };
      server.addEventListener("message", (ev) => {
        let msg: Record<string, any>;
        try {
          msg = JSON.parse(typeof ev.data === "string" ? ev.data : "");
        } catch {
          return;
        }
        if (msg.type === "ping") {
          server.send(JSON.stringify({ type: "pong" }));
          return;
        }
        if (msg.type === "place") {
          // No await between the check and the take: the Durable Object runs this whole block alone.
          release();
          this.expireOrphanLeases();
          const job = (msg.job || {}) as Partial<Lease>;
          const candidates = (Array.isArray(msg.candidates) ? msg.candidates : []) as Candidate[];
          // The runner of a lease the hub still holds takes it back as it was (same place, same exclusivity): after a
          // restart, a dropped socket, or a socket that has not closed here yet.
          const prior = job.id ? this.leases.get(String(job.id)) : undefined;
          if (prior && (msg.resume === true || !prior.ws)) {
            prior.ws = server;
            prior.orphanSinceMs = null;
            leaseId = prior.lease.id;
            const chosen = candidates.find((c) => c.place === prior.lease.place) ?? { place: prior.lease.place, exclusive: prior.lease.exclusive };
            server.send(JSON.stringify({ type: "placed", lease: prior.lease, chosen, skipped: [], resumed: true, heartbeat: true }));
            if (prior.stopPending) {
              prior.stopPending = false;
              server.send(JSON.stringify({ type: "stop" }));
            }
            return;
          }
          const requiredDigest =
            typeof msg.requiredEnvDigest === "string" && msg.requiredEnvDigest.trim()
              ? msg.requiredEnvDigest.trim()
              : null;
          const requireEnvVerified = msg.requireEnvVerified === true || requiredDigest !== null;
          const envSkipped: Array<{ place: string; reason: string }> = [];
          const eligibleCandidates = requireEnvVerified
            ? candidates.filter((c) => {
                if (!c.place.startsWith("fleet:")) return true;
                const fleetId = c.place.slice(6);
                const liveVerify = this.sockets.has(fleetId) ? (this.envVerify.get(fleetId) ?? null) : null;
                const gate = evaluateEnvGate(liveVerify, requiredDigest);
                if (!gate.ok) {
                  envSkipped.push({ place: c.place, reason: gate.reason ?? "env/verify.ts failed" });
                  return false;
                }
                return true;
              })
            : candidates;
          const { chosen, skipped: leaseSkipped } = choosePlace(
            Array.from(this.leases.values(), (v) => v.lease),
            eligibleCandidates,
          );
          const skipped = [...envSkipped, ...leaseSkipped];
          if (!chosen) {
            server.send(JSON.stringify({ type: "full", skipped }));
            return;
          }
          const startedAtMs = Date.now();
          const lease: Lease = {
            id: String(job.id || `cj-${crypto.randomUUID().slice(0, 8)}`),
            place: chosen.place,
            exclusive: chosen.exclusive,
            ramGb: chosen.ramGb ?? 0,
            cores: chosen.cores ?? job.cores ?? 0,
            need: String(job.need || ""),
            thread: String(job.thread || ""),
            host: String(job.host || ""),
            pid: Number(job.pid || 0),
            cmd: String(job.cmd || "").slice(0, 300),
            startedAt: new Date(startedAtMs).toISOString(),
            ...(job.repo ? { repo: String(job.repo).slice(0, 64) } : {}),
            ...(chosen.why || job.why ? { why: String(chosen.why || job.why).slice(0, 200) } : {}),
            ...(typeof job.predP50Ms === "number" ? { predP50Ms: job.predP50Ms } : {}),
            ...(typeof job.predP90Ms === "number" ? { predP90Ms: job.predP90Ms } : {}),
            ...(typeof job.estCostUsd === "number" ? { estCostUsd: job.estCostUsd } : {}),
            ...(typeof job.estCuPerHour === "number" ? { estCuPerHour: job.estCuPerHour } : {}),
            ...(typeof job.estPlanHPerHour === "number" ? { estPlanHPerHour: job.estPlanHPerHour } : {}),
          };
          const jobNum = this.nextJobNum++;
          leaseId = lease.id;
          this.leases.set(lease.id, { lease, ws: server, jobNum, startedAtMs, orphanSinceMs: null });
          this.persistLease(lease.id);
          const cls = placeClassOf(lease.place);
          const nodeId = cls === "fleet" ? lease.place.slice(6) : cls;
          const nodeLabel = this.nodes.get(nodeId)?.label ?? lease.place;
          const kind: ProcessKind = /gpu|vram|rtx|l4|a100|h100/i.test(lease.need) ? "lease-gpu" : "lease-cpu";
          this.recordProcessEvent({
            nodeId,
            nodeLabel,
            jobNum,
            phase: "start",
            kind,
            tsMs: startedAtMs,
            cores: lease.cores || null,
            repo: cleanRepoName(lease.repo, lease.cmd),
            cmd: lease.cmd || lease.need || "job",
          });
          // heartbeat: this hub answers pings and keeps a dropped lease for its runner (hub.mjs keys off it).
          server.send(JSON.stringify({ type: "placed", lease, chosen, skipped, heartbeat: true }));
          return;
        }
        if (msg.type === "update" && leaseId) {
          const id = own();
          const cur = id ? this.leases.get(id) : null;
          if (cur) {
            if (typeof msg.place === "string" && msg.place) cur.lease.place = msg.place;
            if (typeof msg.detail === "string") cur.lease.detail = msg.detail.slice(0, 200);
            if (typeof msg.why === "string") cur.lease.why = msg.why.slice(0, 200);
            this.persistLease(cur.lease.id);
          }
          server.send(JSON.stringify({ type: "updated" }));
          return;
        }
        if (msg.type === "release") {
          release();
          server.send(JSON.stringify({ type: "released" }));
        }
      });
      server.addEventListener("close", (ev) => ((ev as CloseEvent | undefined)?.code === 1000 ? release() : dropped()));
      server.addEventListener("error", () => dropped());
      return new Response(null, { status: 101, webSocket: client });
    }

    if (req.method === "GET" && url.pathname === "/api/leases") {
      if (!this.isAdminRequest(req, token)) return jsonResponse({ error: "Unauthorized" }, 401);
      await this.ensureLoaded();
      this.expireOrphanLeases();
      return jsonResponse({ leases: Array.from(this.leases.values(), (v) => v.lease) });
    }

    const leaseStop = /^\/api\/leases\/([^/]+)\/stop$/.exec(url.pathname);
    if (req.method === "POST" && leaseStop) {
      if (!this.isAdminRequest(req, token)) return jsonResponse({ error: "Unauthorized" }, 401);
      await this.ensureLoaded();
      const cur = this.leases.get(decodeURIComponent(leaseStop[1]));
      if (!cur) return jsonResponse({ error: "No such lease" }, 404);
      // A lease waiting for its runner gets the stop the moment the runner resumes it.
      if (!cur.ws) {
        cur.stopPending = true;
        return jsonResponse({ ok: true, lease: cur.lease, pending: true });
      }
      try {
        cur.ws.send(JSON.stringify({ type: "stop" }));
      } catch {}
      return jsonResponse({ ok: true, lease: cur.lease });
    }

    // Unified Pool Dashboard summary (in-memory DO state, 0 storage reads once warm).
    if (req.method === "GET" && url.pathname === "/api/pool") {
      if (!this.isAdminRequest(req, token)) return jsonResponse({ error: "Unauthorized" }, 401);
      await this.ensureLoaded();
      await this.enforceHostAccessExpiry(Date.now());
      return jsonResponse({
        ...this.buildSummary(url.origin),
        routing: this.routing,
        guardPolicy: this.guardPolicy,
        guardMetrics: this.guardMetrics,
        queue: this.getQueueSnapshot(),
        gpuLeases: this.getGpuLeasesSnapshot(),
      });
    }

    // the owner's routing priority (admin only): GET reads it, PUT replaces it, saves once and tells every open dashboard.
    if (url.pathname === "/api/routing") {
      if (!this.isAdminRequest(req, token)) return jsonResponse({ error: "Unauthorized" }, 401);
      await this.ensureLoaded();
      if (req.method === "GET") return jsonResponse(this.routing);
      if (req.method !== "PUT") return jsonResponse({ error: "Use GET or PUT" }, 405);
      let body: unknown;
      try {
        body = await req.json();
      } catch {
        return jsonResponse({ error: "Send a JSON object" }, 400);
      }
      const r = normalizeRoutingPolicy(body);
      if ("error" in r) return jsonResponse({ error: r.error }, 400);
      this.routing = r.policy;
      await this.state.storage.put("routing:policy", this.routing);
      const msg = JSON.stringify({ type: "routing", routing: this.routing });
      for (const ws of this.dashboardSockets) {
        try {
          ws.send(msg);
        } catch {
          this.dashboardSockets.delete(ws);
        }
      }
      return jsonResponse(this.routing);
    }

    // Hand-dialed host guard & spillover policy (admin only): persisted once on PUT and broadcast to every dashboard + daemon socket.
    if (url.pathname === "/api/guard-policy") {
      if (!this.isAdminRequest(req, token)) return jsonResponse({ error: "Unauthorized" }, 401);
      await this.ensureLoaded();
      if (req.method === "GET") return jsonResponse(this.guardPolicy);
      if (req.method !== "PUT") return jsonResponse({ error: "Use GET or PUT" }, 405);
      let body: unknown;
      try {
        body = await req.json();
      } catch {
        return jsonResponse({ error: "Send a JSON object" }, 400);
      }
      const r = normalizeGuardPolicy(body, undefined, this.machineRoles());
      if ("error" in r) return jsonResponse({ error: r.error }, 400);
      this.guardPolicy = r.policy;
      await this.state.storage.put("guard:policy", this.guardPolicy);
      const msg = JSON.stringify({ type: "guard-policy", guardPolicy: this.guardPolicy });
      for (const ws of this.dashboardSockets) {
        try {
          ws.send(msg);
        } catch {
          this.dashboardSockets.delete(ws);
        }
      }
      return jsonResponse(this.guardPolicy);
    }

    // Live guard & spillover measurements (in-memory only, 0 DO storage writes).
    if (url.pathname === "/api/guard-metrics") {
      if (!this.isAdminRequest(req, token)) return jsonResponse({ error: "Unauthorized" }, 401);
      await this.ensureLoaded();
      if (req.method === "GET") return jsonResponse(this.guardMetrics ?? null);
      if (req.method !== "POST") return jsonResponse({ error: "Use GET or POST" }, 405);
      let body: unknown;
      try {
        body = await req.json();
      } catch {
        return jsonResponse({ error: "Send a JSON object" }, 400);
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return jsonResponse({ error: "Send a JSON object" }, 400);
      }
      const incoming = body as GuardMetricsSnapshot;
      const mergedLoads = { ...(this.guardMetrics?.hostLoads ?? {}), ...(incoming.hostLoads ?? {}) };
      this.guardMetrics = {
        ...incoming,
        hostLoads: mergedLoads,
        calibration: incoming.calibration !== undefined ? incoming.calibration : (this.guardMetrics?.calibration ?? null),
        updatedAt: incoming.updatedAt || new Date().toISOString(),
      };
      const msg = JSON.stringify({ type: "guard-metrics", guardMetrics: this.guardMetrics });
      for (const ws of this.dashboardSockets) {
        try {
          ws.send(msg);
        } catch {
          this.dashboardSockets.delete(ws);
        }
      }
      return jsonResponse({ ok: true, updatedAt: this.guardMetrics.updatedAt });
    }

    if (url.pathname === "/api/catalog" || url.pathname.startsWith("/api/catalog/")) {
      if (!this.isAdminRequest(req, token)) return jsonResponse({ error: "Unauthorized" }, 401);
      await this.ensureLoaded();
      return this.handleCatalog(req, url.pathname);
    }

    // 30-day trends & top-command timing summaries (in-memory DO state, 0 storage reads once warm).
    if (req.method === "GET" && url.pathname === "/api/pool/trends") {
      if (!this.isAdminRequest(req, token)) return jsonResponse({ error: "Unauthorized" }, 401);
      await this.ensureLoaded();
      const { trends } = buildTrends(this.history);
      return jsonResponse(trends);
    }

    // Push live pool snapshot (expiring balances, cloud/PC telemetry, node capabilities, finished jobs batch).
    if (req.method === "POST" && url.pathname === "/api/pool/snapshot") {
      if (!this.isAdminRequest(req, token)) return jsonResponse({ error: "Unauthorized" }, 401);
      await this.ensureLoaded();
      const body = (await req.json()) as PoolSnapshotInput;
      const nowIso = body.updatedAt && !Number.isNaN(Date.parse(body.updatedAt)) ? new Date(body.updatedAt).toISOString() : new Date().toISOString();
      const next: StoredPoolSnapshot = {
        updatedAt: nowIso,
        places: { ...(this.snapshot?.places ?? {}) },
        expiring: { ...(this.snapshot?.expiring ?? {}) },
        capabilities: { ...(this.snapshot?.capabilities ?? {}) },
      };
      if (Array.isArray(body.places)) {
        for (const p of body.places) {
          if (p && typeof p.id === "string" && p.id.trim()) {
            next.places[p.id] = { ...(next.places[p.id] ?? {}), ...p, updatedAt: p.updatedAt ?? nowIso };
          }
        }
      }
      if (Array.isArray(body.expiring)) {
        for (const e of body.expiring) {
          if (e && typeof e.id === "string" && e.id.trim()) {
            next.expiring[e.id] = { ...(next.expiring[e.id] ?? {}), ...e, updatedAt: e.updatedAt ?? nowIso };
          }
        }
      }
      if (body.capabilities && typeof body.capabilities === "object") {
        for (const [k, v] of Object.entries(body.capabilities)) {
          if (v && typeof v === "object") {
            next.capabilities[k] = v;
          }
        }
      }
      this.snapshot = next;
      const writes: Promise<void>[] = [this.state.storage.put("pool:snapshot", this.snapshot)];
      if (Array.isArray(body.jobs) && body.jobs.length > 0) {
        this.history = mergeJobHistory(this.history, body.jobs);
        writes.push(this.state.storage.put("pool:history", this.history));
      }
      await Promise.all(writes);
      if (this.dashboardSockets.size > 0) {
        const snapMsg = JSON.stringify({ type: "snapshot", updatedAt: this.snapshot.updatedAt });
        for (const ws of this.dashboardSockets) {
          try {
            ws.send(snapMsg);
          } catch {
            this.dashboardSockets.delete(ws);
          }
        }
      }
      return jsonResponse({
        ok: true,
        updatedAt: this.snapshot.updatedAt,
        places: Object.keys(this.snapshot.places).length,
        expiring: Object.keys(this.snapshot.expiring).length,
        storedJobs: this.history.jobs.length,
      });
    }

    // Record finished job(s) into bounded in-memory ring buffer + single compact DO key.
    if (req.method === "POST" && url.pathname === "/api/pool/jobs") {
      if (!this.isAdminRequest(req, token)) return jsonResponse({ error: "Unauthorized" }, 401);
      await this.ensureLoaded();
      const body = (await req.json()) as
        | { jobs?: Array<Partial<FinishedJobRecord> & { ts: string; cmd: string; place: string; wallMs: number }> }
        | (Partial<FinishedJobRecord> & { ts: string; cmd: string; place: string; wallMs: number });
      const items = Array.isArray((body as { jobs?: unknown }).jobs)
        ? (body as { jobs: Array<Partial<FinishedJobRecord> & { ts: string; cmd: string; place: string; wallMs: number }> }).jobs
        : [body as Partial<FinishedJobRecord> & { ts: string; cmd: string; place: string; wallMs: number }];
      this.history = mergeJobHistory(this.history, items);
      await this.state.storage.put("pool:history", this.history);
      return jsonResponse({ ok: true, storedJobs: this.history.jobs.length });
    }

    // Liveness for deploy checks: reads once on cold start so a lost namespace shows, then stays in memory.
    if (req.method === "GET" && url.pathname === "/api/health") {
      return jsonResponse({ ok: true, storedNodes: (await this.getAllStored()).length });
    }

    // 2. List entire fleet (admin only)
    if (req.method === "GET" && url.pathname === "/api/fleet") {
      if (!this.isAdminRequest(req, token)) return jsonResponse({ error: "Unauthorized" }, 401);
      await this.ensureLoaded();
      await this.enforceHostAccessExpiry(Date.now());
      const stored = await this.getAllStored();
      return jsonResponse({
        hubUrl: url.origin,
        joinToken: this.env.JOIN_TOKEN,
        nodes: stored.map((n) => this.toPublicNode(n, true, url.origin)),
        queue: this.getQueueSnapshot(),
        gpuLeases: this.getGpuLeasesSnapshot(),
      } satisfies FleetSnapshot);
    }

    // 3. Single node view (admin OR scoped ownerToken)
    const nodeMatch = /^\/api\/nodes\/([^/]+)$/.exec(url.pathname);
    if (req.method === "GET" && nodeMatch) {
      const id = decodeURIComponent(nodeMatch[1]);
      const stored = await this.getStored(id);
      if (!stored) return jsonResponse({ error: "Node not found" }, 404);
      const isAdmin = this.isAdminRequest(req, token);
      const isOwner = token && token === stored.ownerToken;
      if (!isAdmin && !isOwner) return jsonResponse({ error: "Unauthorized" }, 401);
      return jsonResponse({
        role: isAdmin ? "admin" : "owner",
        node: this.toPublicNode(stored, isAdmin, url.origin),
      });
    }

    // 4. Delete a node (admin, or the machine's own owner token: uninstall and one-session exit forget themselves)
    if (req.method === "DELETE" && nodeMatch) {
      const id = decodeURIComponent(nodeMatch[1]);
      const target = await this.getStored(id);
      const isAdmin = this.isAdminRequest(req, token);
      const isOwner = Boolean(token && target && token === target.ownerToken);
      if (!isAdmin && !isOwner) return jsonResponse({ error: "Unauthorized" }, 401);
      const sock = this.sockets.get(id);
      if (sock) {
        try {
          sock.close(4001, "removed by admin");
        } catch {}
        this.sockets.delete(id);
      }
      this.forgetNodeMemory(id);
      const writes: Promise<unknown>[] = [this.state.storage.delete(`node:${id}`)];
      // A paired friend PC goes completely in one click: its device token stops working and its card never comes back.
      if (this.pair.devices.delete(id)) writes.push(this.state.storage.delete(`paired:${id}`));
      await Promise.all(writes);
      return jsonResponse({ ok: true });
    }

    // 5. Update sliders/limits (admin OR scoped ownerToken) — pushes live over WebSocket immediately!
    const limMatch = /^\/api\/nodes\/([^/]+)\/limits$/.exec(url.pathname);
    if (req.method === "PATCH" && limMatch) {
      const id = decodeURIComponent(limMatch[1]);
      const stored = await this.getStored(id);
      if (!stored) return jsonResponse({ error: "Node not found" }, 404);
      const isAdmin = this.isAdminRequest(req, token);
      const isOwner = token && token === stored.ownerToken;
      if (!isAdmin && !isOwner) return jsonResponse({ error: "Unauthorized" }, 401);

      // { dedicated: true } (admin only): the whole machine (shared/types.ts dedicatedLimits); sliders sent beside it win.
      const { dedicated, ...patch } = (await req.json()) as Partial<NodeLimits> & { dedicated?: boolean };
      const base = dedicated === true && isAdmin ? dedicatedLimits(stored.hardware) : stored.limits;
      stored.limits = clampLimits(patch, stored.hardware, base);
      this.nodes.set(id, stored);
      await this.persistNode(stored);

      const sock = this.sockets.get(id);
      if (sock) {
        sock.send(JSON.stringify({ type: "limits", limits: stored.limits }));
      }
      await this.tryDispatchQueue();
      return jsonResponse({ ok: true, node: this.toPublicNode(stored, isAdmin, url.origin) });
    }

    // 6a. End timed host access early on a paired PC (admin OR owner — can only disable, never grant/extend).
    const endHostMatch = /^\/api\/nodes\/([^/]+)\/host-access\/end$/.exec(url.pathname);
    if (req.method === "POST" && endHostMatch) {
      const id = decodeURIComponent(endHostMatch[1]);
      const stored = await this.getStored(id);
      if (!stored) return jsonResponse({ error: "Node not found" }, 404);
      const isAdmin = this.isAdminRequest(req, token);
      const isOwner = Boolean(token && token === stored.ownerToken);
      if (!isAdmin && !isOwner) return jsonResponse({ error: "Unauthorized" }, 401);
      const device = this.pair.devices.get(id);
      if (!device) return jsonResponse({ error: "Not a paired device" }, 404);
      device.hostAccessExpiresAt = null;
      device.hostAccessAutoRevoke = false;
      stored.caps = (stored.caps ?? []).filter((c) => c !== "host-access");
      await this.cancelUnsandboxedJobs(id, "host access ended");
      try { this.sockets.get(id)?.send(JSON.stringify({ type: "host_access_expired", reason: "host access ended" })); } catch {}
      await Promise.all([this.state.storage.put(`paired:${id}`, device), this.persistNode(stored)]);
      await this.scheduleHostAccessAlarm();
      return jsonResponse({ ok: true, node: this.toPublicNode(stored, isAdmin, url.origin) });
    }

    // 6. Cancel running job on a node (admin OR scoped ownerToken)
    const cancelMatch = /^\/api\/nodes\/([^/]+)\/cancel$/.exec(url.pathname);
    if (req.method === "POST" && cancelMatch) {
      const id = decodeURIComponent(cancelMatch[1]);
      const stored = await this.getStored(id);
      if (!stored) return jsonResponse({ error: "Node not found" }, 404);
      const isAdmin = this.isAdminRequest(req, token);
      const isOwner = token && token === stored.ownerToken;
      if (!isAdmin && !isOwner) return jsonResponse({ error: "Unauthorized" }, 401);
      const body = (await req.json()) as { jobId?: string };
      const sock = this.sockets.get(id);
      if (sock && body.jobId) {
        sock.send(JSON.stringify({ type: "cancel_job", jobId: body.jobId }));
      }
      return jsonResponse({ ok: true });
    }

    // 6b. Stop every running job on a node in one click (admin only). On pc-sandbox the T3 server process itself is
    // spared unless { includeServers: true }: killing it would drop every sandboxed thread at once.
    const stopAllMatch = /^\/api\/nodes\/([^/]+)\/stop-all$/.exec(url.pathname);
    if (req.method === "POST" && stopAllMatch) {
      if (!this.isAdminRequest(req, token)) return jsonResponse({ error: "Unauthorized" }, 401);
      const id = decodeURIComponent(stopAllMatch[1]);
      const stored = await this.getStored(id);
      if (!stored) return jsonResponse({ error: "Node not found" }, 404);
      let body: { includeServers?: boolean } = {};
      try {
        body = ((await req.json()) as { includeServers?: boolean }) ?? {};
      } catch {}
      const sandbox = isPcSandboxNode(stored);
      const targets = new Set<string>();
      let spared = 0;
      for (const j of stored.telemetry?.activeJobs ?? []) {
        const name = parseSandboxProcess(j.cmd)?.name ?? j.cmd;
        if (sandbox && !body.includeServers && classifyProcess(name) === "server") {
          spared++;
          continue;
        }
        targets.add(j.jobId);
      }
      const pendingHere = Array.from(this.jobs.entries()).filter(([, p]) => p.nodeId === id);
      for (const [jobId] of pendingHere) targets.add(jobId);
      const sock = this.sockets.get(id);
      if (sock) {
        for (const jobId of targets) {
          try { sock.send(JSON.stringify({ type: "cancel_job", jobId })); } catch {}
        }
        if ((stored.caps ?? []).includes("cancel-all")) {
          try { sock.send(JSON.stringify({ type: "cancel_all" })); } catch {}
        }
      }
      const nowMs = Date.now();
      for (const [jobId, pending] of pendingHere) {
        if (!pending.binaryWorker) {
          this.recordProcessEvent({
            nodeId: id,
            nodeLabel: stored.label,
            jobNum: pending.jobNum,
            phase: "stop",
            kind: pending.kind,
            tsMs: nowMs,
            exitCode: 130,
            durationMs: Math.max(0, nowMs - pending.startedAtMs),
            repo: pending.repo,
            cmd: pending.cmd,
          });
        }
        // Not awaited: a runner that is not reading its stream must never hold up the stop.
        void this.finishJob(jobId, { type: "exit", code: 130, error: "stopped from dashboard" });
      }
      return jsonResponse({ ok: true, stopped: targets.size, ...(spared ? { spared } : {}) });
    }

    // 7. Run a command on a specific node (admin only) — streams NDJSON live!
    const runMatch = /^\/api\/nodes\/([^/]+)\/run$/.exec(url.pathname);
    if (req.method === "POST" && runMatch) {
      if (!this.isAdminRequest(req, token)) return jsonResponse({ error: "Unauthorized" }, 401);
      const id = decodeURIComponent(runMatch[1]);
      const stored = await this.getStored(id);
      if (!stored) return jsonResponse({ error: "Node not found" }, 404);
      const sock = this.sockets.get(id);
      const body = (await req.json()) as {
        cmd?: string;
        name?: string;
        kind?: "cpu" | "gpu";
        tgz?: string;
        rel?: string;
        outs?: string[];
        hostAccess?: boolean;
        requireEnvVerified?: boolean;
        requiredEnvDigest?: string | null;
      };
      const cmd = (body.cmd || "").trim();
      const kind = body.kind === "gpu" ? "gpu" : "cpu";
      const wantHostAccess = body.hostAccess === true;
      if (!cmd) return jsonResponse({ error: "Missing cmd" }, 400);

      await this.enforceHostAccessExpiry(Date.now());
      if (!this.nodes.has(id)) {
        return jsonResponse({ error: `Node "${stored.label}" was revoked when its host access timer expired` }, 403);
      }
      const pub = this.toPublicNode(stored, false, url.origin);
      const allowance = checkNodeAllowance(pub, { kind });
      if (!allowance.allowed || !sock) {
        return jsonResponse({ error: `Node "${stored.label}" cannot run ${kind} job: ${allowance.reason}` }, 409);
      }

      const tgz = typeof body.tgz === "string" ? body.tgz : "";
      const wantsOuts = Array.isArray(body.outs) && body.outs.length > 0;
      const caps = pub.caps ?? [];
      if ((tgz && !caps.includes("workspace")) || (wantsOuts && !caps.includes("outs"))) {
        return jsonResponse({ error: `Node "${stored.label}" runs a worker without workspace sync; rerun its join command to update it` }, 409);
      }
      // A friend's PC runs jobs inside the AppContainer wall by default; unsandboxed host access is ONLY allowed
      // while the owner's explicit time-boxed grant is active on BOTH the hub and the worker.
      let runUnsandboxed = false;
      if (stored.pairedFriend) {
        if (wantHostAccess) {
          const device = this.pair.devices.get(id);
          if (!device || !isHostAccessActive(device.hostAccessExpiresAt) || !caps.includes("host-access")) {
            return jsonResponse({ error: `Full PC host access is not active (or timer expired) on "${stored.label}"` }, 403);
          }
          runUnsandboxed = true;
        } else if (!caps.includes("wall")) {
          return jsonResponse({ error: `Node "${stored.label}" is a friend's PC without the sandbox wall; nothing runs there until it has one` }, 409);
        }
      }
      const requiredDigest = typeof body.requiredEnvDigest === "string" && body.requiredEnvDigest.trim() ? body.requiredEnvDigest.trim() : null;
      if (body.requireEnvVerified === true || requiredDigest !== null) {
        const gate = evaluateEnvGate(pub.envVerify ?? null, requiredDigest);
        if (!gate.ok) {
          return jsonResponse({ error: `Node "${stored.label}" failed env verification gate: ${gate.reason}` }, 409);
        }
      }

      const jobId = `job-${crypto.randomUUID().slice(0, 8)}`;
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
      const writer = writable.getWriter();
      const encoder = new TextEncoder();
      const jobNum = this.nextJobNum++;
      const repo = cleanRepoName(body.name, cmd);
      const startedAtMs = Date.now();
      const binaryWorker = caps.includes("binary-telemetry");

      this.jobs.set(jobId, { nodeId: id, jobNum, kind, repo, cmd, startedAtMs, binaryWorker, ...(runUnsandboxed ? { hostAccess: true } : {}), writer, encoder, done: false });
      this.emit(jobId, { type: "started", jobId });
      if (!binaryWorker) {
        this.recordProcessEvent({
          nodeId: id,
          nodeLabel: stored.label,
          jobNum,
          phase: "start",
          kind,
          tsMs: startedAtMs,
          cores: Math.min(stored.limits.maxCores, 4),
          repo,
          cmd,
        });
      }
      const chunks = Math.ceil(tgz.length / RELAY_CHUNK);
      const outs = wantsOuts ? (body.outs as unknown[]).filter((o): o is string => typeof o === "string").slice(0, 64) : [];
      sock.send(
        JSON.stringify({
          type: "run_job",
          jobId,
          name: body.name || jobId,
          kind,
          cmd,
          rel: String(body.rel || ""),
          outs,
          wsChunks: chunks,
          ...(stored.pairedFriend ? (runUnsandboxed ? { wall: false, hostAccess: true } : { wall: true }) : {}),
        }),
      );
      for (let i = 0; i < chunks; i++) {
        sock.send(JSON.stringify({ type: "job_input", jobId, seq: i, data: tgz.slice(i * RELAY_CHUNK, (i + 1) * RELAY_CHUNK) }));
      }

      return new Response(readable, {
        status: 200,
        headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" },
      });
    }

    return jsonResponse({ error: "Not found" }, 404);
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);

    // Portable installer & worker endpoints (publicly fetchable; worker still requires JOIN_TOKEN to connect!)
    if (url.pathname === "/install.ps1") {
      return new Response(renderInstallPs1(url.origin), {
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    if (url.pathname === "/install.sh") {
      return new Response(renderInstallSh(url.origin), {
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    if (url.pathname === "/uninstall.ps1") {
      return new Response(renderUninstallPs1(url.origin), {
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    if (url.pathname === "/uninstall.sh") {
      return new Response(renderUninstallSh(url.origin), {
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    if (url.pathname === "/worker.mjs") {
      return new Response(WORKER_MJS, {
        headers: { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    if (url.pathname === "/worker-exec.cs") {
      return new Response(WORKER_EXEC_CS, {
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
      });
    }

    // Zero-build single-file HTML fleet view (public shell with zero secrets; data comes from /api/fleet with admin auth).
    if (url.pathname === "/basic" || url.pathname === "/basic/") {
      return basicPageResponse(req.method);
    }

    // Owner sign-in door: Cloudflare Access guards /admin and sets CF_Authorization; redirect back to the dashboard.
    if (url.pathname === "/admin" || url.pathname === "/admin/") {
      if (env.CF_ACCESS_DISABLE !== "1") {
        const jwt = accessJwtOf(req);
        if (!jwt) return jsonResponse({ error: "Sign in required" }, env.CF_ACCESS_AUD ? 401 : 503);
        const cfAuth = loadCfAuth(env);
        const verified = await verifyAccessJwt(jwt, {
          aud: env.CF_ACCESS_AUD,
          teamDomain: cfAuth.teamDomain,
          allowedEmails: cfAuth.allowedEmails,
          allowedServiceTokens: cfAuth.automationClientId ? [cfAuth.automationClientId] : [],
        });
        if (!verified.ok) return jsonResponse({ error: verified.error }, verified.status);
      }
      return new Response(null, { status: 302, headers: { Location: "/", "Cache-Control": "no-store" } });
    }

    // The Give app, when published to public/downloads/; a missing file falls through to the SPA's HTML, which is not an exe.
    if (url.pathname === "/download/compute-give.exe") {
      const head = req.method === "HEAD";
      const asset = await env.ASSETS.fetch(new Request(new URL("/downloads/compute-give.exe", url.origin), { method: head ? "HEAD" : "GET" }));
      const type = asset.headers.get("Content-Type") || "";
      if (!asset.ok || type.includes("text/html")) {
        return new Response("The Give app is not published yet.", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
      }
      return new Response(head ? null : asset.body, {
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Disposition": 'attachment; filename="compute-give.exe"',
          "Cache-Control": "no-store",
        },
      });
    }

    if (url.pathname === "/health") url.pathname = "/api/health";
    if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/ws/") || url.pathname === "/download/give") {
      // Always strip any caller-supplied verified-user header; only a JWT this Worker checked sets it.
      const headers = new Headers(req.headers);
      headers.delete(VERIFIED_USER_HEADER);

      // Static Assets Workers get no `ctx.access`, so the Worker checks the Access JWT itself (header from the edge,
      // or the CF_Authorization cookie /admin set). Guest paths and a worker's own owner routes take no JWT and check
      // their code, cookie or token inside FleetHub; `/ws/worker` checks the join or invite token there too.
      const guestPath =
        GUEST_API_PATHS.has(url.pathname) ||
        url.pathname.startsWith(OWNER_API_PREFIX) ||
        // A job's place has no Access login: its per-job token (or the admin token) is checked in FleetHub (runs.ts).
        url.pathname.startsWith(RUN_UPLOAD_PREFIX) ||
        url.pathname === "/ws/worker" ||
        url.pathname === "/download/give";
      if (env.CF_ACCESS_DISABLE !== "1") {
        const jwt = accessJwtOf(req);
        const cfAuth = loadCfAuth(env);
        const opts = {
          aud: env.CF_ACCESS_AUD,
          teamDomain: cfAuth.teamDomain,
          allowedEmails: cfAuth.allowedEmails,
          allowedServiceTokens: cfAuth.automationClientId ? [cfAuth.automationClientId] : [],
        };
        if (guestPath) {
          // Optional: tells /api/me that the owner is signed in. A bad or missing JWT just means "guest".
          if (jwt && (url.pathname === "/api/me" || url.pathname === "/api/pair/revoke")) {
            const verified = await verifyAccessJwt(jwt, opts);
            if (verified.ok && verified.kind === "user" && verified.email) headers.set(VERIFIED_USER_HEADER, verified.email);
          }
        } else {
          if (!env.CF_ACCESS_AUD) return jsonResponse({ error: "Access AUD is not configured (fail closed)" }, 503);
          if (!jwt) return jsonResponse({ error: "Sign in required" }, 401);
          const verified = await verifyAccessJwt(jwt, opts);
          if (!verified.ok) return jsonResponse({ error: verified.error }, verified.status);
          if (verified.kind === "user" && verified.email) headers.set(VERIFIED_USER_HEADER, verified.email);
        }
      }
      const id = env.FLEET_HUB.idFromName("global");
      const stub = env.FLEET_HUB.get(id);
      // The body is read here, not streamed: FleetHub answers 401/429 without reading it, and a half-read stream across
      // the stub crashed workerd ("Can't read from request stream after response has been sent"). /health is a GET renamed.
      let body: ArrayBuffer | undefined;
      if (req.method !== "GET" && req.method !== "HEAD") {
        if (url.pathname.startsWith("/api/pair/")) {
          // Public pairing routes never buffer more than 8 KB of a stranger's body.
          const capped = await readBodyCapped(req, PAIR_MAX_BODY_BYTES);
          if (!capped) return jsonResponse({ error: "Request too large" }, 413);
          body = capped.buffer;
        } else if (url.pathname.startsWith(RUN_UPLOAD_PREFIX)) {
          const capped = await readBodyCapped(req, RUN_MAX_BYTES);
          if (!capped) return jsonResponse({ error: `Bundle over ${RUN_MAX_BYTES} bytes` }, 413);
          body = capped.buffer;
        } else body = await req.arrayBuffer();
      }
      const forwarded = new Request(url.toString(), { method: req.method, headers, body });
      return stub.fetch(forwarded);
    }

    return env.ASSETS.fetch(req);
  },
};
