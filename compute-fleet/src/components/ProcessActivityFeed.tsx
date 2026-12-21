// Live process activity feed showing real-time START / RUNNING / STOP / EXIT transitions
// with local 12-hour timestamps and machine thermal/health readouts.

import { GAME_HOST, mentionsRole } from "../../shared/machine-roles";
import type { PoolPlaceSummary, PoolRunningJob, ProcessEventRecord } from "../../shared/types";
import { formatLocalTimeSeconds, formatDurationMs, isLiveMachineKind, placeClassOf } from "../format";
import { jobProject, projectColor, summarizeCommand } from "../liveTypes";

interface ProcessActivityFeedProps {
  events: ProcessEventRecord[];
  runningJobs: PoolRunningJob[];
  places: PoolPlaceSummary[];
  nowMs: number;
}

function findPlaceHealth(
  nodeId: string,
  nodeLabel: string,
  places: PoolPlaceSummary[],
): string | null {
  const hay = `${nodeId} ${nodeLabel}`.toLowerCase();
  const match = places.find(
    (p) =>
      p.fleetNodeId === nodeId ||
      p.id === nodeId ||
      (p.kind === "vps" && (mentionsRole(hay, GAME_HOST) || hay === "vps")) ||
      (p.kind === "pc" && (hay.includes("owner-pc") || hay === "pc")),
  );
  if (!match || !isLiveMachineKind(match.kind)) return null;
  const parts: string[] = [];
  if (match.cpuPct != null) parts.push(`CPU ${Math.round(match.cpuPct)}%`);
  if (match.cpuTempC != null) parts.push(`${Math.round(match.cpuTempC)}°C`);
  if (match.gpuTempC != null) parts.push(`GPU ${Math.round(match.gpuTempC)}°C`);
  if (match.diskFreeGb != null && match.diskTotalGb && match.diskFreeGb / match.diskTotalGb < 0.16) {
    parts.push(`${Math.round(match.diskFreeGb)} GB free`);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

function transitionStyle(phase: "start" | "running" | "stop" | "exit", exitCode: number | null): {
  label: string;
  className: string;
} {
  if (phase === "start") {
    return { label: "START", className: "bg-green-50 text-green-700 border-green-200" };
  }
  if (phase === "running") {
    return { label: "RUNNING", className: "bg-blue-50 text-blue-700 border-blue-200" };
  }
  if (phase === "stop") {
    return {
      label: exitCode === 75 ? "STOP (HOT)" : "STOP",
      className: "bg-amber-50 text-amber-800 border-amber-200",
    };
  }
  const failed = exitCode != null && exitCode !== 0;
  return failed
    ? { label: `EXIT ${exitCode}`, className: "bg-red-50 text-red-700 border-red-200" }
    : { label: "EXIT 0", className: "bg-slate-100 text-slate-700 border-slate-200" };
}

export function ProcessActivityFeed({ events, runningJobs, places, nowMs }: ProcessActivityFeedProps) {
  const items: Array<{
    key: string;
    ts: string;
    phase: "start" | "running" | "stop" | "exit";
    exitCode: number | null;
    nodeId: string;
    nodeLabel: string;
    repo: string | null;
    cmd: string | null;
    durationMs: number | null;
    cores: number | null;
  }> = [];

  // Show currently running jobs at the top with live elapsed duration
  for (const job of runningJobs) {
    const elapsedMs = Math.max(0, nowMs - Date.parse(job.startedAt));
    items.push({
      key: `run:${job.id}`,
      ts: job.startedAt,
      phase: "running",
      exitCode: null,
      nodeId: job.nodeId ?? placeClassOf(job.place),
      nodeLabel: job.placeLabel,
      repo: jobProject(job),
      cmd: job.cmd,
      durationMs: elapsedMs,
      cores: job.cores || null,
    });
  }

  for (const ev of events.slice(0, 24)) {
    items.push({
      key: `ev:${ev.id}`,
      ts: ev.ts,
      phase: ev.phase,
      exitCode: ev.exitCode,
      nodeId: ev.nodeId,
      nodeLabel: ev.nodeLabel,
      repo: ev.repo,
      cmd: ev.cmd,
      durationMs: ev.durationMs,
      cores: ev.cores,
    });
  }

  return (
    <section aria-labelledby="activity-feed-heading" className="voltage-section">
      <div className="flex flex-wrap items-baseline justify-between gap-2 mb-2">
        <h2 id="activity-feed-heading" className="font-display text-sm font-bold text-[#14161a]">
          Process activity
        </h2>
        <span className="text-[11px] text-[#585e6c]">
          Start, running, and stop transitions with machine health
        </span>
      </div>

      {items.length === 0 ? (
        <p className="text-xs text-[#585e6c]">No process transitions recorded in this session yet.</p>
      ) : (
        <div className="border-t border-b border-[#e1e4eb] divide-y divide-[#e1e4eb]">
          {items.slice(0, 20).map((row) => {
            const st = transitionStyle(row.phase, row.exitCode);
            const health = findPlaceHealth(row.nodeId, row.nodeLabel, places);
            return (
              <div
                key={row.key}
                className="py-1.5 flex flex-col gap-1 md:grid md:grid-cols-[106px_78px_minmax(0,1.4fr)_minmax(0,1fr)_72px] md:items-baseline md:gap-x-3 md:gap-y-0 text-xs"
              >
                <div className="flex items-center justify-between gap-2 md:contents">
                  <div className="flex items-center gap-2 md:contents">
                    <span className="font-mono text-[11px] text-[#585e6c] tabular-nums whitespace-nowrap">
                      {formatLocalTimeSeconds(row.ts)}
                    </span>
                    <div>
                      <span
                        className={`inline-block px-1.5 py-0.5 text-[10px] font-semibold rounded-none border tabular-nums ${st.className}`}
                      >
                        {st.label}
                      </span>
                    </div>
                  </div>
                  <span className="md:hidden font-mono text-[#353942] tabular-nums whitespace-nowrap">
                    {row.durationMs != null ? formatDurationMs(row.durationMs) : "—"}
                  </span>
                </div>

                <div className="min-w-0 flex items-baseline gap-2 overflow-hidden">
                  {row.repo && (
                    <span className="shrink-0 inline-flex items-center gap-1.5 font-semibold text-[#14161a]">
                      <span className="inline-block w-2 h-2 rounded-none" style={{ background: projectColor(row.repo) }} />
                      {row.repo}
                    </span>
                  )}
                  <span className="min-w-0 font-mono text-[11px] text-[#353942] truncate" title={row.cmd ?? ""}>
                    {row.cmd ? summarizeCommand(row.cmd, 90) : "—"}
                  </span>
                  {row.cores != null && row.cores > 0 && (
                    <span className="shrink-0 font-mono text-[#585e6c] tabular-nums">{row.cores}c</span>
                  )}
                </div>

                <div className="min-w-0 truncate text-[#585e6c] tabular-nums">
                  <span className="font-medium text-[#14161a]">{row.nodeLabel}</span>
                  {health && <span className="font-mono text-[11px] text-[#585e6c]"> · {health}</span>}
                </div>

                <div className="hidden md:block md:text-right font-mono text-[11px] text-[#353942] tabular-nums whitespace-nowrap">
                  {row.durationMs != null ? formatDurationMs(row.durationMs) : "—"}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
