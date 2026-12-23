// The PC meter's supervisor: keeps compute-daemon.mjs (the PC meter, 127.0.0.1:3779, which writes fleet-load.json and
// pc-minutes.jsonl) alive on Jon's PC, and makes every death visible.
//
//   node tools/compute-pool/pc-meter-supervisor.mjs     (what the "compute-pc-meter" scheduled task runs; `compute top install`)
//
// Why: on 2026-12-21 the meter died at 12:52:47Z with nothing to restart it, and Ops kept sizing workers from a
// fleet-load.json that had stopped moving. The cause: a worker had restarted it with Start-Process from its own agent
// shell, so it sat in that session's kill-on-close job (~/.claude/tools/session-job), and when the session ended (its
// last transcript entry was 12:52:44Z) the job took the meter with it. No log, no crash event, no exit code.
//
// So:
//   - Task Scheduler owns the supervisor (logon trigger, plus a 10-minute repetition that is a no-op while it runs:
//     MultipleInstances IgnoreNew), so no agent session can end it, and a supervisor that dies is back within 10 minutes.
//   - The supervisor waits on the meter's exit (an event, no poll) and starts it again: 1 s after a meter that ran a
//     minute or more, doubling up to 10 minutes while it keeps dying fast.
//   - Each exit is one row in pc-meter-exits.jsonl (exit code, signal, uptime, the last output); the meter's output
//     goes to pc-meter.log; and fleet-load.json's `pc` becomes null with `meterDown` saying why, so a reader of the
//     file sees "unknown" at once instead of the last reading (readFleetPc also treats pc.at older than 15 s as unknown).
//   - compute-daemon.mjs refuses to run on Windows when started from an agent shell without this supervisor
//     (unsupervisedFromAgent), which is the start that died.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { HELPERS } from "../native.mjs";
import { FLEET_LOAD_STATE, markPcDown } from "./fleet-load.mjs";
import { statePath } from "./state-dir.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const METER_SUPERVISOR = path.join(HERE, "pc-meter-supervisor.mjs");
export const METER_DAEMON = path.join(HERE, "..", "compute-daemon.mjs");
export const METER_PROBE_EXE = path.join(HERE, "..", "..", HELPERS["pc-probe"].exe);
export const METER_TASK = "compute-pc-meter";
export const METER_EXITS = "pc-meter-exits.jsonl";
export const METER_LOG = "pc-meter.log";
const LOG_MAX_BYTES = 1 << 20; // one old file kept

/** Returns the installed Blood compute-daemon binary path when present (unless COMPUTE_DAEMON_RUNTIME=node). */
export function resolveNativeDaemonExe(env = process.env, platform = process.platform) {
  if ((env.COMPUTE_DAEMON_RUNTIME || "").trim().toLowerCase() === "node") return null;
  const home = platform === "win32" ? (env.USERPROFILE || env.HOME || os.homedir()) : (env.HOME || os.homedir());
  if (!home) return null;
  const candidate = path.join(home, ".local", "bin", platform === "win32" ? "compute-daemon.exe" : "compute-daemon");
  return existsSync(candidate) ? candidate : null;
}

/** Builds the command to launch compute-daemon: prefers the installed Blood binary, falls back to Node + compute-daemon.mjs. */
export function buildDaemonCommand({
  env = process.env,
  platform = process.platform,
  nativeExe = resolveNativeDaemonExe(env, platform),
  nodeExecPath = process.execPath,
  scriptPath = METER_DAEMON,
  probeExe = platform === "win32" && existsSync(METER_PROBE_EXE) ? METER_PROBE_EXE : null,
} = {}) {
  if (nativeExe) {
    const args = probeExe ? ["--probe-exe", probeExe] : [];
    return { runtime: "blood", cmd: nativeExe, args };
  }
  return { runtime: "node", cmd: nodeExecPath, args: [scriptPath] };
}

/**
 * Builds the supervisor command registered in the `compute-pc-meter` Scheduled Task:
 * prefers the installed Blood binary in `--supervise` mode (zero Node.js processes, ~15-20 MiB total),
 * falling back to Node + `pc-meter-supervisor.mjs` when absent or `COMPUTE_DAEMON_RUNTIME=node`.
 */
export function buildSupervisorCommand({
  env = process.env,
  platform = process.platform,
  nativeExe = resolveNativeDaemonExe(env, platform),
  nodeExecPath = process.execPath,
  supervisorScript = METER_SUPERVISOR,
  daemonScript = METER_DAEMON,
  probeExe = platform === "win32" && existsSync(METER_PROBE_EXE) ? METER_PROBE_EXE : null,
} = {}) {
  if (nativeExe) {
    const args = ["--supervise"];
    if (probeExe) args.push("--probe-exe", probeExe);
    if (daemonScript) args.push("--node-script", daemonScript);
    return { runtime: "blood", cmd: nativeExe, args };
  }
  return { runtime: "node", cmd: nodeExecPath, args: [supervisorScript] };
}

/**
 * Why the meter must not run here, or null. A meter started from an agent shell lives in that session's kill-on-close
 * job and dies when the session ends; the supervisor (env COMPUTE_PC_METER_SUPERVISED) and `compute top start`
 * (Task Scheduler, or Win32_Process.Create, which gets a fresh environment) start it outside any session.
 */
export function unsupervisedFromAgent(env = process.env) {
  if (env.COMPUTE_PC_METER_SUPERVISED || env.COMPUTE_PC_METER_ANYWHERE === "1") return null;
  const marker = ["CC_BASH_WORK_JOB", "CC_BASH_SHIM", "CLAUDECODE"].find((k) => env[k]);
  if (!marker) return null;
  return `compute-daemon: started from an agent shell (${marker} is set), so it would die when that agent session ends ` +
    "(its kill-on-close job; the meter died that way at 2026-12-21 12:52:47Z). Run `compute top start` " +
    "(the compute-pc-meter scheduled task) instead, or set COMPUTE_PC_METER_ANYWHERE=1 for a throwaway meter.";
}

/**
 * Keeps one meter running: spawnChild() at once, and again after each exit (1 s after a run of `healthyUpMs` or more,
 * else double the last delay, up to `maxDelayMs`). onExit gets { at, pid, code, signal, upS, nextInS, tail } where tail
 * is the meter's last output (stderr and stdout, up to `tailBytes`). Returns { stop() }.
 */
export function superviseMeter({
  spawnChild,
  onExit = () => {},
  onOutput = () => {},
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  now = Date.now,
  healthyUpMs = 60_000,
  firstDelayMs = 1_000,
  maxDelayMs = 600_000,
  tailBytes = 2048,
} = {}) {
  let child = null;
  let timer = null;
  let stopped = false;
  let delay = 0;
  const start = () => {
    timer = null;
    if (stopped) return;
    const startedAt = now();
    let tail = "";
    const keep = (chunk) => {
      const s = String(chunk);
      onOutput(s);
      tail = (tail + s).slice(-tailBytes);
    };
    const c = spawnChild();
    child = c;
    c.stdout?.on("data", keep);
    c.stderr?.on("data", keep);
    let ended = false;
    const ended1 = (code, signal) => {
      if (ended) return;
      ended = true;
      child = null;
      const upMs = now() - startedAt;
      delay = upMs >= healthyUpMs || delay === 0 ? firstDelayMs : Math.min(delay * 2, maxDelayMs);
      onExit({ at: new Date(now()).toISOString(), pid: c.pid ?? null, code: code ?? null, signal: signal ?? null, upS: Math.round(upMs / 1000), nextInS: stopped ? null : delay / 1000, tail: tail.trim() });
      if (!stopped) timer = setTimer(start, delay);
    };
    c.on("exit", ended1);
    c.on("error", (e) => (keep(`spawn failed: ${e.message}\n`), ended1(null, null)));
  };
  start();
  return {
    stop() {
      stopped = true;
      if (timer) clearTimer(timer);
      timer = null;
      child?.kill();
    },
    get child() {
      return child;
    },
  };
}

/** The PowerShell that registers the scheduled task running the supervisor (no admin needed for one's own logon). */
export function meterTaskScript({ name = METER_TASK, conhost, node, script, cmd, args: extraArgs, description } = {}) {
  const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
  const targetArgv = cmd ? [cmd, ...(extraArgs ?? [])] : [node, script];
  const args = ["--headless", ...targetArgv].map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ");
  const desc = description ?? (cmd
    ? "compute PC meter (fleet-load.json, pc-minutes.jsonl): compute-daemon.exe --supervise"
    : "compute PC meter (fleet-load.json, pc-minutes.jsonl): tools/compute-pool/pc-meter-supervisor.mjs");
  return [
    "$ErrorActionPreference='Stop'",
    `$a = New-ScheduledTaskAction -Execute ${q(conhost)} -Argument ${q(args)} -WorkingDirectory $env:USERPROFILE`,
    "$t1 = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME",
    // A no-op while the supervisor runs (IgnoreNew); brings back a supervisor that died. Never more often than 10 min.
    "$t2 = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 10)",
    "$s = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -Priority 4",
    "$p = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited",
    `Register-ScheduledTask -TaskName ${q(name)} -Description ${q(desc)} -Action $a -Trigger $t1,$t2 -Settings $s -Principal $p -Force | Out-Null`,
  ].join("; ");
}

/** Appends to a log capped at LOG_MAX_BYTES (one .old kept); never throws. */
function appendCapped(file, text) {
  try {
    if (existsSync(file) && statSync(file).size > LOG_MAX_BYTES) renameSync(file, `${file}.old`);
    appendFileSync(file, text);
  } catch {}
}

/** The supervisor the scheduled task runs: the real meter, its log, its exit rows and the fleet-load.json mark. */
export function runSupervisor({ env = process.env } = {}) {
  const dir = path.dirname(statePath(METER_EXITS));
  mkdirSync(dir, { recursive: true });
  const log = statePath(METER_LOG);
  const stamp = () => new Date().toISOString();
  const initialPlan = buildDaemonCommand({ env });
  appendCapped(log, `${stamp()} supervisor ${process.pid} up (runtime=${initialPlan.runtime})\n`);
  const sup = superviseMeter({
    spawnChild: () => {
      const plan = buildDaemonCommand({ env });
      return spawn(plan.cmd, plan.args, {
        cwd: os.homedir(),
        env: { ...env, COMPUTE_PC_METER_SUPERVISED: String(process.pid) },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    },
    onOutput: (s) => appendCapped(log, s),
    onExit: (row) => {
      appendCapped(statePath(METER_EXITS), JSON.stringify({ ...row, supervisor: process.pid }) + "\n");
      appendCapped(log, `${row.at} meter ${row.pid} exited (code ${row.code}, signal ${row.signal}) after ${row.upS} s; again in ${row.nextInS} s\n`);
      const why = row.signal ? `killed (${row.signal})` : `exit ${row.code}`;
      markPcDown(statePath(FLEET_LOAD_STATE), { at: row.at, pid: row.pid, code: row.code, signal: row.signal, why: `${why} after ${row.upS} s; supervisor restarts it in ${row.nextInS} s` });
      try {
        rmSync(statePath("pc-meter.json"), { force: true });
      } catch {}
    },
  });
  const quit = () => (sup.stop(), appendCapped(log, `${stamp()} supervisor ${process.pid} stopped\n`), process.exit(0));
  process.on("SIGINT", quit);
  process.on("SIGTERM", quit);
  return sup;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) runSupervisor();
