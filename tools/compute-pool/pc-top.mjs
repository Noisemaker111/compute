// The PC meter: what used this Windows PC's CPU over the last hour, by process family, and how much of it was agent work.
// The Blood compute-daemon (tools/compute-daemon-blood/) asks `pc-probe cpu` (tools/compute/procs.cs) for one process-table delta on its existing
// 1 s tick and feeds it to PcMeter; every 60th tick closes a minute bucket into a 60-bucket ring (the last hour), served
// as GET /top-history. `compute top` on the PC formats it. Nothing here runs on its own clock.
//
// Accounting: total busy CPU is the kernel's own counter (GetSystemTimes), so it is exact. Families are the CPU deltas of
// processes seen on two ticks plus the whole life of each one born since the last tick; what a process burned in its
// last second before exiting, or a process that lived under a second, is in the total but not in a family, and shows
// as "unseen short-lived". A compute job's exact cost is in the ledger (the Job Object's own totals, supervise.mjs).
//
// Agent work: a process is agent work when it is, or descends from, a coding agent or a compute job supervisor
// (AGENT_ROOTS), judged once when the process is first seen and its parent is still alive, so a child whose parent then
// exits keeps its label.
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, watch } from "node:fs";
import os from "node:os";
import path from "node:path";
import { statePath } from "./state-dir.mjs";
import { nativeExe } from "../native.mjs";

/** pc-probe.exe, rebuilt first when any of its sources is newer (tools/native.mjs): never an exe without `cpu`. */
export const PC_PROBE = nativeExe("pc-probe");
/** The PC daemon's port: 3777 on the PC is the ssh tunnel to the VPS daemon, 3778 the GPU broker. */
export const PC_DAEMON_PORT = () => Number(process.env.COMPUTE_PC_DAEMON_PORT || "3779");
export const MINUTE_TICKS = 60;
export const HOUR_BUCKETS = 60;
/** Executables whose whole tree is agent work: coding agent CLIs and compute's job supervisor (every `compute run` here). */
export const AGENT_ROOTS = new Set(["claude.exe", "codex.exe", "opencode.exe", "gemini.exe", "agy.exe", "win-supervise.exe", "compute-supervise.exe", "worker-exec.exe"]);
const UNSEEN = "(unseen short-lived)";

/** Family name of an executable: lower case, no .exe, so rustc.exe and RUSTC.EXE are one row. */
export const familyOf = (name) => String(name || "?").toLowerCase().replace(/\.exe$/, "") || "?";

/**
 * Folds `pc-probe cpu` answers into per-minute buckets. apply(msg) takes one answer; every `minuteTicks` answers the
 * open bucket closes into `ring` (newest last, at most `buckets`).
 */
export class PcMeter {
  constructor({ cores = os.cpus().length, minuteTicks = MINUTE_TICKS, buckets = HOUR_BUCKETS, agentRoots = AGENT_ROOTS } = {}) {
    this.cores = cores;
    this.minuteTicks = minuteTicks;
    this.buckets = buckets;
    this.agentRoots = agentRoots;
    this.procs = new Map(); // pid -> { ppid, name, created, cpu, ws, agent }
    this.sys = null;
    this.t = null;
    this.ring = [];
    this.open = null;
    this.ticks = 0;
    this.lastCpuPct = null;
  }

  /** Agent or not, for a process seen for the first time (its parent, if alive and older, decides). */
  #classify(pid, seenNow, depth = 0) {
    const p = this.procs.get(pid);
    if (p.agent != null) return p.agent;
    let agent = this.agentRoots.has(String(p.name).toLowerCase());
    if (!agent && depth < 64) {
      const parent = this.procs.get(p.ppid);
      // A parent made after the child is a reused pid, not the parent.
      if (parent && p.ppid !== pid && (!parent.created || !p.created || parent.created <= p.created)) agent = this.#classify(p.ppid, seenNow, depth + 1);
    }
    p.agent = agent;
    return agent;
  }

  #bucket(t) {
    return (this.open ??= { t0: t, t1: t, secs: 0, busyS: 0, agentS: 0, otherS: 0, fam: {} });
  }

  /** One `pc-probe cpu` answer. The first one is the baseline: it sets the table and counts nothing. */
  apply(msg) {
    const baseline = this.sys == null;
    const born = [];
    const add = new Map(); // pid -> [cpu 100 ns, readBytes, writeBytes] this tick
    for (const [pid, ppid, name, created, cpu, ws, readB = 0, writeB = 0] of msg.up ?? []) {
      const was = this.procs.get(pid);
      if (was && was.created === created) {
        const dCpu = cpu >= was.cpu ? cpu - was.cpu : 0;
        const dRead = readB >= (was.readB ?? 0) ? readB - (was.readB ?? 0) : 0;
        const dWrite = writeB >= (was.writeB ?? 0) ? writeB - (was.writeB ?? 0) : 0;
        if (dCpu || dRead || dWrite) add.set(pid, [dCpu, dRead, dWrite]);
        was.cpu = cpu;
        was.ws = ws;
        was.readB = readB;
        was.writeB = writeB;
      } else {
        this.procs.set(pid, { ppid, name, created, cpu, ws, readB, writeB, agent: null });
        born.push(pid);
        if (!baseline && (cpu || readB || writeB)) add.set(pid, [cpu, readB, writeB]); // born since the last tick: its whole life is this tick's
      }
    }
    for (const pid of born) this.#classify(pid, true);
    for (const pid of msg.gone ?? []) this.procs.delete(pid);
    const [idle, kernel, user] = msg.sys;
    const prev = this.sys;
    this.sys = [idle, kernel, user];
    const prevT = this.t;
    this.t = msg.t;
    if (baseline) return null;

    const b = this.#bucket(prevT);
    const dtS = (msg.t - prevT) / 1000;
    const busy = Math.max(0, kernel - prev[1] + (user - prev[2]) - (idle - prev[0])) / 1e7;
    if (dtS > 0 && this.cores > 0) this.lastCpuPct = Math.min(100, Math.round((busy / (dtS * this.cores)) * 100));
    b.t1 = msg.t;
    b.secs += dtS;
    b.busyS += busy;
    for (const [pid, [d, dr, dw]] of add) {
      if (!d && !dr && !dw) continue;
      const p = this.procs.get(pid);
      const s = d / 1e7;
      const f = (b.fam[familyOf(p.name)] ??= [0, 0, 0, 0, 0]);
      f[p.agent ? 0 : 1] += s;
      f[3] = (f[3] ?? 0) + dr;
      f[4] = (f[4] ?? 0) + dw;
      if (p.agent) b.agentS += s;
      else b.otherS += s;
    }
    // Peak RAM per family: the most its live processes held at one tick this minute (families that used CPU).
    const ws = {};
    for (const p of this.procs.values()) {
      const k = familyOf(p.name);
      if (b.fam[k]) ws[k] = (ws[k] ?? 0) + (p.ws ?? 0);
    }
    for (const [k, v] of Object.entries(ws)) b.fam[k][2] = Math.max(b.fam[k][2], v);
    if (++this.ticks % this.minuteTicks === 0) this.#close();
    return b;
  }

  #close() {
    const b = this.open;
    this.open = null;
    if (!b) return;
    // The kernel's total minus what was seen: processes that lived under a tick, and the last tick of ones that exited.
    b.unseenS = Math.max(0, b.busyS - b.agentS - b.otherS);
    this.ring.push(roundBucket(b));
    while (this.ring.length > this.buckets) this.ring.shift();
  }

  /** What GET /top-history serves: closed minutes plus the open one. */
  history() {
    return { kind: "win", cores: this.cores, ring: this.ring, open: this.open ? roundBucket({ ...this.open, unseenS: Math.max(0, this.open.busyS - this.open.agentS - this.open.otherS) }) : null };
  }
}

const r3 = (x) => Math.round(x * 1000) / 1000;
const BYTES_TO_GIB_DAY = (bytes, secs) => (secs > 0 ? Math.round(((bytes * 86400) / secs / (1024 ** 3)) * 10) / 10 : 0);
/** A bucket as kept and served: core-seconds rounded, families with under 10 ms CPU and under 1 MiB I/O dropped. */
function roundBucket(b) {
  const fam = {};
  for (const [k, [a, o, ws, rb = 0, wb = 0]] of Object.entries(b.fam)) {
    if (a + o >= 0.01 || rb + wb >= 1_048_576) {
      fam[k] = rb > 0 || wb > 0 ? [r3(a), r3(o), ws, rb, wb] : [r3(a), r3(o), ws];
    }
  }
  return { t0: b.t0, t1: b.t1, secs: r3(b.secs), busyS: r3(b.busyS), agentS: r3(b.agentS), otherS: r3(b.otherS), unseenS: r3(b.unseenS ?? 0), fam };
}

/** The hour view as data: averages over the buckets, top families, per-minute CPU %, and per-family I/O (GiB/day). */
export function pcHourReport(hist, { top = 12 } = {}) {
  const buckets = [...(hist?.ring ?? []), ...(hist?.open && hist.open.secs > 0 ? [hist.open] : [])];
  if (!buckets.length) return null;
  const cores = hist.cores;
  const secs = buckets.reduce((s, b) => s + b.secs, 0);
  const sum = (k) => buckets.reduce((s, b) => s + (b[k] ?? 0), 0);
  const fam = new Map();
  for (const b of buckets)
    for (const [k, [a, o, ws, rb = 0, wb = 0]] of Object.entries(b.fam)) {
      const f = fam.get(k) ?? { name: k, agentS: 0, otherS: 0, peakWs: 0, readB: 0, writeB: 0 };
      f.agentS += a;
      f.otherS += o;
      f.peakWs = Math.max(f.peakWs, ws);
      f.readB += rb;
      f.writeB += wb;
      fam.set(k, f);
    }
  const unseen = sum("unseenS");
  const allFamilies = [...fam.values()]
    .map((f) => ({
      ...f,
      cores: secs > 0 ? (f.agentS + f.otherS) / secs : 0,
      readGBd: BYTES_TO_GIB_DAY(f.readB, secs),
      writeGBd: BYTES_TO_GIB_DAY(f.writeB, secs),
    }))
    .sort((p, q) => q.cores - p.cores);
  const families = [
    ...allFamilies,
    ...(unseen > 0 ? [{ name: UNSEEN, agentS: 0, otherS: unseen, peakWs: 0, readB: 0, writeB: 0, readGBd: 0, writeGBd: 0, cores: secs > 0 ? unseen / secs : 0 }] : []),
  ]
    .sort((p, q) => q.cores - p.cores)
    .slice(0, top);
  const per = (s) => (secs > 0 ? s / secs : null);
  return {
    cores, secs, from: buckets[0].t0, to: buckets.at(-1).t1,
    busyCores: per(sum("busyS")), agentCores: per(sum("agentS")), otherCores: per(sum("otherS")), unseenCores: per(unseen),
    minutes: buckets.map((b) => ({
      t: b.t0,
      secs: b.secs,
      pct: b.secs > 0 && cores ? (100 * b.busyS) / b.secs / cores : null,
      agentPct: b.secs > 0 && cores ? (100 * b.agentS) / b.secs / cores : null,
      famIo: Object.fromEntries(
        Object.entries(b.fam)
          .filter(([, entry]) => (entry[3] ?? 0) + (entry[4] ?? 0) > 0)
          .map(([k, entry]) => [k, [entry[3] ?? 0, entry[4] ?? 0]]),
      ),
    })),
    peakMinutePct: Math.max(...buckets.map((b) => (b.secs > 0 && cores ? (100 * b.busyS) / b.secs / cores : 0))),
    families,
    allFamilies,
  };
}

const BARS = "▁▂▃▄▅▆▇█";
const spark = (xs) => xs.map((x) => (x == null ? " " : BARS[Math.min(BARS.length - 1, Math.floor((x / 100) * BARS.length))])).join("");
const f1 = (x) => (x == null ? "-" : x.toFixed(x >= 10 ? 0 : 1));
const pad = (s, n) => (String(s).length >= n ? String(s).slice(0, n) : String(s).padEnd(n));
const lpad = (s, n) => String(s).padStart(n);

export function formatPcHour(r, { label = "pc" } = {}) {
  const pct = (c) => (c == null || !r.cores ? "-" : `${Math.round((100 * c) / r.cores)}%`);
  const mins = Math.max(1, Math.round(r.secs / 60));
  const lines = [];
  lines.push(`${label}: last ${mins} min, CPU ${pct(r.busyCores)} of ${r.cores} logical cores on average (${f1(r.busyCores)} cores busy), busiest minute ${Math.round(r.peakMinutePct)}%`);
  lines.push(`  agent work ${f1(r.agentCores)} cores (${pct(r.agentCores)}), everything else ${f1(r.otherCores)} cores (${pct(r.otherCores)}), unseen short-lived ${f1(r.unseenCores)} cores`);
  lines.push(`  per minute, CPU %  ${spark(r.minutes.map((m) => m.pct))}`);
  lines.push(`  per minute, agent  ${spark(r.minutes.map((m) => m.agentPct))}`);
  lines.push("", `Top process families over the last ${mins} min`, `  ${pad("family", 28)} ${lpad("cores", 6)} ${lpad("box", 5)} ${lpad("agent", 6)} ${lpad("peak RAM GB", 11)}`);
  for (const f of r.families) {
    const total = f.agentS + f.otherS;
    lines.push(`  ${pad(f.name, 28)} ${lpad(f1(f.cores), 6)} ${lpad(pct(f.cores), 5)} ${lpad(total > 0 ? `${Math.round((100 * f.agentS) / total)}%` : "-", 6)} ${lpad(f.peakWs ? (f.peakWs / 1024 ** 3).toFixed(1) : "-", 11)}`);
  }
  lines.push("", "cores = CPUs busy on average (1.0 = one logical core); agent = share started under a coding agent or a compute job; peak RAM = working set");
  return lines.join("\n");
}

/**
 * Always-on helper I/O ceilings (GiB/day) enforced by `saturationVerdict` (`compute top --check`).
 * Post-fix steady-state: cli-proxy-api ~0-5 GB/d write (Windows counts loopback HTTP as writes).
 */
export const HELPER_IO_CEILINGS_GBD = {
  "cli-proxy-api": { read: 25, write: 25 },
  "tagger_daemon": { read: 100, write: 25 },
  "python": { read: 150, write: 50 },
};

/**
 * The PC-saturation & helper-I/O check (`compute top --check`), on real load: FAIL when either:
 *   1. in the last `window` minutes, this PC spent `minBad` or more minutes at `busyPct`+ CPU with agent work above the
 *      ceiling (`ceilingPct`) while remote machines had `minIdle` or more idle cores right now, OR
 *   2. any always-on helper family exceeded its sustained read/write GiB/day ceiling over the recent window (regardless
 *      of PC CPU % or remote idle cores).
 * Returns { ok, bad, ioBad, lines } naming the offending minutes/families, or null with no meter data.
 */
export function saturationVerdict(r, { remoteIdleCores, ceilingPct, window = 15, busyPct = 90, minBad = 3, minIdle = 6, helperCeilings = HELPER_IO_CEILINGS_GBD, minIoSecs = 60 } = {}) {
  if (!r?.minutes?.length) return null;
  const recent = r.minutes.slice(-window).filter((m) => m.pct != null);
  const bad = recent.filter((m) => m.pct >= busyPct && m.agentPct > ceilingPct);
  const idle = Number(remoteIdleCores) || 0;
  const cpuFail = bad.length >= minBad && idle >= minIdle;

  // Sustained helper I/O over the recent window (from minute famIo when present, else report totals).
  const ioBad = [];
  const ioMinutes = recent.filter((m) => m.famIo && (m.secs ?? 0) > 0);
  if (ioMinutes.length > 0) {
    const ioSecs = ioMinutes.reduce((s, m) => s + m.secs, 0);
    if (ioSecs >= minIoSecs) {
      const totals = new Map();
      for (const m of ioMinutes) {
        for (const [name, [rb, wb]] of Object.entries(m.famIo)) {
          const cur = totals.get(name) ?? [0, 0];
          cur[0] += rb;
          cur[1] += wb;
          totals.set(name, cur);
        }
      }
      for (const [name, [rb, wb]] of totals) {
        const cap = helperCeilings[name];
        if (!cap) continue;
        const readGBd = BYTES_TO_GIB_DAY(rb, ioSecs);
        const writeGBd = BYTES_TO_GIB_DAY(wb, ioSecs);
        if (cap.read != null && readGBd > cap.read) ioBad.push({ name, kind: "read", rateGBd: readGBd, limitGBd: cap.read });
        if (cap.write != null && writeGBd > cap.write) ioBad.push({ name, kind: "write", rateGBd: writeGBd, limitGBd: cap.write });
      }
    }
  } else if ((r.secs ?? 0) >= minIoSecs) {
    for (const f of r.allFamilies ?? r.families ?? []) {
      const cap = helperCeilings[f.name];
      if (!cap) continue;
      if (cap.read != null && (f.readGBd ?? 0) > cap.read) ioBad.push({ name: f.name, kind: "read", rateGBd: f.readGBd, limitGBd: cap.read });
      if (cap.write != null && (f.writeGBd ?? 0) > cap.write) ioBad.push({ name: f.name, kind: "write", rateGBd: f.writeGBd, limitGBd: cap.write });
    }
  }

  const ok = !(cpuFail || ioBad.length > 0);
  const hhmm = (t) => new Date(t).toISOString().slice(11, 16);
  const lines = [
    `${ok ? "PASS" : "FAIL"}: last ${recent.length} min on this PC, ${bad.length} minute(s) at >= ${busyPct}% CPU with agent work above the ${ceilingPct}% ceiling (remote idle ${idle.toFixed(1)} cores); ${ioBad.length} helper I/O breach(es)`,
    ...bad.map((m) => `  ${hhmm(m.t)} UTC  CPU ${Math.round(m.pct)}%  agent ${Math.round(m.agentPct)}%`),
  ];
  if (cpuFail) {
    const culprits = (r.allFamilies ?? r.families ?? []).filter((f) => f.agentS > 0).sort((a, b) => b.agentS - a.agentS).slice(0, 4).map((f) => f.name);
    const named = culprits.length ? ` (top agent culprits: ${culprits.join(", ")})` : "";
    lines.push(`  agent work ran on the PC past its ceiling while ${idle.toFixed(1)} remote cores sat idle${named}`);
  }
  for (const b of ioBad) {
    lines.push(`  helper I/O culprit: ${b.name} ${b.kind} ${b.rateGBd} GB/day (limit ${b.limitGBd} GB/day)`);
  }
  return { ok, bad, ioBad, lines };
}

// ---------- the daemon's life on the PC: start / stop / status / install (the GPU broker's pattern) ----------
const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const RUN_VALUE = "compute-pc-meter";
/** Written by the daemon once it listens: { pid, port, startedAt }. `compute top start` waits for it (a file event). */
export const meterRuntimeFile = () => statePath("pc-meter.json");
const quoteArg = (a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);

export async function fetchPcHistory({ port = PC_DAEMON_PORT(), fetchImpl = fetch } = {}) {
  try {
    const res = await fetchImpl(`http://127.0.0.1:${port}/top-history`, { signal: AbortSignal.timeout(1500) });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

async function health(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

export const METER_TASK = "compute-pc-meter";
export const METER_EXITS = "pc-meter-exits.jsonl";
const NOT_BUILT = "compute top: compute-daemon is not built. Run: cd tools/compute-daemon-blood && blood build --release -o ~/.local/bin/compute-daemon.exe";

/** The installed Blood compute-daemon, or null. */
export function resolveDaemonExe(env = process.env, platform = process.platform) {
  const home = platform === "win32" ? (env.USERPROFILE || env.HOME || os.homedir()) : (env.HOME || os.homedir());
  if (!home) return null;
  const candidate = path.join(home, ".local", "bin", platform === "win32" ? "compute-daemon.exe" : "compute-daemon");
  return existsSync(candidate) ? candidate : null;
}

/** The PowerShell that registers the scheduled task running the meter's supervisor (no admin needed for one's own logon). */
export function meterTaskScript({ name = METER_TASK, conhost, cmd, args: extraArgs } = {}) {
  const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
  const args = ["--headless", cmd, ...(extraArgs ?? [])].map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ");
  return [
    "$ErrorActionPreference='Stop'",
    `$a = New-ScheduledTaskAction -Execute ${q(conhost)} -Argument ${q(args)} -WorkingDirectory $env:USERPROFILE`,
    "$t1 = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME",
    // A no-op while the supervisor runs (IgnoreNew); brings back a supervisor that died. Never more often than 10 min.
    "$t2 = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 10)",
    "$s = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -Priority 4",
    "$p = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited",
    `Register-ScheduledTask -TaskName ${q(name)} -Description ${q("compute PC meter (fleet-load.json, pc-minutes.jsonl): compute-daemon.exe --supervise")} -Action $a -Trigger $t1,$t2 -Settings $s -Principal $p -Force | Out-Null`,
  ].join("; ");
}
const ps = (script) => spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true });
const schtasks = (...args) => spawnSync("schtasks.exe", args, { encoding: "utf8", windowsHide: true });
/** The compute-pc-meter task's state ("Ready", "Running", "Disabled"), or null when it is not installed. */
function taskState() {
  const r = ps(`(Get-ScheduledTask -TaskName '${METER_TASK}' -ErrorAction SilentlyContinue).State`);
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}
/** The last `n` meter exits the supervisor logged. */
export function lastMeterExits(n = 3, file = statePath(METER_EXITS)) {
  try {
    return readFileSync(file, "utf8").trim().split("\n").slice(-n).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

/** Resolves true once the daemon has written its runtime file (a file event), false after 15 s. */
function meterReady(file) {
  return new Promise((resolve) => {
    const w = watch(path.dirname(file), (_, name) => name === path.basename(file) && existsSync(file) && (w.close(), resolve(true)));
    setTimeout(() => (w.close(), resolve(existsSync(file))), 15_000).unref();
  });
}

/**
 * Starts the meter outside the caller's job: through the compute-pc-meter scheduled task when it is installed (its
 * supervisor restarts the meter and logs each exit), else Win32_Process.Create, hidden. Never from the caller's own
 * shell: a meter started there dies with that agent session (2026-12-21 12:52:47Z).
 */
async function startMeter(port) {
  const h = await health(port);
  if (h) return console.log(`PC meter already running (pid ${h.pid}${h.supervisor ? `, supervisor ${h.supervisor}` : ", NOT supervised: `compute top install`"}) on 127.0.0.1:${port}`), 0;
  const file = meterRuntimeFile();
  mkdirSync(path.dirname(file), { recursive: true });
  rmSync(file, { force: true });
  const state = taskState();
  if (state) {
    if (state === "Disabled") schtasks("/Change", "/TN", METER_TASK, "/ENABLE");
    const ready = meterReady(file);
    const r = schtasks("/Run", "/TN", METER_TASK);
    if (r.status !== 0) return console.error(`compute top: could not run the ${METER_TASK} task: ${(r.stderr || r.stdout).trim()}`), 1;
    if (!(await ready)) return console.error(`compute top: the ${METER_TASK} task ran but the meter did not listen in 15 s; see ${statePath("pc-meter.log")} and ${statePath(METER_EXITS)}`), 1;
    const up = await health(port);
    console.log(`PC meter running (pid ${up?.pid}, supervisor ${up?.supervisor}) on 127.0.0.1:${port} from the ${METER_TASK} task`);
    return 0;
  }
  const exe = resolveDaemonExe();
  if (!exe) return console.error(NOT_BUILT), 1;
  const line = [exe, ...(existsSync(PC_PROBE) ? ["--probe-exe", PC_PROBE] : [])].map(quoteArg).join(" ");
  const ps = [
    "$ErrorActionPreference='Stop'",
    "$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ShowWindow=[uint16]0}",
    "$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=$env:PCM_CMD; CurrentDirectory=$env:USERPROFILE; ProcessStartupInformation=$si}",
    "if ($r.ReturnValue -ne 0) { throw ('Win32_Process.Create returned ' + $r.ReturnValue) }",
    "$r.ProcessId",
  ].join("; ");
  // A daemon that cannot start never writes the file: give up after 15 s with the reason, not silently.
  const ready = meterReady(file);
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", windowsHide: true, env: { ...process.env, PCM_CMD: line, COMPUTE_PC_DAEMON_PORT: String(port) } });
  const pid = Number(r.stdout.trim());
  if (r.status !== 0 || !pid) return console.error(`compute top: could not launch the PC meter: ${(r.stderr || r.stdout).trim()}`), 1;
  if (!(await ready)) return console.error(`compute top: the PC meter (pid ${pid}) did not start listening in 15 s; run \`${line}\` to see why`), 1;
  console.log(`PC meter running (pid ${pid}) on 127.0.0.1:${port}, NOT supervised (nothing restarts it): \`compute top install\` makes it a scheduled task`);
  return 0;
}

/** `compute top start|stop|status|install|uninstall` on the PC. */
export async function pcMeterCommand(verb, { port = PC_DAEMON_PORT() } = {}) {
  if (verb === "start") return startMeter(port);
  if (verb === "stop") {
    // The task is disabled first, or its supervisor (or the 10-minute repetition) would start the meter again.
    const state = taskState();
    if (state && state !== "Disabled") schtasks("/Change", "/TN", METER_TASK, "/DISABLE");
    if (state === "Running") schtasks("/End", "/TN", METER_TASK);
    const h = await health(port);
    if (h) spawnSync("taskkill", ["/PID", String(h.supervisor || h.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    rmSync(meterRuntimeFile(), { force: true });
    const note = state ? `; ${METER_TASK} task disabled until \`compute top start\`` : "";
    return console.log(h ? `PC meter stopped (pid ${h.pid}${note})` : `PC meter is not running${note}`), 0;
  }
  if (verb === "status") {
    const h = await health(port);
    const state = taskState();
    console.log(h ? `PC meter running (pid ${h.pid}) on 127.0.0.1:${port} since ${h.startedAt}${h.error ? `; probe error: ${h.error}` : ""}` : `PC meter not running on 127.0.0.1:${port} (\`compute top start\`)`);
    console.log(state ? `  ${METER_TASK} task: ${state}${h?.supervisor ? `, supervisor ${h.supervisor}` : ""}` : `  NOT supervised: no ${METER_TASK} task, so nothing restarts it (\`compute top install\`)`);
    for (const e of lastMeterExits()) {
      const last = e.tail ? `; last output: ${e.tail.split("\n").at(-1).slice(0, 160)}` : "";
      console.log(`  exited ${e.at}: ${e.signal ? `signal ${e.signal}` : `code ${e.code}`} after ${e.upS} s${last}`);
    }
    return h ? 0 : 3;
  }
  if (verb === "install") {
    const conhost = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "conhost.exe");
    const exe = resolveDaemonExe();
    if (!exe) return console.error(NOT_BUILT), 1;
    const args = ["--supervise", ...(existsSync(PC_PROBE) ? ["--probe-exe", PC_PROBE] : [])];
    const r = ps(meterTaskScript({ name: METER_TASK, conhost, cmd: exe, args }));
    if (r.status !== 0) return console.error(`compute top: registering the ${METER_TASK} task failed: ${(r.stderr || r.stdout).trim()}`), 1;
    // The old logon entry started an unsupervised meter; the task's logon trigger replaces it.
    spawnSync("reg.exe", ["delete", RUN_KEY, "/v", RUN_VALUE, "/f"], { windowsHide: true, stdio: "ignore" });
    console.log(`PC meter is the ${METER_TASK} scheduled task: at logon, re-checked every 10 minutes (a no-op while it runs); its supervisor restarts the meter 1 s after any exit and logs it (${statePath(METER_EXITS)})`);
    // A meter already running outside the task (no supervisor) is replaced, so the task owns the only one. taskkill /F
    // returns once the process is terminated, which frees the port; a meter that still finds it taken exits and the
    // supervisor tries again a second later.
    const h = await health(port);
    if (h && !h.supervisor) spawnSync("taskkill", ["/PID", String(h.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    return startMeter(port);
  }
  if (verb === "uninstall") {
    const had = taskState();
    if (had) ps(`Unregister-ScheduledTask -TaskName '${METER_TASK}' -Confirm:$false`);
    const r = spawnSync("reg.exe", ["delete", RUN_KEY, "/v", RUN_VALUE, "/f"], { encoding: "utf8", windowsHide: true });
    return console.log(had || r.status === 0 ? `PC meter ${METER_TASK} task removed (a running meter keeps running until \`compute top stop\`)` : "PC meter was not installed"), 0;
  }
  return null;
}

/** `compute top` on the PC: the hour view from the meter, or why there is none. */
export async function pcTopView({ json = false, units = 12, port = PC_DAEMON_PORT() } = {}) {
  const hist = await fetchPcHistory({ port });
  if (!hist) {
    console.error(`compute top: the PC meter is not running on 127.0.0.1:${port}. \`compute top start\` starts it (\`compute top install\` also at logon); \`compute top vps\` shows the VPS.`);
    return 3;
  }
  const r = pcHourReport(hist, { top: units });
  if (json) return console.log(JSON.stringify({ ...r, probe: hist.probe }, null, 2)), 0;
  if (!r) return console.log(`pc: the meter started ${hist.probe?.answers ?? 0} s ago and has no full second yet; try again in a moment`), 0;
  console.log(formatPcHour(r));
  return 0;
}

/** pc-probe.exe copied aside so a rebuild never meets a locked exe (the GPU broker does the same). */
export function probeCopy(exe = PC_PROBE) {
  const st = statSync(exe);
  const dir = path.join(os.tmpdir(), "compute-pc-meter");
  mkdirSync(dir, { recursive: true });
  const copy = path.join(dir, `pc-probe-${Math.round(st.mtimeMs)}-${st.size}.exe`);
  if (!existsSync(copy)) copyFileSync(exe, copy);
  return copy;
}

/**
 * The meter's link to `pc-probe cpu`: ask() sends one request (the caller's tick), and each answer goes to meter.apply.
 * A request while one is still unanswered is skipped, so a stalled probe never queues work.
 */
export function startProbe(meter, { exe = PC_PROBE, spawnImpl = spawn } = {}) {
  const child = spawnImpl(probeCopy(exe), ["cpu"], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  let buf = "";
  let waiting = false;
  const state = { child, answers: 0, lastMs: null, maxMs: 0, error: null, asked: 0 };
  const pending = new Map();
  state.hold = (id) => new Promise((resolve) => {
    if (child.exitCode != null || child.stdin.destroyed) return resolve(false);
    pending.set(id, resolve);
    child.stdin.write(`hold ${id}\n`);
  });
  state.drop = (id) => child.stdin.write(`drop ${id}\n`);
  child.once("close", () => {
    for (const resolve of pending.values()) resolve(false);
    pending.clear();
  });
  let askedAt = 0;
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      try {
        const answer = JSON.parse(line);
        if (answer.held) {
          pending.get(answer.held)?.(answer.ok);
          pending.delete(answer.held);
          continue;
        }
        waiting = false;
        meter.apply(answer);
        state.answers++;
        state.lastMs = performance.now() - askedAt;
        state.maxMs = Math.max(state.maxMs, state.lastMs);
      } catch (e) {
        waiting = false;
        state.error = e.message;
      }
    }
  });
  child.on("error", (e) => (state.error = e.message));
  child.on("exit", (code) => (state.error ??= `pc-probe cpu exited (${code})`));
  child.stdin.on("error", () => {});
  state.ask = () => {
    if (waiting || child.exitCode != null) return false;
    waiting = true;
    askedAt = performance.now();
    state.asked++;
    child.stdin.write("s\n");
    return true;
  };
  state.close = () => child.stdin.end();
  return state;
}
