// "Allow resource usage" pairing: 2-minute single-use 6-digit codes with a 3-strike burn, per-device scoped tokens (only their SHA-256 is stored) and the redeem input rules. Pure, so FleetHub and its tests share it.
import { HOST_ACCESS_MAX_SEC, HOST_ACCESS_MIN_SEC, type PairHardware } from "../shared/types";
import { cleanLabel, constantTimeEqual, generateCode, randomHex } from "./invites";

/** A pairing code lives this long after the owner mints it. */
export const PAIR_CODE_TTL_MS = 120_000;
/** Wrong guesses (from anyone, while the code is live) before the code is burned for good. */
export const PAIR_MAX_ATTEMPTS = 3;
/** Live codes at once: every live code is a target, so fewer live codes means fewer winning guesses. */
export const PAIR_MAX_ACTIVE = 3;
/** Largest redeem body the hub reads. */
export const PAIR_MAX_BODY_BYTES = 8 * 1024;
/** How long a used, burned or expired code still answers 410 (so the Give app can say "ask the pool owner for a new one"). */
export const PAIR_TOMBSTONE_MS = 10 * 60_000;
export const PAIR_RATE = { windowMs: 10 * 60_000, perIp: 5, global: 100 } as const;
export const DEVICE_TOKEN_PREFIX = "cg_";
/** WebSocket close code a revoked device gets; the worker kills its jobs and stops reconnecting on it. */
export const CLOSE_REVOKED = 4003;

export interface StoredPairCode {
  id: string;
  code: string;
  createdAt: string;
  expiresAt: string;
  wrongAttempts: number;
}

/** A friend's PC. Holds the SHA-256 of its device token, never the token. */
export interface PairedDevice {
  deviceId: string;
  tokenHash: string;
  label: string;
  createdAt: string;
  hardware?: PairHardware;
  /** ISO deadline for owner-granted unsandboxed host access; null/undefined = sandboxed only. */
  hostAccessExpiresAt?: string | null;
  /** When true, expiry revokes the whole device token and closes the worker; when false, expiry drops back to sandboxed wall. */
  hostAccessAutoRevoke?: boolean;
}

export type HostAccessParseResult =
  | { ok: true; grant: { durationSec: number; autoRevoke: boolean } | null }
  | { ok: false; error: string };

/** Validates an owner-side host-access request. Never permits an indefinite or out-of-bounds timer. */
export function parseHostAccessRequest(raw: unknown): HostAccessParseResult {
  if (raw == null) return { ok: true, grant: null };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "hostAccess must be an object" };
  }
  const r = raw as Record<string, unknown>;
  if (r.enabled !== true) return { ok: true, grant: null };
  const dur = Number(r.durationSec);
  if (!Number.isFinite(dur) || !Number.isInteger(dur) || dur < HOST_ACCESS_MIN_SEC || dur > HOST_ACCESS_MAX_SEC) {
    return {
      ok: false,
      error: `hostAccess.durationSec must be an integer between ${HOST_ACCESS_MIN_SEC} and ${HOST_ACCESS_MAX_SEC} seconds (1 min to 8 hours)`,
    };
  }
  return { ok: true, grant: { durationSec: dur, autoRevoke: r.autoRevoke !== false } };
}

/** True only while a finite ISO host-access deadline is strictly in the future. */
export function isHostAccessActive(expiresAt: string | null | undefined, nowMs = Date.now()): boolean {
  if (!expiresAt) return false;
  const ts = Date.parse(expiresAt);
  return Number.isFinite(ts) && ts > nowMs;
}

function base64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** `cg_` + 32 random bytes as base64url (43 chars). */
export function newDeviceToken(): string {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return DEVICE_TOKEN_PREFIX + base64url(b);
}

/** Reads at most `max` bytes of a body; null the moment it is longer (never buffers an oversized body whole). */
export async function readBodyCapped(req: Request, max: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const declared = Number(req.headers.get("Content-Length") || "0");
  if (declared > max) return null;
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      try { await reader.cancel(); } catch {}
      return null;
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.byteLength; }
  return out;
}

export function isDeviceTokenShape(token: string): boolean {
  return /^cg_[A-Za-z0-9_-]{43}$/.test(token);
}

export async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(d), (x) => x.toString(16).padStart(2, "0")).join("");
}

/** Exactly 6 ASCII digits once spaces and hyphens are gone; anything else is null. */
export function cleanPairCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.replace(/[\s-]/g, "");
  return /^[0-9]{6}$/.test(s) ? s : null;
}

function cleanText(raw: unknown, max: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const s = raw.replace(/[^\x20-\x7E]/g, "").replace(/[<>"'`\\]/g, "").replace(/\s+/g, " ").trim().slice(0, max);
  return s || undefined;
}

function cleanNum(raw: unknown, max: number, int = false): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return undefined;
  const v = Math.min(raw, max);
  return int ? Math.round(v) : Math.round(v * 10) / 10;
}

/** The hardware a friend's app reports: printable text and sane numbers only; anything else is dropped. */
export function cleanPairHardware(raw: unknown): PairHardware | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const hw: PairHardware = {};
  const cpuModel = cleanText(r.cpuModel, 80);
  const gpuName = cleanText(r.gpuName, 80);
  const cores = cleanNum(r.cores, 1024, true);
  const ramTotalGb = cleanNum(r.ramTotalGb, 16384);
  const vramTotalGb = cleanNum(r.vramTotalGb, 1024);
  if (cpuModel) hw.cpuModel = cpuModel;
  if (cores) hw.cores = cores;
  if (ramTotalGb) hw.ramTotalGb = ramTotalGb;
  if (gpuName) hw.gpuName = gpuName;
  if (vramTotalGb) hw.vramTotalGb = vramTotalGb;
  return Object.keys(hw).length ? hw : undefined;
}

export function cleanDeviceLabel(raw: unknown): string {
  return cleanLabel(raw, "Friend PC");
}

export type RedeemAttempt =
  | { ok: true; code: StoredPairCode; removed: string[] }
  | { ok: false; status: 401 | 410; removed: string[]; updated: StoredPairCode[] };

/**
 * Pairing codes and paired devices, in Durable Object memory. Every method that decides runs with no await inside,
 * so two redeems of one code can never both win. The caller persists `removed` / `updated` / new entries.
 */
export class PairBook {
  readonly codes = new Map<string, StoredPairCode>();
  readonly devices = new Map<string, PairedDevice>();
  /** Dead codes (used, burned, expired) → when they stop answering 410. Memory only. */
  private tombstones = new Map<string, number>();

  private bury(c: StoredPairCode, nowMs: number): void {
    this.codes.delete(c.id);
    this.tombstones.set(c.code, nowMs + PAIR_TOMBSTONE_MS);
  }

  /** Moves expired codes to the tombstones; returns their ids. */
  expire(nowMs: number): string[] {
    const gone: string[] = [];
    for (const c of [...this.codes.values()]) {
      if (Date.parse(c.expiresAt) <= nowMs) {
        this.bury(c, nowMs);
        gone.push(c.id);
      }
    }
    for (const [code, until] of this.tombstones) if (until <= nowMs) this.tombstones.delete(code);
    return gone;
  }

  /** A fresh code; the oldest live ones are burned so at most PAIR_MAX_ACTIVE are live. */
  mint(nowMs: number): { code: StoredPairCode; removed: string[] } {
    const removed = this.expire(nowMs);
    const live = [...this.codes.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    while (live.length >= PAIR_MAX_ACTIVE) {
      const old = live.shift()!;
      this.bury(old, nowMs);
      removed.push(old.id);
    }
    const taken = new Set([...this.codes.values()].map((c) => c.code).concat([...this.tombstones.keys()]));
    const code: StoredPairCode = {
      id: randomHex(8),
      code: generateCode(taken),
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + PAIR_CODE_TTL_MS).toISOString(),
      wrongAttempts: 0,
    };
    this.codes.set(code.id, code);
    return { code, removed };
  }

  /**
   * One redeem try. A match burns the code before returning. A miss counts against every live code, and any code
   * at PAIR_MAX_ATTEMPTS wrong tries is burned. Every live code and tombstone is compared, so timing says nothing.
   */
  attempt(guess: string, nowMs: number): RedeemAttempt {
    const removed = this.expire(nowMs);
    let hit: StoredPairCode | null = null;
    for (const c of this.codes.values()) if (constantTimeEqual(c.code, guess) && !hit) hit = c;
    if (hit) {
      this.bury(hit, nowMs);
      return { ok: true, code: hit, removed: [...removed, hit.id] };
    }
    const updated: StoredPairCode[] = [];
    for (const c of [...this.codes.values()]) {
      c.wrongAttempts += 1;
      if (c.wrongAttempts >= PAIR_MAX_ATTEMPTS) {
        this.bury(c, nowMs);
        removed.push(c.id);
      } else updated.push(c);
    }
    let dead = false;
    for (const code of this.tombstones.keys()) if (constantTimeEqual(code, guess)) dead = true;
    return { ok: false, status: dead ? 410 : 401, removed, updated };
  }

  /** The device whose stored hash matches, compared against every device. */
  findByHash(tokenHash: string): PairedDevice | null {
    let found: PairedDevice | null = null;
    for (const d of this.devices.values()) if (constantTimeEqual(d.tokenHash, tokenHash) && !found) found = d;
    return found;
  }

  newDeviceId(taken: (id: string) => boolean): string {
    for (;;) {
      const id = `friend-${randomHex(4)}`;
      if (!this.devices.has(id) && !taken(id)) return id;
    }
  }
}
