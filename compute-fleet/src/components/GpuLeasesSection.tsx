// Remote GPU service leases panel: flat hairline-divided rows directly on #ffffff canvas, sharp 0px VRAM unit-square
// strip, inline square-dot status (Leased / Queued / Yielding / Stopped), live GPU temp/util, and sharp admin controls.

import { useId, useState } from "react";
import type { FleetNode, PoolPlaceSummary } from "../../shared/types";
import { formatDetroitTime, formatNumber, thermalLevel, type ThermalLevel } from "../format";
import { projectsMatch, summarizeCommand, withAlpha, type GpuServiceLease, type GpuServiceLeaseStatus } from "../liveTypes";
import { MiniGpuSliceShell } from "./HardwareShells";
import { chooseCapacityScale, VRAM_COLOR } from "./resourceBlocks";

export type GpuLeaseAction = "yield" | "stop";

export interface LeaseActionPending {
  leaseId: string;
  action: GpuLeaseAction;
}

export const LEASE_STATUS_LABEL: Record<GpuServiceLeaseStatus, string> = {
  active: "Leased",
  queued: "Queued",
  yielding: "Yielding",
  stopped: "Stopped",
};

const LEASE_STATUS_STYLE: Record<GpuServiceLeaseStatus, { dot: string; text: string }> = {
  active: { dot: "bg-[#15803d]", text: "text-[#15803d] font-semibold" },
  queued: { dot: "bg-[#585e6c]", text: "text-[#585e6c] font-medium" },
  yielding: { dot: "bg-[#b45309]", text: "text-[#b45309] font-semibold" },
  stopped: { dot: "bg-[#c8cdd8]", text: "text-[#585e6c]" },
};

const THERMAL_WORD: Record<ThermalLevel, string> = { cool: "Cool", warm: "Warm", hot: "Hot" };
const THERMAL_TEXT_CLASS: Record<ThermalLevel, string> = {
  cool: "text-[#15803d]",
  warm: "text-[#b45309]",
  hot: "text-[#c81e1e]",
};

const LIVE_STATUS_ORDER: Record<Exclude<GpuServiceLeaseStatus, "stopped">, number> = {
  active: 0,
  yielding: 1,
  queued: 2,
};

function parseTimeMs(iso: string | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

/** Splits GPU leases into live (active -> yielding -> queued) and stopped (newest first). */
export function groupGpuLeases(leases: readonly GpuServiceLease[]): {
  live: GpuServiceLease[];
  stopped: GpuServiceLease[];
} {
  const live: GpuServiceLease[] = [];
  const stopped: GpuServiceLease[] = [];
  for (const lease of leases) {
    if (lease.status === "stopped") stopped.push(lease);
    else live.push(lease);
  }
  live.sort((a, b) => {
    const sa = LIVE_STATUS_ORDER[a.status as Exclude<GpuServiceLeaseStatus, "stopped">] ?? 9;
    const sb = LIVE_STATUS_ORDER[b.status as Exclude<GpuServiceLeaseStatus, "stopped">] ?? 9;
    if (sa !== sb) return sa - sb;
    const t = parseTimeMs(a.startedAt ?? a.createdAt) - parseTimeMs(b.startedAt ?? b.createdAt);
    return t !== 0 ? t : a.id.localeCompare(b.id);
  });
  stopped.sort((a, b) => {
    const t = parseTimeMs(b.stoppedAt ?? b.startedAt ?? b.createdAt) - parseTimeMs(a.stoppedAt ?? a.startedAt ?? a.createdAt);
    return t !== 0 ? t : a.id.localeCompare(b.id);
  });
  return { live, stopped };
}

/** Admin actions allowed for a remote GPU lease in its current status. */
export function availableLeaseActions(lease: GpuServiceLease, isAdmin: boolean): GpuLeaseAction[] {
  if (!isAdmin) return [];
  const actions: GpuLeaseAction[] = [];
  if (lease.status === "active") actions.push("yield");
  if (lease.status === "active" || lease.status === "queued" || lease.status === "yielding") {
    actions.push("stop");
  }
  return actions;
}

interface GpuLeasesSectionProps {
  leases: GpuServiceLease[];
  places?: PoolPlaceSummary[];
  fleetNodes?: FleetNode[];
  isAdmin: boolean;
  pendingAction?: LeaseActionPending | null;
  actionError?: string | null;
  onClearError?: () => void;
  onYield: (leaseId: string) => Promise<void> | void;
  onStop: (leaseId: string) => Promise<void> | void;
  /** Compact mode for Overview: renders only when live leases exist and omits folded stopped leases. */
  compact?: boolean;
  highlightedProject?: string | null;
  onHoverProject?: (project: string | null) => void;
  onTogglePinProject?: (project: string) => void;
}

function LeaseVramStrip({
  lease,
  place,
  node,
}: {
  lease: GpuServiceLease;
  place: PoolPlaceSummary | undefined;
  node: FleetNode | undefined;
}) {
  const uid = useId().replace(/:/g, "");
  const totalVramGb = Math.max(lease.vramGb, place?.vramTotalGb || node?.hardware.vramTotalGb || 12);
  const scale = chooseCapacityScale(totalVramGb, "vram");
  const totalBoxes = scale.squares;

  const cell = totalBoxes <= 12 ? 14 : totalBoxes <= 24 ? 11 : 8.5;
  const gap = totalBoxes <= 16 ? 2 : 1.5;
  const pad = 1;
  const width = pad * 2 + totalBoxes * cell + Math.max(0, totalBoxes - 1) * gap;
  const height = pad * 2 + cell;

  const isQueued = lease.status === "queued";
  const isYielding = lease.status === "yielding";
  const isStopped = lease.status === "stopped";
  const accent = isYielding ? "#b45309" : isStopped ? "#9aa0ad" : VRAM_COLOR;

  const gpuTemp = place?.gpuTempC ?? node?.telemetry?.gpuTempC ?? null;
  const gpuUtil = place?.gpuUtilPct ?? node?.telemetry?.gpuUtilPct ?? null;
  const gpuCap = node?.limits.maxGpuTempC ?? 75;
  const lvl = thermalLevel(gpuTemp, gpuCap);
  const showLiveGpu = (lease.status === "active" || lease.status === "yielding") && (gpuTemp != null || gpuUtil != null);

  return (
    <div className="flex flex-wrap items-center gap-2 pt-0.5">
      <div className="inline-flex items-center gap-2 min-w-0">
        <MiniGpuSliceShell>
          <svg
            viewBox={`0 0 ${width} ${height}`}
            style={{ width: `${Math.min(width, 280)}px`, height: `${height}px` }}
            className="shrink-0 block select-none max-w-full"
            role="img"
            data-vram-box-count={totalBoxes}
            data-equal-rows="true"
            aria-label={`${formatNumber(lease.vramGb)} of ${formatNumber(totalVramGb)} GB VRAM (${totalBoxes} boxes)`}
          >
            {Array.from({ length: totalBoxes }).map((_, idx) => {
              const frac = Math.max(0, Math.min(1, lease.vramGb / scale.unitGb - idx));
              const filled = frac > 0.001;
              const x = pad + idx * (cell + gap);
              const fillH = Math.max(0.8, cell * frac);
              const fillY = pad + (cell - fillH);
              const clipId = `lv-${uid}-${idx}`;
              return (
                <g key={idx} data-lease-vram-box={idx}>
                  {filled && (
                    <clipPath id={clipId}>
                      <rect x={x} y={pad} width={cell} height={cell} rx={0} />
                    </clipPath>
                  )}
                  <rect x={x} y={pad} width={cell} height={cell} rx={0} fill="#ffffff" />
                  {filled && (
                    <rect
                      x={x}
                      y={fillY}
                      width={cell}
                      height={fillH}
                      rx={0}
                      clipPath={`url(#${clipId})`}
                      fill={
                        isQueued
                          ? withAlpha(accent, 0.22)
                          : withAlpha(accent, isStopped ? 0.3 : 0.84)
                      }
                    />
                  )}
                  <rect
                    x={x}
                    y={pad}
                    width={cell}
                    height={cell}
                    rx={0}
                    fill="none"
                    stroke={filled ? accent : "#c8cdd8"}
                    strokeDasharray={filled && isQueued ? "3 2" : undefined}
                    strokeWidth={filled ? 1.15 : 0.9}
                  />
                </g>
              );
            })}
          </svg>
        </MiniGpuSliceShell>
        <span className="font-mono text-[11px] font-medium text-[#353942] tabular-nums whitespace-nowrap">
          {formatNumber(lease.vramGb)}/{formatNumber(totalVramGb)} GB
        </span>
      </div>

      {showLiveGpu && (
        <span
          data-testid={`gpu-lease-live-${lease.id}`}
          className="inline-flex items-baseline gap-1 font-mono text-[11px] font-semibold tabular-nums whitespace-nowrap"
        >
          {gpuUtil != null && <span className="text-[#14161a]">{Math.round(gpuUtil)}% GPU</span>}
          {gpuUtil != null && gpuTemp != null && <span className="text-[#c8cdd8]" aria-hidden="true">·</span>}
          {gpuTemp != null && (
            <span className={lvl ? THERMAL_TEXT_CLASS[lvl] : "text-[#353942]"}>
              {Math.round(gpuTemp)}°C{lvl ? ` ${THERMAL_WORD[lvl]}` : ""}
            </span>
          )}
        </span>
      )}
    </div>
  );
}

function LeaseRow({
  lease,
  place,
  node,
  isAdmin,
  pendingAction,
  onYield,
  onStop,
  highlightedProject,
  onHoverProject,
  onTogglePinProject,
}: {
  lease: GpuServiceLease;
  place: PoolPlaceSummary | undefined;
  node: FleetNode | undefined;
  isAdmin: boolean;
  pendingAction: LeaseActionPending | null | undefined;
  onYield: (leaseId: string) => Promise<void> | void;
  onStop: (leaseId: string) => Promise<void> | void;
  highlightedProject?: string | null;
  onHoverProject?: (project: string | null) => void;
  onTogglePinProject?: (project: string) => void;
}) {
  const actions = availableLeaseActions(lease, isAdmin);
  const busy = pendingAction?.leaseId === lease.id ? pendingAction.action : null;
  const tsIso = lease.stoppedAt ?? lease.startedAt ?? lease.createdAt;
  const tsPrefix = lease.status === "stopped" ? "Stopped" : lease.startedAt ? "Started" : "Queued";
  const isHighlighted = projectsMatch(highlightedProject, lease.lesseeHost);
  const isDimmed = Boolean(highlightedProject && !isHighlighted);
  const st = LEASE_STATUS_STYLE[lease.status];

  return (
    <li
      data-testid={`gpu-lease-${lease.id}`}
      data-highlighted={isHighlighted ? "true" : undefined}
      onMouseEnter={() => onHoverProject?.(lease.lesseeHost)}
      onMouseLeave={() => onHoverProject?.(null)}
      onClick={() => onTogglePinProject?.(lease.lesseeHost)}
      className={`py-2 px-1 flex flex-col md:flex-row md:items-center md:justify-between gap-2 transition-opacity ${
        onTogglePinProject ? "cursor-pointer hover:bg-[#f6f7f9]" : ""
      } ${isHighlighted ? "bg-[#fde9e0]/50 border-l-2 border-l-[#d9480f] pl-2" : ""} ${isDimmed ? "opacity-45" : ""}`}
    >
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
          <span className={`inline-flex items-center gap-1.5 text-[11px] shrink-0 ${st.text}`}>
            <span className={`inline-block w-2 h-2 rounded-none shrink-0 ${st.dot}`} aria-hidden="true" />
            {LEASE_STATUS_LABEL[lease.status]}
          </span>
          <span className="font-semibold text-[#14161a] text-[13px]">{lease.lesseeHost}</span>
          <span className="text-[#c8cdd8]" aria-hidden="true">→</span>
          <span className="font-medium text-[#353942]">{lease.nodeLabel}</span>
          <span className="font-mono text-[11px] text-[#585e6c] tabular-nums">
            ({lease.gpuName} · {formatNumber(lease.vramGb)} GB)
          </span>
        </div>

        <LeaseVramStrip lease={lease} place={place} node={node} />

        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px]">
          <code className="font-mono text-[#14161a] font-medium tabular-nums whitespace-nowrap">
            localhost:{lease.localPort} → :{lease.remotePort}
          </code>
          <span className="text-[#c8cdd8]" aria-hidden="true">·</span>
          <span className="font-mono text-[#353942] min-w-0 break-words [overflow-wrap:anywhere]" title={lease.serviceCmd}>
            {summarizeCommand(lease.serviceCmd, 84)}
          </span>
          <span className="text-[#c8cdd8]" aria-hidden="true">·</span>
          <span className="font-mono text-[#585e6c] tabular-nums whitespace-nowrap">
            {tsPrefix} {formatDetroitTime(tsIso)}
          </span>
          {lease.status === "queued" && lease.waitingReason && (
            <>
              <span className="text-[#c8cdd8]" aria-hidden="true">·</span>
              <span className="text-[#b45309] font-medium">{lease.waitingReason}</span>
            </>
          )}
        </div>
      </div>

      {actions.length > 0 && (
        <div className="shrink-0 flex flex-wrap items-center gap-1">
          {actions.includes("yield") && (
            <button
              type="button"
              disabled={busy !== null}
              data-testid={`yield-${lease.id}`}
              onClick={(e) => {
                e.stopPropagation();
                onYield(lease.id);
              }}
              className="px-2 py-0.5 text-[11px] font-medium text-[#8f4a00] bg-white border border-[#b45309] rounded-none hover:bg-[#fdf1d6] disabled:opacity-50 cursor-pointer"
            >
              {busy === "yield" ? "Yielding…" : "Yield"}
            </button>
          )}
          {actions.includes("stop") && (
            <button
              type="button"
              disabled={busy !== null}
              data-testid={`stop-${lease.id}`}
              onClick={(e) => {
                e.stopPropagation();
                onStop(lease.id);
              }}
              className="px-2 py-0.5 text-[11px] font-medium text-[#c81e1e] bg-white border border-[#c81e1e] rounded-none hover:bg-[#fde8e8] disabled:opacity-50 cursor-pointer"
            >
              {busy === "stop" ? "Stopping…" : "Stop"}
            </button>
          )}
        </div>
      )}
    </li>
  );
}

export function GpuLeasesSection({
  leases,
  places = [],
  fleetNodes = [],
  isAdmin,
  pendingAction = null,
  actionError = null,
  onClearError,
  onYield,
  onStop,
  compact = false,
  highlightedProject = null,
  onHoverProject,
  onTogglePinProject,
}: GpuLeasesSectionProps) {
  const [showStopped, setShowStopped] = useState(false);
  const { live, stopped } = groupGpuLeases(leases);

  if (compact && live.length === 0) return null;

  const activeCount = live.filter((l) => l.status === "active" || l.status === "yielding").length;
  const queuedCount = live.filter((l) => l.status === "queued").length;

  const findPlace = (lease: GpuServiceLease) =>
    places.find((p) => (p.fleetNodeId && p.fleetNodeId === lease.nodeId) || p.label === lease.nodeLabel);
  const findNode = (lease: GpuServiceLease) =>
    fleetNodes.find((n) => n.id === lease.nodeId || n.label === lease.nodeLabel);

  return (
    <section aria-labelledby="gpu-leases-heading" data-testid="gpu-leases-section" className="voltage-section">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 mb-1.5">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <h2 id="gpu-leases-heading" className="font-display text-sm font-bold text-[#14161a]">
            Remote GPU leases
          </h2>
          <span className="font-mono text-[11px] text-[#585e6c] tabular-nums">
            {activeCount} leased{queuedCount > 0 ? ` · ${queuedCount} queued` : ""}
          </span>
        </div>
      </div>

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

      {live.length === 0 ? (
        <p className="text-xs text-[#585e6c] py-1">No active or queued remote GPU leases.</p>
      ) : (
        <ul className="border-t border-b border-[#e1e4eb] divide-y divide-[#e1e4eb]" data-testid="gpu-leases-list">
          {live.map((lease) => (
            <LeaseRow
              key={lease.id}
              lease={lease}
              place={findPlace(lease)}
              node={findNode(lease)}
              isAdmin={isAdmin}
              pendingAction={pendingAction}
              onYield={onYield}
              onStop={onStop}
              highlightedProject={highlightedProject}
              onHoverProject={onHoverProject}
              onTogglePinProject={onTogglePinProject}
            />
          ))}
        </ul>
      )}

      {!compact && stopped.length > 0 && (
        <div className="mt-2">
          <button
            type="button"
            aria-expanded={showStopped}
            onClick={() => setShowStopped((v) => !v)}
            className="text-xs font-medium text-[#585e6c] hover:text-[#14161a] cursor-pointer"
          >
            {showStopped ? "▾" : "▸"} Recent stopped leases ({stopped.length})
          </button>
          {showStopped && (
            <ul className="mt-1.5 border-t border-b border-[#e1e4eb] divide-y divide-[#e1e4eb]">
              {stopped.map((lease) => (
                <LeaseRow
                  key={lease.id}
                  lease={lease}
                  place={findPlace(lease)}
                  node={findNode(lease)}
                  isAdmin={isAdmin}
                  pendingAction={pendingAction}
                  onYield={onYield}
                  onStop={onStop}
                />
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
