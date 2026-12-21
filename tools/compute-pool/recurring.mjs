// recurring — fails on any recurring job on Jon's PC that runs more often than every 10 minutes without a written reason
// and a measured cost under budget.
//
//   node tools/compute-pool/recurring.mjs [--json]
//   exit 0: every job passes; 1: some job fails (listed); 3: NOT RUN (the task list could not be read: not a pass)
//
// Sources: the compute daemon's own timers (daemon-timers.mjs, the table it schedules from) and Windows scheduled tasks
// with a repetition trigger (Get-ScheduledTask). Tasks other repos own are allowed through
// ~/.compute-fleet/recurring-allow.json: [{"task": "<task name>", "reason": "...", "cpuMsPerHour": n, "diskMbPerDay": n,
// "measured": "<how and when>"}]. Budget per job: 60 s of CPU an hour (0.07% of this PC) and 50 MB of disk a day.
//
// Resident pollers count too: a background service that never exits recurs on its own timer, which no task list shows.
// RESIDENT names the ones on Jon's PC (compute's and other repos'), each with its owner; their CPU is measured live
// (lifetime CPU over age, one CIM read) and must sit under the same budget, or carry a reason in the allow file
// ({"resident": "<name>", "reason": ..., "acceptCpuMsPerHour": n, "measured": ...}) accepting that cost.
// 2026-12-21: the daemon's every-minute ghost reaper polled for what the kill-on-close session job already guarantees.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { WIN_TIMERS } from "./daemon-timers.mjs";

export const MIN_EVERY_S = 600;
export const BUDGET = { cpuMsPerHour: 60_000, diskMbPerDay: 50 };

/** ISO 8601 duration (PT2M, PT1H30M, P1D) in seconds; NaN when absent or unreadable. */
export function isoSeconds(d) {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(d ?? "");
  if (!m) return NaN;
  const [, D = 0, H = 0, M = 0, S = 0] = m.map((x) => Number(x ?? 0));
  return D * 86400 + H * 3600 + M * 60 + S;
}

/** Problems for jobs [{source, name, everyS, reason?, cpuMsPerHour?, diskMbPerDay?}]. */
export function judgeRecurring(jobs, { minEveryS = MIN_EVERY_S, budget = BUDGET } = {}) {
  const rows = jobs.map((j) => {
    const problems = [];
    if (j.everyS < minEveryS) {
      if (!j.reason) problems.push(`runs every ${j.everyS} s with no written reason an event cannot replace it`);
      if (!(j.cpuMsPerHour >= 0) || !(j.diskMbPerDay >= 0)) problems.push("no measured cost");
      else {
        if (j.cpuMsPerHour > budget.cpuMsPerHour) problems.push(`costs ${Math.round(j.cpuMsPerHour / 1000)} s CPU an hour (budget ${budget.cpuMsPerHour / 1000} s)`);
        if (j.diskMbPerDay > budget.diskMbPerDay) problems.push(`writes ${j.diskMbPerDay} MB a day (budget ${budget.diskMbPerDay} MB)`);
      }
    }
    return { ...j, ok: problems.length === 0, problems };
  });
  return { ok: rows.every((r) => r.ok), rows };
}

/** Background services on Jon's PC that run their own timers: name, how to find the process, and who owns it. */
export const RESIDENT = [
  { name: "compute daemon (PC meter)", match: /compute-daemon\.mjs/i, owner: "compute" },
  { name: "compute PC meter probe", match: /compute-pc-meter[\\/]pc-probe-[^\\/]*\.exe"?\s+cpu/i, owner: "compute" },
  { name: "compute GPU broker probe", match: /compute-gpu-broker[\\/]pc-probe-[^\\/]*\.exe"?\s+watch/i, owner: "compute" },
  { name: "compute console guard", match: /pc-probe\.exe"?\s+guard-consoles/i, owner: "compute" },
  { name: "compute ssh-mux", match: /ssh-mux\.mjs\s+--daemon/i, owner: "compute" },
  { name: "T3 guard (win-supervise guard)", match: /win-supervise\.exe"?\s+guard\b/i, owner: "compute (samples every 1 s until T3 restarts on the 15 s build)" },
  { name: "work cap", match: /work-cap\.exe"?\s+work-cap/i, owner: "compute (removed: the 40% cap is gone)" },
  { name: "Ettin serve", match: /ettin-serve\.exe/i, owner: "ettin" },
  { name: "thread-control tagger", match: /tagger_daemon\.py/i, owner: "thread-control" },
  { name: "CLIProxyAPI hub", match: /cli-proxy-api\.exe/i, owner: "tokens-and-context" },
  { name: "home-network probe", match: /netprobe\.exe/i, owner: "home-network" },
  { name: "browse gateway", match: /browse-gateway[\\/]gateway\.mjs/i, owner: "tokens-and-context" },
  { name: "windows-mcp", match: /windows_mcp\s+serve/i, owner: "tokens-and-context" },
  { name: "Ember router", match: /ember-router[\\/]server\.ts/i, owner: "ember" },
  { name: "vps T3 tunnel (ssh)", match: /ssh\.exe"?\s+-N\s+-L\s+127\.0\.0\.1:3776/i, owner: "compute" },
];

/** Live CPU of each RESIDENT service: [{name, owner, pids, cpuMsPerHour, ageH, cpuS}] (ones not running are left out). */
export function residentCosts(procs = windowsProcs()) {
  const out = [];
  for (const r of RESIDENT) {
    const hits = procs.filter((p) => r.match.test(p.cmd ?? "") && p.ageH >= 0.25);
    if (!hits.length) continue;
    const perHour = hits.reduce((a, p) => a + p.cpuS / p.ageH, 0);
    out.push({ name: r.name, owner: r.owner, pids: hits.map((p) => p.pid), cpuMsPerHour: Math.round(perHour * 1000), ageH: Number(Math.max(...hits.map((p) => p.ageH)).toFixed(1)), cpuS: Math.round(hits.reduce((a, p) => a + p.cpuS, 0)) });
  }
  return out;
}

/** Every process's command line, lifetime CPU and age, from one CIM read. */
export function windowsProcs() {
  const ps = `$n=Get-Date; Get-CimInstance Win32_Process | ? { $_.CreationDate } | % { [pscustomobject]@{ pid=$_.ProcessId; cmd=$_.CommandLine; cpuS=($_.KernelModeTime+$_.UserModeTime)/1e7; ageH=($n-$_.CreationDate).TotalHours } } | ConvertTo-Json -Compress`;
  const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", windowsHide: true, timeout: 60_000, maxBuffer: 64 << 20 });
  return out.trim() ? [].concat(JSON.parse(out)) : [];
}

/** Windows scheduled tasks with a repetition interval, as [{name, everyS, path}]. Throws when the list can't be read. */
export function windowsRepeatingTasks() {
  const ps = `Get-ScheduledTask | ? { $_.State -ne 'Disabled' } | % { $t=$_; $iv = @($t.Triggers | % { $_.Repetition.Interval } | ? { $_ }); if ($iv.Count) { [pscustomobject]@{ name=$t.TaskName; path=$t.TaskPath; every=$iv[0] } } } | ConvertTo-Json -Compress`;
  const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", windowsHide: true, timeout: 60_000 });
  const list = out.trim() ? [].concat(JSON.parse(out)) : [];
  return list.map((t) => ({ name: t.name, path: t.path, everyS: isoSeconds(t.every) })).filter((t) => Number.isFinite(t.everyS));
}

export function readRecurring({ allowFile = path.join(os.homedir(), ".compute-fleet", "recurring-allow.json"), tasks = windowsRepeatingTasks, residents = residentCosts } = {}) {
  let allow = [];
  try {
    allow = JSON.parse(readFileSync(allowFile, "utf8"));
  } catch {}
  const jobs = WIN_TIMERS.map((t) => ({ source: "compute daemon", ...t }));
  for (const t of tasks()) {
    const a = allow.find((x) => x.task === t.name) ?? {};
    jobs.push({ source: `scheduled task ${t.path}`, name: t.name, everyS: t.everyS, reason: a.reason, cpuMsPerHour: a.cpuMsPerHour, diskMbPerDay: a.diskMbPerDay, measured: a.measured });
  }
  // A resident service runs continuously (everyS 0): it passes with a measured cost under budget, or over budget only
  // when the allow file gives a reason and accepts that cost.
  for (const r of residents()) {
    const a = allow.find((x) => x.resident === r.name) ?? {};
    const accepted = Boolean(a.reason) && a.acceptCpuMsPerHour >= r.cpuMsPerHour;
    jobs.push({ source: `resident (${r.owner})`, name: r.name, everyS: 0, reason: a.reason ?? "a resident service: its own timer, measured live", cpuMsPerHour: accepted ? Math.min(r.cpuMsPerHour, BUDGET.cpuMsPerHour) : r.cpuMsPerHour, measuredCpuMsPerHour: r.cpuMsPerHour, diskMbPerDay: 0, measured: `live: ${r.cpuS} s CPU over ${r.ageH} h (pids ${r.pids.join(",")})` });
  }
  return judgeRecurring(jobs);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  let v;
  try {
    v = readRecurring();
  } catch (e) {
    console.log(`recurring: NOT RUN (could not read the scheduled tasks: ${e.message.split("\n")[0]})`);
    process.exit(3);
  }
  if (process.argv.includes("--json")) console.log(JSON.stringify(v));
  else {
    for (const r of v.rows) {
      const cpuMs = r.measuredCpuMsPerHour ?? r.cpuMsPerHour;
      const cost = cpuMs != null ? `, ${Math.round(cpuMs / 1000)} s CPU/h` : "";
      console.log(`${r.ok ? "ok  " : "FAIL"} ${r.source}: ${r.name} (${r.everyS ? `every ${r.everyS} s` : "resident"}${cost})${r.ok ? "" : ` — ${r.problems.join("; ")}`}`);
    }
    console.log(v.ok ? "recurring: every job passes" : `recurring: ${v.rows.filter((r) => !r.ok).length} job(s) FAILING`);
  }
  process.exitCode = v.ok ? 0 : 1;
}
