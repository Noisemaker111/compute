// Guest Give/View codes: 6-digit code generation, constant-time matching, the per-IP redeem limiter and the View scope filter (pure, so the hub and its tests share them).
import type {
  PoolPlaceSummary,
  PoolSummaryResponse,
  ViewMachine,
  ViewScope,
  ViewStateResponse,
} from "../shared/types";

/** A code is good for this long after the owner makes it. */
export const CODE_TTL_MS = 10 * 60 * 1000;
/** A Give download ticket is good for this long, once. */
export const TICKET_TTL_MS = 5 * 60 * 1000;
export const VIEW_COOKIE = "cf_view_session";

export const RATE_LIMIT = {
  windowMs: 15 * 60 * 1000,
  /** Wrong codes one IP may send per window before every try from it gets 429. */
  perIp: 5,
  /** Wrong codes from every IP together per window: caps a spread-out guessing run at 100 of 1,000,000. */
  global: 100,
} as const;

/** A uniform 000000–999999 code from crypto.getRandomValues (rejection sampling, so no digit is favoured). */
export function generateCode(taken: ReadonlySet<string> = new Set()): string {
  const buf = new Uint32Array(1);
  // 4_294_000_000 is the largest multiple of 1e6 under 2^32.
  for (;;) {
    crypto.getRandomValues(buf);
    if (buf[0] >= 4_294_000_000) continue;
    const code = String(buf[0] % 1_000_000).padStart(6, "0");
    if (!taken.has(code)) return code;
  }
}

export function randomHex(bytes: number): string {
  const b = new Uint8Array(bytes);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

/** Compares two strings in time that depends only on their lengths. */
export function constantTimeEqual(a: string, b: string): boolean {
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

/** Finds the entry whose code matches, comparing against every entry so timing never says how many codes exist or which one was close. */
export function matchCode<T extends { code: string }>(entries: readonly T[], input: string): T | null {
  let found: T | null = null;
  for (const e of entries) {
    if (constantTimeEqual(e.code, input) && !found) found = e;
  }
  return found;
}

/** Strips spaces and dashes a person types ("123 456"); anything else that is not 6 digits never matches. */
export function cleanCodeInput(raw: unknown): string | null {
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const s = String(raw).replace(/[\s-]/g, "");
  return /^\d{6}$/.test(s) ? s : null;
}

/** Per-IP and global wrong-code counter. Lives in Durable Object memory, so a cold start forgets it (codes expire in 10 minutes anyway). */
export class RedeemLimiter {
  private fails = new Map<string, number[]>();
  private globalFails: number[] = [];

  constructor(private readonly limits: { windowMs: number; perIp: number; global: number } = RATE_LIMIT) {}

  private prune(list: number[], now: number): number[] {
    const cutoff = now - this.limits.windowMs;
    let i = 0;
    while (i < list.length && list[i] <= cutoff) i++;
    return i ? list.slice(i) : list;
  }

  /** null when this IP may try a code; otherwise the seconds to wait. */
  blockedFor(ip: string, now = Date.now()): number | null {
    const mine = this.prune(this.fails.get(ip) ?? [], now);
    if (mine.length) this.fails.set(ip, mine);
    else this.fails.delete(ip);
    this.globalFails = this.prune(this.globalFails, now);
    const waits: number[] = [];
    if (mine.length >= this.limits.perIp) waits.push(mine[mine.length - this.limits.perIp] + this.limits.windowMs - now);
    if (this.globalFails.length >= this.limits.global) waits.push(this.globalFails[this.globalFails.length - this.limits.global] + this.limits.windowMs - now);
    return waits.length ? Math.max(1, Math.ceil(Math.max(...waits) / 1000)) : null;
  }

  fail(ip: string, now = Date.now()): void {
    const mine = this.fails.get(ip) ?? [];
    mine.push(now);
    this.fails.set(ip, mine);
    this.globalFails.push(now);
    // Bound memory under a flood of distinct IPs.
    if (this.fails.size > 10_000) {
      const oldest = this.fails.keys().next().value;
      if (oldest !== undefined) this.fails.delete(oldest);
    }
  }
}

export function readCookie(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

/** A Give label is shown on the owner's dashboard and baked into a script: letters, digits, space, dot, dash, underscore; 40 chars. */
export function cleanLabel(raw: unknown, fallback: string): string {
  const s = typeof raw === "string" ? raw.replace(/[^A-Za-z0-9 ._-]/g, "").replace(/\s+/g, " ").trim().slice(0, 40) : "";
  return s || fallback;
}

export type GiveOs = "win" | "linux" | "mac";
export function cleanOs(raw: unknown): GiveOs {
  return raw === "linux" || raw === "mac" ? raw : "win";
}

function placeAllowed(scope: ViewScope, place: PoolPlaceSummary): boolean {
  if (scope.machines === "all") return true;
  return scope.machines.includes(place.id) || (place.fleetNodeId != null && scope.machines.includes(`fleet:${place.fleetNodeId}`));
}

function belongsTo(place: PoolPlaceSummary, nodeIdOrPlace: string | null | undefined): boolean {
  if (!nodeIdOrPlace) return false;
  if (nodeIdOrPlace === place.id) return true;
  if (place.fleetNodeId && (nodeIdOrPlace === place.fleetNodeId || nodeIdOrPlace === `fleet:${place.fleetNodeId}`)) return true;
  // Leases name a place like "boat:3" or "gcp:vm-name".
  return !place.fleetNodeId && nodeIdOrPlace.split(":")[0] === place.id;
}

/**
 * What a View session may see: built field by field from the full pool summary, never by copying objects,
 * so a field added to the pool later stays private until someone adds it here on purpose.
 */
export function buildViewState(pool: PoolSummaryResponse, scope: ViewScope, expiresAt: string, nowIso = new Date().toISOString()): ViewStateResponse {
  const machines: ViewMachine[] = [];
  for (const p of pool.places) {
    if (!placeAllowed(scope, p)) continue;
    const m: ViewMachine = { id: p.id, label: p.label, kind: p.kind, online: p.online };
    if (scope.showHardware) {
      m.hardware = {
        platform: p.platform,
        cores: p.cpuCoresTotal,
        ramTotalGb: p.ramTotalGb,
        gpuName: p.gpuName,
        vramTotalGb: p.vramTotalGb,
        diskTotalGb: p.diskTotalGb,
      };
    }
    if (scope.showLiveUsage) {
      m.live = {
        status: p.status,
        statusDetail: p.statusDetail,
        cpuPct: p.cpuPct,
        cpuTempC: p.cpuTempC ?? null,
        gpuUtilPct: p.gpuUtilPct ?? null,
        gpuTempC: p.gpuTempC ?? null,
        ramFreeGb: p.ramFreeGb,
        diskFreeGb: p.diskFreeGb,
        loadHistory: [...p.loadHistory],
        updatedAt: p.updatedAt,
      };
    }
    if (scope.showCosts) m.cost = p.billingSummary;
    if (scope.showActivity) {
      m.activity = (pool.recentEvents ?? [])
        .filter((ev) => belongsTo(p, ev.nodeId))
        .slice(-20)
        .map((ev) => ({
          ts: ev.ts,
          phase: ev.phase,
          kind: ev.kind,
          durationMs: ev.durationMs,
          exitCode: ev.exitCode,
          ...(scope.showCommands ? { repo: ev.repo, cmd: ev.cmd } : {}),
        }));
      m.running = pool.runningJobs
        .filter((j) => belongsTo(p, j.nodeId) || belongsTo(p, j.place))
        .map((j) => ({
          name: scope.showCommands ? j.repo : "job",
          kind: j.source === "lease" ? "lease" : "worker",
          startedAt: j.startedAt,
          ...(scope.showCommands ? { cmd: j.cmd } : {}),
        }));
    }
    machines.push(m);
  }
  const state: ViewStateResponse = { generatedAt: nowIso, expiresAt, scope, machines };
  if (scope.showPaidBalances) {
    state.balances = pool.expiring.map((e) => ({
      label: e.label,
      unit: e.unit,
      remaining: e.remaining,
      deadlineIso: e.deadlineIso,
      daysLeft: e.daysLeft,
    }));
  }
  return state;
}
