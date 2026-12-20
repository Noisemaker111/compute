// Turns a machine's live state into colored core blocks for the square grid: reserved-for-owner headroom, one block per real
// pool job in its project color, and measured host load. Background shells and reported processes never get blocks.

import type { PoolPlaceSummary, PoolRunningJob } from "../../shared/types";
import { estimatedStartMs } from "../format";
import { HELD_COLOR, HOST_LOAD_COLOR, jobDisplayCmd, jobGridCores, jobProject, projectColor } from "../liveTypes";
import type { GridGroupInput } from "./gridLayout";

export function buildCpuGroups(args: {
  place: PoolPlaceSummary;
  jobs: PoolRunningJob[];
  nowMs: number;
  /** What the host load is made of, e.g. "T3 Sandbox Server, Claude Code ×3". */
  hostDetail?: string;
}): GridGroupInput[] {
  const { place, jobs, nowMs } = args;
  if (!place.online) return [];
  const totalCores = Math.max(1, Math.round(place.cpuCoresTotal));
  const groups: GridGroupInput[] = [];
  const heldCores = Math.min(totalCores, Math.max(0, Math.round(place.cpuCoresHeldForOwner)));
  let remaining = totalCores - heldCores;

  if (heldCores > 0) {
    const reason =
      place.status === "paused"
        ? "Paused"
        : place.status === "held-for-owner"
          ? place.statusDetail || "Reserved for owner"
          : "Reserved for owner";
    groups.push({ id: "held", kind: "held", units: heldCores, label: reason, color: HELD_COLOR, project: reason });
  }

  let jobCores = 0;
  for (const job of jobs) {
    const cores = jobGridCores(job);
    if (cores <= 0 || remaining <= 0) continue;
    const want = Math.min(remaining, cores);
    remaining -= want;
    jobCores += want;
    const elapsedMs = Math.max(0, nowMs - Date.parse(job.startedAt));
    const project = jobProject(job);
    groups.push({
      id: `job:${job.id}`,
      kind: elapsedMs < estimatedStartMs(job.place) ? "starting" : "running",
      units: want,
      label: `${project}: ${jobDisplayCmd(job, 80)}`,
      jobId: job.id,
      color: projectColor(project),
      project,
    });
  }

  const hostUnits = Math.min(remaining, Math.max(0, Math.round(place.cpuCoresInUse) - jobCores));
  if (hostUnits > 0) {
    const label = `Host load · ${Math.round(place.cpuPct ?? 0)}% CPU${args.hostDetail ? ` · ${args.hostDetail}` : ""}`;
    groups.push({ id: "system", kind: "system", units: hostUnits, label, color: HOST_LOAD_COLOR, project: "Host load" });
  }
  return groups;
}

export interface LegendEntry {
  key: string;
  label: string;
  color: string;
  cores: number;
  kind: GridGroupInput["kind"];
}

/** One legend pill per project (jobs of the same project add up), then host load, then held. */
export function legendFromGroups(groups: GridGroupInput[]): LegendEntry[] {
  const byKey = new Map<string, LegendEntry>();
  for (const g of groups) {
    if (g.units <= 0) continue;
    const key = g.kind === "held" ? "held" : g.kind === "system" ? "system" : `p:${g.project ?? g.label}`;
    const label = g.kind === "held" ? g.label : g.kind === "system" ? "Host load" : (g.project ?? g.label);
    const cur = byKey.get(key);
    if (cur) cur.cores += g.units;
    else byKey.set(key, { key, label, color: g.color ?? HOST_LOAD_COLOR, cores: g.units, kind: g.kind });
  }
  const order = (e: LegendEntry) => (e.kind === "held" ? 2 : e.kind === "system" ? 1 : 0);
  return Array.from(byKey.values()).sort((a, b) => order(a) - order(b) || b.cores - a.cores);
}
