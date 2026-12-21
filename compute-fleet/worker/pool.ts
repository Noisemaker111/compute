// Pure pool aggregation for FleetHub: computes unified CPU/RAM/VRAM bars, expiring balance burn pace,
// running/recent jobs, uniform place rows, and 30-day project/command trends from in-memory DO state (0 storage reads).

import { GAME_HOST, mentionsRole } from "../shared/machine-roles";
import type { Lease } from "../shared/lease";
import { nodeCapabilitiesOf } from "../shared/types";
import type {
  CommandTimingTrend,
  DailyComputeTrend,
  ExpiringBalance,
  FinishedJobRecord,
  FleetNode,
  GcpLive,
  NodeCapabilities,
  NodeHardware,
  NodeTelemetry,
  PlaceKind,
  PoolPlaceSummary,
  PoolRunningJob,
  PoolSnapshotInput,
  PoolSummaryResponse,
  PoolTrendsResponse,
  ProcessEventRecord,
  ResourceSegment,
  ResourceTotals,
  TelemetryPoint,
} from "../shared/types";

export const MAX_STORED_JOBS = 250;
export const MAX_LOAD_HISTORY = 24;
const UNDER_USED_SHARE = 0.25;
const COLAB_EXPIRY_DAYS = 90;
const BOAT_DEFAULT_EXPIRY_DAYS = 30;
const GCP_DEFAULT_EXPIRY_DAYS = 365;

export interface StoredPoolSnapshot {
  updatedAt: string;
  places: Record<string, Partial<PoolPlaceSummary> & { id: string }>;
  expiring: Record<string, Partial<ExpiringBalance> & { id: string }>;
  capabilities: Record<string, NodeCapabilities>;
}

export interface StoredDailyRollup {
  byProject: Record<string, number>;
  byPlace: Record<string, number>;
  jobs: number;
}

export interface StoredPoolHistory {
  jobs: FinishedJobRecord[];
  /** Compact 30-day rollups for jobs evicted past MAX_STORED_JOBS so 30-day totals never drop. */
  archivedDays: Record<string, StoredDailyRollup>;
}

export function emptyHistory(): StoredPoolHistory {
  return { jobs: [], archivedDays: {} };
}

export function placeClassOf(place: string): string {
  const head = String(place || "unknown").split(":")[0].toLowerCase().trim();
  return head || "unknown";
}

/** Ordered command -> project rules; the first match wins. Matched against the command plus any decoded inline script. */
const REPO_RULES: Array<[RegExp, string]> = [
  [/\.stress\//, "stress"],
  [/compute-fleet|compute-pool|compute-give|pc-sandbox/i, "compute"],
  [/\bgradlew?\b/i, "gradle"],
  [/llama-server/i, "inference"],
];

/** What a process is when no project shows in its command (pc-sandbox processes, bare agent CLIs, the build cache). */
const PROCESS_OWNER_RULES: Array<[RegExp, string]> = [
  [/\bT3 Code\b/i, "t3-sandbox"],
  [/(?<![\w.-])claude(?:\.exe)?(?![\w-])/i, "claude"],
  [/(?<![\w.-])codex(?:\.exe)?(?![\w-])/i, "codex"],
  [/(?<![\w.-])opencode(?:\.exe)?(?![\w-])/i, "opencode"],
  [/antigravity|(?<![\w.-])agy(?:\.exe)?(?![\w-])/i, "antigravity"],
  [/kache/i, "kache"],
];

const INLINE_SCRIPT_RE = /data:(?:text|application)\/(?:javascript|typescript)(?:;charset=[\w-]+)?;base64,([A-Za-z0-9+/=_-]+)/;

/** Base64-decodes the head (~maxBytes) of an inline `data:text/javascript;base64,...` script in cmd, or "" if none. */
export function decodeInlineScriptHead(cmd: string, maxBytes = 400): string {
  const m = INLINE_SCRIPT_RE.exec(cmd || "");
  if (!m) return "";
  const chars = Math.ceil(maxBytes / 3) * 4;
  let b64 = m[1].replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "").slice(0, chars);
  if (b64.length % 4 === 1) b64 = b64.slice(0, -1);
  try {
    const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
    return bin.replace(/[^\x09\x0a\x0d\x20-\x7e]/g, " ").slice(0, maxBytes);
  } catch {
    return "";
  }
}

/**
 * The project a job belongs to: the explicit repo when given, else the first project the command (or its decoded inline
 * script) names, else what the process is (t3-sandbox / claude / codex / kache...), else `fallback` (default "pool").
 * Never guesses "pool" for an unknown command.
 */
export function cleanRepoName(repo: string | null | undefined, cmd?: string | null, fallback?: string): string {
  const r = typeof repo === "string" ? repo.trim() : "";
  if (r && r !== "-" && r.toLowerCase() !== "unknown") {
    const cleaned = r.replace(/\\/g, "/").replace(/\/+$/, "");
    const seg = cleaned.split("/").pop() || cleaned;
    return seg.slice(0, 48);
  }
  if (cmd) {
    const hay = `${cmd}\n${decodeInlineScriptHead(cmd, 300)}`;
    const project = /[\\/](?:Projects|repos|workspace)[\\/]([\w.-]{1,48})(?:[\\/]|$)/i.exec(hay);
    if (project && project[1] !== "." && project[1] !== "..") return project[1];
    for (const [re, name] of REPO_RULES) if (re.test(hay)) return name;
    for (const [re, name] of PROCESS_OWNER_RULES) if (re.test(hay)) return name;
  }
  return fallback ?? "pool";
}

export type JobCategory = NonNullable<PoolRunningJob["category"]>;

const SHELL_PROCS = new Set([
  "conhost", "openconsole", "cmd", "bash", "sh", "zsh", "dash", "timeout", "tail", "head", "grep", "rg", "ssh", "git", "find",
  "sed", "awk", "cygpath", "cat", "ls", "sleep", "env", "less", "more", "winpty", "winpty-agent", "powershell", "pwsh",
]);
const AGENT_PROCS = /^(?:claude|codex|opencode|antigravity|agy|gemini)$/;
const BUILD_PROCS =
  /^(?:cargo|rustc|rustup|kache|kache-engine|java|javaw|javac|gradle|gradlew|bun|bunx|node|npm|npx|pnpm|yarn|deno|go|python\d?(?:\.\d+)?|py|msbuild|csc|dotnet|cl|link|clang|gcc|g\+\+|cmake|ninja|make|tsc|vite|vitest|esbuild)$/;

function procBase(name: string): string {
  return String(name || "").trim().replace(/^.*[/\\]/, "").toLowerCase().replace(/\.exe$/, "");
}

/** Sorts a process name or command head into agent, build, server, shell or job (PowerShell counts as a shell). */
export function classifyProcess(name: string): JobCategory {
  const raw = String(name || "").trim();
  if (/\bT3 Code\b/i.test(raw)) return "server";
  const base = procBase(raw.split(/\s+/)[0] || raw);
  if (base === "t3" || base === "t3-server") return "server";
  if (AGENT_PROCS.test(base)) return "agent";
  if (SHELL_PROCS.has(base) || base.startsWith("msys2")) return "shell";
  if (BUILD_PROCS.test(base)) return "build";
  return "job";
}

/** pc-sandbox reports each process as "name.exe (409 MB)": its name and MB, or null for any other command. */
export function parseSandboxProcess(cmd: string): { name: string; memoryMb: number } | null {
  const m = /^\s*([^\r\n]+?)\s*\((\d+(?:\.\d+)?)\s*MB\)\s*$/.exec(String(cmd || ""));
  return m ? { name: m[1], memoryMb: Math.round(Number(m[2])) } : null;
}

/** A shell helper (conhost, cmd, bash, ...) holds no real compute; PowerShell only while it is tiny. */
export function isBackgroundProcess(name: string, memoryMb?: number | null): boolean {
  if (classifyProcess(name) !== "shell") return false;
  const base = procBase(name);
  if (base === "powershell" || base === "pwsh") return (memoryMb ?? 0) < 150;
  return true;
}

const FRIENDLY_PROCS: Array<[RegExp, string]> = [
  [/^claude$/, "Claude Code agent"],
  [/^codex$/, "Codex agent"],
  [/^opencode$/, "OpenCode agent"],
  [/^(?:antigravity|agy)$/, "Antigravity agent"],
  [/^gemini$/, "Gemini agent"],
  [/^kache(?:-engine)?$/, "Kache build cache"],
  [/^powershell$/, "PowerShell"],
  [/^pwsh$/, "PowerShell 7"],
  [/^(?:conhost|openconsole)$/, "Console host"],
  [/^cmd$/, "cmd shell"],
  [/^bash$/, "bash shell"],
  [/^sh$/, "sh shell"],
  [/^node$/, "Node.js"],
  [/^bun$/, "Bun"],
  [/^cargo$/, "Cargo"],
  [/^javaw?$/, "Java"],
];

function friendlyProcessName(name: string): string {
  if (/\bT3 Code\b/i.test(name)) return "T3 Sandbox Server";
  const base = procBase(name);
  for (const [re, label] of FRIENDLY_PROCS) if (re.test(base)) return label;
  return String(name || "").trim().replace(/\.exe$/i, "") || "process";
}

const SHELL_NOISE =
  /^(?:mkdir\s+-p\b|echo\b|printf\b|cd\b|pushd\b|popd\b|set\s+[-+]|export\b|source\b|\.\s|true$|:$|trap\b|exec\s*\d*>|ulimit\b|umask\b|unset\b|shopt\b|rm\s+-f\b)/;
const MAX_DISPLAY_CMD = 90;

function clip(s: string, max = MAX_DISPLAY_CMD): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length <= max ? one : `${one.slice(0, max - 1).trimEnd()}…`;
}

/** The most telling file a decoded inline script names (a path with a folder beats a bare file or package). */
function scriptFileClue(src: string): string | null {
  const files = [...src.matchAll(/((?:[\w@.-]+\/)*[\w@-][\w@.-]*\.(?:m?[jt]sx?|c[jt]s|json|py|sh))(?![\w])/g)].map((m) => m[1]);
  const withDir = files.find((f) => f.includes("/"));
  if (withDir) return withDir.replace(/^(?:\.\.?\/)+/, "").split("/").slice(-3).join("/");
  if (files[0]) return files[0];
  const imp = /(?:from|import|require)\s*\(?\s*["']([^"']+)["']/.exec(src);
  return imp ? imp[1] : null;
}

/** A clean, one-line (<= 90 chars) summary of a job command for the Runs list. */
export function summarizeJobCmd(cmd: string): string {
  const raw = String(cmd || "").trim();
  if (!raw) return "job";
  const proc = parseSandboxProcess(raw);
  if (proc) return clip(`${friendlyProcessName(proc.name)} (${proc.memoryMb} MB)`);

  if (INLINE_SCRIPT_RE.test(raw)) {
    const runner = procBase(raw.split(/\s+/)[0] || "");
    const head = /^(?:bun|bunx|node|deno|tsx)$/.test(runner) ? runner : "inline";
    const clue = scriptFileClue(decodeInlineScriptHead(raw, 400));
    return clip(`${head} inline script${clue ? ` (${clue})` : ""}`);
  }

  const shell = /^\s*(?:\S*[/\\])?(?:ba|z|da)?sh(?:\.exe)?\s+(?:-[a-zA-Z]+\s+)*-[a-zA-Z]*c\s+([\s\S]+)$/.exec(raw);
  if (shell) {
    let body = shell[1].trim();
    const q = body[0];
    if ((q === "'" || q === '"') && body.length >= 2 && body.endsWith(q)) body = body.slice(1, -1);
    const parts = body
      .split(/\s*(?:;|&&|\|\||\n)\s*/)
      .map((s) => s.trim())
      .filter(Boolean);
    const kept = parts.filter((s) => !SHELL_NOISE.test(s));
    return clip((kept.length ? kept : parts).join(" && ") || body);
  }
  return clip(raw);
}

/** pc-sandbox (the local T3 sandbox on the owner's PC) reports raw processes rather than pool jobs. */
export function isPcSandboxNode(node: Pick<FleetNode, "id" | "caps">): boolean {
  return node.id === "pc-sandbox" || Boolean(node.caps?.includes("pc-sandbox"));
}

// ── Multi-metric telemetry history (FleetHub memory only, 0 DO storage writes) ─────────────────────────────────────

export const TELEMETRY_FINE_STEP_MS = 10_000;
export const TELEMETRY_FINE_MAX = 90; // 15 min @ 10 s
export const TELEMETRY_COARSE_STEP_MS = 5 * 60_000;
export const TELEMETRY_COARSE_MAX = 96; // 8 h @ 5 min
export const MAX_TELEMETRY_POINTS = 180;

export interface TelemetryRing {
  fine: TelemetryPoint[];
  coarse: TelemetryPoint[];
}

export function emptyTelemetryRing(): TelemetryRing {
  return { fine: [], coarse: [] };
}

/** One history point from a telemetry tick: RAM used = total - free; GPU util/VRAM are null on a machine without a GPU. */
export function telemetryPointFrom(hw: NodeHardware, tel: NodeTelemetry, t = Date.now()): TelemetryPoint {
  const gpu = Boolean(hw.gpuName) || (hw.vramTotalGb ?? 0) > 0;
  const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const vram = num(tel.vramUsedGb);
  return {
    t,
    cpuPct: Math.max(0, Math.min(100, Math.round(Number(tel.cpuPct) || 0))),
    ramUsedGb: Math.max(0, Number((Number(hw.ramTotalGb) - Number(tel.ramFreeGb)).toFixed(1)) || 0),
    cpuTempC: num(tel.cpuTempC),
    gpuUtilPct: gpu ? num(tel.gpuUtilPct) : null,
    gpuTempC: num(tel.gpuTempC),
    vramUsedGb: gpu && vram != null ? Number(vram.toFixed(2)) : null,
  };
}

function meanPoint(points: TelemetryPoint[], t: number): TelemetryPoint {
  const avg = (pick: (p: TelemetryPoint) => number | null, digits: number): number | null => {
    const vals = points.map(pick).filter((v): v is number => v != null);
    if (!vals.length) return null;
    const f = 10 ** digits;
    return Math.round((vals.reduce((s, v) => s + v, 0) / vals.length) * f) / f;
  };
  return {
    t,
    cpuPct: avg((p) => p.cpuPct, 0) ?? 0,
    ramUsedGb: avg((p) => p.ramUsedGb, 1) ?? 0,
    cpuTempC: avg((p) => p.cpuTempC, 0),
    gpuUtilPct: avg((p) => p.gpuUtilPct, 0),
    gpuTempC: avg((p) => p.gpuTempC, 0),
    vramUsedGb: avg((p) => p.vramUsedGb, 2),
  };
}

/**
 * Adds a tick to the two-tier ring: at most one fine point per 10 s (90 kept = 15 min), and every 5 min the mean of the
 * fine points since the last coarse one becomes one coarse point (96 kept = 8 h). Returns false when throttled.
 */
export function pushTelemetryPoint(ring: TelemetryRing, p: TelemetryPoint): boolean {
  const last = ring.fine[ring.fine.length - 1];
  if (last && p.t < last.t) {
    // The clock went backwards: start over rather than keep an unsorted series.
    ring.fine.length = 0;
    ring.coarse.length = 0;
  } else if (last && p.t - last.t < TELEMETRY_FINE_STEP_MS) {
    return false;
  }
  ring.fine.push(p);
  if (ring.fine.length > TELEMETRY_FINE_MAX) ring.fine.splice(0, ring.fine.length - TELEMETRY_FINE_MAX);
  const lastCoarse = ring.coarse[ring.coarse.length - 1];
  if (!lastCoarse || p.t - lastCoarse.t >= TELEMETRY_COARSE_STEP_MS) {
    const since = lastCoarse ? ring.fine.filter((f) => f.t > lastCoarse.t) : [p];
    ring.coarse.push(meanPoint(since.length ? since : [p], p.t));
    if (ring.coarse.length > TELEMETRY_COARSE_MAX) ring.coarse.splice(0, ring.coarse.length - TELEMETRY_COARSE_MAX);
  }
  return true;
}

/** Coarse points older than the fine window, then the fine points: time-sorted, at most 180. */
export function telemetryHistoryOf(ring: TelemetryRing | undefined): TelemetryPoint[] {
  if (!ring) return [];
  const fineStart = ring.fine[0]?.t ?? Number.POSITIVE_INFINITY;
  const merged = [...ring.coarse.filter((c) => c.t < fineStart), ...ring.fine];
  return merged.length > MAX_TELEMETRY_POINTS ? merged.slice(merged.length - MAX_TELEMETRY_POINTS) : merged;
}

export function deriveSignature(cmd: string): string {
  const clean = String(cmd || "").trim().replace(/\s+/g, " ");
  if (!clean) return "unknown";
  const tokens = clean.split(" ");
  const head = tokens[0]?.replace(/^.*[/\\]/, "") || "cmd";
  const parts = [head];
  for (let i = 1; i < tokens.length && parts.length < 4; i++) {
    const tok = tokens[i];
    if (!tok || tok === "--") continue;
    if (/^-[a-zA-Z]$/.test(tok) || /^--(release|fast|here|check|strict|quick|json)$/.test(tok)) {
      parts.push(tok);
      continue;
    }
    if (tok.startsWith("-")) continue;
    if (/^[a-zA-Z0-9._:@/-]+$/.test(tok) && !tok.includes("C:") && tok.length <= 28) {
      parts.push(tok);
    }
  }
  return parts.join(" ").slice(0, 80);
}

export function missingToolchainsFromTools(tools?: Record<string, string | number | null> | null): string[] {
  if (!tools || Object.keys(tools).length === 0) return [];
  const missing: string[] = [];
  if (!tools.bun) missing.push("bun");
  if (!tools.node) missing.push("node");
  if (!tools.cargo) missing.push("cargo");
  if (!tools.kache) missing.push("kache");
  const javaNum = typeof tools.java === "number" ? tools.java : Number(String(tools.java ?? "").match(/\d+/)?.[0] ?? 0);
  if (!tools.java || javaNum < 21) missing.push("java21");
  if (!tools.python) missing.push("python");
  return missing;
}

export function normalizeFinishedJob(
  raw: Partial<FinishedJobRecord> & { ts: string; cmd: string; place: string; wallMs: number },
): FinishedJobRecord {
  const ts = Number.isNaN(Date.parse(raw.ts)) ? new Date().toISOString() : new Date(raw.ts).toISOString();
  const cmd = String(raw.cmd || "").trim().slice(0, 160);
  const place = String(raw.place || "pc").trim().slice(0, 64);
  const placeClass = raw.placeClass ? String(raw.placeClass).slice(0, 24) : placeClassOf(place);
  const wallMs = Math.max(0, Math.round(Number(raw.wallMs) || 0));
  const billedMs = raw.billedMs != null ? Math.max(0, Math.round(Number(raw.billedMs) || 0)) : wallMs;
  const repo = cleanRepoName(raw.repo, cmd);
  const sig = (raw.sig && raw.sig.trim() ? raw.sig.trim() : deriveSignature(cmd)).slice(0, 80);
  const id = String(raw.id || `job-${ts}-${sig.slice(0, 16)}-${wallMs}`).slice(0, 64);
  return {
    id,
    ts,
    repo,
    sig,
    cmd,
    place,
    placeClass,
    ...(raw.reason ? { reason: String(raw.reason).slice(0, 160) } : {}),
    wallMs,
    billedMs,
    ...(raw.cores != null ? { cores: Number(raw.cores) } : {}),
    ...(raw.peakRamGb != null ? { peakRamGb: Number(raw.peakRamGb) } : {}),
    usd: Number(raw.usd) || 0,
    cu: Number(raw.cu) || 0,
    planH: Number(raw.planH) || 0,
    exitCode: raw.exitCode === undefined ? 0 : raw.exitCode,
  };
}

function dayKey(tsMs: number): string {
  return new Date(tsMs).toISOString().slice(0, 10);
}

/** Merges new jobs into bounded history, folding any evicted jobs into compact 30-day daily rollups. */
export function mergeJobHistory(
  current: StoredPoolHistory,
  incoming: Array<Partial<FinishedJobRecord> & { ts: string; cmd: string; place: string; wallMs: number }>,
  nowMs = Date.now(),
): StoredPoolHistory {
  const byId = new Map<string, FinishedJobRecord>();
  for (const j of current.jobs) byId.set(j.id, j);
  for (const raw of incoming) {
    if (!raw || !raw.ts || !raw.cmd) continue;
    const norm = normalizeFinishedJob(raw);
    byId.set(norm.id, norm);
  }
  const sorted = Array.from(byId.values()).sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  const archivedDays: Record<string, StoredDailyRollup> = {};
  const cutoffMs = nowMs - 31 * 864e5;
  for (const [d, v] of Object.entries(current.archivedDays || {})) {
    if (Date.parse(`${d}T00:00:00Z`) >= cutoffMs) {
      archivedDays[d] = { byProject: { ...v.byProject }, byPlace: { ...v.byPlace }, jobs: v.jobs };
    }
  }
  if (sorted.length > MAX_STORED_JOBS) {
    const evict = sorted.splice(0, sorted.length - MAX_STORED_JOBS);
    for (const j of evict) {
      const t = Date.parse(j.ts);
      if (t < cutoffMs) continue;
      const d = dayKey(t);
      const bucket = (archivedDays[d] ??= { byProject: {}, byPlace: {}, jobs: 0 });
      const hrs = (j.billedMs ?? j.wallMs) / 3.6e6;
      bucket.byProject[j.repo] = round3((bucket.byProject[j.repo] ?? 0) + hrs);
      bucket.byPlace[j.placeClass] = round3((bucket.byPlace[j.placeClass] ?? 0) + hrs);
      bucket.jobs += 1;
    }
  }
  return { jobs: sorted, archivedDays };
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function percentile(sortedAsc: number[], p: number): number {
  if (!sortedAsc.length) return 0;
  const idx = Math.min(sortedAsc.length - 1, Math.floor(p * sortedAsc.length));
  return Math.round(sortedAsc[idx]);
}

/** The game host's own fleet node: tagged by the hub (MACHINE_ROLES), else labelled "vps" or by the role name. */
function isVpsNode(node: FleetNode): boolean {
  if (node.role) return node.role === GAME_HOST;
  const hay = `${node.id} ${node.label} ${node.hardware.hostname}`.toLowerCase();
  return mentionsRole(hay, GAME_HOST) || hay === "vps";
}

function isOwnerPcNode(node: FleetNode): boolean {
  return [node.id, node.label, node.hardware.hostname].some(v => /^(?:owner-)?pc$/i.test(v));
}

function baselinePlaces(): PoolPlaceSummary[] {
  return [
    {
      id: "pc",
      label: "Owner's PC",
      kind: "pc",
      online: true,
      status: "ready",
      statusDetail: "Idle · no game · local desktop",
      platform: "Windows · x64",
      cpuCoresTotal: 24,
      cpuCoresInUse: 2,
      cpuCoresHeldForOwner: 4,
      ramTotalGb: 64,
      ramInUseGb: 16,
      ramHeldForOwnerGb: 8,
      ramFreeGb: 40,
      vramTotalGb: 8,
      vramInUseGb: 0.6,
      vramHeldForOwnerGb: 0,
      gpuName: "Local GPU",
      diskFreeGb: null,
      diskTotalGb: null,
      cpuPct: 8,
      capabilities: null,
      loadHistory: [],
      warmRepos: [],
      missingToolchains: [],
      billingSummary: "$0 local",
      updatedAt: null,
    },
    {
      id: "vps",
      label: "Remote Linux host",
      kind: "vps",
      online: true,
      status: "ready",
      statusDetail: "Remote Linux · flat monthly",
      platform: "Linux · x64",
      cpuCoresTotal: 8,
      cpuCoresInUse: 1,
      cpuCoresHeldForOwner: 0,
      ramTotalGb: 64,
      ramInUseGb: 12,
      ramHeldForOwnerGb: 2,
      ramFreeGb: 50,
      vramTotalGb: 0,
      vramInUseGb: 0,
      vramHeldForOwnerGb: 0,
      gpuName: null,
      // Disk comes from the live remote host telemetry; no stale baseline numbers.
      diskFreeGb: null,
      diskTotalGb: null,
      cpuPct: 12,
      capabilities: null,
      loadHistory: [],
      warmRepos: [],
      missingToolchains: [],
      billingSummary: "Flat monthly",
      updatedAt: null,
    },
    {
      id: "boat",
      label: "Boat.dev",
      kind: "boat",
      online: true,
      status: "ready",
      statusDetail: "Up to 8 × 8 vCPU VMs · paid plan",
      platform: "Linux · x64",
      cpuCoresTotal: 64,
      cpuCoresInUse: 0,
      cpuCoresHeldForOwner: 0,
      ramTotalGb: 128,
      ramInUseGb: 0,
      ramHeldForOwnerGb: 0,
      ramFreeGb: 128,
      vramTotalGb: 0,
      vramInUseGb: 0,
      vramHeldForOwnerGb: 0,
      gpuName: null,
      diskFreeGb: 119,
      diskTotalGb: 119,
      cpuPct: 0,
      capabilities: null,
      loadHistory: [],
      warmRepos: [],
      missingToolchains: ["java21", "kache", "mingw"],
      billingSummary: "Balance unavailable",
      updatedAt: null,
    },
    {
      id: "colab",
      label: "Google Colab",
      kind: "colab",
      online: true,
      status: "ready",
      statusDetail: "2 GPU slots · L4 / A100 / H100",
      platform: "Linux · CUDA",
      cpuCoresTotal: 16,
      cpuCoresInUse: 0,
      cpuCoresHeldForOwner: 0,
      ramTotalGb: 106,
      ramInUseGb: 0,
      ramHeldForOwnerGb: 0,
      ramFreeGb: 106,
      vramTotalGb: 44,
      vramInUseGb: 0,
      vramHeldForOwnerGb: 0,
      gpuName: "2× L4 (22 GB) / A100",
      diskFreeGb: null,
      diskTotalGb: null,
      cpuPct: 0,
      capabilities: null,
      loadHistory: [],
      warmRepos: [],
      missingToolchains: ["kache"],
      billingSummary: "Balance unavailable",
      updatedAt: null,
    },
    {
      id: "gcp",
      label: "GCP Spot",
      kind: "gcp",
      online: true,
      status: "ready",
      statusDetail: "32 vCPU / 1 GPU quota · free credit",
      platform: "Linux · x64",
      cpuCoresTotal: 32,
      cpuCoresInUse: 0,
      cpuCoresHeldForOwner: 0,
      ramTotalGb: 128,
      ramInUseGb: 0,
      ramHeldForOwnerGb: 0,
      ramFreeGb: 128,
      vramTotalGb: 22,
      vramInUseGb: 0,
      vramHeldForOwnerGb: 0,
      gpuName: "1× L4 / A100-80GB quota",
      diskFreeGb: null,
      diskTotalGb: null,
      cpuPct: 0,
      capabilities: null,
      loadHistory: [],
      warmRepos: [],
      missingToolchains: ["kache"],
      billingSummary: "Balance unavailable",
      updatedAt: null,
    },
  ];
}

function fleetNodeToPlace(
  node: FleetNode,
  kind: PlaceKind,
  base?: PoolPlaceSummary,
  snapOverride?: Partial<PoolPlaceSummary>,
): PoolPlaceSummary {
  const hw = node.hardware;
  const t = node.telemetry;
  const osLabel = hw.platform === "win32" ? "Windows" : hw.platform === "linux" ? "Linux" : hw.platform;
  const gaming = Boolean(t?.activeGame);
  const paused = !node.limits.enabled;

  const cpuPct = t ? t.cpuPct : null;
  const totalCores = hw.cores;
  let cpuHeld = 0;
  let cpuInUse = t ? round1((t.cpuPct / 100) * totalCores) : 0;
  if (gaming) {
    cpuHeld = totalCores;
    cpuInUse = 0;
  } else if (paused) {
    cpuHeld = totalCores;
    cpuInUse = 0;
  } else if (node.limits.maxCores < totalCores) {
    // Owner slider reserves the non-allowed cores for the owner/host workloads.
    cpuHeld = Math.max(0, totalCores - node.limits.maxCores);
    cpuInUse = Math.min(node.limits.maxCores, cpuInUse);
  }

  const ramTotal = round1(hw.ramTotalGb);
  const ramFree = t ? round1(Math.min(ramTotal, Math.max(0, t.ramFreeGb))) : 0;
  let ramHeld = 0;
  let ramInUse = t ? round1(Math.max(0, ramTotal - ramFree)) : 0;
  if (gaming || paused) {
    ramHeld = ramFree;
  }

  const vramTotal = round1(hw.vramTotalGb || 0);
  const vramUsed = t ? round1(Math.min(vramTotal, Math.max(0, t.vramUsedGb))) : 0;
  const vramHeld = gaming || paused || node.limits.gpuMode === "off" ? round1(Math.max(0, vramTotal - vramUsed)) : 0;

  let status: PoolPlaceSummary["status"] = "offline";
  let statusDetail = "Offline";
  if (node.online) {
    if (gaming) {
      status = "held-for-owner";
      statusDetail = `Held · ${t!.activeGame} open`;
    } else if (paused) {
      status = "paused";
      statusDetail = "Paused by owner slider";
    } else if ((t?.activeJobs.length ?? 0) > 0 || (cpuPct ?? 0) >= 65) {
      status = "busy";
      statusDetail = `${t?.activeJobs.length ? `${t.activeJobs.length} job${t.activeJobs.length > 1 ? "s" : ""} · ` : ""}${cpuPct ?? 0}% CPU · ${node.limits.maxCores}/${hw.cores} cores allowed`;
    } else {
      status = "ready";
      statusDetail = `Ready · ${cpuPct ?? 0}% CPU · ${node.limits.maxCores}/${hw.cores} cores allowed`;
    }
  }

  const caps = nodeCapabilitiesOf({
    hardware: hw,
    capabilities: { ...base?.capabilities, ...snapOverride?.capabilities, ...node.capabilities },
  });
  const missingFromCaps = caps?.tools ? missingToolchainsFromTools(caps.tools) : null;
  const missingToolchains = snapOverride?.missingToolchains ?? missingFromCaps ?? base?.missingToolchains ?? [];

  const cpuModel = hw.cpuModel ?? snapOverride?.cpuModel ?? base?.cpuModel ?? null;
  const physicalCores = hw.physicalCores ?? snapOverride?.physicalCores ?? base?.physicalCores ?? null;
  const ramModel = hw.ramModel ?? snapOverride?.ramModel ?? base?.ramModel ?? null;
  const diskModel = hw.diskModel ?? snapOverride?.diskModel ?? base?.diskModel ?? null;
  const cpuTempC = t?.cpuTempC ?? snapOverride?.cpuTempC ?? base?.cpuTempC ?? null;
  const coreUtilPct =
    t?.coreUtilPct && t.coreUtilPct.length > 0
      ? t.coreUtilPct
      : snapOverride?.coreUtilPct && snapOverride.coreUtilPct.length > 0
        ? snapOverride.coreUtilPct
        : undefined;
  const hasGpu = Boolean(hw.gpuName || vramTotal > 0);
  const gpuUtilPct = hasGpu ? (t ? t.gpuUtilPct : snapOverride?.gpuUtilPct ?? base?.gpuUtilPct ?? null) : null;
  const gpuTempC = hasGpu ? (t?.gpuTempC ?? snapOverride?.gpuTempC ?? base?.gpuTempC ?? null) : null;
  const frameDrops = t?.frameDrops ?? snapOverride?.frameDrops ?? base?.frameDrops ?? null;
  const wakeP99Ms = t?.wakeP99Ms ?? snapOverride?.wakeP99Ms ?? base?.wakeP99Ms ?? null;

  return {
    id: kind === "vps" ? "vps" : kind === "pc" ? "pc" : `fleet:${node.id}`,
    label: kind === "vps" ? `VPS ${node.label}` : node.label,
    kind,
    online: node.online,
    status,
    statusDetail,
    platform: `${osLabel} · ${hw.arch}`,
    ...(cpuModel != null ? { cpuModel } : {}),
    ...(physicalCores != null ? { physicalCores } : {}),
    ...(ramModel != null ? { ramModel } : {}),
    ...(diskModel != null ? { diskModel } : {}),
    cpuCoresTotal: totalCores,
    cpuCoresInUse: cpuInUse,
    cpuCoresHeldForOwner: cpuHeld,
    ramTotalGb: ramTotal,
    ramInUseGb: ramInUse,
    ramHeldForOwnerGb: ramHeld,
    ramFreeGb: Math.max(0, round1(ramTotal - ramInUse - ramHeld)),
    vramTotalGb: vramTotal,
    vramInUseGb: vramUsed,
    vramHeldForOwnerGb: vramHeld,
    gpuName: hw.gpuName,
    diskFreeGb: t ? t.diskFreeGb : base?.diskFreeGb ?? null,
    diskTotalGb: hw.diskTotalGb || base?.diskTotalGb || null,
    cpuPct,
    ...(cpuTempC != null ? { cpuTempC } : {}),
    ...(coreUtilPct ? { coreUtilPct } : {}),
    ...(gpuUtilPct != null ? { gpuUtilPct } : {}),
    ...(gpuTempC != null ? { gpuTempC } : {}),
    ...(frameDrops != null && frameDrops > 0 ? { frameDrops } : {}),
    ...(wakeP99Ms != null && wakeP99Ms > 0 ? { wakeP99Ms } : {}),
    capabilities: caps,
    loadHistory: node.loadHistory && node.loadHistory.length > 0 ? node.loadHistory : cpuPct != null ? [cpuPct] : [],
    // telemetryHistory lives on fleetNodes ONLY (eliminates duplicate 180-point array bloat in /api/pool).
    warmRepos: snapOverride?.warmRepos ?? caps?.warmRepos ?? base?.warmRepos ?? [],
    missingToolchains,
    billingSummary: snapOverride?.billingSummary ?? base?.billingSummary ?? "$0 fleet",
    fleetNodeId: node.id,
    ownerEnabled: node.limits.enabled,
    ...(node.ownerUrl ? { ownerUrl: node.ownerUrl } : {}),
    updatedAt: t?.updatedAt ?? node.lastSeenAt,
  };
}

function buildResourceTotals(
  places: PoolPlaceSummary[],
  leases: Lease[],
  kind: "cpu" | "ram" | "vram",
): ResourceTotals {
  const leasedByClass = new Map<string, { cores: number; ramGb: number; vramGb: number }>();
  for (const l of leases) {
    const cls = placeClassOf(l.place);
    const key = cls === "fleet" ? l.place : cls;
    const acc = leasedByClass.get(key) ?? { cores: 0, ramGb: 0, vramGb: 0 };
    acc.cores += l.cores || (cls === "boat" ? 8 : 2);
    acc.ramGb += l.ramGb || 2;
    if (/gpu|vram|rtx|l4|t4|a100|h100/i.test(l.need)) acc.vramGb += cls === "pc" ? 8 : 22;
    leasedByClass.set(key, acc);
  }

  const segments: ResourceSegment[] = [];
  let total = 0;
  let inUse = 0;
  let free = 0;
  let heldForOwner = 0;

  for (const p of places) {
    if (!p.online) continue;
    const rawTotal = kind === "cpu" ? p.cpuCoresTotal : kind === "ram" ? p.ramTotalGb : p.vramTotalGb;
    if (rawTotal <= 0) continue;

    const leased = leasedByClass.get(p.id) ?? leasedByClass.get(p.kind) ?? { cores: 0, ramGb: 0, vramGb: 0 };
    const baseInUse = kind === "cpu" ? p.cpuCoresInUse : kind === "ram" ? p.ramInUseGb : p.vramInUseGb;
    const leasedAmt = kind === "cpu" ? leased.cores : kind === "ram" ? leased.ramGb : leased.vramGb;
    const rawHeld = kind === "cpu" ? p.cpuCoresHeldForOwner : kind === "ram" ? p.ramHeldForOwnerGb : p.vramHeldForOwnerGb;

    const segHeld = Math.min(rawTotal, Math.max(0, round1(rawHeld)));
    const segInUse = Math.min(round1(rawTotal - segHeld), Math.max(0, round1(Math.max(baseInUse, leasedAmt))));
    const segFree = Math.max(0, round1(rawTotal - segHeld - segInUse));

    segments.push({ placeId: p.id, label: p.label, inUse: segInUse, free: segFree, heldForOwner: segHeld });
    total += rawTotal;
    inUse += segInUse;
    free += segFree;
    heldForOwner += segHeld;
  }

  return {
    total: round1(total),
    inUse: round1(inUse),
    free: round1(free),
    heldForOwner: round1(heldForOwner),
    segments,
  };
}

function buildExpiringBalances(
  snapshot: StoredPoolSnapshot | null,
  history: StoredPoolHistory,
  nowMs: number,
  liveRemaining: Partial<Record<string, number>> = {},
): ExpiringBalance[] {
  const days7: string[] = [];
  for (let i = 6; i >= 0; i--) {
    days7.push(dayKey(nowMs - i * 864e5));
  }
  const idxOfDay = new Map(days7.map((d, idx) => [d, idx]));
  const boatDaily = new Array(7).fill(0);
  const colabDaily = new Array(7).fill(0);
  const gcpDaily = new Array(7).fill(0);

  for (const j of history.jobs) {
    const idx = idxOfDay.get(dayKey(Date.parse(j.ts)));
    if (idx === undefined) continue;
    if (j.placeClass === "boat") {
      const rate = j.planH > 0 ? j.planH : ((j.billedMs ?? j.wallMs) / 3.6e6) * (/\blarge\b/i.test(j.place) ? 2 : 1);
      boatDaily[idx] += rate;
    } else if (j.placeClass === "colab") {
      colabDaily[idx] += j.cu || 0;
    } else if (j.placeClass === "gcp") {
      gcpDaily[idx] += j.usd || 0;
    }
  }

  const makeItem = (
    id: string,
    defaults: {
      label: string;
      unit: ExpiringBalance["unit"];
      remaining: number;
      floor?: number;
      deadlineIso: string;
      deadlineNote?: string;
      daily: number[];
    },
  ): ExpiringBalance => {
    const ov = snapshot?.expiring?.[id];
    const live = liveRemaining[id];
    const remaining = live != null ? live : ov?.remaining != null ? Number(ov.remaining) : defaults.remaining;
    const floor = ov?.floor != null ? Number(ov.floor) : defaults.floor;
    const usable = Math.max(0, remaining - (floor ?? 0));
    const deadlineIso = ov?.deadlineIso || defaults.deadlineIso;
    const daysLeft = Math.max(0, (Date.parse(deadlineIso) - nowMs) / 864e5);
    const dailyActual = (ov?.dailyActual && ov.dailyActual.length > 0 ? ov.dailyActual : defaults.daily).map(round3);
    const computed7d = dailyActual.reduce((s, n) => s + n, 0);
    const used7d = ov?.used7d != null ? Math.max(Number(ov.used7d), computed7d) : computed7d;
    const actualPerDay = used7d / Math.max(1, dailyActual.length);
    const needPerDay = daysLeft > 0 ? usable / daysLeft : 0;
    const underUsed = needPerDay > 0 && actualPerDay < UNDER_USED_SHARE * needPerDay;
    return {
      id,
      label: ov?.label || defaults.label,
      unit: ov?.unit || defaults.unit,
      remaining: round2(remaining),
      ...(floor != null ? { floor } : {}),
      deadlineIso,
      deadlineNote: ov?.deadlineNote ?? defaults.deadlineNote,
      used7d: round3(used7d),
      dailyActual,
      needPerDay: round2(needPerDay),
      actualPerDay: round2(actualPerDay),
      daysLeft: round1(daysLeft),
      underUsed,
      updatedAt: ov?.updatedAt ?? snapshot?.updatedAt ?? null,
    };
  };

  return [
    makeItem("boat", {
      label: "Boat.dev plan",
      unit: "plan-h",
      remaining: 0,
      deadlineIso: new Date(nowMs + BOAT_DEFAULT_EXPIRY_DAYS * 864e5).toISOString(),
      deadlineNote: "prepaid plan period",
      daily: boatDaily,
    }),
    makeItem("colab", {
      label: "Colab CU",
      unit: "CU",
      remaining: 0,
      deadlineIso: new Date(nowMs + COLAB_EXPIRY_DAYS * 864e5).toISOString(),
      deadlineNote: "90-day rolling grant expiry",
      daily: colabDaily,
    }),
    makeItem("gcp", {
      label: "GCP free credit",
      unit: "USD",
      remaining: 0,
      floor: 5,
      deadlineIso: new Date(nowMs + GCP_DEFAULT_EXPIRY_DAYS * 864e5).toISOString(),
      deadlineNote: "configured credit window",
      daily: gcpDaily,
    }),
  ];
}

/**
 * Rolls the GCP inventory `compute gcp sync|record` pushed forward to now, the same way `compute gcp ps --fast` does:
 * running VMs accrue at their $/h until their cap (endsAt), disks/IPs/storage outside VMs bill straight through.
 */
export function rollGcpLive(live: GcpLive, nowMs: number): GcpLive {
  const t0 = Date.parse(live.asOf ?? live.probedAt);
  if (!Number.isFinite(t0)) return live;
  const EXPIRED_POOL_GRACE_MS = 5 * 60_000;
  let vmAdded = 0;
  const expiredPoolNames = new Set<string>();
  const rolledVms = (live.vms ?? []).map((v) => {
    if (!v.running) {
      // A staging/terminated pool-* Spot VM from a stale snapshot older than its cap (or > 15m stale) is gone.
      const probed = Date.parse(live.probedAt);
      if (v.spot && /^pool-/i.test(v.name) && Number.isFinite(probed) && nowMs - probed > 15 * 60_000) {
        expiredPoolNames.add(v.name);
      }
      return { ...v, uptimeS: 0, pastCap: false };
    }
    const capMs = v.endsAt ? Date.parse(v.endsAt) : Number.POSITIVE_INFINITY;
    const until = Math.min(nowMs, capMs);
    const added = (v.usdH * Math.max(0, until - t0)) / 3.6e6;
    vmAdded += added;
    const startMs = v.lastStart ? Date.parse(v.lastStart) : Number.NaN;
    const pastCap = nowMs >= capMs;
    if (pastCap && v.spot && /^pool-/i.test(v.name) && nowMs - capMs > EXPIRED_POOL_GRACE_MS) {
      expiredPoolNames.add(v.name);
    }
    return {
      ...v,
      accruedUsd: round3(v.accruedUsd + added),
      uptimeS: Number.isFinite(startMs) ? Math.max(0, Math.round((until - startMs) / 1000)) : 0,
      pastCap,
    };
  });
  const vms = expiredPoolNames.size > 0 ? rolledVms.filter((v) => !expiredPoolNames.has(v.name)) : rolledVms;
  const disks =
    expiredPoolNames.size > 0
      ? (live.disks ?? []).filter((d) => !(d.attachedTo && expiredPoolNames.has(d.attachedTo)) && !expiredPoolNames.has(d.name))
      : (live.disks ?? []);
  const p = live.burnParts ?? {};
  const otherH = (p.disks ?? 0) + (p.ips ?? 0) + (p.storage ?? 0);
  const spentUsd = live.spentUsd + vmAdded + (otherH * Math.max(0, nowMs - t0)) / 3.6e6;
  const burnUsdH = vms.filter((v) => v.running && !v.pastCap).reduce((s, v) => s + v.usdH, 0) + otherH;
  const probed = Date.parse(live.probedAt);
  return {
    ...live,
    vms,
    disks,
    spentUsd: round3(spentUsd),
    remainingUsd: round2(live.creditUsd - spentUsd),
    burnUsdH: Math.round(burnUsdH * 1e4) / 1e4,
    ageS: Number.isFinite(probed) ? Math.max(0, Math.round((nowMs - probed) / 1000)) : undefined,
  };
}

function formatPlaceLabel(place: string, fleetNodes: FleetNode[]): string {
  const cls = placeClassOf(place);
  if (cls === "pc") return place === "pc:gpu" ? "Owner's PC (GPU)" : "Owner's PC";
  if (cls === "vps") return "Remote Linux host";
  if (cls === "boat") return /\blarge\b/i.test(place) ? "Boat large" : "Boat.dev";
  if (cls === "colab") return `Colab${place.includes(":") ? ` (${place.split(":")[1]})` : ""}`;
  if (cls === "gcp") return "GCP Spot";
  if (cls === "fleet") {
    const id = place.slice(6);
    const n = fleetNodes.find((x) => x.id === id);
    return n ? n.label : place;
  }
  return place;
}

function formatRunningCost(lease: Lease, elapsedMs: number): string {
  const hrs = Math.max(0, elapsedMs) / 3.6e6;
  const cls = placeClassOf(lease.place);
  if (cls === "boat") {
    const rate = lease.estPlanHPerHour ?? (/\blarge\b/i.test(lease.place) ? 2 : 1);
    return `${(rate * hrs).toFixed(2)} plan h`;
  }
  if (cls === "colab") {
    const rate = lease.estCuPerHour ?? (/a100/i.test(lease.need) ? 13.1 : /gpu/i.test(lease.need) ? 2.73 : 0.26);
    return `${(rate * hrs).toFixed(2)} CU`;
  }
  if (cls === "gcp") {
    const rate = lease.estCostUsd ?? (/gpu|l4/i.test(lease.need) ? 0.55 : 0.17);
    return `$${(rate * hrs).toFixed(3)} credit`;
  }
  return "$0";
}

function buildRunningJobs(
  leases: Lease[],
  fleetNodes: FleetNode[],
  commandStats: Map<string, CommandTimingTrend>,
  nowMs: number,
): PoolRunningJob[] {
  const out: PoolRunningJob[] = [];
  const seen = new Set<string>();

  for (const l of leases) {
    seen.add(l.id);
    const repo = cleanRepoName(l.repo, l.cmd);
    const sig = deriveSignature(l.cmd);
    const cls = placeClassOf(l.place);
    const stat = commandStats.get(`${repo}\u0000${sig}\u0000${cls}`) ?? commandStats.get(`${repo}\u0000${sig}`);
    const elapsedMs = Math.max(0, nowMs - Date.parse(l.startedAt));
    out.push({
      id: l.id,
      source: "lease",
      repo,
      cmd: l.cmd || l.need || "job",
      place: l.place,
      placeLabel: formatPlaceLabel(l.place, fleetNodes),
      reason: l.why || l.detail || `Placed on ${formatPlaceLabel(l.place, fleetNodes)} (${l.need || "cpu"})`,
      startedAt: l.startedAt,
      predP50Ms: l.predP50Ms ?? stat?.p50Ms ?? null,
      predP90Ms: l.predP90Ms ?? stat?.p90Ms ?? null,
      cores: l.cores || (cls === "boat" ? 8 : 2),
      ramGb: l.ramGb || 2,
      costLabel: formatRunningCost(l, elapsedMs),
      estUsdPerHour: cls === "gcp" ? (l.estCostUsd ?? 0.17) : 0,
      estCuPerHour: cls === "colab" ? (l.estCuPerHour ?? 2.73) : 0,
      estPlanHPerHour: cls === "boat" ? (l.estPlanHPerHour ?? 2) : 0,
      stoppable: true,
      displayCmd: summarizeJobCmd(l.cmd || l.need || "job"),
      isBackground: false,
      category: jobCategoryOf(l.cmd || ""),
    });
  }

  for (const node of fleetNodes) {
    if (!node.online || !node.telemetry?.activeJobs?.length) continue;
    const sandbox = isPcSandboxNode(node);
    const jobs = node.telemetry.activeJobs.filter((j) => !seen.has(j.jobId));
    const sandboxCores = sandbox ? sandboxCoreShares(node, jobs) : null;
    for (const j of jobs) {
      seen.add(j.jobId);
      const proc = sandbox ? parseSandboxProcess(j.cmd) : null;
      const procName = proc?.name ?? j.cmd;
      const repo = sandbox
        ? cleanRepoName(null, procName, "pc-sandbox")
        : cleanRepoName(isMeaningfulJobName(j.name) ? j.name : null, j.cmd, "pool");
      const sig = deriveSignature(j.cmd);
      const cls = isVpsNode(node) ? "vps" : "fleet";
      const stat = commandStats.get(`${repo}\u0000${sig}\u0000${cls}`) ?? commandStats.get(`${repo}\u0000${sig}`);
      const category = sandbox ? classifyProcess(procName) : jobCategoryOf(j.cmd);
      const isBackground = sandbox ? isBackgroundProcess(procName, proc?.memoryMb) : false;
      const cores = sandbox
        ? (sandboxCores!.get(j.jobId) ?? 0)
        : Math.max(1, Math.min(node.limits.maxCores, typeof j.cores === "number" && j.cores > 0 ? j.cores : 4));
      const ramGb = proc ? round1(proc.memoryMb / 1024) : Math.min(node.limits.maxRamGb, 4);
      out.push({
        id: j.jobId,
        source: "node",
        nodeId: node.id,
        repo,
        cmd: j.cmd,
        place: cls === "vps" ? "vps" : `fleet:${node.id}`,
        placeLabel: isVpsNode(node) ? `VPS ${node.label}` : node.label,
        reason: sandbox ? `Process in the T3 sandbox on ${node.label}` : `Running directly on ${node.label} (${j.kind.toUpperCase()} worker)`,
        startedAt: j.startedAt,
        predP50Ms: stat?.p50Ms ?? null,
        predP90Ms: stat?.p90Ms ?? null,
        cores,
        ramGb,
        costLabel: "$0",
        stoppable: true,
        displayCmd: summarizeJobCmd(j.cmd),
        isBackground,
        ...(proc ? { procMemoryMb: proc.memoryMb } : {}),
        category,
      });
    }
  }

  // Newest first; background shell helpers sink below real work.
  return out.sort((a, b) => Number(Boolean(a.isBackground)) - Number(Boolean(b.isBackground)) || Date.parse(b.startedAt) - Date.parse(a.startedAt));
}

/** A real job's category from its command head ("bun run check" -> build); a lone shell wrapper is still a job. */
function jobCategoryOf(cmd: string): PoolRunningJob["category"] {
  const c = classifyProcess(String(cmd || "").trim().split(/\s+/)[0] || "");
  return c === "shell" ? "job" : c;
}

/** A worker's job name is a repo hint unless it is just a generated id or the sandbox tag. */
function isMeaningfulJobName(name: string | undefined): boolean {
  const n = String(name || "").trim();
  return Boolean(n) && !/^(?:w-\d+|job-[\w-]+|pc-sandbox)$/i.test(n);
}

/**
 * pc-sandbox reports every process (conhost, bash, the T3 server...), not pool jobs. The sandbox's measured CPU share
 * (`cpuPct` of the whole machine) is the only real core count: it goes, rounded, to the non-background processes
 * (biggest memory first gets any remainder) and only when the sandbox is actually busy (>= 5%); idle = 0 cores each.
 */
function sandboxCoreShares(node: FleetNode, jobs: Array<{ jobId: string; cmd: string }>): Map<string, number> {
  const shares = new Map<string, number>();
  const cpuPct = node.telemetry?.cpuPct ?? 0;
  if (cpuPct < 5) return shares;
  const active = jobs
    .map((j) => ({ id: j.jobId, name: j.cmd, proc: parseSandboxProcess(j.cmd) }))
    .filter((x) => !isBackgroundProcess(x.proc?.name ?? x.name, x.proc?.memoryMb))
    .sort((a, b) => (b.proc?.memoryMb ?? 0) - (a.proc?.memoryMb ?? 0));
  if (!active.length) return shares;
  const busy = Math.min(node.hardware.cores, Math.max(1, Math.round((cpuPct / 100) * node.hardware.cores)));
  const each = Math.floor(busy / active.length);
  let extra = busy - each * active.length;
  for (const a of active) {
    const give = each + (extra > 0 ? 1 : 0);
    if (extra > 0) extra--;
    shares.set(a.id, give);
  }
  return shares;
}

export function buildTrends(history: StoredPoolHistory, nowMs = Date.now()): {
  trends: PoolTrendsResponse;
  commandIndex: Map<string, CommandTimingTrend>;
} {
  const days: DailyComputeTrend[] = [];
  const byDay = new Map<string, DailyComputeTrend>();
  for (let i = 29; i >= 0; i--) {
    const d = dayKey(nowMs - i * 864e5);
    const entry: DailyComputeTrend = { day: d, byProject: {}, byPlace: {}, totalHours: 0, jobs: 0 };
    days.push(entry);
    byDay.set(d, entry);
  }

  const projectTotals = new Map<string, { hours: number; jobs: number }>();
  const placeTotals = new Map<string, { hours: number; jobs: number }>();

  // Fold archived days first
  for (const [d, arch] of Object.entries(history.archivedDays || {})) {
    const bucket = byDay.get(d);
    if (!bucket) continue;
    bucket.jobs += arch.jobs;
    for (const [proj, hrs] of Object.entries(arch.byProject)) {
      bucket.byProject[proj] = round3((bucket.byProject[proj] ?? 0) + hrs);
      bucket.totalHours = round3(bucket.totalHours + hrs);
      const pt = projectTotals.get(proj) ?? { hours: 0, jobs: 0 };
      pt.hours += hrs;
      projectTotals.set(proj, pt);
    }
    for (const [pl, hrs] of Object.entries(arch.byPlace)) {
      bucket.byPlace[pl] = round3((bucket.byPlace[pl] ?? 0) + hrs);
      const plT = placeTotals.get(pl) ?? { hours: 0, jobs: 0 };
      plT.hours += hrs;
      placeTotals.set(pl, plT);
    }
  }

  // Group command timings from retained jobs
  const cmdGroups = new Map<string, { repo: string; sig: string; placeClass: string; allMs: number[]; okMs: number[]; lastMs: number }>();

  for (const j of history.jobs) {
    const t = Date.parse(j.ts);
    const bucket = byDay.get(dayKey(t));
    if (bucket) {
      const hrs = (j.billedMs ?? j.wallMs) / 3.6e6;
      bucket.byProject[j.repo] = round3((bucket.byProject[j.repo] ?? 0) + hrs);
      bucket.byPlace[j.placeClass] = round3((bucket.byPlace[j.placeClass] ?? 0) + hrs);
      bucket.totalHours = round3(bucket.totalHours + hrs);
      bucket.jobs += 1;

      const pt = projectTotals.get(j.repo) ?? { hours: 0, jobs: 0 };
      pt.hours += hrs;
      pt.jobs += 1;
      projectTotals.set(j.repo, pt);

      const plT = placeTotals.get(j.placeClass) ?? { hours: 0, jobs: 0 };
      plT.hours += hrs;
      plT.jobs += 1;
      placeTotals.set(j.placeClass, plT);
    }

    const key = `${j.repo}\u0000${j.sig}\u0000${j.placeClass}`;
    let g = cmdGroups.get(key);
    if (!g) {
      g = { repo: j.repo, sig: j.sig, placeClass: j.placeClass, allMs: [], okMs: [], lastMs: j.wallMs };
      cmdGroups.set(key, g);
    }
    g.allMs.push(j.wallMs);
    if (j.exitCode === 0 || j.exitCode === null) g.okMs.push(j.wallMs);
    g.lastMs = j.wallMs;
  }

  const commandIndex = new Map<string, CommandTimingTrend>();
  const allCommands: CommandTimingTrend[] = [];
  for (const g of cmdGroups.values()) {
    const sample = g.okMs.length > 0 ? g.okMs : g.allMs;
    const sorted = [...sample].sort((a, b) => a - b);
    const item: CommandTimingTrend = {
      repo: g.repo,
      sig: g.sig,
      placeClass: g.placeClass,
      runs: g.allMs.length,
      p50Ms: percentile(sorted, 0.5),
      p90Ms: percentile(sorted, 0.9),
      p99Ms: percentile(sorted, 0.99),
      lastMs: g.lastMs,
      recentMs: sample.slice(-12),
    };
    allCommands.push(item);
    commandIndex.set(`${g.repo}\u0000${g.sig}\u0000${g.placeClass}`, item);
    if (!commandIndex.has(`${g.repo}\u0000${g.sig}`)) {
      commandIndex.set(`${g.repo}\u0000${g.sig}`, item);
    }
  }

  allCommands.sort((a, b) => b.runs - a.runs || b.p50Ms - a.p50Ms);

  const byProjectTotals = Array.from(projectTotals.entries())
    .map(([project, v]) => ({ project, hours: round3(v.hours), jobs: v.jobs }))
    .sort((a, b) => b.hours - a.hours || b.jobs - a.jobs);

  const byPlaceTotals = Array.from(placeTotals.entries())
    .map(([place, v]) => ({ place, hours: round3(v.hours), jobs: v.jobs }))
    .sort((a, b) => b.hours - a.hours || b.jobs - a.jobs);

  const totalJobs30d = days.reduce((s, d) => s + d.jobs, 0);
  const totalHours30d = round2(days.reduce((s, d) => s + d.totalHours, 0));

  return {
    trends: {
      days,
      byProjectTotals,
      byPlaceTotals,
      topCommands: allCommands.slice(0, 10),
      totalJobs30d,
      totalHours30d,
    },
    commandIndex,
  };
}

export function buildPoolSummary(args: {
  hubUrl: string;
  joinToken: string;
  fleetNodes: FleetNode[];
  leases: Lease[];
  snapshot: StoredPoolSnapshot | null;
  history: StoredPoolHistory;
  recentEvents?: ProcessEventRecord[];
  nowMs?: number;
}): PoolSummaryResponse {
  const nowMs = args.nowMs ?? Date.now();
  const baseList = baselinePlaces();
  const baseById = new Map(baseList.map((p) => [p.id, p]));
  const places: PoolPlaceSummary[] = [];

  const vpsFleet = args.fleetNodes.find(isVpsNode) ?? null;
  const pcFleet = args.fleetNodes.find(isOwnerPcNode) ?? null;
  const extraFleet = args.fleetNodes.filter((n) => n !== vpsFleet && n !== pcFleet);

  const mergeStaticPlace = (id: string): PoolPlaceSummary => {
    const base = baseById.get(id)!;
    const ov = args.snapshot?.places?.[id];
    const rawCaps = ov?.capabilities ?? args.snapshot?.capabilities?.[id] ?? base.capabilities;
    if (!ov && !rawCaps) return { ...base };
    const caps = rawCaps ? nodeCapabilitiesOf({
      hardware: {
        platform: (ov?.platform ?? base.platform).split("·", 1)[0].trim(),
        gpuName: ov?.gpuName ?? base.gpuName,
        vramTotalGb: ov?.vramTotalGb ?? base.vramTotalGb,
      },
      capabilities: rawCaps,
    }) : null;
    const missingFromCaps = caps?.tools ? missingToolchainsFromTools(caps.tools) : null;
    const merged: PoolPlaceSummary = {
      ...base,
      ...ov,
      capabilities: caps ?? null,
      warmRepos: ov?.warmRepos ?? caps?.warmRepos ?? base.warmRepos,
      missingToolchains: ov?.missingToolchains ?? missingFromCaps ?? base.missingToolchains,
      loadHistory: ov?.loadHistory ?? base.loadHistory,
      updatedAt: ov?.updatedAt ?? args.snapshot?.updatedAt ?? base.updatedAt,
    };
    return merged;
  };

  // 1. Owner's PC (fleet-backed if joined, else snapshot/baseline)
  if (pcFleet) {
    places.push(fleetNodeToPlace(pcFleet, "pc", baseById.get("pc"), args.snapshot?.places?.pc));
  } else {
    places.push(mergeStaticPlace("pc"));
  }

  // 2. VPS: the game host (fleet-backed if joined, else snapshot/baseline)
  if (vpsFleet) {
    places.push(fleetNodeToPlace(vpsFleet, "vps", baseById.get("vps"), args.snapshot?.places?.vps));
  } else {
    places.push(mergeStaticPlace("vps"));
  }

  // 3. Additional joined fleet machines
  for (const n of extraFleet) {
    places.push(fleetNodeToPlace(n, "fleet", undefined, args.snapshot?.places?.[`fleet:${n.id}`]));
  }

  // 4. Cloud pool providers (Boat, Colab, GCP)
  places.push(mergeStaticPlace("boat"));
  places.push(mergeStaticPlace("colab"));
  const gcp = mergeStaticPlace("gcp");
  if (gcp.gcpLive) {
    gcp.gcpLive = rollGcpLive(gcp.gcpLive, nowMs);
    const running = gcp.gcpLive.vms.filter((v) => v.running && !v.pastCap);
    gcp.status = running.length > 0 ? "busy" : "ready";
    const burn = `$${gcp.gcpLive.burnUsdH.toFixed(3)}/h`;
    gcp.statusDetail = running.length > 0 ? `${running.length} VM${running.length === 1 ? "" : "s"} running · ${burn}` : `no VMs running · ${burn}`;
  }
  places.push(gcp);

  // Update billing summaries on Boat/Colab/GCP from live expiring balances
  const expiring = buildExpiringBalances(args.snapshot, args.history, nowMs, gcp.gcpLive ? { gcp: gcp.gcpLive.remainingUsd } : {});
  for (const exp of expiring) {
    const target = places.find((p) => p.id === exp.id);
    if (!target) continue;
    if (exp.unit === "plan-h") target.billingSummary = `${exp.remaining.toFixed(1)} plan h left`;
    else if (exp.unit === "CU") target.billingSummary = `${exp.remaining.toLocaleString("en-US", { maximumFractionDigits: 1 })} CU`;
    else if (exp.unit === "USD") target.billingSummary = `$${exp.remaining.toFixed(2)} credit`;
  }

  const { trends, commandIndex } = buildTrends(args.history, nowMs);
  const runningJobs = buildRunningJobs(args.leases, args.fleetNodes, commandIndex, nowMs);

  const resources = {
    cpu: buildResourceTotals(places, args.leases, "cpu"),
    ram: buildResourceTotals(places, args.leases, "ram"),
    vram: buildResourceTotals(places, args.leases, "vram"),
  };

  return {
    hubUrl: args.hubUrl,
    joinToken: args.joinToken,
    generatedAt: new Date(nowMs).toISOString(),
    snapshotUpdatedAt: args.snapshot?.updatedAt ?? null,
    hasLiveSnapshot: Boolean(args.snapshot),
    resources,
    expiring,
    runningJobs,
    recentJobs: args.history.jobs.slice(-12).reverse(),
    recentEvents: args.recentEvents ? [...args.recentEvents].reverse() : [],
    places,
    fleetNodes: args.fleetNodes,
    trends,
  };
}
