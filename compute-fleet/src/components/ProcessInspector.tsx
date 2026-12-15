// Machine processes, grouped so they read in seconds: named workloads (T3 Sandbox Server, Claude Code x3, Kache) with
// RAM, age and Kill, and all idle terminal shells folded into one row that expands to individual PIDs. Search + machine filter.

import { useState } from "react";
import type { PoolPlaceSummary, PoolRunningJob } from "../../shared/types";
import { formatDurationMs } from "../format";
import { isPoolJob, jobMemoryMb, parseProcessCmd } from "../liveTypes";
import { formatMb, groupProcesses, matchesProcessQuery, type WorkloadGroup } from "../processGroups";

interface ProcessInspectorProps {
  places: PoolPlaceSummary[];
  runningJobs: PoolRunningJob[];
  nowMs: number;
  stoppingId: string | null;
  onKill: (job: PoolRunningJob) => void;
}

const CATEGORY_TEXT: Record<WorkloadGroup["category"], string> = {
  agent: "Coding agent",
  build: "Build",
  server: "Server",
  shell: "Shell",
  job: "Program",
};

function pidOf(job: PoolRunningJob): string {
  const m = /w-(\d+)$/.exec(job.id);
  return m ? m[1] : job.id;
}

function KillButton({ job, stoppingId, onKill, label = "Kill" }: { job: PoolRunningJob; stoppingId: string | null; onKill: (j: PoolRunningJob) => void; label?: string }) {
  const [armed, setArmed] = useState(false);
  if (!job.stoppable) return null;
  const busy = stoppingId === job.id;
  return (
    <button
      type="button"
      disabled={busy}
      onClick={() => {
        if (armed) {
          setArmed(false);
          onKill(job);
        } else {
          setArmed(true);
          window.setTimeout(() => setArmed(false), 4000);
        }
      }}
      className={`shrink-0 px-2 py-0.5 text-[11px] font-medium rounded-none border cursor-pointer disabled:opacity-50 ${armed ? "bg-[#c81e1e] border-[#c81e1e] text-white" : "bg-white border-[#c81e1e] text-[#c81e1e] hover:bg-[#fde8e8]"}`}
    >
      {busy ? "Stopping…" : armed ? "Confirm" : label}
    </button>
  );
}

function PidRows({ jobs, nowMs, stoppingId, onKill }: { jobs: PoolRunningJob[]; nowMs: number; stoppingId: string | null; onKill: (j: PoolRunningJob) => void }) {
  return (
    <ul className="ml-4 border-l border-slate-200 pl-3 divide-y divide-slate-100">
      {jobs.map((j) => {
        const mem = jobMemoryMb(j);
        return (
          <li key={j.id} className="py-1 flex items-center justify-between gap-2 text-xs tabular-nums">
            <span className="min-w-0 truncate text-slate-700">
              {parseProcessCmd(j.cmd)?.exe ?? j.cmd} <span className="text-slate-400">PID {pidOf(j)}</span>
            </span>
            <span className="shrink-0 flex items-center gap-3 text-slate-500">
              {mem != null && <span>{formatMb(mem)}</span>}
              <span className="hidden min-[420px]:inline">{formatDurationMs(nowMs - Date.parse(j.startedAt))}</span>
              <KillButton job={j} stoppingId={stoppingId} onKill={onKill} />
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function MachineProcesses({
  place,
  jobs,
  query,
  nowMs,
  stoppingId,
  onKill,
}: {
  place: PoolPlaceSummary;
  jobs: PoolRunningJob[];
  query: string;
  nowMs: number;
  stoppingId: string | null;
  onKill: (j: PoolRunningJob) => void;
}) {
  const [open, setOpen] = useState<Set<string>>(new Set());
  const filtered = jobs.filter((j) => matchesProcessQuery(j, query));
  const groups = groupProcesses(filtered);
  const totalMb = filtered.reduce((s, j) => s + (jobMemoryMb(j) ?? 0), 0);
  const searching = query.trim().length > 0;
  const toggle = (k: string) =>
    setOpen((prev) => {
      const n = new Set(prev);
      if (n.has(k)) n.delete(k);
      else n.add(k);
      return n;
    });

  if (filtered.length === 0) return null;
  const bg = groups.background;

  return (
    <div className="py-3 first:pt-0" data-testid={`procs-${place.id}`}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 mb-1.5">
        <h3 className="text-sm font-semibold text-slate-900">{place.label}</h3>
        <span className="text-xs text-slate-500 tabular-nums">
          {filtered.length} processes · {formatMb(totalMb)}
        </span>
      </div>
      <ul className="divide-y divide-slate-100 border-y border-slate-100">
        {groups.primary.map((g) => {
          const expanded = searching || open.has(g.key);
          const single = g.count === 1 ? g.jobs[0] : null;
          return (
            <li key={g.key} className="py-1.5">
              <div className="flex items-center justify-between gap-2 text-xs">
                <button
                  type="button"
                  onClick={() => !single && toggle(g.key)}
                  aria-expanded={single ? undefined : expanded}
                  className={`min-w-0 text-left flex items-baseline gap-2 ${single ? "cursor-default" : "cursor-pointer"}`}
                >
                  {!single && <span className="text-slate-400 w-2.5 inline-block">{expanded ? "−" : "+"}</span>}
                  <span className="font-semibold text-slate-900 truncate">{g.label}</span>
                  <span className="text-slate-500 whitespace-nowrap">
                    {CATEGORY_TEXT[g.category]}
                    {g.count > 1 ? ` · ${g.count} ${g.category === "agent" ? "sessions" : "processes"}` : ` · PID ${pidOf(g.jobs[0])}`}
                  </span>
                </button>
                <span className="shrink-0 flex items-center gap-3 tabular-nums text-slate-600">
                  <span className="font-medium text-slate-900">{formatMb(g.memoryMb)}</span>
                  {g.oldestStartedAt && <span className="hidden min-[420px]:inline text-slate-500">{formatDurationMs(nowMs - Date.parse(g.oldestStartedAt))}</span>}
                  {single && <KillButton job={single} stoppingId={stoppingId} onKill={onKill} />}
                </span>
              </div>
              {!single && expanded && (
                <div className="mt-1">
                  <PidRows jobs={g.jobs} nowMs={nowMs} stoppingId={stoppingId} onKill={onKill} />
                </div>
              )}
            </li>
          );
        })}
        {bg.count > 0 && (
          <li className="py-1.5" data-testid="background-shells">
            <button
              type="button"
              aria-expanded={searching || open.has("__bg")}
              onClick={() => toggle("__bg")}
              className="w-full flex items-center justify-between gap-2 text-xs text-left cursor-pointer"
            >
              <span className="min-w-0 flex items-baseline gap-2">
                <span className="text-slate-400 w-2.5 inline-block">{searching || open.has("__bg") ? "−" : "+"}</span>
                <span className="font-medium text-slate-700">
                  {bg.count} background {bg.count === 1 ? "shell" : "shells"}
                </span>
                <span className="text-slate-500 truncate">({bg.byName.map((b) => (b.count > 1 ? `${b.name} ×${b.count}` : b.name)).join(", ")})</span>
              </span>
              <span className="shrink-0 tabular-nums text-slate-600">{formatMb(bg.memoryMb)}</span>
            </button>
            {(searching || open.has("__bg")) && (
              <div className="mt-1">
                <PidRows jobs={bg.jobs} nowMs={nowMs} stoppingId={stoppingId} onKill={onKill} />
              </div>
            )}
          </li>
        )}
      </ul>
    </div>
  );
}

export function ProcessInspector({ places, runningJobs, nowMs, stoppingId, onKill }: ProcessInspectorProps) {
  const [query, setQuery] = useState("");
  const [machine, setMachine] = useState<string>("all");
  const procs = runningJobs.filter((j) => !isPoolJob(j));
  const byPlace = places
    .map((p) => ({ place: p, jobs: procs.filter((j) => (p.fleetNodeId ? j.nodeId === p.fleetNodeId : false)) }))
    .filter((x) => x.jobs.length > 0);
  const shown = machine === "all" ? byPlace : byPlace.filter((x) => x.place.id === machine);

  return (
    <section aria-labelledby="procs-heading" data-testid="process-inspector" className="voltage-section">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
        <h2 id="procs-heading" className="font-display text-sm font-bold text-[#14161a]">
          Machine processes
        </h2>
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search processes"
          aria-label="Search processes"
          className="w-full sm:w-56 px-2.5 py-1 text-xs bg-white border border-[#c8cdd8] rounded-none focus:outline-none focus:border-[#d9480f]"
        />
      </div>
      {byPlace.length > 1 && (
        <div className="flex flex-wrap gap-1 mb-2" role="group" aria-label="Machine">
          {[{ id: "all", label: "All machines" }, ...byPlace.map((x) => ({ id: x.place.id, label: x.place.label }))].map((m) => (
            <button
              key={m.id}
              type="button"
              aria-pressed={machine === m.id}
              onClick={() => setMachine(m.id)}
              className={`px-2 py-0.5 text-xs rounded-none border cursor-pointer ${machine === m.id ? "border-[#d9480f] bg-[#d9480f] text-white font-semibold" : "border-[#c8cdd8] bg-white text-[#353942] hover:bg-[#f6f7f9]"}`}
            >
              {m.label}
            </button>
          ))}
        </div>
      )}
      {byPlace.length === 0 ? (
        <p className="text-xs text-[#585e6c]">No machine is reporting its processes right now.</p>
      ) : query.trim() && !shown.some((x) => x.jobs.some((j) => matchesProcessQuery(j, query))) ? (
        <p className="text-xs text-[#585e6c]">No process matches “{query.trim()}”.</p>
      ) : (
        <div className="divide-y divide-[#e1e4eb]">
          {shown.map(({ place, jobs }) => (
            <MachineProcesses key={place.id} place={place} jobs={jobs} query={query} nowMs={nowMs} stoppingId={stoppingId} onKill={onKill} />
          ))}
        </div>
      )}
    </section>
  );
}
