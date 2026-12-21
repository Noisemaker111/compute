// work-split — fails unless T3's server and agent CLIs run outside the CPU cap while agent work stays inside its budget.
//
//   node tools/compute-pool/work-split.mjs [--json]
//
// Reads ~/.compute-fleet/main-t3-guard: limits.json must hold cpuPct 100 (T3's guard job uncapped) and a workCpuPct
// budget, and the work cap (compute-supervise work-cap, run by the guard itself or by the standalone helper) must have
// reported within the last 150 s (it reports once a minute) with refused placements (Win32 error 5, a process stuck in a job outside its session's work
// job) under 10% of the processes it handled over its last 5 reports. 2026-12-21: with one shared work job, 151
// of 151 placements were refused, so every agent build counted against the same 40% cap as T3's server and chats.
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { lastLine } from "./t3-lag.mjs";

export const STALE_MS = 150_000; // the work cap reports once a minute


/** Verdict from the limits file and the work cap's recent reports (oldest first). */
export function judgeWorkSplit(limits, reports, now = Date.now()) {
  const problems = [];
  if (!limits) problems.push("no limits.json");
  else {
    if (!(Number(limits.cpuPct) >= 100 || Number(limits.cpuPct) === 0)) problems.push(`T3's guard is capped at cpuPct ${limits.cpuPct}: chats share the cap with agent work`);
    if (!(Number(limits.workCpuPct) > 0 && Number(limits.workCpuPct) < 100)) problems.push(`no work budget (workCpuPct ${limits.workCpuPct}): agent work is uncapped`);
  }
  const last = reports.at(-1);
  if (!last) problems.push("the work cap has never reported");
  else if (now - last.t > STALE_MS) problems.push(`the work cap last reported ${Math.round((now - last.t) / 1000)} s ago`);
  const placed = reports.reduce((s, r) => s + (r.placed || 0), 0);
  const failed = reports.reduce((s, r) => s + (r.failed || 0), 0);
  if (failed > 0.1 * (placed + failed) && failed >= 5) problems.push(`${failed} of ${placed + failed} placements refused: work is escaping its session's work job`);
  return { ok: problems.length === 0, problems, placed, failed, workPct: last?.workPct ?? null, budgetPct: last?.budgetPct ?? null, groups: last?.groups?.length ?? 0 };
}

export function readWorkSplit(dir = path.join(os.homedir(), ".compute-fleet", "main-t3-guard"), now = Date.now()) {
  let limits = null;
  try {
    limits = JSON.parse(readFileSync(path.join(dir, "limits.json"), "utf8"));
  } catch {}
  const reports = [path.join(dir, "work-cap.jsonl"), path.join(dir, "telemetry.jsonl")]
    .map((f) => lastLine(f, "work", { all: true, max: 5 }) ?? [])
    .sort((a, b) => (b.at(-1)?.t ?? 0) - (a.at(-1)?.t ?? 0))[0];
  return judgeWorkSplit(limits, reports, now);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const v = readWorkSplit();
  if (process.argv.includes("--json")) console.log(JSON.stringify(v));
  else if (v.ok) console.log(`work split ok: T3 uncapped, agent work ${v.workPct}% of a ${v.budgetPct}% budget across ${v.groups} sessions; ${v.placed} placed, ${v.failed} refused in the last 5 minutes`);
  else console.log(`work split FAILING:\n  - ${v.problems.join("\n  - ")}`);
  process.exitCode = v.ok ? 0 : 1;
}
