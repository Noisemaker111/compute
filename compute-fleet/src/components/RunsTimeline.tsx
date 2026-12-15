// Layer 2: Runs — proportional [ start (green) ][ running (blue) ] timeline with sharp 0px corners,
// flat hairline-divided rows, and entangled project highlighting.

import { useState } from "react";
import type { FinishedJobRecord, PoolRunningJob } from "../../shared/types";
import { commandIsAbbreviated, jobDisplayCmd, jobProject, projectColor, projectsMatch, summarizeCommand } from "../liveTypes";
import {
  estimatedStartMs,
  formatDetroitTime,
  formatDurationMs,
  formatFinishedCost,
  isEphemeralPlace,
} from "../format";

interface RunsTimelineProps {
  running: PoolRunningJob[];
  recent: FinishedJobRecord[];
  nowMs: number;
  stoppingId: string | null;
  onStopJob: (job: PoolRunningJob) => void;
  /** Overview mode: at most this many recent runs. */
  recentLimit?: number;
  title?: string;
  highlightedProject?: string | null;
  onHoverProject?: (project: string | null) => void;
  onTogglePinProject?: (project: string) => void;
}

function ProjectName({ project }: { project: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 font-semibold text-[#14161a] shrink-0">
      <span className="inline-block w-2 h-2 rounded-none" style={{ background: projectColor(project) }} />
      {project}
    </span>
  );
}

function RunningRow({
  job,
  nowMs,
  stoppingId,
  onStopJob,
  highlightedProject,
  onHoverProject,
  onTogglePinProject,
}: {
  job: PoolRunningJob;
  nowMs: number;
  stoppingId: string | null;
  onStopJob: (job: PoolRunningJob) => void;
  highlightedProject?: string | null;
  onHoverProject?: (project: string | null) => void;
  onTogglePinProject?: (project: string) => void;
}) {
  const [raw, setRaw] = useState(false);
  const elapsedMs = Math.max(0, nowMs - Date.parse(job.startedAt));
  const startMs = estimatedStartMs(job.place);
  const scaleMax = Math.max(elapsedMs * 1.15, job.predP90Ms ? job.predP90Ms * 1.15 : 0, job.predP50Ms ? job.predP50Ms * 1.6 : 0, startMs * 3, 15_000);
  const stopping = stoppingId === job.id;
  const ephemeral = isEphemeralPlace(job.place);
  const project = jobProject(job);
  const isHighlighted = projectsMatch(highlightedProject, project);
  const isDimmed = Boolean(highlightedProject && !isHighlighted);
  const accent = projectColor(project);

  return (
    <div
      className={`py-2 px-1 transition-opacity ${
        onTogglePinProject ? "cursor-pointer hover:bg-[#f6f7f9]" : ""
      } ${isHighlighted ? "bg-[#f6f7f9] border-l-2 pl-2" : ""} ${isDimmed ? "opacity-45" : ""}`}
      style={isHighlighted ? { borderLeftColor: accent } : undefined}
      data-testid="pool-job"
      data-highlighted={isHighlighted ? "true" : undefined}
      onMouseEnter={() => onHoverProject?.(project)}
      onMouseLeave={() => onHoverProject?.(null)}
      onClick={() => onTogglePinProject?.(project)}
    >
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1 mb-1">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs">
            <ProjectName project={project} />
            <span className="font-mono text-[#14161a] min-w-0 break-words">{jobDisplayCmd(job)}</span>
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-[#585e6c]">
            <span className="font-medium text-[#353942]">{job.placeLabel}</span>
            {ephemeral && <span>· cloud VM</span>}
            {job.cores > 0 && (
              <span className="font-mono tabular-nums">
                · {job.cores}c · {job.ramGb} GB
              </span>
            )}
            {job.predP50Ms && (
              <span className="font-mono tabular-nums">
                · usually {formatDurationMs(job.predP50Ms)}
                {job.predP90Ms ? ` (p90 ${formatDurationMs(job.predP90Ms)})` : ""}
              </span>
            )}
            {commandIsAbbreviated(job) && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setRaw((v) => !v);
                }}
                className="text-[#14161a] underline cursor-pointer"
              >
                {raw ? "Hide full command" : "Full command"}
              </button>
            )}
          </div>
          {raw && <code className="mt-1 block font-mono text-[11px] text-[#353942] break-all max-h-24 overflow-auto">{job.cmd}</code>}
        </div>
        <div className="shrink-0 flex items-center gap-2.5 tabular-nums">
          <div className="text-right font-mono">
            <div className="text-xs font-semibold text-[#14161a]">{formatDurationMs(elapsedMs)}</div>
            <div className="text-[11px] text-[#585e6c]">{liveCostLabel(job, elapsedMs)}</div>
          </div>
          {job.stoppable && (
            <button
              type="button"
              disabled={stopping}
              onClick={(e) => {
                e.stopPropagation();
                onStopJob(job);
              }}
              aria-label={`Stop ${jobDisplayCmd(job, 40)}`}
              className="px-2 py-0.5 text-[11px] font-medium text-[#c81e1e] bg-white border border-[#c81e1e] rounded-none hover:bg-[#fde8e8] disabled:opacity-50 cursor-pointer"
            >
              {stopping ? "Stopping…" : "Stop"}
            </button>
          )}
        </div>
      </div>
      <StartRunningBar elapsedMs={elapsedMs} startMs={startMs} scaleMaxMs={scaleMax} p50Ms={job.predP50Ms} p90Ms={job.predP90Ms} />
    </div>
  );
}

function liveCostLabel(job: PoolRunningJob, elapsedMs: number): string {
  const hrs = Math.max(0, elapsedMs) / 3.6e6;
  if (job.estPlanHPerHour && job.estPlanHPerHour > 0) {
    return `${(job.estPlanHPerHour * hrs).toFixed(2)} plan h`;
  }
  if (job.estCuPerHour && job.estCuPerHour > 0) {
    return `${(job.estCuPerHour * hrs).toFixed(2)} CU`;
  }
  if (job.estUsdPerHour && job.estUsdPerHour > 0) {
    return `$${(job.estUsdPerHour * hrs).toFixed(2)}`;
  }
  return job.costLabel === "$0" ? "$0.00" : job.costLabel;
}

function StartRunningBar({
  elapsedMs,
  startMs,
  scaleMaxMs,
  p50Ms,
  p90Ms,
  failed,
  compact,
}: {
  elapsedMs: number;
  startMs: number;
  scaleMaxMs: number;
  p50Ms?: number | null;
  p90Ms?: number | null;
  failed?: boolean;
  compact?: boolean;
}) {
  const safeScale = Math.max(1000, scaleMaxMs);
  const actualStart = Math.min(elapsedMs, startMs);
  const actualRun = Math.max(0, elapsedMs - actualStart);

  const rawStartPct = (actualStart / safeScale) * 100;
  const rawRunPct = (actualRun / safeScale) * 100;

  const startPct = actualStart > 0 ? Math.min(100, Math.max(compact ? 4 : 9, rawStartPct)) : 0;
  const runPct =
    actualRun > 0 ? Math.min(Math.max(0, 100 - startPct), Math.max(compact ? 5 : 10, rawRunPct)) : 0;

  const p50Pct = p50Ms && p50Ms > 0 ? Math.min(100, (p50Ms / safeScale) * 100) : null;
  const p90Pct = p90Ms && p90Ms > 0 ? Math.min(100, (p90Ms / safeScale) * 100) : null;
  const pastP90 = Boolean(p90Ms && elapsedMs > p90Ms);

  const hClass = compact ? "h-4" : "h-5";

  return (
    <div className={`relative w-full ${hClass} flex items-center bg-[#f6f7f9] border border-[#e1e4eb] rounded-none overflow-hidden`}>
      {/* Green [start] segment */}
      {startPct > 0 && (
        <div
          className="h-full shrink-0 flex items-center justify-center rounded-none bg-[#e2f5e9] border-r border-[#15803d] text-[#15803d] font-mono font-medium select-none overflow-hidden px-1.5"
          style={{ width: `${startPct}%` }}
          title={`Sync / boot: ~${formatDurationMs(actualStart)}`}
        >
          {!compact && startPct >= 9 && (
            <span className={`text-[10px] leading-none truncate ${startPct < 16 ? "hidden sm:inline" : ""}`}>
              start
            </span>
          )}
        </div>
      )}

      {/* Running segment */}
      {runPct > 0 && (
        <div
          className={`h-full shrink-0 flex items-center justify-center rounded-none ${
            failed
              ? "bg-[#fde8e8] border-r border-[#c81e1e] text-[#c81e1e]"
              : pastP90
                ? "bg-[#fde9e0] border-r border-[#d9480f] text-[#b63a0a]"
                : "bg-[#dbeafe] border-r border-[#2563eb] text-[#1d4ed8]"
          } font-mono font-medium select-none overflow-hidden px-2`}
          style={{ width: `${runPct}%` }}
          title={`Running: ${formatDurationMs(actualRun)}`}
        >
          {!compact && runPct >= 14 && (
            <span className="text-[10px] leading-none truncate">
              {failed ? "failed" : "running"}
            </span>
          )}
        </div>
      )}

      {/* Subtle p50 / p90 checkpoints when timing history exists */}
      {p50Pct != null && (
        <div
          className="pointer-events-none absolute top-0 bottom-0 w-[1.5px] bg-[#585e6c]/70"
          style={{ left: `${p50Pct}%` }}
          title={`p50: ${formatDurationMs(p50Ms)}`}
        />
      )}
      {p90Pct != null && (
        <div
          className="pointer-events-none absolute top-0 bottom-0 w-[1.5px] bg-[#d9480f]/90"
          style={{ left: `${p90Pct}%` }}
          title={`p90: ${formatDurationMs(p90Ms)}`}
        />
      )}
    </div>
  );
}

export function RunsTimeline({
  running,
  recent,
  nowMs,
  stoppingId,
  onStopJob,
  recentLimit = 7,
  title = "Active pool jobs",
  highlightedProject = null,
  onHoverProject,
  onTogglePinProject,
}: RunsTimelineProps) {
  const recentSlice = recent.slice(0, recentLimit);
  const maxRecentMs = Math.max(
    10_000,
    ...recentSlice.map((j) => Math.max(j.wallMs, estimatedStartMs(j.place))),
  );

  return (
    <section aria-labelledby="runs-heading" className="voltage-section">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 mb-2">
        <div className="flex items-baseline gap-2">
          <h2 id="runs-heading" className="font-display text-sm font-bold text-[#14161a]">
            {title}
          </h2>
          <span className="font-mono text-[11px] text-[#585e6c] tabular-nums">{running.length} running</span>
        </div>

        <div className="flex items-center gap-3 text-[11px] text-[#585e6c]">
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block w-3.5 h-2 rounded-none bg-[#e2f5e9] border border-[#15803d]" />
            start
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block w-5 h-2 rounded-none bg-[#dbeafe] border border-[#2563eb]" />
            running
          </span>
        </div>
      </div>

      {running.length === 0 ? (
        <p className="text-xs text-[#585e6c]">No pool jobs running right now.</p>
      ) : (
        <div className="border-t border-b border-[#e1e4eb] divide-y divide-[#e1e4eb]">
          {running.map((job) => (
            <RunningRow
              key={job.id}
              job={job}
              nowMs={nowMs}
              stoppingId={stoppingId}
              onStopJob={onStopJob}
              highlightedProject={highlightedProject}
              onHoverProject={onHoverProject}
              onTogglePinProject={onTogglePinProject}
            />
          ))}
        </div>
      )}

      {recentSlice.length > 0 && (
        <div className="mt-3 pt-2 border-t border-[#e1e4eb]">
          <div className="text-[11px] font-semibold text-[#585e6c] mb-1.5">Recent</div>
          <div className="divide-y divide-[#e1e4eb]">
            {recentSlice.map((j) => {
              const failed = j.exitCode != null && j.exitCode !== 0;
              const startMs = Math.min(j.wallMs, estimatedStartMs(j.place));
              return (
                <div
                  key={j.id}
                  className="py-1.5 grid grid-cols-1 md:grid-cols-[minmax(0,1.45fr)_minmax(140px,1fr)_210px] items-center gap-x-3 gap-y-1 text-xs"
                >
                  <div className="min-w-0 flex items-baseline gap-2 overflow-hidden">
                    <span className="shrink-0 font-mono text-[11px] text-[#585e6c] tabular-nums">{formatDetroitTime(j.ts)}</span>
                    <ProjectName project={j.repo} />
                    <span className="min-w-0 font-mono text-[11px] text-[#353942] truncate" title={j.cmd}>
                      {summarizeCommand(j.cmd, 80)}
                    </span>
                    {failed && (
                      <span className="shrink-0 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[#c81e1e] bg-[#fde8e8] border border-[#c81e1e] rounded-none">
                        exit {j.exitCode}
                      </span>
                    )}
                  </div>

                  <div className="min-w-0">
                    <StartRunningBar
                      elapsedMs={Math.max(100, j.wallMs)}
                      startMs={startMs}
                      scaleMaxMs={maxRecentMs}
                      failed={failed}
                      compact
                    />
                  </div>

                  <div className="flex flex-wrap items-center justify-between md:justify-end gap-x-3 gap-y-0.5 font-mono text-[11px] tabular-nums text-[#585e6c]">
                    <span className="font-sans text-[#14161a] font-medium">{j.placeClass}</span>
                    <span className="md:w-14 md:text-right whitespace-nowrap">{formatDurationMs(j.wallMs)}</span>
                    <span className="md:w-20 md:text-right whitespace-nowrap">{formatFinishedCost(j)}</span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
