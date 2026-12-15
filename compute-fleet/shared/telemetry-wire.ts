// Ultra-compact binary delta & process-event wire codec shared across worker-agent, FleetHub DO, and dashboard UI.
// Erasable TypeScript only so Node 24 imports it directly and scripts/bundle-agent.mjs can strip types into worker.mjs.

export const FRAME_TELEMETRY_DELTA = 0x01 as const;
export const FRAME_PROCESS_EVENT = 0x02 as const;
export const FRAME_NODE_INDEX = 0x03 as const;
export const FRAME_CORE_UTIL = 0x04 as const;

const CORE_UTIL_FLAG_FULL = 1 << 0;
export const MAX_WIRE_CORES = 255;

export const BIT_CPU_PCT = 1 << 0;
export const BIT_CPU_TEMP_C = 1 << 1;
export const BIT_GPU_UTIL_PCT = 1 << 2;
export const BIT_GPU_TEMP_C = 1 << 3;
export const BIT_VRAM_USED_MB = 1 << 4;
export const BIT_RAM_FREE_MB = 1 << 5;
export const BIT_DISK_FREE_GB = 1 << 6;
export const BIT_FRAME_DROPS = 1 << 7;
export const BIT_WAKE_P99_TENTHS_MS = 1 << 8;
export const BIT_ACTIVE_GAME = 1 << 9;
export const BIT_WORKSPACE_USED_MB = 1 << 10;

export const TEMP_NULL_SENTINEL = 0xff;
export const GAME_NONE_CODE = 0x00;
export const GAME_CUSTOM_CODE = 0xff;

/** Compact 1-byte code table for known games (code = index + 1). */
export const KNOWN_GAMES = [
  "Marathon",
  "ShooterGame",
  "Factorio",
  "Subnautica",
  "Subnautica2",
  "Borderlands2",
  "RobRun",
  "CS2",
  "Valorant",
  "EldenRing",
  "Helldivers2",
] as const;

export type ProcessPhase = "start" | "stop" | "exit";
export type ProcessKind = "cpu" | "gpu" | "lease-cpu" | "lease-gpu";

const PHASE_TO_CODE: Record<ProcessPhase, number> = { start: 0, stop: 1, exit: 2 };
const CODE_TO_PHASE: readonly ProcessPhase[] = ["start", "stop", "exit"];

const KIND_TO_CODE: Record<ProcessKind, number> = { cpu: 0, gpu: 1, "lease-cpu": 2, "lease-gpu": 3 };
const CODE_TO_KIND: readonly ProcessKind[] = ["cpu", "gpu", "lease-cpu", "lease-gpu"];

const PROC_FLAG_HAS_EXIT = 1 << 4;
const PROC_FLAG_HAS_LABELS = 1 << 5;
const PROC_FLAG_HAS_CORES = 1 << 6;
const PROC_FLAG_HAS_DURATION = 1 << 7;

export const MAX_WIRE_REPO_BYTES = 24;
export const MAX_WIRE_CMD_BYTES = 40;

export interface TelemetrySample {
  cpuPct: number;
  cpuTempC: number | null;
  gpuUtilPct: number;
  gpuTempC: number | null;
  vramUsedMb: number;
  ramFreeMb: number;
  diskFreeGb: number;
  frameDrops: number;
  wakeP99TenthsMs: number;
  activeGame: string | null;
  workspaceUsedMb?: number;
}

export interface TelemetryThresholds {
  cpuPct: number;
  cpuTempC: number;
  gpuUtilPct: number;
  gpuTempC: number;
  vramUsedMb: number;
  ramFreeMb: number;
  diskFreeGb: number;
  frameDrops: number;
  wakeP99TenthsMs: number;
  workspaceUsedMb: number;
}

export const DEFAULT_TELEMETRY_THRESHOLDS: TelemetryThresholds = {
  cpuPct: 1,
  cpuTempC: 1,
  gpuUtilPct: 1,
  gpuTempC: 1,
  vramUsedMb: 16,
  ramFreeMb: 32,
  diskFreeGb: 1,
  frameDrops: 1,
  wakeP99TenthsMs: 5, // 0.5 ms
  workspaceUsedMb: 32,
};

export interface TelemetryDeltaFrame {
  tag: typeof FRAME_TELEMETRY_DELTA;
  nodeSlot: number;
  mask: number;
  fields: Partial<TelemetrySample>;
}

export interface ProcessEventFrame {
  tag: typeof FRAME_PROCESS_EVENT;
  nodeSlot: number;
  phase: ProcessPhase;
  kind: ProcessKind;
  jobNum: number;
  tsDeltaMs: number;
  exitCode: number | null;
  durationMs: number | null;
  cores: number | null;
  repo: string | null;
  cmd: string | null;
}

export interface NodeIndexEntry {
  nodeSlot: number;
  nodeId: string;
  label: string;
}

export interface NodeIndexFrame {
  tag: typeof FRAME_NODE_INDEX;
  baseEpochSec: number;
  entries: NodeIndexEntry[];
}

export interface CoreUtilFrame {
  tag: typeof FRAME_CORE_UTIL;
  nodeSlot: number;
  full: boolean;
  totalCores: number;
  /** When full=true: full 0..100 array of length totalCores. When full=false: only changed entries [index, pct]. */
  pcts?: number[];
  changes?: Array<[number, number]>;
}

export type WireFrame = TelemetryDeltaFrame | ProcessEventFrame | NodeIndexFrame | CoreUtilFrame;

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

function clampU8(n: number, max = 255): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(max, Math.round(n)));
}

function clampUInt(n: number): number {
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(0xffffffff, Math.round(n));
}

function encodeVarint(val: number, out: number[]): void {
  let v = clampUInt(val);
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v & 0x7f);
}

function decodeVarint(bytes: Uint8Array, offset: number): { value: number; next: number } | null {
  let value = 0;
  let shift = 0;
  let pos = offset;
  while (pos < bytes.length && shift <= 28) {
    const b = bytes[pos++];
    value += (b & 0x7f) * (2 ** shift);
    if ((b & 0x80) === 0) return { value, next: pos };
    shift += 7;
  }
  return null;
}

function truncateUtf8(str: string, maxBytes: number): Uint8Array {
  const clean = str.replace(/\s+/g, " ").trim();
  const full = TEXT_ENCODER.encode(clean);
  if (full.length <= maxBytes) return full;
  let end = maxBytes;
  // Back off from UTF-8 continuation bytes so we never split a multi-byte char.
  while (end > 0 && (full[end] & 0xc0) === 0x80) end--;
  return full.subarray(0, end);
}

export function encodeGameCode(game: string | null): number {
  if (!game || !game.trim()) return GAME_NONE_CODE;
  const norm = game.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  for (let i = 0; i < KNOWN_GAMES.length; i++) {
    const kNorm = KNOWN_GAMES[i].toLowerCase().replace(/[^a-z0-9]/g, "");
    if (norm === kNorm || (kNorm === "valorant" && norm.startsWith("valorant"))) {
      return i + 1;
    }
  }
  return GAME_CUSTOM_CODE;
}

export function decodeGameCode(code: number): string | null {
  if (code === GAME_NONE_CODE) return null;
  if (code >= 1 && code <= KNOWN_GAMES.length) return KNOWN_GAMES[code - 1];
  return null;
}

function encodeTempByte(tempC: number | null): number {
  if (tempC == null || !Number.isFinite(tempC)) return TEMP_NULL_SENTINEL;
  return clampU8(tempC, 254);
}

function decodeTempByte(b: number): number | null {
  return b === TEMP_NULL_SENTINEL ? null : b;
}

function changedNum(prev: number, next: number, threshold: number, criticalEdges?: readonly number[]): boolean {
  if (Math.abs(next - prev) >= threshold) return true;
  if ((prev === 0) !== (next === 0)) return true;
  if (criticalEdges) {
    for (const edge of criticalEdges) {
      if ((prev >= edge) !== (next >= edge)) return true;
    }
  }
  return false;
}

function changedNullableTemp(prev: number | null, next: number | null, threshold: number): boolean {
  if (prev == null && next == null) return false;
  if (prev == null || next == null) return true;
  return Math.abs(Math.round(next) - Math.round(prev)) >= threshold;
}

export function normalizeSample(raw: TelemetrySample): TelemetrySample {
  return {
    cpuPct: clampU8(raw.cpuPct, 100),
    cpuTempC: raw.cpuTempC == null || !Number.isFinite(raw.cpuTempC) ? null : clampU8(raw.cpuTempC, 254),
    gpuUtilPct: clampU8(raw.gpuUtilPct, 100),
    gpuTempC: raw.gpuTempC == null || !Number.isFinite(raw.gpuTempC) ? null : clampU8(raw.gpuTempC, 254),
    vramUsedMb: clampUInt(raw.vramUsedMb),
    ramFreeMb: clampUInt(raw.ramFreeMb),
    diskFreeGb: clampUInt(raw.diskFreeGb),
    frameDrops: clampUInt(raw.frameDrops),
    wakeP99TenthsMs: clampUInt(raw.wakeP99TenthsMs),
    activeGame: raw.activeGame && raw.activeGame.trim() ? raw.activeGame.trim() : null,
    ...(raw.workspaceUsedMb != null ? { workspaceUsedMb: clampUInt(raw.workspaceUsedMb) } : {}),
  };
}

/** Computes the bitmask of fields that moved beyond jitter thresholds between `prev` and `next`. */
export function diffTelemetrySample(
  prev: TelemetrySample | null,
  nextRaw: TelemetrySample,
  thresholds: TelemetryThresholds = DEFAULT_TELEMETRY_THRESHOLDS,
): { mask: number; fields: Partial<TelemetrySample>; normalized: TelemetrySample } {
  const next = normalizeSample(nextRaw);
  if (!prev) {
    let mask =
      BIT_CPU_PCT |
      BIT_RAM_FREE_MB |
      BIT_DISK_FREE_GB |
      BIT_WAKE_P99_TENTHS_MS;
    const fields: Partial<TelemetrySample> = {
      cpuPct: next.cpuPct,
      ramFreeMb: next.ramFreeMb,
      diskFreeGb: next.diskFreeGb,
      wakeP99TenthsMs: next.wakeP99TenthsMs,
    };
    if (next.cpuTempC != null) {
      mask |= BIT_CPU_TEMP_C;
      fields.cpuTempC = next.cpuTempC;
    }
    if (next.gpuUtilPct > 0 || next.gpuTempC != null || next.vramUsedMb > 0) {
      mask |= BIT_GPU_UTIL_PCT | BIT_VRAM_USED_MB;
      fields.gpuUtilPct = next.gpuUtilPct;
      fields.vramUsedMb = next.vramUsedMb;
      if (next.gpuTempC != null) {
        mask |= BIT_GPU_TEMP_C;
        fields.gpuTempC = next.gpuTempC;
      }
    }
    if (next.frameDrops > 0) {
      mask |= BIT_FRAME_DROPS;
      fields.frameDrops = next.frameDrops;
    }
    if (next.activeGame != null) {
      mask |= BIT_ACTIVE_GAME;
      fields.activeGame = next.activeGame;
    }
    if ((next.workspaceUsedMb ?? 0) > 0) {
      mask |= BIT_WORKSPACE_USED_MB;
      fields.workspaceUsedMb = next.workspaceUsedMb;
    }
    return { mask, fields, normalized: next };
  }

  let mask = 0;
  const fields: Partial<TelemetrySample> = {};

  if (changedNum(prev.cpuPct, next.cpuPct, thresholds.cpuPct, [65])) {
    mask |= BIT_CPU_PCT;
    fields.cpuPct = next.cpuPct;
  }
  if (changedNullableTemp(prev.cpuTempC, next.cpuTempC, thresholds.cpuTempC)) {
    mask |= BIT_CPU_TEMP_C;
    fields.cpuTempC = next.cpuTempC;
  }
  if (changedNum(prev.gpuUtilPct, next.gpuUtilPct, thresholds.gpuUtilPct, [35])) {
    mask |= BIT_GPU_UTIL_PCT;
    fields.gpuUtilPct = next.gpuUtilPct;
  }
  if (changedNullableTemp(prev.gpuTempC, next.gpuTempC, thresholds.gpuTempC)) {
    mask |= BIT_GPU_TEMP_C;
    fields.gpuTempC = next.gpuTempC;
  }
  if (changedNum(prev.vramUsedMb, next.vramUsedMb, thresholds.vramUsedMb)) {
    mask |= BIT_VRAM_USED_MB;
    fields.vramUsedMb = next.vramUsedMb;
  }
  if (changedNum(prev.ramFreeMb, next.ramFreeMb, thresholds.ramFreeMb)) {
    mask |= BIT_RAM_FREE_MB;
    fields.ramFreeMb = next.ramFreeMb;
  }
  if (changedNum(prev.diskFreeGb, next.diskFreeGb, thresholds.diskFreeGb, [50])) {
    mask |= BIT_DISK_FREE_GB;
    fields.diskFreeGb = next.diskFreeGb;
  }
  if (prev.frameDrops !== next.frameDrops && (Math.abs(next.frameDrops - prev.frameDrops) >= thresholds.frameDrops || next.frameDrops === 0 || prev.frameDrops === 0)) {
    mask |= BIT_FRAME_DROPS;
    fields.frameDrops = next.frameDrops;
  }
  if (changedNum(prev.wakeP99TenthsMs, next.wakeP99TenthsMs, thresholds.wakeP99TenthsMs, [50, 100])) {
    mask |= BIT_WAKE_P99_TENTHS_MS;
    fields.wakeP99TenthsMs = next.wakeP99TenthsMs;
  }
  if (prev.activeGame !== next.activeGame) {
    mask |= BIT_ACTIVE_GAME;
    fields.activeGame = next.activeGame;
  }
  const prevWs = prev.workspaceUsedMb ?? 0;
  const nextWs = next.workspaceUsedMb ?? 0;
  if (changedNum(prevWs, nextWs, thresholds.workspaceUsedMb)) {
    mask |= BIT_WORKSPACE_USED_MB;
    fields.workspaceUsedMb = nextWs;
  }

  return { mask, fields, normalized: next };
}

/** Encodes a telemetry delta frame. `mask === 0` produces a 4-byte keepalive frame. */
export function encodeTelemetryDelta(
  nodeSlot: number,
  mask: number,
  fields: Partial<TelemetrySample>,
): Uint8Array {
  const out: number[] = [FRAME_TELEMETRY_DELTA];
  encodeVarint(nodeSlot, out);
  out.push((mask >>> 8) & 0xff, mask & 0xff);

  if (mask & BIT_CPU_PCT) out.push(clampU8(fields.cpuPct ?? 0, 100));
  if (mask & BIT_CPU_TEMP_C) out.push(encodeTempByte(fields.cpuTempC ?? null));
  if (mask & BIT_GPU_UTIL_PCT) out.push(clampU8(fields.gpuUtilPct ?? 0, 100));
  if (mask & BIT_GPU_TEMP_C) out.push(encodeTempByte(fields.gpuTempC ?? null));
  if (mask & BIT_VRAM_USED_MB) encodeVarint(fields.vramUsedMb ?? 0, out);
  if (mask & BIT_RAM_FREE_MB) encodeVarint(fields.ramFreeMb ?? 0, out);
  if (mask & BIT_DISK_FREE_GB) encodeVarint(fields.diskFreeGb ?? 0, out);
  if (mask & BIT_FRAME_DROPS) encodeVarint(fields.frameDrops ?? 0, out);
  if (mask & BIT_WAKE_P99_TENTHS_MS) encodeVarint(fields.wakeP99TenthsMs ?? 0, out);
  if (mask & BIT_ACTIVE_GAME) {
    const code = encodeGameCode(fields.activeGame ?? null);
    out.push(code);
    if (code === GAME_CUSTOM_CODE && fields.activeGame) {
      const nameBytes = truncateUtf8(fields.activeGame, 24);
      out.push(nameBytes.length);
      for (let i = 0; i < nameBytes.length; i++) out.push(nameBytes[i]);
    }
  }
  if (mask & BIT_WORKSPACE_USED_MB) encodeVarint(fields.workspaceUsedMb ?? 0, out);

  return Uint8Array.from(out);
}

export function decodeTelemetryDelta(bytes: Uint8Array): TelemetryDeltaFrame | null {
  if (bytes.length < 4 || bytes[0] !== FRAME_TELEMETRY_DELTA) return null;
  const slotDec = decodeVarint(bytes, 1);
  if (!slotDec || slotDec.next + 2 > bytes.length) return null;
  const nodeSlot = slotDec.value;
  let pos = slotDec.next;
  const mask = (bytes[pos] << 8) | bytes[pos + 1];
  pos += 2;

  const fields: Partial<TelemetrySample> = {};

  if (mask & BIT_CPU_PCT) {
    if (pos >= bytes.length) return null;
    fields.cpuPct = bytes[pos++];
  }
  if (mask & BIT_CPU_TEMP_C) {
    if (pos >= bytes.length) return null;
    fields.cpuTempC = decodeTempByte(bytes[pos++]);
  }
  if (mask & BIT_GPU_UTIL_PCT) {
    if (pos >= bytes.length) return null;
    fields.gpuUtilPct = bytes[pos++];
  }
  if (mask & BIT_GPU_TEMP_C) {
    if (pos >= bytes.length) return null;
    fields.gpuTempC = decodeTempByte(bytes[pos++]);
  }
  if (mask & BIT_VRAM_USED_MB) {
    const d = decodeVarint(bytes, pos);
    if (!d) return null;
    fields.vramUsedMb = d.value;
    pos = d.next;
  }
  if (mask & BIT_RAM_FREE_MB) {
    const d = decodeVarint(bytes, pos);
    if (!d) return null;
    fields.ramFreeMb = d.value;
    pos = d.next;
  }
  if (mask & BIT_DISK_FREE_GB) {
    const d = decodeVarint(bytes, pos);
    if (!d) return null;
    fields.diskFreeGb = d.value;
    pos = d.next;
  }
  if (mask & BIT_FRAME_DROPS) {
    const d = decodeVarint(bytes, pos);
    if (!d) return null;
    fields.frameDrops = d.value;
    pos = d.next;
  }
  if (mask & BIT_WAKE_P99_TENTHS_MS) {
    const d = decodeVarint(bytes, pos);
    if (!d) return null;
    fields.wakeP99TenthsMs = d.value;
    pos = d.next;
  }
  if (mask & BIT_ACTIVE_GAME) {
    if (pos >= bytes.length) return null;
    const code = bytes[pos++];
    if (code === GAME_CUSTOM_CODE) {
      if (pos >= bytes.length) return null;
      const len = bytes[pos++];
      if (pos + len > bytes.length) return null;
      fields.activeGame = TEXT_DECODER.decode(bytes.subarray(pos, pos + len));
      pos += len;
    } else {
      fields.activeGame = decodeGameCode(code);
    }
  }
  if (mask & BIT_WORKSPACE_USED_MB) {
    const d = decodeVarint(bytes, pos);
    if (!d) return null;
    fields.workspaceUsedMb = d.value;
    pos = d.next;
  }

  return { tag: FRAME_TELEMETRY_DELTA, nodeSlot, mask, fields };
}

/** Merges a decoded delta frame into an existing `TelemetrySample` (or creates a default baseline). */
export function applyTelemetryDelta(
  prev: TelemetrySample | null,
  delta: Pick<TelemetryDeltaFrame, "mask" | "fields">,
): TelemetrySample {
  const base: TelemetrySample = prev
    ? { ...prev }
    : {
        cpuPct: 0,
        cpuTempC: null,
        gpuUtilPct: 0,
        gpuTempC: null,
        vramUsedMb: 0,
        ramFreeMb: 0,
        diskFreeGb: 0,
        frameDrops: 0,
        wakeP99TenthsMs: 0,
        activeGame: null,
        workspaceUsedMb: 0,
      };
  const { mask, fields } = delta;
  if (mask & BIT_CPU_PCT && fields.cpuPct !== undefined) base.cpuPct = fields.cpuPct;
  if (mask & BIT_CPU_TEMP_C && fields.cpuTempC !== undefined) base.cpuTempC = fields.cpuTempC;
  if (mask & BIT_GPU_UTIL_PCT && fields.gpuUtilPct !== undefined) base.gpuUtilPct = fields.gpuUtilPct;
  if (mask & BIT_GPU_TEMP_C && fields.gpuTempC !== undefined) base.gpuTempC = fields.gpuTempC;
  if (mask & BIT_VRAM_USED_MB && fields.vramUsedMb !== undefined) base.vramUsedMb = fields.vramUsedMb;
  if (mask & BIT_RAM_FREE_MB && fields.ramFreeMb !== undefined) base.ramFreeMb = fields.ramFreeMb;
  if (mask & BIT_DISK_FREE_GB && fields.diskFreeGb !== undefined) base.diskFreeGb = fields.diskFreeGb;
  if (mask & BIT_FRAME_DROPS && fields.frameDrops !== undefined) base.frameDrops = fields.frameDrops;
  if (mask & BIT_WAKE_P99_TENTHS_MS && fields.wakeP99TenthsMs !== undefined) base.wakeP99TenthsMs = fields.wakeP99TenthsMs;
  if (mask & BIT_ACTIVE_GAME && fields.activeGame !== undefined) base.activeGame = fields.activeGame;
  if (mask & BIT_WORKSPACE_USED_MB && fields.workspaceUsedMb !== undefined) base.workspaceUsedMb = fields.workspaceUsedMb;
  return base;
}

/** Stateful delta encoder: returns `null` (0 bytes!) when nothing moved past jitter thresholds. */
export class TelemetryDeltaEncoder {
  lastSent: TelemetrySample | null = null;
  thresholds: TelemetryThresholds;

  constructor(thresholds: TelemetryThresholds = DEFAULT_TELEMETRY_THRESHOLDS) {
    this.thresholds = thresholds;
  }

  reset(): void {
    this.lastSent = null;
  }

  encode(nodeSlot: number, sample: TelemetrySample, forceFull = false): Uint8Array | null {
    const prev = forceFull ? null : this.lastSent;
    const { mask, fields, normalized } = diffTelemetrySample(prev, sample, this.thresholds);
    if (mask === 0) return null;
    // Update only the fields we actually transmitted so slow drift accumulates accurately against lastSent.
    this.lastSent = prev ? applyTelemetryDelta(prev, { mask, fields }) : normalized;
    return encodeTelemetryDelta(nodeSlot, mask, fields);
  }
}

export interface ProcessEventInput {
  nodeSlot: number;
  phase: ProcessPhase;
  kind: ProcessKind;
  jobNum: number;
  tsDeltaMs: number;
  exitCode?: number | null;
  durationMs?: number | null;
  cores?: number | null;
  repo?: string | null;
  cmd?: string | null;
}

/**
 * Encodes a binary process lifecycle event (`START` / `STOP` / `EXIT`).
 * Labels (`repo`, `cmd`) are written on `START` only so `STOP`/`EXIT` stay ~9-16 bytes and `START` ~22-50 bytes.
 */
export function encodeProcessEvent(ev: ProcessEventInput): Uint8Array {
  const phaseCode = PHASE_TO_CODE[ev.phase] ?? 0;
  const kindCode = KIND_TO_CODE[ev.kind] ?? 0;
  const hasExit = ev.phase !== "start" && ev.exitCode != null;
  const hasLabels = ev.phase === "start" && Boolean(ev.repo || ev.cmd);
  const hasCores = ev.phase === "start" && ev.cores != null && ev.cores > 0;
  const hasDuration = ev.phase !== "start" && ev.durationMs != null && ev.durationMs >= 0;

  const flags =
    (phaseCode & 0x03) |
    ((kindCode & 0x03) << 2) |
    (hasExit ? PROC_FLAG_HAS_EXIT : 0) |
    (hasLabels ? PROC_FLAG_HAS_LABELS : 0) |
    (hasCores ? PROC_FLAG_HAS_CORES : 0) |
    (hasDuration ? PROC_FLAG_HAS_DURATION : 0);

  const out: number[] = [FRAME_PROCESS_EVENT];
  encodeVarint(ev.nodeSlot, out);
  out.push(flags);
  encodeVarint(ev.jobNum, out);
  encodeVarint(ev.tsDeltaMs, out);

  if (hasExit) {
    out.push(clampU8(ev.exitCode ?? 0, 255));
  }
  if (hasDuration) {
    encodeVarint(ev.durationMs ?? 0, out);
  }
  if (hasCores) {
    out.push(clampU8(ev.cores ?? 0, 255));
  }
  if (hasLabels) {
    const repoBytes = ev.repo ? truncateUtf8(ev.repo, MAX_WIRE_REPO_BYTES) : new Uint8Array(0);
    const cmdBytes = ev.cmd ? truncateUtf8(ev.cmd, MAX_WIRE_CMD_BYTES) : new Uint8Array(0);
    out.push(repoBytes.length);
    for (let i = 0; i < repoBytes.length; i++) out.push(repoBytes[i]);
    out.push(cmdBytes.length);
    for (let i = 0; i < cmdBytes.length; i++) out.push(cmdBytes[i]);
  }

  return Uint8Array.from(out);
}

export function decodeProcessEvent(bytes: Uint8Array): ProcessEventFrame | null {
  if (bytes.length < 5 || bytes[0] !== FRAME_PROCESS_EVENT) return null;
  const slotDec = decodeVarint(bytes, 1);
  if (!slotDec || slotDec.next >= bytes.length) return null;
  const nodeSlot = slotDec.value;
  let pos = slotDec.next;
  const flags = bytes[pos++];

  const phase = CODE_TO_PHASE[flags & 0x03];
  const kind = CODE_TO_KIND[(flags >>> 2) & 0x03];
  if (!phase || !kind) return null;

  const jobDec = decodeVarint(bytes, pos);
  if (!jobDec) return null;
  const jobNum = jobDec.value;
  pos = jobDec.next;

  const tsDec = decodeVarint(bytes, pos);
  if (!tsDec) return null;
  const tsDeltaMs = tsDec.value;
  pos = tsDec.next;

  let exitCode: number | null = null;
  if (flags & PROC_FLAG_HAS_EXIT) {
    if (pos >= bytes.length) return null;
    exitCode = bytes[pos++];
  }

  let durationMs: number | null = null;
  if (flags & PROC_FLAG_HAS_DURATION) {
    const durDec = decodeVarint(bytes, pos);
    if (!durDec) return null;
    durationMs = durDec.value;
    pos = durDec.next;
  }

  let cores: number | null = null;
  if (flags & PROC_FLAG_HAS_CORES) {
    if (pos >= bytes.length) return null;
    cores = bytes[pos++];
  }

  let repo: string | null = null;
  let cmd: string | null = null;
  if (flags & PROC_FLAG_HAS_LABELS) {
    if (pos >= bytes.length) return null;
    const repoLen = bytes[pos++];
    if (pos + repoLen > bytes.length) return null;
    repo = repoLen > 0 ? TEXT_DECODER.decode(bytes.subarray(pos, pos + repoLen)) : null;
    pos += repoLen;

    if (pos >= bytes.length) return null;
    const cmdLen = bytes[pos++];
    if (pos + cmdLen > bytes.length) return null;
    cmd = cmdLen > 0 ? TEXT_DECODER.decode(bytes.subarray(pos, pos + cmdLen)) : null;
    pos += cmdLen;
  }

  return {
    tag: FRAME_PROCESS_EVENT,
    nodeSlot,
    phase,
    kind,
    jobNum,
    tsDeltaMs,
    exitCode,
    durationMs,
    cores,
    repo,
    cmd,
  };
}

/** Encodes a `NODE_INDEX` mapping frame sent once on dashboard connect (or on new node registration). */
export function encodeNodeIndex(baseEpochSec: number, entries: readonly NodeIndexEntry[]): Uint8Array {
  const sec = clampUInt(baseEpochSec);
  const out: number[] = [
    FRAME_NODE_INDEX,
    (sec >>> 24) & 0xff,
    (sec >>> 16) & 0xff,
    (sec >>> 8) & 0xff,
    sec & 0xff,
  ];
  encodeVarint(entries.length, out);
  for (const e of entries) {
    encodeVarint(e.nodeSlot, out);
    const idBytes = truncateUtf8(e.nodeId, 80);
    const labelBytes = truncateUtf8(e.label, 64);
    out.push(idBytes.length);
    for (let i = 0; i < idBytes.length; i++) out.push(idBytes[i]);
    out.push(labelBytes.length);
    for (let i = 0; i < labelBytes.length; i++) out.push(labelBytes[i]);
  }
  return Uint8Array.from(out);
}

export function decodeNodeIndex(bytes: Uint8Array): NodeIndexFrame | null {
  if (bytes.length < 6 || bytes[0] !== FRAME_NODE_INDEX) return null;
  const baseEpochSec =
    ((bytes[1] << 24) | (bytes[2] << 16) | (bytes[3] << 8) | bytes[4]) >>> 0;
  const countDec = decodeVarint(bytes, 5);
  if (!countDec) return null;
  const count = countDec.value;
  let pos = countDec.next;
  const entries: NodeIndexEntry[] = [];
  for (let i = 0; i < count; i++) {
    const slotDec = decodeVarint(bytes, pos);
    if (!slotDec) return null;
    pos = slotDec.next;
    if (pos >= bytes.length) return null;
    const idLen = bytes[pos++];
    if (pos + idLen > bytes.length) return null;
    const nodeId = TEXT_DECODER.decode(bytes.subarray(pos, pos + idLen));
    pos += idLen;
    if (pos >= bytes.length) return null;
    const labelLen = bytes[pos++];
    if (pos + labelLen > bytes.length) return null;
    const label = TEXT_DECODER.decode(bytes.subarray(pos, pos + labelLen));
    pos += labelLen;
    entries.push({ nodeSlot: slotDec.value, nodeId, label });
  }
  return { tag: FRAME_NODE_INDEX, baseEpochSec, entries };
}

export function normalizeCoreUtilWire(pcts: readonly number[]): number[] {
  const len = Math.min(pcts.length, MAX_WIRE_CORES);
  const out: number[] = new Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = clampU8(pcts[i], 100);
  }
  return out;
}

/**
 * Encodes a full binary `FRAME_CORE_UTIL` snapshot (4 + totalCores bytes for nodeSlot < 128).
 * Returns an empty Uint8Array if `pcts` is empty.
 */
export function encodeCoreUtilFull(nodeSlot: number, pcts: readonly number[]): Uint8Array {
  const totalCores = Math.min(pcts.length, MAX_WIRE_CORES);
  if (totalCores === 0) return new Uint8Array(0);
  const out: number[] = [FRAME_CORE_UTIL];
  encodeVarint(nodeSlot, out);
  out.push(CORE_UTIL_FLAG_FULL, totalCores);
  for (let i = 0; i < totalCores; i++) {
    out.push(clampU8(pcts[i], 100));
  }
  return Uint8Array.from(out);
}

function encodeCoreUtilSparse(nodeSlot: number, totalCores: number, changes: readonly [number, number][]): Uint8Array {
  const out: number[] = [FRAME_CORE_UTIL];
  encodeVarint(nodeSlot, out);
  out.push(0, totalCores, changes.length);
  for (let i = 0; i < changes.length; i++) {
    out.push(changes[i][0] & 0xff, clampU8(changes[i][1], 100));
  }
  return Uint8Array.from(out);
}

/**
 * Encodes per-core utilization as sparse delta or full snapshot (whichever is smaller in bytes),
 * or returns `null` (0 bytes!) when no core moved past `threshold`.
 */
export function encodeCoreUtilDelta(
  nodeSlot: number,
  prev: readonly number[] | null | undefined,
  next: readonly number[],
  threshold = 2,
): Uint8Array | null {
  const totalCores = Math.min(next.length, MAX_WIRE_CORES);
  if (totalCores === 0) return null;
  if (!prev || Math.min(prev.length, MAX_WIRE_CORES) !== totalCores) {
    return encodeCoreUtilFull(nodeSlot, next);
  }
  const changes: Array<[number, number]> = [];
  for (let i = 0; i < totalCores; i++) {
    const p = clampU8(prev[i], 100);
    const n = clampU8(next[i], 100);
    const diff = Math.abs(n - p);
    if (threshold <= 0 ? diff > 0 : diff >= threshold) {
      changes.push([i, n]);
    }
  }
  if (changes.length === 0) return null;
  // Sparse payload = 1 (changeCount) + 2 * changes.length; full payload = totalCores.
  if (1 + changes.length * 2 < totalCores) {
    return encodeCoreUtilSparse(nodeSlot, totalCores, changes);
  }
  return encodeCoreUtilFull(nodeSlot, next);
}

export function decodeCoreUtil(bytes: Uint8Array): CoreUtilFrame | null {
  if (bytes.length < 4 || bytes[0] !== FRAME_CORE_UTIL) return null;
  const slotDec = decodeVarint(bytes, 1);
  if (!slotDec || slotDec.next + 2 > bytes.length) return null;
  const nodeSlot = slotDec.value;
  let pos = slotDec.next;
  const flags = bytes[pos++];
  const totalCores = bytes[pos++];
  if (totalCores === 0) return null;
  const full = (flags & CORE_UTIL_FLAG_FULL) !== 0;

  if (full) {
    if (pos + totalCores > bytes.length) return null;
    const pcts: number[] = new Array(totalCores);
    for (let i = 0; i < totalCores; i++) {
      pcts[i] = Math.min(100, bytes[pos++]);
    }
    return { tag: FRAME_CORE_UTIL, nodeSlot, full: true, totalCores, pcts };
  }

  if (pos >= bytes.length) return null;
  const changeCount = bytes[pos++];
  if (pos + changeCount * 2 > bytes.length) return null;
  const changes: Array<[number, number]> = new Array(changeCount);
  for (let i = 0; i < changeCount; i++) {
    const idx = bytes[pos++];
    const pct = Math.min(100, bytes[pos++]);
    if (idx >= totalCores) return null;
    changes[i] = [idx, pct];
  }
  return { tag: FRAME_CORE_UTIL, nodeSlot, full: false, totalCores, changes };
}

/** Merges a decoded `CoreUtilFrame` onto the previous per-core array (or allocates a fresh zeroed array). */
export function applyCoreUtilFrame(
  prev: readonly number[] | null | undefined,
  frame: Pick<CoreUtilFrame, "full" | "totalCores" | "pcts" | "changes">,
): number[] {
  if (frame.full) {
    const out: number[] = new Array(frame.totalCores);
    const src = frame.pcts ?? [];
    for (let i = 0; i < frame.totalCores; i++) {
      out[i] = clampU8(src[i] ?? 0, 100);
    }
    return out;
  }
  const out: number[] =
    prev && prev.length === frame.totalCores
      ? prev.slice(0, frame.totalCores)
      : new Array(frame.totalCores).fill(0);
  if (frame.changes) {
    for (let i = 0; i < frame.changes.length; i++) {
      const [idx, pct] = frame.changes[i];
      if (idx >= 0 && idx < out.length) {
        out[idx] = clampU8(pct, 100);
      }
    }
  }
  return out;
}

/** Stateful sparse-delta encoder for per-core utilization: 0 bytes on idle, tracks exact transmitted core values. */
export class CoreUtilDeltaEncoder {
  lastSent: number[] | null = null;
  threshold: number;

  constructor(threshold = 2) {
    this.threshold = threshold;
  }

  reset(): void {
    this.lastSent = null;
  }

  /** Seeds `lastSent` from an out-of-band full snapshot (e.g. worker hello) without emitting a frame. */
  seed(pcts: readonly number[] | null | undefined): void {
    if (!pcts || pcts.length === 0) {
      this.lastSent = null;
      return;
    }
    this.lastSent = normalizeCoreUtilWire(pcts);
  }

  encode(nodeSlot: number, pcts: readonly number[], forceFull = false): Uint8Array | null {
    const next = normalizeCoreUtilWire(pcts);
    if (next.length === 0) return null;
    const prev = forceFull ? null : this.lastSent;
    if (!prev || prev.length !== next.length) {
      this.lastSent = next;
      return encodeCoreUtilFull(nodeSlot, next);
    }
    const changes: Array<[number, number]> = [];
    for (let i = 0; i < next.length; i++) {
      const diff = Math.abs(next[i] - prev[i]);
      if (this.threshold <= 0 ? diff > 0 : diff >= this.threshold) {
        changes.push([i, next[i]]);
      }
    }
    if (changes.length === 0) return null;
    if (1 + changes.length * 2 < next.length) {
      // Update only transmitted cores so slow drift accumulates accurately against receiver state.
      const updated = prev.slice();
      for (let i = 0; i < changes.length; i++) {
        updated[changes[i][0]] = changes[i][1];
      }
      this.lastSent = updated;
      return encodeCoreUtilSparse(nodeSlot, next.length, changes);
    }
    this.lastSent = next;
    return encodeCoreUtilFull(nodeSlot, next);
  }
}

export function toUint8Array(data: Uint8Array | ArrayBuffer | ArrayBufferView): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

export function decodeWireFrame(data: Uint8Array | ArrayBuffer | ArrayBufferView): WireFrame | null {
  const bytes = toUint8Array(data);
  if (bytes.length === 0) return null;
  const tag = bytes[0];
  if (tag === FRAME_TELEMETRY_DELTA) return decodeTelemetryDelta(bytes);
  if (tag === FRAME_PROCESS_EVENT) return decodeProcessEvent(bytes);
  if (tag === FRAME_NODE_INDEX) return decodeNodeIndex(bytes);
  if (tag === FRAME_CORE_UTIL) return decodeCoreUtil(bytes);
  return null;
}

/** Deterministic 32-bit FNV-1a hash used to turn arbitrary string job IDs into compact numeric IDs when needed. */
export function hashJobIdToNum(jobId: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < jobId.length; i++) {
    h ^= jobId.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h || 1;
}
