import { canonicalHostKey, POOL_BOX, type MachineRole, type MachineRoles } from "./machine-roles.ts";
import type { GpuServiceLease, QueueJob, QueueNeed, QueueSummary } from "./queue";
export type {
  GpuLeaseStatus,
  GpuServiceLease,
  QueueJob,
  QueueNeed,
  QueuePriority,
  QueueResourceKind,
  QueueStatus,
  QueueSummary,
} from "./queue";

export type GpuMode = "off" | "idle" | "always";

export interface NodeHardware {
  hostname: string;
  platform: "win32" | "linux" | "darwin" | string;
  arch: string;
  cores: number;
  cpuModel?: string | null;
  physicalCores?: number | null;
  ramTotalGb: number;
  ramModel?: string | null;
  diskTotalGb: number;
  diskModel?: string | null;
  gpuName: string | null;
  vramTotalGb: number;
}

export interface NodeTelemetry {
  cpuPct: number;
  cpuTempC?: number | null;
  coreUtilPct?: number[];
  ramFreeGb: number;
  diskFreeGb: number;
  workspaceUsedGb: number;
  gpuUtilPct: number;
  vramUsedGb: number;
  gpuTempC: number | null;
  frameDrops?: number;
  wakeP99Ms?: number;
  activeGame: string | null;
  activeJobs: ActiveNodeJob[];
  updatedAt: string;
}

export interface CpuTimesSample {
  times: {
    user: number;
    nice: number;
    sys: number;
    idle: number;
    irq: number;
  };
}

/** Strips vendor trademark & frequency bloat from `os.cpus()[0].model` into a concise human label. */
export function cleanCpuModel(raw: string): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/\((?:R|TM|C)\)|[®™©]/gi, "")
    .replace(/\bCPU\s*@\s*[\d.]+\s*[GM]Hz\b/gi, "")
    .replace(/@\s*[\d.]+\s*[GM]Hz\b/gi, "")
    .replace(/\b\d+-Core\s+Processor\b/gi, "")
    .replace(/\b(?:Dual|Quad|Six|Eight)-Core\s+Processor\b/gi, "")
    .replace(/\bProcessor\b\s*$/gi, "")
    .replace(/\bCPU\b\s*(?=@|$|[A-Z]\d)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Pure zero-spawn per-logical-CPU utilization (0..100 integer %) from two `os.cpus()` snapshots. */
export function computePerCoreUtil(
  prevCpus: readonly CpuTimesSample[],
  nextCpus: readonly CpuTimesSample[],
): number[] {
  if (!Array.isArray(prevCpus) || !Array.isArray(nextCpus)) return [];
  const len = Math.min(prevCpus.length, nextCpus.length);
  const out: number[] = new Array(len);
  for (let i = 0; i < len; i++) {
    const a = prevCpus[i]?.times;
    const b = nextCpus[i]?.times;
    if (!a || !b) {
      out[i] = 0;
      continue;
    }
    const dUser = Math.max(0, b.user - a.user);
    const dNice = Math.max(0, b.nice - a.nice);
    const dSys = Math.max(0, b.sys - a.sys);
    const dIrq = Math.max(0, b.irq - a.irq);
    const dIdle = Math.max(0, b.idle - a.idle);
    const total = dUser + dNice + dSys + dIrq + dIdle;
    out[i] = total > 0 ? Math.max(0, Math.min(100, Math.round((1 - dIdle / total) * 100))) : 0;
  }
  return out;
}

/** Clamps untrusted per-core utilization arrays to 0..100 integers capped at 256 entries. */
export function normalizeCoreUtilPct(raw: unknown): number[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const limit = Math.min(raw.length, 256);
  const out: number[] = new Array(limit);
  for (let i = 0; i < limit; i++) {
    const n = Number(raw[i]);
    out[i] = Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : 0;
  }
  return out;
}

/** True when `next` differs from `prev` by at least `threshold` percentage points on any core (or length changed). */
export function coreUtilChanged(
  prev: readonly number[] | null | undefined,
  next: readonly number[],
  threshold = 3,
): boolean {
  if (!Array.isArray(next) || next.length === 0) return false;
  if (!prev || prev.length !== next.length) return true;
  for (let i = 0; i < next.length; i++) {
    if (Math.abs(next[i] - prev[i]) >= threshold) return true;
  }
  return false;
}

export interface ProcessEventRecord {
  id: string;
  nodeId: string;
  nodeLabel: string;
  jobNum: number;
  phase: "start" | "stop" | "exit";
  kind: "cpu" | "gpu" | "lease-cpu" | "lease-gpu";
  ts: string;
  exitCode: number | null;
  durationMs: number | null;
  cores: number | null;
  repo: string | null;
  cmd: string | null;
}

/** One point of a machine's live multi-metric history, held only in FleetHub memory (never written to DO storage). */
export interface TelemetryPoint {
  /** Epoch ms */
  t: number;
  cpuPct: number;
  ramUsedGb: number;
  cpuTempC: number | null;
  gpuUtilPct: number | null;
  gpuTempC: number | null;
  vramUsedGb: number | null;
}

export interface ActiveNodeJob {
  jobId: string;
  name: string;
  kind: "cpu" | "gpu";
  cmd: string;
  startedAt: string;
  /** Cores the worker said the job got (binary process-start frame); absent from older workers. */
  cores?: number | null;
}

export interface NodeLimits {
  enabled: boolean;
  maxCores: number;
  maxRamGb: number;
  /** Whether the owner set each absolute slider. The VPS ignores automatic defaults. */
  explicitCores?: boolean;
  explicitRamGb?: boolean;
  maxDiskGb: number;
  minFreeDiskGb: number;
  gpuMode: GpuMode;
  maxVramGb: number;
  /** A GPU job is stopped (and new ones refused) once the card passes this, in °C (55..85). */
  maxGpuTempC: number;
  /** Hard cap on the share of the whole CPU a job may use, in % (0..100, 0 = no CPU jobs); the stricter of this and maxCores wins. */
  maxCpuPct: number;
  /** Share of the machine's RAM a job may use, in % (5..100); the stricter of this and maxRamGb wins. Unset = no extra cap. */
  maxRamPct?: number;
  /** Share of the GPU's VRAM a job may use, in % (0..100); 0 turns the GPU off. Unset = no extra cap. */
  maxGpuPct?: number;
  /** The preset the owner last picked in the Give app; "custom" once a slider moved off it. */
  profile?: LimitProfile;
  /** Refuse (and stop) every job while a known game is in the foreground. */
  autoPauseOnGame?: boolean;
}

export type LimitProfile = "away" | "work" | "gaming" | "custom";
export const LIMIT_PROFILES: readonly LimitProfile[] = ["away", "work", "gaming", "custom"];

/** What each Give-app profile sets; "custom" keeps whatever the sliders say. Shared by the hub, the worker and the Rune app. */
export const PROFILE_PRESETS: Record<Exclude<LimitProfile, "custom">, Required<Pick<NodeLimits, "maxCpuPct" | "maxRamPct" | "maxGpuPct" | "autoPauseOnGame">>> = {
  away: { maxCpuPct: 90, maxRamPct: 75, maxGpuPct: 100, autoPauseOnGame: true },
  work: { maxCpuPct: 40, maxRamPct: 40, maxGpuPct: 0, autoPauseOnGame: true },
  gaming: { maxCpuPct: 10, maxRamPct: 15, maxGpuPct: 0, autoPauseOnGame: true },
};

export const GPU_TEMP_RANGE = { min: 55, max: 85, default: 75 } as const;
/** 0% is the Give app's Gaming / Off: no CPU jobs (a GPU job may still run if its own sliders allow). */
export const CPU_PCT_RANGE = { min: 0, max: 100, default: 50 } as const;
export const RAM_PCT_RANGE = { min: 5, max: 100 } as const;
export const GPU_PCT_RANGE = { min: 0, max: 100 } as const;

/** The RAM a job may use, in GB: the RAM slider, capped by the RAM % slider when set. */
export function effectiveRamGb(limits: Pick<NodeLimits, "maxRamGb" | "maxRamPct">, ramTotalGb: number): number {
  const pct = limits.maxRamPct;
  if (typeof pct !== "number" || !Number.isFinite(pct)) return limits.maxRamGb;
  return Math.min(limits.maxRamGb, Math.floor((Math.max(0, ramTotalGb) * pct) / 100));
}

/** The VRAM a GPU job may use, in GB: the VRAM slider, capped by the GPU % slider when set (0 = GPU off). */
export function effectiveVramGb(limits: Pick<NodeLimits, "maxVramGb" | "maxGpuPct">, vramTotalGb: number): number {
  const pct = limits.maxGpuPct;
  if (typeof pct !== "number" || !Number.isFinite(pct)) return limits.maxVramGb;
  return Math.min(limits.maxVramGb, Math.floor((Math.max(0, vramTotalGb) * pct) / 100));
}

/** The CPU share a job may use: the cores slider as a share of the machine, capped by the CPU % slider. */
export function effectiveCpuPct(limits: Pick<NodeLimits, "maxCores" | "maxCpuPct">, totalCores: number): number {
  const byCores = (Math.max(0, limits.maxCores) / Math.max(1, totalCores)) * 100;
  const cap = Number.isFinite(limits.maxCpuPct) ? limits.maxCpuPct : CPU_PCT_RANGE.default;
  return Math.max(1, Math.min(100, Math.round(Math.min(byCores, cap))));
}

export type NodeOs = "linux" | "windows" | "darwin";
export const GPU_APIS = ["cuda", "vulkan", "d3d12", "metal", "rocm"] as const;
export type GpuApi = (typeof GPU_APIS)[number];

export interface NodeCapabilities {
  os?: NodeOs;
  gpuApis?: GpuApi[];
  /** Vulkan is available through a software driver on a node without a physical GPU. */
  gpuSoftware?: boolean;
  crossTargets?: string[];
  singleMips?: number | null;
  allMips?: number | null;
  scaling?: number | null;
  diskWriteMBs?: number | null;
  diskReadMBs?: number | null;
  fsyncPerS?: number | null;
  stealPct?: number | null;
  tools?: Record<string, string | number | null>;
  warmRepos?: string[];
  probedAt?: string | null;
}

export function normalizeOs(raw: unknown): NodeOs | undefined {
  if (typeof raw !== "string") return undefined;
  switch (raw.trim().toLowerCase()) {
    case "windows": case "win32": return "windows";
    case "linux": return "linux";
    case "darwin": case "macos": return "darwin";
    default: return undefined;
  }
}

/** Nodes from the removed pc-sandbox/T3-sandbox feature; stale hub records must never be routed or offered. */
export function isRetiredSandboxNode(node: { id?: unknown; caps?: unknown }): boolean {
  const caps = Array.isArray(node?.caps) ? node.caps : [];
  return node?.id === "pc-sandbox" || caps.includes("pc-sandbox") || caps.includes("t3-sandbox");
}

/** Routing keys left over from the removed pc-sandbox node. */
export function isRetiredSandboxKey(key: unknown): boolean {
  return key === "fleet:pc-sandbox";
}

export function normalizeGpuApis(raw: unknown): GpuApi[] {
  if (!Array.isArray(raw)) return [];
  const values = new Set(raw.filter((v): v is string => typeof v === "string").map((v) => v.trim().toLowerCase()));
  return GPU_APIS.filter((api) => values.has(api));
}

export function normalizeCrossTargets(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const targets = raw.filter((v): v is string => typeof v === "string").map((v) => v.trim().toLowerCase());
  return [...new Set(targets.filter((v) => v.length <= 80 && /^[a-z0-9_]+(?:-[a-z0-9_.]+){1,3}$/.test(v)))].sort();
}

/** Legacy nodes still report their platform. GPU APIs and cross toolchains require a positive capability report. */
export function nodeCapabilitiesOf(
  node: { hardware: Pick<NodeHardware, "platform" | "gpuName" | "vramTotalGb">; capabilities?: unknown },
): NodeCapabilities & Required<Pick<NodeCapabilities, "gpuApis" | "gpuSoftware" | "crossTargets">> {
  const caps = node.capabilities && typeof node.capabilities === "object" && !Array.isArray(node.capabilities)
    ? node.capabilities as NodeCapabilities : {};
  const { os, gpuApis, gpuSoftware, crossTargets, ...metrics } = caps;
  const normalizedOs = normalizeOs(os) ?? normalizeOs(node.hardware.platform);
  const apis = normalizeGpuApis(gpuApis);
  return {
    ...metrics,
    ...(normalizedOs ? { os: normalizedOs } : {}),
    gpuApis: apis,
    gpuSoftware: gpuSoftware === true && apis.includes("vulkan") && !node.hardware.gpuName && !(node.hardware.vramTotalGb > 0),
    crossTargets: normalizeCrossTargets(crossTargets),
  };
}

export interface EnvVerifyStatus {
  ok: boolean;
  digest: string | null;
  passed: number;
  total: number;
  failed: string[];
  checkedAt: string;
  reason?: string;
}

export interface NodeFacts {
  schema?: number;
  key?: string | null;
  asOf?: string;
  source?: string;
  os: string | null;
  host?: string | null;
  threads?: number | null;
  ramGb?: number | null;
  diskFreeGb?: number | null;
  diskPersists?: boolean | null;
  rootfs?: string | null;
  systemdUser: boolean | null;
  jdks: { major: number; path: string }[];
  rustToolchains?: string[];
  tools: Record<string, string | null>;
  gpu?: { name: string; vramGb: number | null } | null;
  lacks?: string[];
}

export interface FleetNode {
  id: string;
  label: string;
  online: boolean;
  connectedAt: string | null;
  lastSeenAt: string;
  hardware: NodeHardware;
  telemetry: NodeTelemetry | null;
  limits: NodeLimits;
  /** What the machine's worker can do beyond running a command: "workspace" (unpacks a sent bundle), "outs" (returns --out files), "env-verified" (passed env/verify.ts). */
  caps?: string[];
  capabilities?: NodeCapabilities | null;
  /** Live Layer-0 env/verify.ts status reported on hello; held in FleetHub memory only (never written to DO storage). */
  envVerify?: EnvVerifyStatus | null;
  /** Live machine facts probed at connect (facts.mjs schema); held in FleetHub memory only (never written to DO storage). */
  facts?: NodeFacts | null;
  /** Recent CPU% telemetry samples held in DO memory for live sparklines (never persisted per tick). */
  loadHistory?: number[];
  /** Multi-metric history (~10 s fine tier + ~5 min coarse tier, time-sorted, <= 180 points) held in DO memory only. */
  telemetryHistory?: TelemetryPoint[];
  ownerUrl?: string;
  /** Joined with a paired friend's device token ("Allow resource usage"): jobs run only inside its Windows wall unless timed host access is active. */
  pairedFriend?: boolean;
  /** Time-boxed unsandboxed host access explicitly granted on the PC by its owner (strictly bounded, never indefinite). */
  hostAccess?: HostAccessGrant | null;
  /** The role this machine plays for the owner ("game-host", "pool-box"), set by the hub from its deploy-time MACHINE_ROLES. */
  role?: MachineRole | null;
}

export type NodeRecord = FleetNode;

export interface WorkerHelloMessage {
  type: "hello";
  nodeId?: string;
  label?: string;
  ownerToken?: string;
  hardware: NodeHardware;
  telemetry?: NodeTelemetry | null;
  caps?: string[];
  capabilities?: NodeCapabilities | null;
  envVerify?: EnvVerifyStatus | null;
  facts?: NodeFacts | null;
}

/** Validates an untrusted hello `facts` payload (facts.mjs schema); returns null if missing or malformed. */
export function normalizeNodeFacts(raw: unknown): NodeFacts | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const os = typeof r.os === "string" && r.os.trim() ? r.os.trim().toLowerCase().slice(0, 32) : null;
  if (!os) return null;
  const numOrNull = (v: unknown, max = 1e6): number | null => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 && n <= max ? n : null;
  };
  const jdks = Array.isArray(r.jdks)
    ? r.jdks
        .filter((j): j is Record<string, unknown> => Boolean(j && typeof j === "object"))
        .map((j) => ({ major: Number(j.major), path: typeof j.path === "string" ? j.path.slice(0, 300) : "" }))
        .filter((j) => Number.isInteger(j.major) && j.major >= 6 && j.major <= 99 && j.path.length > 0)
        .slice(0, 32)
    : [];
  const rustToolchains = Array.isArray(r.rustToolchains)
    ? r.rustToolchains
        .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        .map((x) => x.trim().slice(0, 80))
        .slice(0, 32)
    : [];
  const tools: Record<string, string | null> = {};
  if (r.tools && typeof r.tools === "object" && !Array.isArray(r.tools)) {
    for (const [k, v] of Object.entries(r.tools as Record<string, unknown>).slice(0, 64)) {
      if (!/^[A-Za-z0-9][\w.+-]*$/.test(k)) continue;
      tools[k] = v === null ? null : typeof v === "string" ? v.slice(0, 64) : null;
    }
  }
  const gpuRaw = r.gpu && typeof r.gpu === "object" && !Array.isArray(r.gpu) ? (r.gpu as Record<string, unknown>) : null;
  const gpu = gpuRaw && typeof gpuRaw.name === "string" && gpuRaw.name.trim()
    ? { name: gpuRaw.name.trim().slice(0, 120), vramGb: numOrNull(gpuRaw.vramGb, 1024) }
    : null;
  return {
    schema: Number.isInteger(Number(r.schema)) ? Number(r.schema) : 1,
    asOf: typeof r.asOf === "string" && !Number.isNaN(Date.parse(r.asOf)) ? r.asOf : new Date().toISOString(),
    source: typeof r.source === "string" ? r.source.slice(0, 120) : "worker hello",
    os,
    host: typeof r.host === "string" ? r.host.slice(0, 120) : null,
    threads: numOrNull(r.threads, 1024),
    ramGb: numOrNull(r.ramGb, 16384),
    diskFreeGb: numOrNull(r.diskFreeGb, 1e6),
    diskPersists: typeof r.diskPersists === "boolean" ? r.diskPersists : null,
    rootfs: typeof r.rootfs === "string" ? r.rootfs.slice(0, 48) : null,
    systemdUser: typeof r.systemdUser === "boolean" ? r.systemdUser : null,
    jdks,
    ...(rustToolchains.length ? { rustToolchains } : {}),
    tools,
    gpu,
  };
}

/** Validates an untrusted hello envVerify payload; returns null if missing/malformed and fails closed on inconsistent counts. */
export function normalizeEnvVerify(raw: unknown): EnvVerifyStatus | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.ok !== "boolean") return null;
  const passed = typeof r.passed === "number" && Number.isInteger(r.passed) && r.passed >= 0 ? r.passed : 0;
  const total = typeof r.total === "number" && Number.isInteger(r.total) && r.total >= 0 ? r.total : 0;
  const failed = Array.isArray(r.failed)
    ? r.failed
        .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        .map((x) => x.trim().slice(0, 80))
        .slice(0, 64)
    : [];
  const digest =
    typeof r.digest === "string" && /^sha256:[0-9a-f]{16,64}$/.test(r.digest.trim())
      ? r.digest.trim()
      : null;
  const checkedAt =
    typeof r.checkedAt === "string" && r.checkedAt.trim() && !Number.isNaN(Date.parse(r.checkedAt))
      ? new Date(r.checkedAt).toISOString()
      : new Date().toISOString();
  const reason = typeof r.reason === "string" && r.reason.trim() ? r.reason.trim().slice(0, 240) : undefined;
  const ok = r.ok === true && total > 0 && passed === total && failed.length === 0;
  return {
    ok,
    digest,
    passed,
    total,
    failed,
    checkedAt,
    ...(reason ? { reason } : {}),
  };
}

/** Pure deterministic Layer-0 readiness gate (matches tools/compute-pool/env-gate.mjs evaluateEnvGate). */
export function evaluateEnvGate(
  envVerify: EnvVerifyStatus | null | undefined,
  requiredDigest: string | null = null,
): { ok: boolean; reason: string | null } {
  if (!envVerify || typeof envVerify !== "object") {
    return { ok: false, reason: "env/verify.ts not reported" };
  }
  if (envVerify.ok !== true) {
    const failed = Array.isArray(envVerify.failed) ? envVerify.failed.filter((x) => typeof x === "string" && x) : [];
    const detail =
      failed.length > 0
        ? failed.join(", ")
        : typeof envVerify.reason === "string" && envVerify.reason.trim()
          ? envVerify.reason.trim()
          : `${envVerify.passed}/${envVerify.total} passed`;
    return { ok: false, reason: `env/verify.ts failed (${detail})` };
  }
  if (requiredDigest && envVerify.digest !== requiredDigest) {
    return {
      ok: false,
      reason: `manifest digest mismatch (got ${envVerify.digest ?? "none"}, want ${requiredDigest})`,
    };
  }
  return { ok: true, reason: null };
}

export type PlaceKind = "pc" | "vps" | "fleet" | "boat" | "colab" | "gcp";
export type PlaceStatus = "ready" | "busy" | "held-for-owner" | "paused" | "offline";

export interface PoolPlaceSummary {
  id: string;
  label: string;
  kind: PlaceKind;
  online: boolean;
  status: PlaceStatus;
  statusDetail: string;
  platform: string;
  cpuModel?: string | null;
  physicalCores?: number | null;
  ramModel?: string | null;
  diskModel?: string | null;
  cpuCoresTotal: number;
  cpuCoresInUse: number;
  cpuCoresHeldForOwner: number;
  ramTotalGb: number;
  ramInUseGb: number;
  ramHeldForOwnerGb: number;
  ramFreeGb: number;
  vramTotalGb: number;
  vramInUseGb: number;
  vramHeldForOwnerGb: number;
  gpuName: string | null;
  diskFreeGb: number | null;
  diskTotalGb: number | null;
  cpuPct: number | null;
  cpuTempC?: number | null;
  coreUtilPct?: number[];
  gpuUtilPct?: number | null;
  gpuTempC?: number | null;
  frameDrops?: number | null;
  wakeP99Ms?: number | null;
  capabilities: NodeCapabilities | null;
  loadHistory: number[];
  /** Multi-metric history for live graphs (fleet-backed places only). */
  telemetryHistory?: TelemetryPoint[];
  warmRepos: string[];
  /** Only missing standard toolchains (e.g. "cargo", "java21", "kache"); empty when complete. */
  missingToolchains: string[];
  billingSummary: string;
  fleetNodeId?: string;
  ownerEnabled?: boolean;
  ownerUrl?: string;
  /** GCP only: the live inventory `compute gcp sync|record` pushes; the hub rolls it forward to now. */
  gcpLive?: GcpLive;
  updatedAt: string | null;
}

/** One GCP VM as `compute gcp` read it. usdH is the VM's total $/h (compute + GPU + its disks + its external IP). */
export interface GcpLiveVm {
  name: string;
  /** The GCP project it runs in (GcpLive.project, or an older one in watchedProjects). */
  project?: string;
  zone: string;
  status: string;
  running: boolean;
  machine: string;
  spot: boolean;
  pool: boolean;
  projectTag: string | null;
  gpus: Array<{ tier: string; count: number }>;
  diskGb: number;
  lastStart: string | null;
  /** When Google deletes or stops it (Spot termination time or max-run cap); null when uncapped. */
  endsAt: string | null;
  usdH: number;
  accruedUsd: number;
  /** Uptime as of asOf (sent by `compute gcp sync|record`); the hub rolls it forward to now. */
  uptimeS?: number;
  pastCap?: boolean;
}

export interface GcpLiveDisk {
  name: string;
  project?: string;
  zone: string;
  type: string;
  sizeGb: number;
  attachedTo: string | null;
  /** "vm" = billed inside a running VM's $/h; "self" = loose or on a stopped VM, billing on its own. */
  billedOn?: "vm" | "self";
  usdMonth: number;
}

export interface GcpLiveAddress {
  name: string;
  project?: string;
  region: string;
  address: string | null;
  inUse: boolean;
  usdH: number;
  note: string;
}

export interface GcpLiveBucket {
  name: string;
  project?: string;
  location: string;
  storageClass?: string;
  sizeBytes: number;
  objects: number;
  usdMonth: number;
}

export interface GcpLive {
  probedAt: string;
  /** spentUsd, remainingUsd and each VM's accruedUsd are as of this moment (the push); the hub rolls on from here. */
  asOf?: string;
  /** The pool's own project; watchedProjects are older ones on the same credit, read-only. */
  project: string;
  watchedProjects?: string[];
  creditUsd: number;
  creditAsOf: string;
  floorUsd: number;
  spentAtProbeUsd: number;
  spentUsd: number;
  remainingUsd: number;
  burnUsdH: number;
  burnParts?: Record<string, number>;
  spendParts?: Record<string, number>;
  onCreditAccount?: boolean | null;
  vms: GcpLiveVm[];
  disks: GcpLiveDisk[];
  addresses: GcpLiveAddress[];
  buckets: GcpLiveBucket[];
  snapshots: number;
  images: number;
  /** Seconds since the read; set by the hub. */
  ageS?: number;
}

export interface ExpiringBalance {
  id: string;
  label: string;
  unit: "plan-h" | "CU" | "USD";
  remaining: number;
  floor?: number;
  deadlineIso: string;
  deadlineNote?: string;
  used7d: number;
  /** Daily burn over the last 7 days (oldest to newest) in `unit`. */
  dailyActual: number[];
  needPerDay: number;
  actualPerDay: number;
  daysLeft: number;
  underUsed: boolean;
  updatedAt: string | null;
}

export interface PoolRunningJob {
  id: string;
  source: "lease" | "node";
  nodeId?: string;
  repo: string;
  cmd: string;
  place: string;
  placeLabel: string;
  reason: string;
  startedAt: string;
  predP50Ms: number | null;
  predP90Ms: number | null;
  cores: number;
  ramGb: number;
  costLabel: string;
  estUsdPerHour?: number;
  estCuPerHour?: number;
  estPlanHPerHour?: number;
  stoppable: boolean;
  /** Human-readable summary of cmd (decoded inline scripts, condensed shell one-liners). */
  displayCmd?: string;
  category?: "agent" | "build" | "server" | "shell" | "job";
}

export interface FinishedJobRecord {
  id: string;
  ts: string;
  repo: string;
  sig: string;
  cmd: string;
  place: string;
  placeClass: string;
  reason?: string;
  wallMs: number;
  billedMs?: number;
  cores?: number;
  peakRamGb?: number | null;
  usd: number;
  cu: number;
  planH: number;
  exitCode: number | null;
}

export interface DailyComputeTrend {
  day: string;
  byProject: Record<string, number>;
  byPlace: Record<string, number>;
  totalHours: number;
  jobs: number;
}

export interface CommandTimingTrend {
  repo: string;
  sig: string;
  placeClass: string;
  runs: number;
  p50Ms: number;
  p90Ms: number;
  p99Ms: number;
  lastMs: number;
  recentMs: number[];
}

export interface ResourceSegment {
  placeId: string;
  label: string;
  inUse: number;
  free: number;
  heldForOwner: number;
}

export interface ResourceTotals {
  total: number;
  inUse: number;
  free: number;
  heldForOwner: number;
  segments: ResourceSegment[];
}

export interface PoolSnapshotInput {
  updatedAt?: string;
  places?: Array<Partial<PoolPlaceSummary> & { id: string }>;
  expiring?: Array<Partial<ExpiringBalance> & { id: string }>;
  capabilities?: Record<string, NodeCapabilities>;
  jobs?: Array<Partial<FinishedJobRecord> & { ts: string; cmd: string; place: string; wallMs: number }>;
}

export interface PoolTrendsResponse {
  days: DailyComputeTrend[];
  byProjectTotals: Array<{ project: string; hours: number; jobs: number }>;
  byPlaceTotals: Array<{ place: string; hours: number; jobs: number }>;
  topCommands: CommandTimingTrend[];
  totalJobs30d: number;
  totalHours30d: number;
}

export interface QueueState {
  jobs: QueueJob[];
  summary: QueueSummary;
}

export interface PoolSummaryResponse {
  hubUrl: string;
  joinToken: string;
  generatedAt: string;
  snapshotUpdatedAt: string | null;
  hasLiveSnapshot: boolean;
  resources: {
    cpu: ResourceTotals;
    ram: ResourceTotals;
    vram: ResourceTotals;
  };
  expiring: ExpiringBalance[];
  runningJobs: PoolRunningJob[];
  recentJobs: FinishedJobRecord[];
  recentEvents?: ProcessEventRecord[];
  places: PoolPlaceSummary[];
  fleetNodes: FleetNode[];
  trends: PoolTrendsResponse;
  /** Admin only (never in a View session's state). */
  routing?: RoutingPolicy;
  guardPolicy?: GuardPolicy;
  guardMetrics?: GuardMetricsSnapshot | null;
  queue?: QueueState;
  gpuLeases?: GpuServiceLease[];
}

export interface FleetSnapshot {
  hubUrl: string;
  joinToken: string;
  nodes: FleetNode[];
  queue?: QueueState;
  gpuLeases?: GpuServiceLease[];
}

export function defaultLimits(hw: NodeHardware): NodeLimits {
  const maxCores = Math.max(1, Math.floor(hw.cores * 0.5));
  const maxRamGb = Math.max(1, Math.floor(hw.ramTotalGb * 0.4));
  const maxDiskGb = Math.min(50, Math.max(5, Math.floor(hw.diskTotalGb * 0.1)));
  const minFreeDiskGb = Math.min(30, Math.max(10, Math.floor(hw.diskTotalGb * 0.1)));
  const hasGpu = Boolean(hw.gpuName && hw.vramTotalGb > 0);
  const maxVramGb = hasGpu ? Math.max(1, Math.floor(hw.vramTotalGb * 0.75)) : 0;
  return {
    enabled: true,
    maxCores,
    maxRamGb,
    maxDiskGb,
    minFreeDiskGb,
    gpuMode: hasGpu ? "idle" : "off",
    maxVramGb,
    maxGpuTempC: GPU_TEMP_RANGE.default,
    maxCpuPct: CPU_PCT_RANGE.default,
  };
}

/**
 * A machine that exists for the fleet (a rented server, `compute node add --dedicated`): every core, 100% of the CPU, the
 * RAM less the OS's share (10%, at least 2 GB), half the disk for workspaces. defaultLimits is for a person's own PC.
 */
export function dedicatedLimits(hw: NodeHardware): NodeLimits {
  const ram = Math.floor(hw.ramTotalGb);
  return {
    ...defaultLimits(hw),
    explicitCores: true,
    explicitRamGb: true,
    maxCores: Math.max(1, Math.floor(hw.cores)),
    maxRamGb: Math.max(1, ram - Math.max(2, Math.ceil(hw.ramTotalGb * 0.1))),
    maxDiskGb: Math.max(5, Math.floor(hw.diskTotalGb * 0.5)),
    maxCpuPct: 100,
  };
}

export function clampLimits(patch: Partial<NodeLimits>, hw: NodeHardware, current?: NodeLimits): NodeLimits {
  // Nodes stored before a slider existed get its default.
  const base = { ...defaultLimits(hw), ...(current ?? {}) };
  const num = (v: unknown, fallback: number, min: number, max: number) => {
    const n = typeof v === "number" && Number.isFinite(v) ? v : fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
  };
  const hasGpu = Boolean(hw.gpuName && hw.vramTotalGb > 0);
  const gpuModeRaw = patch.gpuMode ?? base.gpuMode;
  const gpuMode: GpuMode = !hasGpu
    ? "off"
    : gpuModeRaw === "off" || gpuModeRaw === "idle" || gpuModeRaw === "always"
      ? gpuModeRaw
      : base.gpuMode;

  // Picking a profile fills in its sliders; a slider sent alongside it wins.
  const movedSlider = ["maxCpuPct", "maxRamPct", "maxGpuPct", "autoPauseOnGame"].some((k) => patch[k as keyof NodeLimits] !== undefined);
  const profile = patch.profile && LIMIT_PROFILES.includes(patch.profile)
    ? patch.profile
    : movedSlider && base.profile ? "custom" : base.profile;
  const preset = patch.profile && patch.profile !== "custom" && LIMIT_PROFILES.includes(patch.profile) ? PROFILE_PRESETS[patch.profile] : null;
  const p: Partial<NodeLimits> = preset ? { ...preset, ...stripUndefined(patch) } : patch;
  const optPct = (v: unknown, cur: number | undefined, min: number, max: number) =>
    v === undefined ? cur : typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : cur;
  const maxRamPct = optPct(p.maxRamPct, base.maxRamPct, RAM_PCT_RANGE.min, RAM_PCT_RANGE.max);
  const maxGpuPct = optPct(p.maxGpuPct, base.maxGpuPct, GPU_PCT_RANGE.min, GPU_PCT_RANGE.max);
  const autoPauseOnGame = typeof p.autoPauseOnGame === "boolean" ? p.autoPauseOnGame : base.autoPauseOnGame;
  const explicitCores = Number.isFinite(patch.maxCores) || base.explicitCores === true;
  const explicitRamGb = Number.isFinite(patch.maxRamGb) || base.explicitRamGb === true;

  return {
    // Fields older nodes never had stay absent, so their stored JSON and the wire are unchanged.
    ...(maxRamPct !== undefined ? { maxRamPct } : {}),
    ...(maxGpuPct !== undefined ? { maxGpuPct } : {}),
    ...(profile !== undefined ? { profile } : {}),
    ...(autoPauseOnGame !== undefined ? { autoPauseOnGame } : {}),
    ...(explicitCores ? { explicitCores } : {}),
    ...(explicitRamGb ? { explicitRamGb } : {}),
    enabled: typeof patch.enabled === "boolean" ? patch.enabled : base.enabled,
    maxCores: num(patch.maxCores, base.maxCores, 0, Math.max(1, Math.floor(hw.cores))),
    maxRamGb: num(patch.maxRamGb, base.maxRamGb, 0, Math.max(1, Math.floor(hw.ramTotalGb))),
    maxDiskGb: num(patch.maxDiskGb, base.maxDiskGb, 0, Math.max(1, Math.floor(hw.diskTotalGb))),
    minFreeDiskGb: num(patch.minFreeDiskGb, base.minFreeDiskGb, 5, Math.max(5, Math.floor(hw.diskTotalGb * 0.8))),
    gpuMode,
    maxVramGb: hasGpu ? num(patch.maxVramGb, base.maxVramGb, 0, Math.max(1, Math.floor(hw.vramTotalGb))) : 0,
    maxGpuTempC: num(patch.maxGpuTempC, base.maxGpuTempC, GPU_TEMP_RANGE.min, GPU_TEMP_RANGE.max),
    maxCpuPct: num(p.maxCpuPct, base.maxCpuPct, CPU_PCT_RANGE.min, CPU_PCT_RANGE.max),
  };
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

export function checkNodeAllowance(
  node: Pick<FleetNode, "online" | "limits" | "telemetry" | "hardware">,
  req: { kind: "cpu" | "gpu"; needRamGb?: number; needDiskGb?: number }
): { allowed: boolean; reason: string } {
  if (!node.online) return { allowed: false, reason: "machine is offline" };
  if (!node.limits.enabled) return { allowed: false, reason: "paused by owner" };
  if (node.limits.maxCores < 1) return { allowed: false, reason: "CPU slider is set to 0 cores" };
  if (req.kind === "cpu" && node.limits.maxCpuPct === 0) return { allowed: false, reason: "CPU slider is at 0%" };
  const ramGb = effectiveRamGb(node.limits, node.hardware.ramTotalGb);
  if (ramGb < 1) return { allowed: false, reason: "RAM slider is set to 0 GB" };
  if (req.needRamGb && ramGb < req.needRamGb) {
    return { allowed: false, reason: `needs ${req.needRamGb} GB RAM, slider allows ${ramGb} GB` };
  }
  const t = node.telemetry;
  if (node.limits.autoPauseOnGame && t?.activeGame) {
    return { allowed: false, reason: `paused while ${t.activeGame} is running` };
  }
  if (t) {
    if (t.diskFreeGb < node.limits.minFreeDiskGb) {
      return { allowed: false, reason: `disk free (${t.diskFreeGb} GB) below owner's ${node.limits.minFreeDiskGb} GB floor` };
    }
    if (node.limits.maxDiskGb > 0 && t.workspaceUsedGb >= node.limits.maxDiskGb) {
      return { allowed: false, reason: `workspace (${t.workspaceUsedGb} GB) reached owner's ${node.limits.maxDiskGb} GB slider` };
    }
  }
  if (req.kind === "gpu") {
    if (!node.hardware.gpuName || node.limits.gpuMode === "off" || effectiveVramGb(node.limits, node.hardware.vramTotalGb) < 1) {
      return { allowed: false, reason: "GPU slider is turned off on this machine" };
    }
    if (node.limits.gpuMode === "idle" && t?.activeGame) {
      return { allowed: false, reason: `GPU paused while ${t.activeGame} is running` };
    }
    if (node.limits.gpuMode === "idle" && t && t.gpuUtilPct >= 35) {
      return { allowed: false, reason: `GPU is busy (${t.gpuUtilPct}%) and set to Idle only` };
    }
    const maxT = node.limits.maxGpuTempC ?? GPU_TEMP_RANGE.default;
    if (t?.gpuTempC != null && t.gpuTempC >= maxT) {
      return { allowed: false, reason: `GPU at ${t.gpuTempC} °C, at or over the owner's ${maxT} °C limit` };
    }
  }
  return { allowed: true, reason: "within owner's allowed sliders" };
}

// ── Routing priority (owner's order of places for CPU and GPU jobs) ──────────

/**
 * Machine routing priority: which place `compute run` tries first, per job kind. Keys are stable place keys:
 * "vps", "boat", "instabox", "colab", "gcp", "pc", "fleet:<nodeId>". An empty order means the built-in order; keys missing from an
 * order follow the ranked ones in built-in order (mergeRoutingOrder), still ahead of the owner's PC when left last.
 * This is routing order only: it never touches OS process priority.
 */
export interface RoutingPolicy {
  cpuOrder: string[];
  gpuOrder: string[];
  /** Places never used for any pool job until switched back on. */
  disabled: string[];
  updatedAt: string;
}

export const ROUTING_FIXED_KEYS = ["vps", "boat", "instabox", "colab", "gcp", "pc"] as const;
const ROUTING_KEY_RE = /^(?:vps|boat|instabox|colab|gcp|pc|fleet:[\x21-\x7e]{1,80})$/;
export const ROUTING_MAX_KEYS = 64;

export function isRoutingKey(k: unknown): k is string {
  return typeof k === "string" && ROUTING_KEY_RE.test(k);
}

export function defaultRoutingPolicy(): RoutingPolicy {
  return { cpuOrder: [], gpuOrder: [], disabled: [], updatedAt: new Date(0).toISOString() };
}

/**
 * Built-in order (place.mjs applyRouting): CPU = VPS, Boat (prepaid plan hours), InstaBox, fleet, Colab,
 * Owner's PC when idle, GCP; GPU = Colab, fleet, GCP, Owner's PC (only when asked).
 */
export function defaultRoutingKeys(kind: "cpu" | "gpu", fleetKeys: string[]): string[] {
  return kind === "cpu" ? ["vps", "boat", "instabox", ...fleetKeys, "colab", "pc", "gcp"] : ["colab", ...fleetKeys, "gcp", "pc"];
}

/**
 * The full order: owner's ranked keys first in order, then every unranked place in built-in order; when Owner's PC
 * is left last, unranked places (a machine that joined since) still go before it. Same rule as tools/compute-pool/place.mjs
 * mergeRoutingOrder (compute.tests.mjs checks they agree).
 */
export function mergeRoutingOrder(defaults: string[], order: string[]): string[] {
  const known = new Set(defaults);
  const ranked: string[] = [];
  for (const k of order) if (known.has(k) && !ranked.includes(k)) ranked.push(k);
  const rest = defaults.filter((k) => !ranked.includes(k));
  return ranked.at(-1) === "pc" ? [...ranked.slice(0, -1), ...rest, "pc"] : [...ranked, ...rest];
}

/** Validates a PUT /api/routing body: arrays of known-shape keys, deduplicated; anything else is an error (400). */
export function normalizeRoutingPolicy(raw: unknown, nowIso = new Date().toISOString()): { policy: RoutingPolicy } | { error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "Send a JSON object" };
  const r = raw as Record<string, unknown>;
  for (const k of Object.keys(r)) {
    if (!["cpuOrder", "gpuOrder", "disabled", "updatedAt"].includes(k)) return { error: `Unknown field ${k}` };
  }
  const list = (name: "cpuOrder" | "gpuOrder" | "disabled"): string[] | string => {
    const v = r[name];
    if (v === undefined) return [];
    if (!Array.isArray(v)) return `${name} must be a list of place keys`;
    if (v.length > ROUTING_MAX_KEYS) return `${name} has more than ${ROUTING_MAX_KEYS} places`;
    const bad = v.find((k) => !isRoutingKey(k) || isRetiredSandboxKey(k));
    if (bad !== undefined) return `${name}: "${String(bad).slice(0, 40)}" is not a place (use vps, boat, instabox, fleet:<id>, colab, gcp, pc)`;
    return [...new Set(v as string[])];
  };
  const cpuOrder = list("cpuOrder");
  const gpuOrder = list("gpuOrder");
  const disabled = list("disabled");
  for (const x of [cpuOrder, gpuOrder, disabled]) if (typeof x === "string") return { error: x };
  return { policy: { cpuOrder: cpuOrder as string[], gpuOrder: gpuOrder as string[], disabled: disabled as string[], updatedAt: nowIso } };
}

// ── Host Guard & Spillover Dials (live policy + real measurements) ───────────

export type NormalizerMode = "off" | "log-only" | "active";

export interface GuardHostDials {
  /** OS-enforced CPU hard-cap % (30..100; 100 = uncapped). */
  cpuCapPct: number;
  /** OS-enforced RAM ceiling % (30..100; 100 = uncapped). */
  ramCapPct: number;
  /** Host CPU % where fluid spillover starts (40..100; 100 = spillover off). */
  spillCpuPct: number;
  /** Host RAM % where fluid spillover starts (40..100; 100 = spillover off). */
  spillRamPct: number;
  /** Compiler/runtime parallelism ratio % of host cores (25..100; 100 = uncapped). */
  threadCapPct: number;
}

export interface GuardPolicy {
  normalizerMode: NormalizerMode;
  hosts: Record<string, GuardHostDials>;
  /** Command prefixes/patterns pinned local (never spilled or normalized). */
  pinnedLocal: string[];
  updatedAt: string;
}

export interface GuardPlaceLatency {
  place: string;
  jobs: number;
  failed: number;
  envFailed: number;
  syncP50Ms: number | null;
  wallP50Ms: number | null;
  wallP95Ms: number | null;
}

export interface GuardAuditRow {
  ts: string;
  event: "os-clamp" | "spillover" | "os-normalize" | "env-failure";
  host: string;
  place: string;
  cmd: string;
  normalizedCmd?: string | null;
  changes?: string[];
  reason?: string | null;
  wallMs?: number | null;
  exit?: number | null;
}

export interface GuardCalibrationPoint {
  capPct: number;
  actualHostCpuPct: number;
  wakeP99Ms: number | null;
  droppedFrames: number | null;
  wallS: number;
}

export interface GuardMetricsSnapshot {
  updatedAt: string;
  windowHours: number;
  totalJobs: number;
  clampedCount: number;
  spilledCount: number;
  normalizedCount: number;
  envFailCount: number;
  hostLoads: Record<string, {
    host: string;
    platform: string;
    cores: number;
    cpuPct: number | null;
    ramUsedPct: number | null;
    wakeP99Ms?: number | null;
    droppedFrames?: number | null;
    enforcedCpuCapPct?: number | null;
    enforcedRamCapMb?: number | null;
    at: number;
  }>;
  byPlace: GuardPlaceLatency[];
  recentAudit: GuardAuditRow[];
  calibration?: {
    host: string;
    at: string;
    points: GuardCalibrationPoint[];
    spilloverMs?: Record<string, number>;
  } | null;
}

export const GUARD_HOST_KEY_RE = /^[a-z0-9:_-]{1,64}$/i;
export const GUARD_NORMALIZER_MODES: readonly NormalizerMode[] = ["off", "log-only", "active"];

export function defaultGuardHostDials(host = "pc"): GuardHostDials {
  if (host === "pc") return { cpuCapPct: 70, ramCapPct: 60, spillCpuPct: 70, spillRamPct: 75, threadCapPct: 60 };
  if (host === "cloud") return { cpuCapPct: 70, ramCapPct: 75, spillCpuPct: 100, spillRamPct: 100, threadCapPct: 60 };
  return { cpuCapPct: 70, ramCapPct: 75, spillCpuPct: 70, spillRamPct: 75, threadCapPct: 60 };
}

export function defaultGuardPolicy(): GuardPolicy {
  return {
    normalizerMode: "active",
    hosts: {
      pc: defaultGuardHostDials("pc"),
      vps: defaultGuardHostDials("vps"),
      [POOL_BOX]: defaultGuardHostDials(POOL_BOX),
      cloud: defaultGuardHostDials("cloud"),
    },
    pinnedLocal: [],
    updatedAt: new Date(0).toISOString(),
  };
}

/** Validates a PUT /api/guard-policy body; merges missing hosts cleanly with defaults. A host key spelled with a machine's real name (`roles`) becomes its role. */
export function normalizeGuardPolicy(raw: unknown, nowIso = new Date().toISOString(), roles: MachineRoles = {}): { policy: GuardPolicy } | { error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "Send a JSON object" };
  const r = raw as Record<string, unknown>;
  for (const k of Object.keys(r)) {
    if (!["normalizerMode", "hosts", "pinnedLocal", "updatedAt"].includes(k)) return { error: `Unknown field ${k}` };
  }
  const base = defaultGuardPolicy();
  const mode = r.normalizerMode === undefined ? base.normalizerMode : r.normalizerMode;
  if (typeof mode !== "string" || !GUARD_NORMALIZER_MODES.includes(mode as NormalizerMode)) {
    return { error: `normalizerMode must be one of ${GUARD_NORMALIZER_MODES.join(", ")}` };
  }
  const hosts: Record<string, GuardHostDials> = { ...base.hosts };
  if (r.hosts !== undefined) {
    if (!r.hosts || typeof r.hosts !== "object" || Array.isArray(r.hosts)) return { error: "hosts must be an object keyed by host" };
    const entries = Object.entries(r.hosts as Record<string, unknown>);
    if (entries.length > 32) return { error: "Too many host entries (max 32)" };
    const clampInt = (v: unknown, lo: number, hi: number, fallback: number, name: string): number | string => {
      if (v === undefined) return fallback;
      const n = Number(v);
      if (!Number.isFinite(n)) return `${name} must be a number`;
      return Math.max(lo, Math.min(hi, Math.round(n)));
    };
    for (const [rawKey, hv] of entries) {
      if (!GUARD_HOST_KEY_RE.test(rawKey)) return { error: `Invalid host key "${rawKey.slice(0, 40)}"` };
      const hk = canonicalHostKey(rawKey, roles);
      if (!hv || typeof hv !== "object" || Array.isArray(hv)) return { error: `hosts.${hk} must be an object` };
      const d = hv as Record<string, unknown>;
      const fb = hosts[hk] ?? defaultGuardHostDials(hk);
      const cpuCapPct = clampInt(d.cpuCapPct, 30, 100, fb.cpuCapPct, `${hk}.cpuCapPct`);
      const ramCapPct = clampInt(d.ramCapPct, 30, 100, fb.ramCapPct, `${hk}.ramCapPct`);
      const spillCpuPct = clampInt(d.spillCpuPct, 40, 100, fb.spillCpuPct, `${hk}.spillCpuPct`);
      const spillRamPct = clampInt(d.spillRamPct, 40, 100, fb.spillRamPct, `${hk}.spillRamPct`);
      const threadCapPct = clampInt(d.threadCapPct, 25, 100, fb.threadCapPct, `${hk}.threadCapPct`);
      for (const x of [cpuCapPct, ramCapPct, spillCpuPct, spillRamPct, threadCapPct]) if (typeof x === "string") return { error: x };
      hosts[hk] = {
        cpuCapPct: cpuCapPct as number,
        ramCapPct: ramCapPct as number,
        spillCpuPct: spillCpuPct as number,
        spillRamPct: spillRamPct as number,
        threadCapPct: threadCapPct as number,
      };
    }
  }
  let pinnedLocal: string[] = [];
  if (r.pinnedLocal !== undefined) {
    if (!Array.isArray(r.pinnedLocal)) return { error: "pinnedLocal must be an array of command strings" };
    if (r.pinnedLocal.length > 100) return { error: "pinnedLocal exceeds 100 entries" };
    pinnedLocal = [...new Set(r.pinnedLocal.map((x) => String(x ?? "").trim()).filter((x) => x.length > 0 && x.length <= 200))];
  }
  return { policy: { normalizerMode: mode as NormalizerMode, hosts, pinnedLocal, updatedAt: nowIso } };
}

// ── Guest Give / View (6-digit codes) ────────────────────────────────────────

export type InviteKind = "give" | "view";

/** What a View code lets a guest see. Anything not switched on is stripped by the hub, not hidden by the page. */
export interface ViewScope {
  /** Pool place ids ("pc", "vps", "fleet:<nodeId>", "boat", "colab", "gcp") or "all". */
  machines: string[] | "all";
  showHardware: boolean;
  showLiveUsage: boolean;
  showPaidBalances: boolean;
  showActivity: boolean;
  showCosts: boolean;
  showCommands: boolean;
  /** How long a redeemed View session lasts, in hours (1..168, default 24). */
  sessionTtlHours?: number;
}

export const VIEW_TTL_HOURS = { min: 1, max: 168, default: 24 } as const;
export const VIEW_SCOPE_FLAGS = ["showHardware", "showLiveUsage", "showPaidBalances", "showActivity", "showCosts", "showCommands"] as const;

/** Coerces untrusted input to a ViewScope: unknown flags are off, machines must be short plain ids. */
export function normalizeViewScope(raw: unknown): ViewScope {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const machines = r.machines === "all"
    ? "all"
    : Array.isArray(r.machines)
      ? [...new Set(r.machines.filter((m): m is string => typeof m === "string" && /^[A-Za-z0-9:._-]{1,80}$/.test(m)))].slice(0, 50)
      : [];
  const ttl = typeof r.sessionTtlHours === "number" && Number.isFinite(r.sessionTtlHours)
    ? Math.min(VIEW_TTL_HOURS.max, Math.max(VIEW_TTL_HOURS.min, Math.round(r.sessionTtlHours)))
    : VIEW_TTL_HOURS.default;
  return {
    machines,
    showHardware: r.showHardware === true,
    showLiveUsage: r.showLiveUsage === true,
    showPaidBalances: r.showPaidBalances === true,
    showActivity: r.showActivity === true,
    showCosts: r.showCosts === true,
    showCommands: r.showCommands === true,
    sessionTtlHours: ttl,
  };
}

/** A code the owner made that nobody has redeemed yet. */
export interface InviteCodeInfo {
  id: string;
  kind: InviteKind;
  code: string;
  createdAt: string;
  expiresAt: string;
  label: string | null;
  scope?: ViewScope;
}

/** A machine that joined with a Give code (its token works only for that one machine). */
export interface GiveGrantInfo {
  id: string;
  label: string;
  nodeId: string | null;
  online: boolean;
  createdAt: string;
}

/** A browser that redeemed a View code. */
export interface ViewSessionInfo {
  id: string;
  scope: ViewScope;
  createdAt: string;
  expiresAt: string;
}

export interface InvitesResponse {
  codes: InviteCodeInfo[];
  grants: GiveGrantInfo[];
  sessions: ViewSessionInfo[];
}

/** "Allow resource usage" pairing (hub logic: worker/pair.ts). */
export interface PairHardware {
  cpuModel?: string;
  cores?: number;
  ramTotalGb?: number;
  gpuName?: string;
  vramTotalGb?: number;
}

/** Minimum and maximum duration (seconds) for an unsandboxed host-access grant (1 min .. 8 hours; never indefinite). */
export const HOST_ACCESS_MIN_SEC = 60;
export const HOST_ACCESS_MAX_SEC = 8 * 3600;

/** Active or cleared time-boxed unsandboxed host-access grant on a paired PC. */
export interface HostAccessGrant {
  enabled: boolean;
  expiresAt: string | null;
  autoRevoke: boolean;
}

/** POST /api/pair/mint (admin): a 2-minute, single-use code that 3 wrong tries burn. */
export interface PairMintResponse {
  code: string;
  expiresAt: string;
  ttlSeconds: number;
  maxAttempts: number;
}

/** POST /api/pair/redeem: the friend's own device token; the hub keeps only its SHA-256. */
export interface PairRedeemResponse {
  deviceId: string;
  deviceToken: string;
  hubUrl: string;
  label: string;
  hostAccessExpiresAt?: string | null;
  hostAccessAutoRevoke?: boolean;
}

/** GET /api/pair/devices (admin): one paired friend PC, never its token or hash. */
export interface PairedDeviceInfo {
  deviceId: string;
  label: string;
  createdAt: string;
  online: boolean;
  hardware?: PairHardware;
  hostAccessExpiresAt?: string | null;
  hostAccessAutoRevoke?: boolean;
}

export type MeResponse =
  | { role: "admin"; email: string }
  | { role: "viewer"; viewId: string; scope: ViewScope; expiresAt: string }
  | { role: "guest" };

/** One machine as a View session sees it; each block is present only when its flag is on. */
export interface ViewMachine {
  id: string;
  label: string;
  kind: PlaceKind;
  online: boolean;
  hardware?: {
    platform: string;
    cores: number;
    ramTotalGb: number;
    gpuName: string | null;
    vramTotalGb: number;
    diskTotalGb: number | null;
  };
  live?: {
    status: PlaceStatus;
    statusDetail: string;
    cpuPct: number | null;
    cpuTempC: number | null;
    gpuUtilPct: number | null;
    gpuTempC: number | null;
    ramFreeGb: number;
    diskFreeGb: number | null;
    loadHistory: number[];
    updatedAt: string | null;
  };
  /** Billing text (e.g. "$0.42/h"); only with showCosts. */
  cost?: string;
  activity?: Array<{
    ts: string;
    phase: ProcessEventRecord["phase"];
    kind: ProcessEventRecord["kind"];
    durationMs: number | null;
    exitCode: number | null;
    repo?: string | null;
    cmd?: string | null;
  }>;
  running?: Array<{ name: string; kind: string; startedAt: string; cmd?: string }>;
}

export interface ViewStateResponse {
  generatedAt: string;
  expiresAt: string;
  scope: ViewScope;
  machines: ViewMachine[];
  /** Expiring paid credits; only with showPaidBalances. */
  balances?: Array<{ label: string; unit: ExpiringBalance["unit"]; remaining: number; deadlineIso: string; daysLeft: number }>;
}

// ── Server catalog (hosting offers we researched, compared against the owner's current VPS) ──────────────────────

export type ServerOfferKind = "bare-metal" | "dedicated-vcpu" | "shared-vps" | "gpu";
export type ServerOfferRegion = "us-east" | "us-central" | "canada-east" | "us-west" | "europe";
export type ServerOfferStock = "current" | "in-stock" | "hdd-only" | "out-of-stock" | "watching";

/** One hosting offer. Same shape as tools/compute-pool/server-catalog-seed.json; the hub keeps it under `catalog:<id>`. */
export interface ServerOffer {
  id: string;
  provider: string;
  plan: string;
  kind: ServerOfferKind;
  region: ServerOfferRegion;
  city: string;
  pingMs: number | null;
  pingMeasured?: boolean;
  cpu: string;
  cores: number;
  threads: number;
  boostGhz: number | null;
  ramGb: number;
  ramEcc?: boolean;
  storage: string;
  nvme: boolean;
  bandwidth: string;
  monthlyUsd: number;
  setupUsd: number;
  billingTerm?: string;
  stock: ServerOfferStock;
  url: string;
  notes: string;
  tags: string[];
  checkedAt: string;
  isCurrent?: boolean;
}

export const SERVER_OFFER_KINDS: readonly ServerOfferKind[] = ["bare-metal", "dedicated-vcpu", "shared-vps", "gpu"];
export const SERVER_OFFER_REGIONS: readonly ServerOfferRegion[] = ["us-east", "us-central", "canada-east", "us-west", "europe"];
export const SERVER_OFFER_STOCKS: readonly ServerOfferStock[] = ["current", "in-stock", "hdd-only", "out-of-stock", "watching"];
export const CATALOG_MAX_OFFERS = 500;
const OFFER_ID_RE = /^[a-z0-9][a-z0-9-]{0,79}$/;
const OFFER_FIELDS = new Set<string>([
  "id", "provider", "plan", "kind", "region", "city", "pingMs", "pingMeasured", "cpu", "cores", "threads", "boostGhz", "ramGb",
  "ramEcc", "storage", "nvme", "bandwidth", "monthlyUsd", "setupUsd", "billingTerm", "stock", "url", "notes", "tags", "checkedAt",
  "isCurrent",
]);

/** A stable id from provider + plan: "Hetzner" + "AX42" -> "hetzner-ax42". */
export function offerSlug(provider: string, plan: string): string {
  return `${provider}-${plan}`
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/, "");
}

/**
 * Validates one offer for the hub (POST /api/catalog, PATCH merged onto the saved one, import). Unknown fields, a bad enum,
 * a non-https URL or a number out of range is an error (400). Missing optional bits get plain defaults: id from
 * provider + plan, threads = cores, setup $0, no notes/tags, stock "watching", checkedAt today.
 */
export function normalizeServerOffer(raw: unknown, nowIso = new Date().toISOString()): { offer: ServerOffer } | { error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "Send an offer as a JSON object" };
  const r = raw as Record<string, unknown>;
  for (const k of Object.keys(r)) if (!OFFER_FIELDS.has(k)) return { error: `Unknown field ${k}` };

  const text = (name: string, max: number, required: boolean): string | { error: string } => {
    const v = r[name];
    if (v === undefined || v === null || v === "") return required ? { error: `${name} is required` } : "";
    if (typeof v !== "string") return { error: `${name} must be text` };
    const t = v.trim();
    if (required && !t) return { error: `${name} is required` };
    if (t.length > max) return { error: `${name} is longer than ${max} characters` };
    return t;
  };
  const num = (name: string, min: number, max: number, opts: { int?: boolean; nullable?: boolean; fallback?: number } = {}): number | null | { error: string } => {
    const v = r[name];
    if (v === undefined || v === null || v === "") {
      if (opts.nullable) return null;
      if (opts.fallback !== undefined) return opts.fallback;
      return { error: `${name} is required` };
    }
    const n = typeof v === "string" ? Number(v) : v;
    if (typeof n !== "number" || !Number.isFinite(n)) return { error: `${name} must be a number` };
    if (opts.int && !Number.isInteger(n)) return { error: `${name} must be a whole number` };
    if (n < min || n > max) return { error: `${name} must be between ${min} and ${max}` };
    return n;
  };
  const bool = (name: string): boolean | undefined | { error: string } => {
    const v = r[name];
    if (v === undefined || v === null) return undefined;
    if (typeof v !== "boolean") return { error: `${name} must be true or false` };
    return v;
  };
  const oneOf = <T extends string>(name: string, allowed: readonly T[], fallback?: T): T | { error: string } => {
    const v = r[name] ?? fallback;
    if (typeof v !== "string" || !allowed.includes(v as T)) return { error: `${name} must be one of ${allowed.join(", ")}` };
    return v as T;
  };
  const isErr = (x: unknown): x is { error: string } => typeof x === "object" && x !== null && "error" in x;

  const provider = text("provider", 80, true);
  const plan = text("plan", 80, true);
  const kind = oneOf("kind", SERVER_OFFER_KINDS);
  const region = oneOf("region", SERVER_OFFER_REGIONS);
  const city = text("city", 80, true);
  const pingMs = num("pingMs", 0, 1000, { nullable: true });
  const pingMeasured = bool("pingMeasured");
  const cpu = text("cpu", 120, true);
  const cores = num("cores", 1, 1024, { int: true });
  const threads = num("threads", 1, 2048, { int: true, fallback: typeof r.cores === "number" ? r.cores : undefined });
  const boostGhz = num("boostGhz", 0.1, 10, { nullable: true });
  const ramGb = num("ramGb", 0.5, 16384);
  const ramEcc = bool("ramEcc");
  const storage = text("storage", 120, true);
  const nvme = bool("nvme");
  const bandwidth = text("bandwidth", 120, false);
  const monthlyUsd = num("monthlyUsd", 0, 100_000);
  const setupUsd = num("setupUsd", 0, 100_000, { fallback: 0 });
  const billingTerm = text("billingTerm", 40, false);
  const stock = oneOf("stock", SERVER_OFFER_STOCKS, "watching");
  const notes = text("notes", 2000, false);
  const isCurrent = bool("isCurrent");
  for (const x of [provider, plan, kind, region, city, pingMs, pingMeasured, cpu, cores, threads, boostGhz, ramGb, ramEcc, storage, nvme, bandwidth, monthlyUsd, setupUsd, billingTerm, stock, notes, isCurrent]) {
    if (isErr(x)) return x;
  }

  const urlText = text("url", 500, true);
  if (isErr(urlText)) return urlText;
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(urlText);
  } catch {
    return { error: "url must be a full https:// link" };
  }
  if (parsedUrl.protocol !== "https:") return { error: "url must start with https://" };

  let tags: string[] = [];
  if (r.tags !== undefined && r.tags !== null) {
    if (!Array.isArray(r.tags)) return { error: "tags must be a list of words" };
    if (r.tags.length > 20) return { error: "tags has more than 20 entries" };
    for (const t of r.tags) if (typeof t !== "string" || !t.trim() || t.trim().length > 40) return { error: "each tag must be 1-40 characters of text" };
    tags = [...new Set((r.tags as string[]).map((t) => t.trim()))];
  }

  let checkedAt = nowIso.slice(0, 10);
  if (r.checkedAt !== undefined && r.checkedAt !== null && r.checkedAt !== "") {
    if (typeof r.checkedAt !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(r.checkedAt) || Number.isNaN(Date.parse(r.checkedAt))) {
      return { error: "checkedAt must be a date like 2026-12-09" };
    }
    checkedAt = r.checkedAt.trim();
  }

  let id = r.id;
  if (id === undefined || id === null || id === "") id = offerSlug(provider as string, plan as string);
  if (typeof id !== "string" || !OFFER_ID_RE.test(id)) return { error: "id must be lowercase letters, digits and dashes (1-80)" };

  const offer: ServerOffer = {
    id,
    provider: provider as string,
    plan: plan as string,
    kind: kind as ServerOfferKind,
    region: region as ServerOfferRegion,
    city: city as string,
    pingMs: pingMs as number | null,
    cpu: cpu as string,
    cores: cores as number,
    threads: threads as number,
    boostGhz: boostGhz as number | null,
    ramGb: ramGb as number,
    storage: storage as string,
    nvme: (nvme as boolean | undefined) ?? false,
    bandwidth: bandwidth as string,
    monthlyUsd: monthlyUsd as number,
    setupUsd: setupUsd as number,
    stock: stock as ServerOfferStock,
    url: parsedUrl.toString(),
    notes: notes as string,
    tags,
    checkedAt,
  };
  if (pingMeasured !== undefined) offer.pingMeasured = pingMeasured as boolean;
  if (ramEcc !== undefined) offer.ramEcc = ramEcc as boolean;
  if (billingTerm) offer.billingTerm = billingTerm as string;
  if (isCurrent) offer.isCurrent = true;
  return { offer };
}

/** POST /api/catalog/import body: `{ offers, replace? }` or a bare array. Every offer must pass; any error names its index. */
export function normalizeCatalogImport(raw: unknown, nowIso = new Date().toISOString()): { offers: ServerOffer[]; replace: boolean } | { error: string } {
  const body = Array.isArray(raw) ? { offers: raw } : raw;
  if (!body || typeof body !== "object") return { error: "Send { offers: [...] } or a list of offers" };
  const b = body as Record<string, unknown>;
  if (!Array.isArray(b.offers)) return { error: "offers must be a list" };
  if (b.replace !== undefined && typeof b.replace !== "boolean") return { error: "replace must be true or false" };
  if (b.offers.length > CATALOG_MAX_OFFERS) return { error: `more than ${CATALOG_MAX_OFFERS} offers` };
  const offers: ServerOffer[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < b.offers.length; i++) {
    const r = normalizeServerOffer(b.offers[i], nowIso);
    if ("error" in r) return { error: `offers[${i}]: ${r.error}` };
    if (seen.has(r.offer.id)) return { error: `offers[${i}]: id ${r.offer.id} appears twice` };
    seen.add(r.offer.id);
    offers.push(r.offer);
  }
  if (offers.filter((o) => o.isCurrent).length > 1) return { error: "only one offer can be isCurrent" };
  return { offers, replace: b.replace === true };
}

/** Catalog order the hub returns: the current server first, then cheapest monthly price, then id. */
export function sortCatalog(offers: Iterable<ServerOffer>): ServerOffer[] {
  return [...offers].sort((a, b) => Number(Boolean(b.isCurrent)) - Number(Boolean(a.isCurrent)) || a.monthlyUsd - b.monthlyUsd || a.id.localeCompare(b.id));
}

export interface CatalogResponse {
  offers: ServerOffer[];
}
