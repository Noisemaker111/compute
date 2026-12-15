// Groups the processes a machine reports (pc-sandbox `name.exe (N MB)` rows, or hub-classified jobs) into plain-English
// workloads (T3 Sandbox Server, Claude Code x3, Kache Build Cache) and one folded "background shells" bucket.

import type { PoolRunningJob } from "../shared/types";
import { commandHead, type JobCategory, jobCategory, jobIsBackground, jobMemoryMb, parseProcessCmd, processRoleLabel } from "./liveTypes";

export interface WorkloadGroup {
  key: string;
  label: string;
  category: JobCategory;
  count: number;
  memoryMb: number;
  oldestStartedAt: string | null;
  jobs: PoolRunningJob[];
}

export interface ProcessGroups {
  primary: WorkloadGroup[];
  background: { count: number; memoryMb: number; byName: Array<{ name: string; count: number }>; jobs: PoolRunningJob[] };
}

function exeName(job: PoolRunningJob): string {
  return parseProcessCmd(job.cmd)?.exe ?? commandHead(job.cmd);
}

export function groupProcesses(jobs: PoolRunningJob[]): ProcessGroups {
  const primary = new Map<string, WorkloadGroup>();
  const bg: PoolRunningJob[] = [];
  for (const job of jobs) {
    if (jobIsBackground(job)) {
      bg.push(job);
      continue;
    }
    const label = processRoleLabel(exeName(job));
    const key = label.toLowerCase();
    const mem = jobMemoryMb(job) ?? 0;
    const g = primary.get(key);
    if (g) {
      g.count++;
      g.memoryMb += mem;
      g.jobs.push(job);
      if (!g.oldestStartedAt || Date.parse(job.startedAt) < Date.parse(g.oldestStartedAt)) g.oldestStartedAt = job.startedAt;
    } else {
      primary.set(key, { key, label, category: jobCategory(job), count: 1, memoryMb: mem, oldestStartedAt: job.startedAt, jobs: [job] });
    }
  }
  const byName = new Map<string, number>();
  for (const j of bg) {
    const n = exeName(j).replace(/\.exe$/i, "").toLowerCase();
    byName.set(n, (byName.get(n) ?? 0) + 1);
  }
  return {
    primary: Array.from(primary.values()).sort((a, b) => b.memoryMb - a.memoryMb || b.count - a.count),
    background: {
      count: bg.length,
      memoryMb: bg.reduce((s, j) => s + (jobMemoryMb(j) ?? 0), 0),
      byName: Array.from(byName.entries())
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count),
      jobs: bg,
    },
  };
}

/** Short "what's using the CPU" text for the host-load block: top workloads by memory. */
export function hostLoadDetail(jobs: PoolRunningJob[], max = 3): string | undefined {
  const { primary } = groupProcesses(jobs);
  if (primary.length === 0) return undefined;
  return primary
    .slice(0, max)
    .map((g) => (g.count > 1 ? `${g.label} ×${g.count}` : g.label))
    .join(", ");
}

export function formatMb(mb: number): string {
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${Math.round(mb)} MB`;
}

/** Case-insensitive match on label, exe name, command and machine. */
export function matchesProcessQuery(job: PoolRunningJob, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const hay = `${processRoleLabel(exeName(job))} ${job.cmd} ${job.placeLabel} ${job.repo}`.toLowerCase();
  return q.split(/\s+/).every((w) => hay.includes(w));
}
