// Additive live-telemetry contract shared with the hub (telemetryHistory, job display fields) plus client fallbacks:
// command summarizer (base64 data: URLs, long paths), background-shell / process classifier, and project colors.
// Every accessor reads the optional backend field first and falls back to client-side inference, so the dashboard
// works against both the current hub and the one that sends these fields.

import type {
  FleetNode as SharedFleetNode,
  NodeCapabilities as SharedNodeCapabilities,
  PoolPlaceSummary,
  PoolRunningJob,
} from "../shared/types";

export type WorkerOs = "linux" | "windows" | "darwin";
export type GpuApi = "cuda" | "vulkan" | "d3d12" | "metal" | "rocm";

export const WORKER_OS_LABEL: Record<WorkerOs, string> = {
  linux: "LINUX",
  windows: "WIN",
  darwin: "MAC",
};

export interface NodeCapabilities extends SharedNodeCapabilities {
  os?: WorkerOs;
  gpuApis?: GpuApi[];
  gpuSoftware?: boolean;
  crossTargets?: string[];
}

export interface FleetNode extends Omit<SharedFleetNode, "capabilities" | "envVerify"> {
  capabilities?: NodeCapabilities | null;
  envVerify?: { ok: boolean; passed: number; total: number; digest?: string | null } | null;
}

export interface TelemetryPoint {
  t: number; // epoch ms
  cpuPct: number;
  ramUsedGb: number;
  cpuTempC: number | null;
  gpuUtilPct: number | null;
  gpuTempC: number | null;
  vramUsedGb: number | null;
}

export type JobCategory = "agent" | "build" | "server" | "shell" | "job";

/** Optional fields the hub may add; read only through the accessors below. */
type WithHistory = { telemetryHistory?: TelemetryPoint[] };
type JobExtras = { displayCmd?: string; isBackground?: boolean; procMemoryMb?: number; category?: JobCategory };
type HardwareExtras = {
  cpuModel?: string | null;
  physicalCores?: number | null;
  ramModel?: string | null;
  diskModel?: string | null;
};
type TelemetryExtras = {
  coreUtilPct?: number[] | null;
};
type PlaceHardwareExtras = HardwareExtras & TelemetryExtras;

export interface HardwareMeta {
  cpuModel: string | null;
  physicalCores: number | null;
  ramModel: string | null;
  diskModel: string | null;
  coreUtilPct: number[] | null;
}

function cleanText(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function cleanPositiveInt(v: unknown): number | null {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return null;
  return Math.round(v);
}

function cleanCoreUtilArray(v: unknown): number[] | null {
  if (!Array.isArray(v) || v.length === 0) return null;
  const out: number[] = [];
  for (const x of v) {
    if (typeof x !== "number" || !Number.isFinite(x)) out.push(0);
    else out.push(Math.max(0, Math.min(100, Math.round(x))));
  }
  return out;
}

/** Reads optional Track-1 hardware names, physical core count, and per-thread utilization safely from place or node. */
export function hardwareMetaOf(place: PoolPlaceSummary, node?: FleetNode): HardwareMeta {
  const p = place as PoolPlaceSummary & PlaceHardwareExtras;
  const hw = node?.hardware as (FleetNode["hardware"] & HardwareExtras) | undefined;
  const tel = node?.telemetry as (NonNullable<FleetNode["telemetry"]> & TelemetryExtras) | undefined;
  return {
    cpuModel: cleanText(p.cpuModel) ?? cleanText(hw?.cpuModel) ?? null,
    physicalCores: cleanPositiveInt(p.physicalCores) ?? cleanPositiveInt(hw?.physicalCores) ?? null,
    ramModel: cleanText(p.ramModel) ?? cleanText(hw?.ramModel) ?? null,
    diskModel: cleanText(p.diskModel) ?? cleanText(hw?.diskModel) ?? null,
    coreUtilPct: cleanCoreUtilArray(p.coreUtilPct) ?? cleanCoreUtilArray(tel?.coreUtilPct) ?? null,
  };
}

export const HOST_LOAD_PROJECT = "Host load";
export const HELD_PROJECT = "Reserved for owner";

export function normalizeProjectKey(project: string | null | undefined): string | null {
  const clean = (project || "").trim().toLowerCase();
  return clean.length > 0 ? clean : null;
}

export function projectsMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const na = normalizeProjectKey(a);
  const nb = normalizeProjectKey(b);
  return Boolean(na && nb && na === nb);
}

export const MAX_HISTORY_POINTS = 180;

export function telemetryHistoryOf(x: FleetNode | PoolPlaceSummary | null | undefined): TelemetryPoint[] {
  const h = (x as (WithHistory & object) | null | undefined)?.telemetryHistory;
  return Array.isArray(h) ? h : [];
}

/** Merges two histories by time (later source wins on equal timestamps), sorted, capped to the newest `max`. */
export function mergeHistories(a: TelemetryPoint[], b: TelemetryPoint[], max = MAX_HISTORY_POINTS): TelemetryPoint[] {
  if (a.length === 0) return b.slice(-max);
  if (b.length === 0) return a.slice(-max);
  const byT = new Map<number, TelemetryPoint>();
  for (const p of a) if (isValidPoint(p)) byT.set(Math.round(p.t / 1000), p);
  for (const p of b) if (isValidPoint(p)) byT.set(Math.round(p.t / 1000), p);
  return Array.from(byT.values())
    .sort((x, y) => x.t - y.t)
    .slice(-max);
}

export function isValidPoint(p: TelemetryPoint | null | undefined): p is TelemetryPoint {
  return Boolean(p) && Number.isFinite(p!.t) && Number.isFinite(p!.cpuPct);
}

/** Appends one point, dropping a repeat within 1 s of the last one and keeping the newest `max`. */
export function appendPoint(history: TelemetryPoint[], point: TelemetryPoint, max = MAX_HISTORY_POINTS): TelemetryPoint[] {
  if (!isValidPoint(point)) return history;
  const last = history[history.length - 1];
  if (last && Math.abs(point.t - last.t) < 1000) return [...history.slice(0, -1), point];
  if (last && point.t < last.t) return mergeHistories(history, [point], max);
  const next = [...history, point];
  return next.length > max ? next.slice(next.length - max) : next;
}

// ── Processes and jobs ──────────────────────────────────────────────────────

/** Idle terminal hosts and shells: zero real work, folded by default and never drawn as core blocks. */
const BACKGROUND_SHELLS = new Set([
  "conhost", "openconsole", "bash", "sh", "zsh", "dash", "cmd", "ssh", "ssh-agent", "pwsh", "powershell",
  "windowsterminal", "wt", "sleep", "tail", "timeout", "tee", "less", "more", "mintty", "winpty", "winpty-agent", "git-bash",
]);

export interface ParsedProcess {
  name: string; // lower-case, no .exe
  exe: string; // as reported
  memoryMb: number | null;
}

/** pc-sandbox reports each process as `name.exe (409 MB)`. Returns null for anything else. */
export function parseProcessCmd(cmd: string): ParsedProcess | null {
  const m = /^\s*([^\s()]+?)\s*\((\d+(?:\.\d+)?)\s*MB\)\s*$/i.exec(cmd || "");
  if (!m) return null;
  return { exe: m[1], name: m[1].replace(/\.exe$/i, "").toLowerCase(), memoryMb: Number(m[2]) };
}

export function isBackgroundShellName(name: string): boolean {
  return BACKGROUND_SHELLS.has(name.replace(/\.exe$/i, "").toLowerCase());
}

/** A process the machine reports about itself (pc-sandbox `w-<pid>`), not a pool job someone started. */
export function isProcessJob(job: Pick<PoolRunningJob, "id" | "cmd"> & JobExtras): boolean {
  if (typeof job.procMemoryMb === "number") return true;
  return /^w-\d+$/.test(job.id);
}

export function jobIsBackground(job: PoolRunningJob): boolean {
  const x = job as PoolRunningJob & JobExtras;
  if (typeof x.isBackground === "boolean") return x.isBackground;
  const p = parseProcessCmd(job.cmd);
  if (p) return isBackgroundShellName(p.name);
  const head = commandHead(job.cmd);
  return isBackgroundShellName(head) && job.cmd.trim().split(/\s+/).length === 1;
}

export function jobMemoryMb(job: PoolRunningJob): number | null {
  const x = job as PoolRunningJob & JobExtras;
  if (typeof x.procMemoryMb === "number") return x.procMemoryMb;
  return parseProcessCmd(job.cmd)?.memoryMb ?? null;
}

export function jobCategory(job: PoolRunningJob): JobCategory {
  const x = job as PoolRunningJob & JobExtras;
  if (x.category) return x.category;
  if (jobIsBackground(job)) return "shell";
  const p = parseProcessCmd(job.cmd);
  const name = p?.name ?? commandHead(job.cmd);
  const role = PROCESS_ROLES.find((r) => r.match.test(name));
  if (role) return role.category;
  return isProcessJob(job) ? "server" : "job";
}

/** A real pool job (Boat, GCP, Colab, build-box, friend worker) rather than a reported machine process. */
export function isPoolJob(job: PoolRunningJob): boolean {
  return !isProcessJob(job) && !jobIsBackground(job);
}

/** Cores a job should occupy on the square grid: 0 for background shells and reported processes (their CPU is in host load). */
export function jobGridCores(job: PoolRunningJob): number {
  if (!isPoolJob(job)) return 0;
  return Math.max(1, Math.round(job.cores || 2));
}

interface ProcessRole {
  match: RegExp;
  label: string;
  category: JobCategory;
}

/** Plain-English roles for the processes Jon's machines actually run. */
export const PROCESS_ROLES: ProcessRole[] = [
  { match: /^t3(-server|code)?$/, label: "T3 Sandbox Server", category: "server" },
  { match: /^claude(-code)?$/, label: "Claude Code", category: "agent" },
  { match: /^codex$/, label: "Codex", category: "agent" },
  { match: /^(agy|antigravity|gemini)$/, label: "Gemini agent", category: "agent" },
  { match: /^opencode$/, label: "OpenCode", category: "agent" },
  { match: /^kache(-engine|-cl|-clang-cl)?$/, label: "Kache Build Cache", category: "build" },
  { match: /^(cargo|rustc|rust-analyzer)$/, label: "Rust build", category: "build" },
  { match: /^(java|javaw|gradle|gradlew)$/, label: "Gradle / Java build", category: "build" },
  { match: /^(cl|link|msbuild|ninja|cmake|clang|clang-cl|gcc|g\+\+|make)$/, label: "C/C++ build", category: "build" },
  { match: /^(node|bun|deno|tsx|vite|vitest|wrangler|workerd)$/, label: "JS runtime", category: "server" },
  { match: /^(python|python3|pythonw|uv)$/, label: "Python", category: "job" },
  { match: /^(llama-server|ollama|vllm)$/, label: "Local LLM server", category: "server" },
  { match: /^(chrome|msedge|chromium)$/, label: "Headless browser", category: "job" },
  { match: /^(watch-run|win-supervise|pc-sandbox-supervisor|pc-probe)$/, label: "Compute supervisor", category: "server" },
];

export function processRoleLabel(name: string): string {
  const n = name.replace(/\.exe$/i, "").toLowerCase();
  if (isBackgroundShellName(n)) return "Background shell";
  return PROCESS_ROLES.find((r) => r.match.test(n))?.label ?? name.replace(/\.exe$/i, "");
}

// ── Command summaries ───────────────────────────────────────────────────────

function basename(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").split("/").pop() || p;
}

/** The program a command runs, lower-case, without path or .exe (`C:\\x\\bun.exe run` -> `bun`). */
export function commandHead(cmd: string): string {
  const t = (cmd || "").trim();
  const quoted = /^"([^"]+)"/.exec(t);
  const first = quoted ? quoted[1] : t.split(/\s+/)[0] || "";
  return basename(first).replace(/\.(exe|cmd|bat)$/i, "").toLowerCase();
}

function decodeBase64(s: string): string | null {
  try {
    const clean = s.replace(/[^A-Za-z0-9+/=_-]/g, "").replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(clean);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

/** First line of a decoded inline script that says what it does (a comment wins, then the first real statement). */
function describeScript(src: string): string {
  const lines = src.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const comment = lines.find((l) => /^(\/\/|#)\s*\S/.test(l) && !/^#!/.test(l));
  if (comment) return comment.replace(/^(\/\/|#)\s*/, "");
  const spawnCall = /(?:spawnSync|spawn|execSync|exec|execFileSync|\$)\s*\(\s*[`'"]([^`'"]+)[`'"](?:\s*,\s*\[([^\]]*)\])?/.exec(src);
  if (spawnCall) {
    const argv = (spawnCall[2] || "").split(",").map((a) => a.trim().replace(/^[`'"]|[`'"]$/g, "")).filter(Boolean);
    return [basename(spawnCall[1]), ...argv].join(" ");
  }
  const stmt = lines.find((l) => !/^import\b/.test(l)) ?? lines[0] ?? "";
  return stmt.length > 80 ? `${stmt.slice(0, 77)}…` : stmt;
}

/**
 * A short human-readable summary of a command: base64 `data:` scripts are decoded and described, long absolute paths are
 * cut to their file names, and anything still long is truncated. The raw command stays available for an expand toggle.
 */
export function summarizeCommand(cmd: string, max = 96): string {
  let t = (cmd || "").trim().replace(/\s+/g, " ");
  if (!t) return "—";
  const proc = parseProcessCmd(t);
  if (proc) return proc.exe;
  const data = /data:(?:text|application)\/(?:javascript|typescript|x-typescript|x-sh|plain)(?:;[\w=-]+)*;base64,([A-Za-z0-9+/=_-]+)/i.exec(t);
  if (data) {
    const decoded = decodeBase64(data[1]);
    const runner = commandHead(t.slice(0, data.index)) || "node";
    const what = decoded ? describeScript(decoded) : "inline script";
    const kb = Math.max(0.1, Math.round((data[1].length * 0.75) / 102.4) / 10);
    t = `${runner} inline script (${kb} KB): ${what}`;
  }
  // `cd /srv/project && real command` -> `real command`
  t = t.replace(/^cd\s+("[^"]+"|\S+)\s*(&&|;)\s*/i, "");
  // Absolute paths -> their last segment.
  t = t.replace(/"?(?:[A-Za-z]:)?(?:[\\/][^\s"\\/]+){2,}[\\/]([^\s"\\/]+)"?/g, (_m, last: string) => last);
  t = t.replace(/\b([\w.-]+)\.exe\b/gi, "$1");
  if (t.length > max) t = `${t.slice(0, max - 1)}…`;
  return t;
}

export function jobDisplayCmd(job: PoolRunningJob, max = 96): string {
  const x = job as PoolRunningJob & JobExtras;
  if (x.displayCmd && x.displayCmd.trim()) return x.displayCmd.length > max ? `${x.displayCmd.slice(0, max - 1)}…` : x.displayCmd;
  return summarizeCommand(job.cmd, max);
}

/** True when the summary hides something worth an "expand raw command" toggle. */
export function commandIsAbbreviated(job: PoolRunningJob): boolean {
  return jobDisplayCmd(job, 400).replace(/\s+/g, " ") !== job.cmd.trim().replace(/\s+/g, " ");
}

/** Project for a job: the hub's repo, unless it fell back to its catch-all for a command whose path names a repo. */
export function jobProject(job: Pick<PoolRunningJob, "repo" | "cmd">): string {
  const repo = (job.repo || "").trim();
  if (repo && repo !== "4thwall") return repo;
  const projectDir = /[\\/](?:srv|Projects|projects|repos)[\\/]([\w.-]+)/;
  const m = projectDir.exec(job.cmd || "") ?? projectDir.exec(decodedInlineScript(job.cmd) ?? "");
  if (m) return m[1];
  return repo || "job";
}

/** The source of a base64 `data:` script inside a command, or null. */
export function decodedInlineScript(cmd: string): string | null {
  const data = /data:(?:text|application)\/[\w-]+(?:;[\w=-]+)*;base64,([A-Za-z0-9+/=_-]+)/i.exec(cmd || "");
  return data ? decodeBase64(data[1]) : null;
}

// ── Colors ─────────────────────────────────────────────────────────────────

/** Distinct, high-contrast operational colors (no purple/violet). Amber is reserved for "Reserved for owner", slate for host load. */
export const PROJECT_PALETTE = ["#2563EB", "#059669", "#EA580C", "#0891B2", "#E11D48", "#65A30D", "#0F766E", "#0369A1", "#1E40AF"];
export const HOST_LOAD_COLOR = "#475569";
export const HELD_COLOR = "#D97706";

/** Known projects keep the same color forever; others hash into the palette. */
const FIXED_PROJECT_COLORS: Record<string, string> = {
  "ark-render": "#2563EB",
  "modding-accelerator": "#059669",
  "4thwall": "#EA580C",
  appforgutters: "#0891B2",
  vigil: "#E11D48",
  jgengine: "#65A30D",
  qwen4: "#0369A1",
  robrun: "#0F766E",
  compute: "#1E40AF",
};

export function projectColor(project: string): string {
  const key = (project || "").toLowerCase();
  if (FIXED_PROJECT_COLORS[key]) return FIXED_PROJECT_COLORS[key];
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return PROJECT_PALETTE[h % PROJECT_PALETTE.length];
}

/** `#RRGGBB` + alpha (0..1) as an rgba() string for soft fills. */
export function withAlpha(hex: string, alpha: number): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

/** Per-machine line colors for the trend charts, in a stable order. */
export const MACHINE_LINE_COLORS = ["#2563EB", "#EA580C", "#059669", "#E11D48", "#0891B2", "#65A30D", "#0F172A"];

// ── Job queue & remote GPU service leases (additive on GET /api/fleet) ──────

export type QueueNeedKind = "cpu" | "gpu" | "disk";
export type QueuePriority = "high" | "normal" | "low";
export type QueueJobStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";

export interface QueueNeed {
  kind: QueueNeedKind;
  cores?: number;
  ramGb?: number;
  gpu?: boolean;
  vramGb?: number;
  diskGb?: number;
  os?: WorkerOs;
  gpuApi?: GpuApi;
  requireEnvVerified?: boolean;
  crossTarget?: string;
}

export interface QueueJob {
  id: string;
  cmd: string;
  cwd?: string;
  repo?: string;
  need: QueueNeed;
  priority: QueuePriority;
  status: QueueJobStatus;
  attempts: number;
  maxRetries: number;
  requestedBy: string;
  targetNodeId?: string;
  assignedNodeId?: string;
  assignedNodeLabel?: string;
  waitingReason?: string;
  exitCode?: number;
  lastError?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface QueueSummary {
  queued: number;
  running: number;
  cpu: number;
  gpu: number;
  disk: number;
}

export interface QueueState {
  jobs: QueueJob[];
  summary: QueueSummary;
}

export interface EnqueueJobInput {
  cmd: string;
  need: QueueNeed;
  priority: QueuePriority;
  requestedBy?: string;
}

export type GpuServiceLeaseStatus = "queued" | "active" | "yielding" | "stopped";

export interface GpuServiceLease {
  id: string;
  nodeId: string;
  nodeLabel: string;
  gpuName: string;
  lesseeHost: string;
  serviceCmd: string;
  localPort: number;
  remotePort: number;
  vramGb: number;
  status: GpuServiceLeaseStatus;
  waitingReason?: string;
  createdAt: string;
  startedAt?: string;
  stoppedAt?: string;
}

/** Response shape for GET /api/fleet; queue and gpuLeases are optional so older hubs degrade cleanly. */
export interface FleetSnapshot {
  hubUrl: string;
  joinToken: string;
  nodes: FleetNode[];
  queue?: QueueState;
  gpuLeases?: GpuServiceLease[];
}

export const EMPTY_QUEUE_SUMMARY: QueueSummary = { queued: 0, running: 0, cpu: 0, gpu: 0, disk: 0 };

/** Derives queue counts from a job list (active = queued + running), used as a fallback if summary is omitted. */
export function computeQueueSummary(jobs: readonly QueueJob[]): QueueSummary {
  let queued = 0;
  let running = 0;
  let cpu = 0;
  let gpu = 0;
  let disk = 0;
  for (const job of jobs) {
    if (job.status !== "queued" && job.status !== "running") continue;
    if (job.status === "queued") queued += 1;
    else running += 1;
    if (job.need.kind === "gpu") gpu += 1;
    else if (job.need.kind === "disk") disk += 1;
    else cpu += 1;
  }
  return { queued, running, cpu, gpu, disk };
}

/** Reads queue state safely from GET /api/fleet (returns empty state against older hubs). */
export function queueStateOf(fleet: Pick<FleetSnapshot, "queue"> | null | undefined): QueueState {
  const raw = fleet?.queue;
  if (!raw || !Array.isArray(raw.jobs)) {
    return { jobs: [], summary: { ...EMPTY_QUEUE_SUMMARY } };
  }
  const summary =
    raw.summary &&
    typeof raw.summary.queued === "number" &&
    typeof raw.summary.running === "number"
      ? raw.summary
      : computeQueueSummary(raw.jobs);
  return { jobs: raw.jobs, summary };
}

/** Reads remote GPU service leases safely from GET /api/fleet (returns [] against older hubs). */
export function gpuLeasesOf(fleet: Pick<FleetSnapshot, "gpuLeases"> | null | undefined): GpuServiceLease[] {
  return Array.isArray(fleet?.gpuLeases) ? fleet.gpuLeases : [];
}
