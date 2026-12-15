// Job queue management view & Overview summary bar: flat hairline-divided Voltage layout, sharp 0px corners,
// Signal Orange active filters & CTA, inline status dots (no rounded pills), and inline enqueue form.

import { useId, useState } from "react";
import { formatDetroitTime, formatNumber } from "../format";
import {
  computeQueueSummary,
  projectColor,
  projectsMatch,
  summarizeCommand,
  WORKER_OS_LABEL,
  type EnqueueJobInput,
  type QueueJob,
  type QueueNeed,
  type QueueNeedKind,
  type QueuePriority,
  type QueueSummary,
} from "../liveTypes";

export type QueueFilter = "all" | QueueNeedKind;

export interface EnqueueDraft {
  cmd: string;
  kind: QueueNeedKind;
  cores: string;
  ramGb: string;
  vramGb: string;
  diskGb: string;
  os?: QueueNeed["os"] | "";
  gpuApi?: QueueNeed["gpuApi"] | "";
  priority: QueuePriority;
  requestedBy?: string;
}

export const DEFAULT_ENQUEUE_DRAFT: EnqueueDraft = {
  cmd: "",
  kind: "cpu",
  cores: "",
  ramGb: "",
  vramGb: "",
  diskGb: "",
  os: "",
  gpuApi: "",
  priority: "normal",
};

export interface GroupedQueueJobs {
  active: QueueJob[];
  recent: QueueJob[];
}

export type QueueJobAction = "promote" | "cancel" | "retry";

export interface QueueActionPending {
  jobId: string;
  action: QueueJobAction;
}

const PRIORITY_RANK: Record<QueuePriority, number> = {
  high: 0,
  normal: 1,
  low: 2,
};

const RESOURCE_BADGE: Record<QueueNeedKind, { label: string; className: string }> = {
  cpu: { label: "CPU", className: "bg-white text-[#1d4ed8] border-[#1d4ed8]" },
  gpu: { label: "GPU", className: "bg-white text-[#0891B2] border-[#0891B2]" },
  disk: { label: "DISK", className: "bg-white text-[#d9480f] border-[#d9480f]" },
};

const FILTER_OPTIONS: ReadonlyArray<{ key: QueueFilter; label: string }> = [
  { key: "all", label: "All" },
  { key: "cpu", label: "CPU" },
  { key: "gpu", label: "GPU" },
  { key: "disk", label: "Disk" },
];

const TARGET_SELECT_CLASS = "block w-full px-2 py-1 text-xs text-[#14161a] bg-white border border-[#c8cdd8] rounded-none focus:outline-none focus:border-[#d9480f]";

function parseTimeMs(iso: string | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

/** Filters queue jobs by resource kind ("all" returns every job). */
export function filterQueueJobs(jobs: readonly QueueJob[], filter: QueueFilter): QueueJob[] {
  if (filter === "all") return [...jobs];
  return jobs.filter((job) => job.need.kind === filter);
}

/** Live counts for the All / CPU / GPU / Disk filter chips; matches the visible job list and degrades to summary if jobs are empty. */
export function queueFilterCounts(jobs: readonly QueueJob[], summary?: QueueSummary): Record<QueueFilter, number> {
  if (jobs.length === 0 && summary) {
    const total = summary.cpu + summary.gpu + summary.disk;
    if (total > 0) {
      return { all: total, cpu: summary.cpu, gpu: summary.gpu, disk: summary.disk };
    }
  }
  const counts: Record<QueueFilter, number> = { all: jobs.length, cpu: 0, gpu: 0, disk: 0 };
  for (const job of jobs) {
    if (job.need.kind === "gpu") counts.gpu += 1;
    else if (job.need.kind === "disk") counts.disk += 1;
    else counts.cpu += 1;
  }
  return counts;
}

/** Splits jobs into active (running first, then queued by priority & FIFO) and recent finished (newest first). */
export function groupQueueJobs(jobs: readonly QueueJob[]): GroupedQueueJobs {
  const active: QueueJob[] = [];
  const recent: QueueJob[] = [];
  for (const job of jobs) {
    if (job.status === "running" || job.status === "queued") active.push(job);
    else recent.push(job);
  }
  active.sort((a, b) => {
    if (a.status !== b.status) return a.status === "running" ? -1 : 1;
    if (a.status === "queued") {
      const p = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
      if (p !== 0) return p;
    }
    const t = parseTimeMs(a.startedAt ?? a.createdAt) - parseTimeMs(b.startedAt ?? b.createdAt);
    return t !== 0 ? t : a.id.localeCompare(b.id);
  });
  recent.sort((a, b) => {
    const t = parseTimeMs(b.finishedAt ?? b.startedAt ?? b.createdAt) - parseTimeMs(a.finishedAt ?? a.startedAt ?? a.createdAt);
    return t !== 0 ? t : a.id.localeCompare(b.id);
  });
  return { active, recent };
}

function parseOptionalPositive(raw: string, fieldLabel: string): { ok: true; value?: number } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: undefined };
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n <= 0) {
    return { ok: false, error: `${fieldLabel} must be a positive number.` };
  }
  return { ok: true, value: n };
}

/** Validates the inline enqueue form and builds the exact POST /api/queue JSON body. */
export function buildEnqueuePayload(
  draft: EnqueueDraft,
): { ok: true; payload: EnqueueJobInput } | { ok: false; error: string } {
  const cmd = draft.cmd.trim();
  if (!cmd) return { ok: false, error: "Enter a command to enqueue." };

  const need: QueueNeed = { kind: draft.kind };
  if (draft.os) need.os = draft.os;
  if (draft.gpuApi) need.gpuApi = draft.gpuApi;
  if (draft.kind === "cpu") {
    const cores = parseOptionalPositive(draft.cores, "Cores");
    if (!cores.ok) return cores;
    const ram = parseOptionalPositive(draft.ramGb, "RAM (GB)");
    if (!ram.ok) return ram;
    if (cores.value != null) need.cores = Math.round(cores.value);
    if (ram.value != null) need.ramGb = ram.value;
  } else if (draft.kind === "gpu") {
    need.gpu = true;
    const vram = parseOptionalPositive(draft.vramGb, "VRAM (GB)");
    if (!vram.ok) return vram;
    if (vram.value != null) need.vramGb = vram.value;
  } else if (draft.kind === "disk") {
    const disk = parseOptionalPositive(draft.diskGb, "Disk (GB)");
    if (!disk.ok) return disk;
    if (disk.value != null) need.diskGb = disk.value;
  }

  const requestedBy = draft.requestedBy?.trim();
  return {
    ok: true,
    payload: {
      cmd,
      need,
      priority: draft.priority,
      ...(requestedBy ? { requestedBy } : {}),
    },
  };
}

/** Admin actions allowed for a job in its current status and priority. */
export function availableJobActions(job: QueueJob, isAdmin: boolean): QueueJobAction[] {
  if (!isAdmin) return [];
  const actions: QueueJobAction[] = [];
  if (job.status === "queued" && job.priority !== "high") actions.push("promote");
  if (job.status === "queued" || job.status === "running") actions.push("cancel");
  if (job.status === "failed" || job.status === "cancelled") actions.push("retry");
  return actions;
}

/** Compact resource requirement label (e.g. "6c · 12 GB", "10 GB VRAM", "120 GB disk"). */
export function formatNeedAsk(need: QueueNeed): string {
  if (need.kind === "gpu") {
    return need.vramGb && need.vramGb > 0 ? `${formatNumber(need.vramGb)} GB VRAM` : "GPU";
  }
  if (need.kind === "disk") {
    return need.diskGb && need.diskGb > 0 ? `${formatNumber(need.diskGb, 0)} GB disk` : "Disk";
  }
  const parts: string[] = [];
  if (need.cores && need.cores > 0) parts.push(`${Math.round(need.cores)}c`);
  if (need.ramGb && need.ramGb > 0) parts.push(`${formatNumber(need.ramGb)} GB`);
  return parts.length > 0 ? parts.join(" · ") : "CPU";
}

function QueueCapabilityTags({ need }: { need: QueueNeed }) {
  const tags = [
    { label: need.os && WORKER_OS_LABEL[need.os], title: "Target OS" },
    { label: need.gpuApi?.toUpperCase(), title: "Required GPU API" },
    { label: need.requireEnvVerified && "VERIFIED", title: "Requires a verified worker manifest" },
    { label: need.crossTarget, title: "Cross-compilation target" },
  ];
  return tags.map(({ label, title }) => label && (
    <span
      key={title}
      title={title}
      className="min-w-0 max-w-full border-l border-[#d9480f] pl-1 text-[10px] font-semibold text-[#14161a] [overflow-wrap:anywhere]"
    >
      {label}
    </span>
  ));
}

/** Formats waitingReason without duplicating a leading "Waiting:" prefix. */
export function formatWaitingReason(reason: string): string {
  const clean = reason.trim();
  if (!clean) return "";
  return /^waiting\b/i.test(clean) ? clean : `Waiting: ${clean}`;
}

/** Compact 1-line flat queue bar for Overview when any job is running or queued (zero card box). */
export function QueueSummaryBar({
  summary,
  onOpenQueue,
}: {
  summary: QueueSummary;
  onOpenQueue: () => void;
}) {
  const activeTotal = summary.running + summary.queued;
  if (activeTotal === 0) return null;

  const breakdown = [
    summary.cpu > 0 ? `${summary.cpu} CPU` : null,
    summary.gpu > 0 ? `${summary.gpu} GPU` : null,
    summary.disk > 0 ? `${summary.disk} Disk` : null,
  ].filter(Boolean);

  return (
    <div
      data-testid="overview-queue-bar"
      className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-1 text-xs"
    >
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 min-w-0">
        <span className="inline-flex items-center gap-1.5 font-display font-bold text-[#14161a]">
          <span className="inline-block w-1.5 h-1.5 bg-[#d9480f]" aria-hidden="true" />
          Job queue
        </span>
        <span className="font-mono text-[#14161a] font-medium tabular-nums">
          {summary.running} running · {summary.queued} queued
        </span>
        {breakdown.length > 0 && (
          <span className="font-mono text-[11px] text-[#585e6c] tabular-nums">({breakdown.join(" · ")})</span>
        )}
      </div>
      <button
        type="button"
        onClick={onOpenQueue}
        className="text-xs font-semibold text-[#d9480f] hover:text-[#b63a0a] whitespace-nowrap cursor-pointer"
      >
        Manage queue →
      </button>
    </div>
  );
}

interface QueueSectionProps {
  jobs: QueueJob[];
  summary?: QueueSummary;
  isAdmin: boolean;
  enqueueing?: boolean;
  pendingAction?: QueueActionPending | null;
  actionError?: string | null;
  onClearError?: () => void;
  onEnqueue: (input: EnqueueJobInput) => Promise<void> | void;
  onPromote: (jobId: string) => Promise<void> | void;
  onCancel: (jobId: string) => Promise<void> | void;
  onRetry: (jobId: string) => Promise<void> | void;
  highlightedProject?: string | null;
  onHoverProject?: (project: string | null) => void;
  onTogglePinProject?: (project: string) => void;
}

function JobRow({
  job,
  isAdmin,
  pendingAction,
  onPromote,
  onCancel,
  onRetry,
  highlightedProject,
  onHoverProject,
  onTogglePinProject,
}: {
  job: QueueJob;
  isAdmin: boolean;
  pendingAction: QueueActionPending | null | undefined;
  onPromote: (jobId: string) => Promise<void> | void;
  onCancel: (jobId: string) => Promise<void> | void;
  onRetry: (jobId: string) => Promise<void> | void;
  highlightedProject?: string | null;
  onHoverProject?: (project: string | null) => void;
  onTogglePinProject?: (project: string) => void;
}) {
  const [showFull, setShowFull] = useState(false);
  const badge = RESOURCE_BADGE[job.need.kind] ?? RESOURCE_BADGE.cpu;
  const actions = availableJobActions(job, isAdmin);
  const busy = pendingAction?.jobId === job.id ? pendingAction.action : null;
  const shortCmd = summarizeCommand(job.cmd, 96);
  const isAbbreviated = shortCmd !== job.cmd.trim().replace(/\s+/g, " ");
  const assignedLabel = job.assignedNodeLabel || job.assignedNodeId || null;
  const needText = formatNeedAsk(job.need);
  const tsIso = job.finishedAt ?? job.startedAt ?? job.createdAt;
  const showAttempts = job.attempts > 1 || (job.status === "failed" && job.attempts > 0);
  const project = job.repo?.trim() || null;
  const isHighlighted = Boolean(project && projectsMatch(highlightedProject, project));
  const isDimmed = Boolean(highlightedProject && !isHighlighted);

  return (
    <li
      className={`px-1 py-2 flex flex-col md:flex-row md:items-center md:justify-between gap-1.5 transition-opacity ${
        project && onTogglePinProject ? "cursor-pointer hover:bg-[#f6f7f9]" : ""
      } ${isHighlighted ? "bg-[#fde9e0]/50 border-l-2 pl-2" : ""} ${isDimmed ? "opacity-45" : ""}`}
      style={isHighlighted && project ? { borderLeftColor: projectColor(project) } : undefined}
      data-testid={`queue-job-${job.id}`}
      onMouseEnter={project ? () => onHoverProject?.(project) : undefined}
      onMouseLeave={project ? () => onHoverProject?.(null) : undefined}
      onClick={project ? () => onTogglePinProject?.(project) : undefined}
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <span className={`px-1 py-0.5 text-[10px] font-semibold rounded-none border leading-none shrink-0 ${badge.className}`}>
            {badge.label}
          </span>
          {job.priority === "high" && (
            <span className="px-1 py-0.5 text-[10px] font-semibold rounded-none border leading-none bg-[#fdf1d6] text-[#8f4a00] border-[#b45309] shrink-0">
              HIGH
            </span>
          )}
          {job.priority === "low" && (
            <span className="text-[11px] font-medium text-[#585e6c] shrink-0">Low</span>
          )}
          {job.status === "running" && (
            <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#1d4ed8] shrink-0">
              <span className="inline-block w-1.5 h-1.5 bg-[#1d4ed8]" aria-hidden="true" />
              Running
            </span>
          )}
          {job.status === "queued" && (
            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#585e6c] shrink-0">
              <span className="inline-block w-1.5 h-1.5 bg-[#585e6c]" aria-hidden="true" />
              Queued
            </span>
          )}
          {job.status === "succeeded" && (
            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#15803d] shrink-0">
              <span className="inline-block w-1.5 h-1.5 bg-[#15803d]" aria-hidden="true" />
              Succeeded
            </span>
          )}
          {job.status === "failed" && (
            <span className="px-1.5 py-0.5 text-[10px] font-semibold rounded-none border leading-none bg-[#fde8e8] text-[#c81e1e] border-[#c81e1e] shrink-0">
              Failed{job.exitCode != null ? ` (exit ${job.exitCode})` : ""}
            </span>
          )}
          {job.status === "cancelled" && (
            <span className="text-[11px] font-medium text-[#585e6c] shrink-0">Cancelled</span>
          )}
          {job.repo && <span className="font-semibold text-[#14161a] text-[13px] shrink-0">{job.repo}</span>}
          <span className="font-mono text-xs text-[#14161a] min-w-0 break-words [overflow-wrap:anywhere]">{shortCmd}</span>
        </div>

        <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-[#585e6c]">
          <span className="text-[#353942] font-medium">{job.requestedBy}</span>
          {assignedLabel ? (
            <>
              <span aria-hidden="true">→</span>
              <span className="text-[#14161a] font-medium">{assignedLabel}</span>
            </>
          ) : job.waitingReason ? (
            <>
              <span aria-hidden="true">·</span>
              <span className="text-[#b45309] font-medium">{formatWaitingReason(job.waitingReason)}</span>
            </>
          ) : (
            <>
              <span aria-hidden="true">·</span>
              <span>Pending placement</span>
            </>
          )}
          <span aria-hidden="true">·</span>
          <span className="font-mono tabular-nums">{needText}</span>
          {(job.status === "queued" || job.status === "running") && <QueueCapabilityTags need={job.need} />}
          {showAttempts && (
            <>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">
                attempt {job.attempts}/{Math.max(job.attempts, job.maxRetries)}
              </span>
            </>
          )}
          <span aria-hidden="true">·</span>
          <span className="font-mono tabular-nums">{formatDetroitTime(tsIso)}</span>
          {isAbbreviated && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setShowFull((v) => !v);
              }}
              className="text-[#14161a] underline cursor-pointer"
            >
              {showFull ? "Hide full command" : "Full command"}
            </button>
          )}
        </div>

        {showFull && (
          <code className="mt-1 block font-mono text-[11px] text-[#353942] bg-[#f6f7f9] border border-[#e1e4eb] px-2 py-1 rounded-none break-all max-h-24 overflow-auto">
            {job.cmd}
          </code>
        )}

        {job.lastError && (
          <p className="mt-1 text-xs text-[#c81e1e] break-words">{job.lastError}</p>
        )}
      </div>

      {actions.length > 0 && (
        <div className="shrink-0 flex flex-wrap items-center gap-1">
          {actions.includes("promote") && (
            <button
              type="button"
              disabled={busy !== null}
              data-testid={`promote-${job.id}`}
              onClick={(e) => {
                e.stopPropagation();
                onPromote(job.id);
              }}
              className="px-2 py-0.5 text-[11px] font-medium text-[#8f4a00] bg-white border border-[#b45309] rounded-none hover:bg-[#fdf1d6] disabled:opacity-50 cursor-pointer"
            >
              {busy === "promote" ? "Promoting…" : "Promote"}
            </button>
          )}
          {actions.includes("cancel") && (
            <button
              type="button"
              disabled={busy !== null}
              data-testid={`cancel-${job.id}`}
              onClick={(e) => {
                e.stopPropagation();
                onCancel(job.id);
              }}
              className="px-2 py-0.5 text-[11px] font-medium text-[#c81e1e] bg-white border border-[#c81e1e] rounded-none hover:bg-[#fde8e8] disabled:opacity-50 cursor-pointer"
            >
              {busy === "cancel" ? "Cancelling…" : "Cancel"}
            </button>
          )}
          {actions.includes("retry") && (
            <button
              type="button"
              disabled={busy !== null}
              data-testid={`retry-${job.id}`}
              onClick={(e) => {
                e.stopPropagation();
                onRetry(job.id);
              }}
              className="px-2 py-0.5 text-[11px] font-medium text-[#14161a] bg-white border border-[#c8cdd8] rounded-none hover:border-[#14161a] hover:bg-[#f6f7f9] disabled:opacity-50 cursor-pointer"
            >
              {busy === "retry" ? "Retrying…" : "Retry"}
            </button>
          )}
        </div>
      )}
    </li>
  );
}

export function QueueSection({
  jobs,
  summary,
  isAdmin,
  enqueueing = false,
  pendingAction = null,
  actionError = null,
  onClearError,
  onEnqueue,
  onPromote,
  onCancel,
  onRetry,
  highlightedProject = null,
  onHoverProject,
  onTogglePinProject,
}: QueueSectionProps) {
  const [filter, setFilter] = useState<QueueFilter>("all");
  const [formOpen, setFormOpen] = useState(false);
  const [draft, setDraft] = useState<EnqueueDraft>(DEFAULT_ENQUEUE_DRAFT);
  const [formError, setFormError] = useState<string | null>(null);
  const [recentExpanded, setRecentExpanded] = useState<boolean | null>(null);

  const cmdId = useId();
  const coresId = useId();
  const ramId = useId();
  const vramId = useId();
  const diskId = useId();

  const resolvedSummary = summary ?? computeQueueSummary(jobs);
  const counts = queueFilterCounts(jobs, resolvedSummary);
  const filtered = filterQueueJobs(jobs, filter);
  const { active, recent } = groupQueueJobs(filtered);
  const showRecent = recentExpanded ?? active.length === 0;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const built = buildEnqueuePayload(draft);
    if (!built.ok) {
      setFormError(built.error);
      return;
    }
    setFormError(null);
    try {
      await onEnqueue(built.payload);
      setDraft({ ...DEFAULT_ENQUEUE_DRAFT, kind: draft.kind });
      setFormOpen(false);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Could not enqueue job.");
    }
  };

  return (
    <section aria-labelledby="queue-heading" data-testid="queue-section" className="voltage-section">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 mb-2">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <h2 id="queue-heading" className="font-display text-sm font-bold text-[#14161a]">
            Job queue
          </h2>
          <span className="font-mono text-[11px] text-[#585e6c] tabular-nums">
            {resolvedSummary.running} running · {resolvedSummary.queued} queued
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div role="tablist" aria-label="Filter jobs by resource" className="inline-flex flex-wrap rounded-none border border-[#c8cdd8] bg-white">
            {FILTER_OPTIONS.map((opt) => {
              const selected = filter === opt.key;
              return (
                <button
                  key={opt.key}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  data-testid={`queue-filter-${opt.key}`}
                  onClick={() => setFilter(opt.key)}
                  className={`px-2 py-0.5 text-xs font-semibold rounded-none border-l first:border-l-0 border-[#c8cdd8] cursor-pointer tabular-nums ${
                    selected ? "bg-[#d9480f] text-white" : "text-[#353942] hover:bg-[#f6f7f9]"
                  }`}
                >
                  {opt.label}
                  <span className={`ml-1 font-mono ${selected ? "text-white/80" : "text-[#585e6c]"}`}>
                    {counts[opt.key]}
                  </span>
                </button>
              );
            })}
          </div>

          {isAdmin && (
            <button
              type="button"
              aria-expanded={formOpen}
              onClick={() => {
                setFormError(null);
                setFormOpen((v) => !v);
              }}
              className={`px-2.5 py-1 text-xs font-semibold rounded-none cursor-pointer ${
                formOpen
                  ? "bg-white text-[#353942] border border-[#c8cdd8] hover:border-[#14161a]"
                  : "bg-[#d9480f] text-white hover:bg-[#b63a0a]"
              }`}
            >
              {formOpen ? "Close form" : "Enqueue job"}
            </button>
          )}
        </div>
      </div>

      {isAdmin && formOpen && (
        <form
          onSubmit={handleSubmit}
          data-testid="enqueue-form"
          className="mb-3 p-3 bg-[#f6f7f9] border-t border-b border-[#e1e4eb] rounded-none space-y-2.5"
        >
          <div>
            <label htmlFor={cmdId} className="block text-[11px] font-semibold text-[#353942] mb-1">
              Command
            </label>
            <input
              id={cmdId}
              type="text"
              value={draft.cmd}
              onChange={(e) => setDraft((d) => ({ ...d, cmd: e.target.value }))}
              placeholder="cargo test --workspace"
              className="w-full px-2.5 py-1.5 text-xs font-mono bg-white border border-[#c8cdd8] rounded-none focus:outline-none focus:border-[#d9480f]"
            />
          </div>

          <div className="flex flex-wrap items-end gap-2.5">
            <div>
              <span className="block text-[11px] font-semibold text-[#353942] mb-1">Resource</span>
              <div className="inline-flex rounded-none border border-[#c8cdd8] bg-white">
                {(["cpu", "gpu", "disk"] as const).map((k) => (
                  <button
                    key={k}
                    type="button"
                    data-testid={`enqueue-kind-${k}`}
                    onClick={() => setDraft((d) => ({ ...d, kind: k }))}
                    className={`px-2.5 py-1 text-xs font-semibold rounded-none border-l first:border-l-0 border-[#c8cdd8] cursor-pointer ${
                      draft.kind === k ? "bg-[#d9480f] text-white" : "text-[#353942] hover:bg-[#f6f7f9]"
                    }`}
                  >
                    {k === "cpu" ? "CPU" : k === "gpu" ? "GPU" : "Disk"}
                  </button>
                ))}
              </div>
            </div>

            {draft.kind === "cpu" && (
              <>
                <div className="w-24">
                  <label htmlFor={coresId} className="block text-[11px] font-semibold text-[#353942] mb-1">
                    Cores
                  </label>
                  <input
                    id={coresId}
                    type="number"
                    min={1}
                    step={1}
                    value={draft.cores}
                    onChange={(e) => setDraft((d) => ({ ...d, cores: e.target.value }))}
                    placeholder="auto"
                    className="w-full px-2 py-1 text-xs font-mono bg-white border border-[#c8cdd8] rounded-none tabular-nums focus:outline-none focus:border-[#d9480f]"
                  />
                </div>
                <div className="w-24">
                  <label htmlFor={ramId} className="block text-[11px] font-semibold text-[#353942] mb-1">
                    RAM (GB)
                  </label>
                  <input
                    id={ramId}
                    type="number"
                    min={1}
                    step={1}
                    value={draft.ramGb}
                    onChange={(e) => setDraft((d) => ({ ...d, ramGb: e.target.value }))}
                    placeholder="auto"
                    className="w-full px-2 py-1 text-xs font-mono bg-white border border-[#c8cdd8] rounded-none tabular-nums focus:outline-none focus:border-[#d9480f]"
                  />
                </div>
              </>
            )}

            {draft.kind === "gpu" && (
              <div className="w-28">
                <label htmlFor={vramId} className="block text-[11px] font-semibold text-[#353942] mb-1">
                  VRAM (GB)
                </label>
                <input
                  id={vramId}
                  type="number"
                  min={1}
                  step={0.5}
                  value={draft.vramGb}
                  onChange={(e) => setDraft((d) => ({ ...d, vramGb: e.target.value }))}
                  placeholder="optional"
                  className="w-full px-2 py-1 text-xs font-mono bg-white border border-[#c8cdd8] rounded-none tabular-nums focus:outline-none focus:border-[#d9480f]"
                />
              </div>
            )}

            {draft.kind === "disk" && (
              <div className="w-28">
                <label htmlFor={diskId} className="block text-[11px] font-semibold text-[#353942] mb-1">
                  Disk (GB)
                </label>
                <input
                  id={diskId}
                  type="number"
                  min={1}
                  step={1}
                  value={draft.diskGb}
                  onChange={(e) => setDraft((d) => ({ ...d, diskGb: e.target.value }))}
                  placeholder="optional"
                  className="w-full px-2 py-1 text-xs font-mono bg-white border border-[#c8cdd8] rounded-none tabular-nums focus:outline-none focus:border-[#d9480f]"
                />
              </div>
            )}

            <label className="block text-[11px] font-semibold text-[#353942]">
              <span className="mb-1 block">Target OS</span>
              <select
                className={TARGET_SELECT_CLASS}
                value={draft.os}
                onChange={(e) => {
                  const os = e.currentTarget.value as EnqueueDraft["os"];
                  setDraft((d) => ({ ...d, os }));
                }}
              >
                <option value="">Any</option>
                <option value="linux">Linux</option>
                <option value="windows">Windows</option>
              </select>
            </label>

            <label className="block text-[11px] font-semibold text-[#353942]">
              <span className="mb-1 block">GPU API</span>
              <select
                className={TARGET_SELECT_CLASS}
                value={draft.gpuApi}
                onChange={(e) => {
                  const gpuApi = e.currentTarget.value as EnqueueDraft["gpuApi"];
                  setDraft((d) => ({ ...d, gpuApi }));
                }}
              >
                <option value="">Any</option>
                <option value="cuda">CUDA</option>
                <option value="vulkan">Vulkan</option>
                <option value="d3d12">D3D12</option>
              </select>
            </label>

            <div>
              <span className="block text-[11px] font-semibold text-[#353942] mb-1">Priority</span>
              <div className="inline-flex rounded-none border border-[#c8cdd8] bg-white">
                {(["high", "normal", "low"] as const).map((p) => (
                  <button
                    key={p}
                    type="button"
                    data-testid={`enqueue-priority-${p}`}
                    onClick={() => setDraft((d) => ({ ...d, priority: p }))}
                    className={`px-2.5 py-1 text-xs font-semibold rounded-none border-l first:border-l-0 border-[#c8cdd8] cursor-pointer capitalize ${
                      draft.priority === p ? "bg-[#14161a] text-white" : "text-[#353942] hover:bg-[#f6f7f9]"
                    }`}
                  >
                    {p}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex items-center gap-2 ml-auto">
              <button
                type="submit"
                disabled={enqueueing}
                className="px-3 py-1 text-xs font-semibold bg-[#d9480f] text-white rounded-none hover:bg-[#b63a0a] disabled:opacity-50 cursor-pointer"
              >
                {enqueueing ? "Submitting…" : "Submit job"}
              </button>
            </div>
          </div>

          {formError && (
            <p role="alert" className="text-xs text-[#c81e1e]">
              {formError}
            </p>
          )}
        </form>
      )}

      {actionError && (
        <div role="alert" className="mb-2 px-2.5 py-1.5 text-xs text-[#c81e1e] bg-[#fde8e8] border-l-2 border-[#c81e1e] rounded-none flex items-center justify-between gap-2">
          <span>{actionError}</span>
          {onClearError && (
            <button type="button" onClick={onClearError} className="underline cursor-pointer shrink-0">
              Dismiss
            </button>
          )}
        </div>
      )}

      {active.length === 0 ? (
        <p className="text-xs text-[#585e6c] py-1">
          {filter === "all"
            ? "No queued or running jobs."
            : `No queued or running ${filter.toUpperCase()} jobs.`}
        </p>
      ) : (
        <ul className="border-t border-b border-[#e1e4eb] divide-y divide-[#e1e4eb]" data-testid="queue-active-list">
          {active.map((job) => (
            <JobRow
              key={job.id}
              job={job}
              isAdmin={isAdmin}
              pendingAction={pendingAction}
              onPromote={onPromote}
              onCancel={onCancel}
              onRetry={onRetry}
              highlightedProject={highlightedProject}
              onHoverProject={onHoverProject}
              onTogglePinProject={onTogglePinProject}
            />
          ))}
        </ul>
      )}

      {recent.length > 0 && (
        <div className="mt-2">
          <button
            type="button"
            aria-expanded={showRecent}
            onClick={() => setRecentExpanded(!showRecent)}
            className="text-xs font-medium text-[#585e6c] hover:text-[#14161a] cursor-pointer"
          >
            {showRecent ? "▾" : "▸"} Recent completed &amp; failed ({recent.length})
          </button>
          {showRecent && (
            <ul
              className="mt-1.5 border-t border-b border-[#e1e4eb] divide-y divide-[#e1e4eb]"
              data-testid="queue-recent-list"
            >
              {recent.map((job) => (
                <JobRow
                  key={job.id}
                  job={job}
                  isAdmin={isAdmin}
                  pendingAction={pendingAction}
                  onPromote={onPromote}
                  onCancel={onCancel}
                  onRetry={onRetry}
                />
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
