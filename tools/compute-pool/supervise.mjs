// compute's event-driven job supervisor: runs one command in a kernel container (Windows Job Object via win-supervise.exe,
// Linux systemd user scope / cgroup v2, else its own process group) and ends it on real OS events, never on a guessed clock.
//
// - Root exits -> the whole tree is killed at once (TerminateJobObject / cgroup.kill / kill -pgid) and we return when the
//   kernel says it is empty (JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO / cgroup.events populated 0): a detached grandchild
//   never holds the output pipe open.
// - untilLog / untilPort / untilHttp: done (exit 0) the moment the line prints, the port accepts or the URL answers 2xx/3xx;
//   the job is torn down, or with `detach` (Windows) left running with its output going to a log file.
// - failOn: a matching line tears the job down now (exit 1). A crash reporter (WerFault.exe, CrashReportClient.exe)
//   starting inside the job does too (exit 125); win-supervise.exe also turns off the WER "stopped working" box for the
//   job, so a crash ends the process instead of parking it.
// - stall: deadlock detection only. Aggregate CPU of the whole tree, its I/O bytes and its output bytes are sampled; any
//   one moving resets the clock, so a quiet compile or download is never killed. Only all three flat for `stall`
//   seconds ends the job (exit 124) with the numbers.
// Exit codes follow 4th Wall's watch-run: 1 fail-on, 124 stall, 125 crash reporter, 126 the command exited before the
// until-event, 127 could not start, 130 stopped (signal). Otherwise the command's own exit code.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, watch, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { lineSplitter, windowsBash } from "./remote.mjs";
import { cgroupPaths, ioDelegated, poolSliceIsSet, poolSystemdArgs, slicePath } from "./vps-guard.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const WIN_SUPERVISE = path.join(HERE, "win-supervise.exe");
export const EXIT = { failOn: 1, stall: 124, crash: 125, beforeEvent: 126, spawn: 127, stopped: 130 };
export const CRASH_REPORTERS = ["WerFault.exe", "WerFaultSecure.exe", "CrashReportClient.exe"];
/** How often aggregate CPU / I/O are sampled for --stall (the kernel has no "went quiet" event; exits and new processes are events). */
export const STAT_MS = 250;
/** Gap between TCP connect attempts for untilPort/untilHttp. Windows retries SYNs to a closed loopback port for ~2 s, so attempts overlap. */
export const PROBE_MS = 20;

/** Builds win-supervise.exe when it is missing or older than its source (build-supervise.cmd, csc.exe from Windows). */
export function ensureWinSupervise() {
  const src = path.join(HERE, "win-supervise.cs");
  if (existsSync(WIN_SUPERVISE) && statSync(WIN_SUPERVISE).mtimeMs >= statSync(src).mtimeMs) return { ok: true, exe: WIN_SUPERVISE };
  const r = spawnSync("cmd", ["/d", "/s", "/c", path.join(HERE, "build-supervise.cmd")], { encoding: "utf8", windowsHide: true });
  return r.status === 0 && existsSync(WIN_SUPERVISE) ? { ok: true, exe: WIN_SUPERVISE } : { ok: false, error: `build-supervise.cmd failed: ${(r.stdout + r.stderr).trim().slice(-400)}` };
}

/**
 * Start win-supervise.exe now, before the job's command is known (`--wait-start`), so its ~45 ms of .NET start and
 * Job Object setup overlap placement instead of following it. Returns { take() -> child or null, cancel() }: supervise()
 * takes the child (opts.prestart) and sends it the command; cancel() ends stdin so an untaken one exits running nothing.
 * Both are safe to call more than once. null off Windows or when the exe cannot be built.
 */
export function prestartWinSupervise({ cwd = process.cwd(), statMs = STAT_MS, detach = false, env = process.env } = {}) {
  if (process.platform !== "win32" || !ensureWinSupervise().ok) return null;
  let child;
  try {
    child = spawn(WIN_SUPERVISE, ["--stat-ms", String(statMs), "--cwd", cwd, "--wait-start"], { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached: detach });
  } catch {
    return null;
  }
  child.on("error", () => {});
  child.stdin.on("error", () => {});
  let taken = false;
  return {
    statMs,
    detach,
    env,
    take() {
      if (taken || child.exitCode != null) return null;
      taken = true;
      return child;
    },
    cancel() {
      if (taken) return;
      taken = true;
      try {
        child.stdin.end();
      } catch {}
      child.stdout.resume();
      child.stderr.resume();
    },
  };
}

/** The lines a prestarted win-supervise.exe reads before running: env that differs from the one it started with, optional Job Object caps, the cwd, the command. */
export function startLines({ cmdline, cwd, env, baseEnv, winLimits = null }) {
  const b64 = (s) => Buffer.from(String(s), "utf8").toString("base64");
  const lines = [];
  for (const [k, v] of Object.entries(env ?? {})) if (v != null && baseEnv?.[k] !== v) lines.push(`env ${b64(`${k}=${v}`)}`);
  if (winLimits) {
    const cpu = Number(winLimits.cpuPct) > 0 && Number(winLimits.cpuPct) < 100 ? Math.round(Number(winLimits.cpuPct)) : 0;
    const ram = Number(winLimits.ramMb) > 0 ? Math.round(Number(winLimits.ramMb)) : 0;
    const bn = winLimits.belowNormal ? 1 : 0;
    const io = winLimits.bgIo ? 1 : 0;
    if (cpu || ram || bn || io) lines.push(`limits ${cpu} ${ram} ${bn} ${io}`);
  }
  if (cwd) lines.push(`cwd ${b64(cwd)}`);
  lines.push(`start ${b64(cmdline)}`);
  return lines.join("\n") + "\n";
}

/** One Windows command-line argument, quoted the way CreateProcess / the MSVC runtime (and MSYS bash) read it back. */
export function quoteWinArg(a) {
  if (a !== "" && !/[\s"]/.test(a)) return a;
  let out = '"';
  for (let i = 0; i < a.length; i++) {
    let bs = 0;
    while (a[i] === "\\") bs++, i++;
    if (i === a.length) out += "\\".repeat(bs * 2);
    else if (a[i] === '"') out += "\\".repeat(bs * 2 + 1) + '"';
    else out += "\\".repeat(bs) + a[i];
  }
  return out + '"';
}

/** Progress across the whole tree: CPU, I/O and output each reset the stall clock; all flat for stallMs is a deadlock. */
export class Liveness {
  constructor(stallMs, now = performance.now()) {
    this.stallMs = stallMs;
    this.last = null;
    this.since = now;
    this.out = 0;
    this.outSeen = 0;
    this.flat = { cpuMs: 0, io: 0, out: 0 };
  }
  output(bytes) {
    this.out += bytes;
  }
  /** One sample of aggregate counters (cpuMs, io bytes). Returns null, or the stall diagnosis once all three were flat for stallMs. */
  sample({ cpuMs, io }, now = performance.now()) {
    const moved = !this.last || cpuMs !== this.last.cpuMs || io !== this.last.io || this.out !== this.outSeen;
    if (this.last) this.flat = { cpuMs: cpuMs - this.last.cpuMs, io: io - this.last.io, out: this.out - this.outSeen };
    this.last = { cpuMs, io };
    this.outSeen = this.out;
    if (moved) this.since = now;
    return this.stallMs > 0 && now - this.since >= this.stallMs ? { flatMs: now - this.since, cpuMs, io, out: this.out } : null;
  }
}

/** Resolves the moment host:port accepts a TCP connection; rejects on abort. */
export function waitPort(port, { host = "127.0.0.1", signal } = {}) {
  return new Promise((resolve, reject) => {
    const socks = new Set();
    let timer = null;
    let done = false;
    const finish = (ok, v) => {
      if (done) return;
      done = true;
      clearInterval(timer);
      for (const s of socks) s.destroy();
      signal?.removeEventListener("abort", onAbort);
      ok ? resolve(v) : reject(v);
    };
    const onAbort = () => finish(false, new Error("aborted"));
    signal?.addEventListener("abort", onAbort, { once: true });
    const attempt = () => {
      const s = net.connect({ host, port });
      socks.add(s);
      s.once("connect", () => finish(true, performance.now()));
      s.once("error", () => (socks.delete(s), s.destroy()));
      // A refused connect on Windows loopback answers only after ~2 s of SYN retries: drop it, a newer attempt is already out.
      s.setTimeout(1000, () => (socks.delete(s), s.destroy()));
    };
    attempt();
    timer = setInterval(attempt, PROBE_MS);
  });
}

/** Resolves the moment `url` answers 2xx/3xx (port first, then GETs). */
export async function waitHttp(url, { signal } = {}) {
  const u = new URL(url);
  await waitPort(Number(u.port) || (u.protocol === "https:" ? 443 : 80), { host: u.hostname === "localhost" ? "127.0.0.1" : u.hostname.replace(/^\[|\]$/g, ""), signal });
  for (;;) {
    if (signal?.aborted) throw new Error("aborted");
    try {
      const r = await fetch(url, { redirect: "manual", signal });
      await r.body?.cancel().catch(() => {});
      if (r.status >= 200 && r.status < 400) return { at: performance.now(), status: r.status };
    } catch (e) {
      if (signal?.aborted) throw e;
    }
    await new Promise((r) => setTimeout(r, PROBE_MS));
  }
}

/** Parses --until-log / --fail-on text into a RegExp (a bad pattern throws with the flag named). */
export function toRegex(flag, s) {
  if (s == null) return null;
  try {
    return new RegExp(s);
  } catch (e) {
    throw new Error(`${flag}: not a valid regex (${e.message})`);
  }
}

// ---------- Linux: systemd user scope (cgroup v2), else the process group ----------
/** The slice a scope goes in when the job has no pool limits: systemd's own default for user units, named so its path is known. */
export const DEFAULT_SLICE = "app.slice";
const runtimeDir = (env = process.env) => env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.()}`;
let scopeOk = null;
/** A running user manager has its cgroup and its socket; both are files, so no `systemctl` process is needed to know. */
function userSystemd() {
  scopeOk ??= process.env.COMPUTE_SUPERVISE_NO_SCOPE !== "1" && existsSync("/sys/fs/cgroup/cgroup.controllers") && existsSync(cgroupPaths().manager) &&
    ["bus", "systemd/private"].some((s) => existsSync(path.join(runtimeDir(), s)));
  return scopeOk;
}

/** systemd-run argv for one job scope, always with an explicit slice so the scope's cgroup path is known before it exists. */
export function linuxScopeCommand(unit, argv, limits, io = false) {
  const pool = limits && poolSystemdArgs(limits, io);
  return {
    setup: pool ? [pool.start, pool.set] : [],
    argv: ["systemd-run", "--user", "--scope", "--quiet", "--collect", `--unit=${unit}`, `--slice=${limits?.slice ?? DEFAULT_SLICE}`, "--", ...argv],
    cgroup: path.join(cgroupPaths().manager, slicePath(limits?.slice ?? DEFAULT_SLICE), `${unit}.scope`),
  };
}
const readNum = (f, re) => {
  try {
    const m = re.exec(readFileSync(f, "utf8"));
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
};
const procStat = (pid) => {
  try {
    const s = readFileSync(`/proc/${pid}/stat`, "utf8");
    const f = s.slice(s.lastIndexOf(")") + 2).split(" ");
    return { pgrp: Number(f[2]), cpuTicks: Number(f[11]) + Number(f[12]) + Number(f[13]) + Number(f[14]) };
  } catch {
    return null;
  }
};
const procIo = (pid) => {
  try {
    const t = readFileSync(`/proc/${pid}/io`, "utf8");
    return Number(/rchar: (\d+)/.exec(t)?.[1] ?? 0) + Number(/wchar: (\d+)/.exec(t)?.[1] ?? 0);
  } catch {
    return 0;
  }
};
const TICK_MS = 10; // USER_HZ is 100 on every Linux we run on
const procRss = (pid) => {
  try {
    return Number(readFileSync(`/proc/${pid}/statm`, "utf8").split(" ")[1]) * 4096 || 0;
  } catch {
    return 0;
  }
};

class LinuxTree {
  /** cg: the scope's cgroup dir, known before systemd-run makes it (null: no systemd, the process group is the tree). */
  constructor(pid, cg, unit = null) {
    this.pid = pid;
    this.cg = cg;
    this.unit = unit;
    this.seen = false;
    this.killing = null;
  }
  /** The live root says where it really is; a long job corrects a wrong computed path here, before any kill needs it. */
  verify() {
    if (this.seen || !this.unit) return;
    try {
      const line = readFileSync(`/proc/${this.pid}/cgroup`, "utf8").split("\n").find((l) => l.startsWith("0::"));
      if (line?.endsWith(`/${this.unit}.scope`)) [this.cg, this.seen] = [path.join("/sys/fs/cgroup", line.slice(3)), true];
    } catch {}
  }
  pids() {
    if (this.cg) {
      try {
        return readFileSync(path.join(this.cg, "cgroup.procs"), "utf8").split("\n").filter(Boolean).map(Number);
      } catch {
        return []; // not made yet, or already gone: either way nothing of the job is in it
      }
    }
    const out = [];
    for (const d of readdirSync("/proc")) if (/^\d+$/.test(d) && procStat(d)?.pgrp === this.pid) out.push(Number(d));
    return out;
  }
  stat() {
    this.verify();
    const pids = this.pids();
    const cg = this.cg;
    const io = pids.reduce((a, p) => a + procIo(p), 0) + (cg ? blockIo(cg) : 0);
    const cpuMs = cg ? (readNum(path.join(cg, "cpu.stat"), /usage_usec (\d+)/) ?? 0) / 1000 : pids.reduce((a, p) => a + (procStat(p)?.cpuTicks ?? 0), 0) * TICK_MS;
    // Resident memory now (the heartbeat's RSS): the scope's memory.current, else the process group's rss pages.
    const rss = (cg ? readNum(path.join(cg, "memory.current"), /(\d+)/) : null) ?? pids.reduce((a, p) => a + procRss(p), 0);
    // systemd removes a scope the moment its last process exits, so a tree already empty when the root exits leaves
    // nothing to read at the end: the last sample's totals stand in (short by at most one stat interval).
    this.lastAcct = cgroupAcct(cg) ?? this.lastAcct;
    return { cpuMs, io, active: pids.length, rss };
  }
  /** Kills everything in the tree once (the exit, the pipes closing and an event may all ask); resolves when the kernel reports it empty. */
  kill() {
    return (this.killing ??= this.#kill());
  }
  async #kill() {
    const t0 = performance.now();
    // A scope that is gone is empty. If even its slice is missing the computed path is wrong: ask systemd (never expected).
    if (this.cg && !this.seen && !existsSync(this.cg) && !existsSync(path.dirname(this.cg))) this.askSystemd();
    // The scope is collected once it is empty, so its counters are read now; the read after the kill wins when it is still there.
    let acct = cgroupAcct(this.cg) ?? this.lastAcct ?? null;
    if (this.cg) {
      try {
        writeFileSync(path.join(this.cg, "cgroup.kill"), "1");
      } catch {}
    }
    if (this.cg) {
      for (const p of this.pids()) {
        try {
          process.kill(p, "SIGKILL");
        } catch {}
      }
    }
    try {
      process.kill(-this.pid, "SIGKILL");
    } catch {}
    if (this.cg) await populatedZero(this.cg);
    // No scope: the tree is the process group, and signal 0 to it says in one syscall whether any member is left.
    else while (this.groupAlive()) await new Promise((r) => setImmediate(r));
    acct = cgroupAcct(this.cg) ?? acct;
    return { teardownMs: performance.now() - t0, survivors: this.cg || this.groupAlive() ? this.pids().length : 0, acct };
  }
  groupAlive() {
    try {
      process.kill(-this.pid, 0);
      return true;
    } catch (e) {
      return e.code === "EPERM";
    }
  }
  askSystemd() {
    const r = spawnSync("systemctl", ["--user", "show", "-p", "ControlGroup", "--value", `${this.unit}.scope`], { encoding: "utf8", env: { ...process.env, XDG_RUNTIME_DIR: runtimeDir() } });
    const cg = r.stdout?.trim();
    if (cg && existsSync(path.join("/sys/fs/cgroup", cg))) this.cg = path.join("/sys/fs/cgroup", cg);
  }
}
/**
 * The whole tree's cost from the cgroup's own counters (cpu.stat user/system, memory.peak, io.stat), which keep the CPU of
 * processes that already exited. null when the cgroup is gone or the controllers are off.
 */
export function cgroupAcct(cg) {
  if (!cg) return null;
  let stat;
  try {
    stat = readFileSync(path.join(cg, "cpu.stat"), "utf8");
  } catch {
    return null;
  }
  const usec = (k) => Number(new RegExp(`^${k} (\\d+)$`, "m").exec(stat)?.[1] ?? NaN);
  const io = (k) => {
    try {
      return readFileSync(path.join(cg, "io.stat"), "utf8").split("\n").reduce((a, l) => a + Number(new RegExp(`${k}=(\\d+)`).exec(l)?.[1] ?? 0), 0);
    } catch {
      return null;
    }
  };
  return {
    user: usec("user_usec") * 10, // 100 ns units, like the Windows job's
    kernel: usec("system_usec") * 10,
    peakMem: readNum(path.join(cg, "memory.peak"), /^(\d+)/),
    read: io("rbytes"),
    write: io("wbytes"),
  };
}

/** The ledger's units from a raw accounting record (CPU in 100 ns, bytes): { userS, kernelS, procs, peakRamMb, ioReadMb, ioWriteMb }. */
export function acctToCost(a, procs = null) {
  if (!a) return null;
  const n = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
  const s = (v) => (n(v) == null ? null : n(v) / 1e7);
  const mb = (v) => (n(v) == null ? null : n(v) / 2 ** 20);
  return { userS: s(a.user), kernelS: s(a.kernel), procs: n(a.procs) ?? procs, peakRamMb: mb(a.peakMem), ioReadMb: mb(a.read), ioWriteMb: mb(a.write) };
}

const blockIo = (cg) => {
  try {
    return readFileSync(path.join(cg, "io.stat"), "utf8").split("\n").reduce((a, l) => a + Number(/rbytes=(\d+)/.exec(l)?.[1] ?? 0) + Number(/wbytes=(\d+)/.exec(l)?.[1] ?? 0), 0);
  } catch {
    return 0;
  }
};
/** cgroup.events changes (inotify) when `populated` flips; resolves on populated 0 (or the cgroup gone). */
function populatedZero(cg) {
  const f = path.join(cg, "cgroup.events");
  const empty = () => {
    try {
      return /populated 0/.test(readFileSync(f, "utf8"));
    } catch {
      return true;
    }
  };
  if (empty()) return Promise.resolve();
  return new Promise((resolve) => {
    let w = null;
    const done = () => (w?.close(), resolve());
    try {
      w = watch(f, () => empty() && done());
      w.on("error", done);
    } catch {
      return resolve();
    }
    if (empty()) done();
  });
}

/**
 * Runs `cmd` (a bash line, like every compute place) supervised. Windows: inside a Job Object (win-supervise.exe);
 * Linux: a systemd user scope, else a process group. opts:
 *   cmd | cmdline (raw Windows command line) | argv (Linux), cwd, env, signal, out(line), err(line),
 *   untilLog, untilPort, untilHttp, failOn (RegExp or string), stall (s), detach (log file, Windows), statMs,
 *   crashNames, onSpawn(pid), onEvent(ev) (proc / crash / stat / started events, for logs and tests), info(line),
 *   limits (optional Linux pool slice, aggregate caps and weights), prestart (Windows: prestartWinSupervise()'s handle).
 * Returns { code, reason, detail, rootExit, ms, firedMs, teardownMs, survivors, procs, pid, cpuMs, io, acct, out, detached }
 * (acct: { userS, kernelS, procs, peakRamMb, ioReadMb, ioWriteMb } for the whole tree, or null).
 */
export function supervise(opts) {
  const isWin = process.platform === "win32";
  const t0 = performance.now();
  const untilLog = opts.untilLog instanceof RegExp ? opts.untilLog : toRegex("--until-log", opts.untilLog);
  const failOn = opts.failOn instanceof RegExp ? opts.failOn : toRegex("--fail-on", opts.failOn);
  const waitsForEvent = Boolean(untilLog || opts.untilPort || opts.untilHttp);
  const crashNames = new Set((opts.crashNames ?? CRASH_REPORTERS).map((n) => n.toLowerCase()));
  const live = new Liveness((opts.stall ?? 0) * 1000);
  const procs = new Map();
  const info = opts.info ?? (() => {});
  const probeAc = new AbortController();
  // Where a job's time went, in ms from the call: spawn (container ready, root being started), started (root running),
  // rootExit, empty (the kernel says the tree is gone), settled. supervise-bench.mjs prints them.
  const phases = {};
  const stamp = (k) => (phases[k] ??= Math.round((performance.now() - t0) * 100) / 100);
  return new Promise((resolve) => {
    let fired = null; // { code, reason, detail, at }
    let child = null;
    let tree = null;
    let rootExit = null;
    let exitEv = null;
    let last = { cpuMs: 0, io: 0 };
    let settled = false;
    let statTimer = null;
    let detached = null;

    const outLines = lineSplitter((l) => onLine(l, opts.out));
    const errLines = lineSplitter((l) => onLine(l, opts.err));
    function onLine(line, sink) {
      sink?.(line);
      if (fired) return;
      if (failOn?.test(line)) fire({ code: EXIT.failOn, reason: "fail-on", detail: `--fail-on ${failOn} matched: ${line.slice(0, 300)}` });
      else if (untilLog?.test(line)) fire({ code: 0, reason: "until-log", detail: `--until-log ${untilLog} matched: ${line.slice(0, 300)}` });
    }
    function onBytes(buf, splitter) {
      live.output(buf.length);
      splitter.push(buf);
    }

    /** First event wins: records it and ends the job (or detaches it). */
    function fire(f) {
      if (fired || settled) return;
      fired = { ...f, at: performance.now() };
      probeAc.abort();
      if (f.code === 0 && opts.detach && isWin && child) {
        child.stdin.write(`detach ${opts.detach}\n`);
        return;
      }
      kill(f.reason);
    }
    function kill(why) {
      if (isWin) {
        try {
          child?.stdin.write(`kill ${why}\n`);
        } catch {}
      } else if (tree) {
        tree.kill().then((r) => (exitEv = { ...r, reason: `killed:${why}` }));
      }
    }
    function onStat(s) {
      last = s;
      const st = live.sample(s);
      opts.onEvent?.({ t: "stat", ...s });
      if (st && !fired)
        fire({
          code: EXIT.stall,
          reason: "stall",
          detail: `no progress for ${(st.flatMs / 1000).toFixed(1)} s (--stall ${opts.stall}): CPU, I/O and output all flat across ${s.active ?? "?"} process(es)${procs.size ? ` (${[...new Set(procs.values())].slice(0, 6).join(", ")})` : ""}; totals CPU ${st.cpuMs.toFixed(0)} ms, I/O ${st.io} B, output ${st.out} B`,
        });
    }
    function settle() {
      if (settled) return;
      settled = true;
      clearInterval(statTimer);
      probeAc.abort();
      opts.signal?.removeEventListener("abort", onAbort);
      outLines.end();
      errLines.end();
      const stopped = opts.signal?.aborted && !fired;
      let code;
      let reason;
      let detail = fired?.detail ?? null;
      if (fired) ({ code, reason } = fired);
      else if (stopped) [code, reason] = [EXIT.stopped, "stopped"];
      else if (exitEv?.reason === "spawn-failed") [code, reason, detail] = [EXIT.spawn, "spawn-failed", `could not start: Win32 error ${exitEv.error}`];
      else if (waitsForEvent) [code, reason, detail] = [EXIT.beforeEvent, "exited-before-event", `the command exited (code ${rootExit}) before ${untilLog ? `--until-log ${untilLog}` : opts.untilPort ? `--until-port ${opts.untilPort}` : `--until-http ${opts.untilHttp}`}`];
      else [code, reason] = [rootExit ?? 1, "exit"];
      stamp("settled");
      resolve({
        phases,
        code,
        reason,
        detail,
        rootExit,
        ms: performance.now() - t0,
        firedMs: fired ? fired.at - t0 : null,
        teardownMs: exitEv?.teardownMs ?? null,
        survivors: exitEv?.survivors ?? null,
        seen: exitEv?.seen ?? null,
        pipeHeld: exitEv?.pipeHeld ?? false,
        procs: [...procs].map(([pid, name]) => ({ pid, name })),
        pid: child?.pid ?? null,
        rootPid: rootPidSeen,
        cpuMs: last.cpuMs,
        io: last.io,
        // The whole tree's cost when it ended (Job Object / cgroup accounting), in the ledger's units; null when the kernel gave none.
        acct: acctToCost(exitEv?.acct, procs.size || null),
        out: live.out,
        detached,
        platform: isWin ? "win32-job" : tree?.cg ? "linux-cgroup" : "linux-pgroup",
      });
    }
    const onAbort = () => kill("stopped");
    let rootPidSeen = null;

    // Event waits that are not log lines run beside the job.
    if (opts.untilPort) waitPort(Number(opts.untilPort), { signal: probeAc.signal }).then(() => fire({ code: 0, reason: "until-port", detail: `127.0.0.1:${opts.untilPort} accepted a connection` }), () => {});
    if (opts.untilHttp) waitHttp(opts.untilHttp, { signal: probeAc.signal }).then((r) => fire({ code: 0, reason: "until-http", detail: `${opts.untilHttp} answered ${r.status}` }), () => {});

    if (isWin) {
      const built = ensureWinSupervise();
      if (!built.ok) {
        info(`supervise: ${built.error}`);
        exitEv = { reason: "spawn-failed", error: "no win-supervise.exe" };
        return settle();
      }
      const bash = opts.cmdline ? null : windowsBash();
      const cmdline = opts.cmdline ?? (bash ? `${quoteWinArg(bash)} -c ${quoteWinArg(opts.cmd)}` : `cmd.exe /d /s /c "${opts.cmd}"`);
      // libuv puts every non-detached child of Node in its own kill-on-close job, so a --detach job must start detached to outlive compute.
      stamp("spawn");
      // A supervisor started during placement (prestartWinSupervise) is used when it was started the same way this job
      // needs (stat interval, detached or not); it gets the job's env, cwd and command on stdin.
      const pre = opts.prestart && opts.prestart.statMs === (opts.statMs ?? STAT_MS) && opts.prestart.detach === Boolean(opts.detach) ? opts.prestart.take() : null;
      const wl = opts.winLimits ?? null;
      if (pre) {
        child = pre;
        child.stdin.write(startLines({ cmdline, cwd: opts.cwd ?? process.cwd(), env: opts.env ?? process.env, baseEnv: opts.prestart.env, winLimits: wl }));
      } else {
        const winArgs = ["--stat-ms", String(opts.statMs ?? STAT_MS), "--cwd", opts.cwd ?? process.cwd()];
        if (wl?.cpuPct > 0 && wl.cpuPct < 100) winArgs.push("--cpu-pct", String(Math.round(wl.cpuPct)));
        if (wl?.ramMb > 0) winArgs.push("--ram-mb", String(Math.round(wl.ramMb)));
        if (wl?.belowNormal) winArgs.push("--below-normal");
        if (wl?.bgIo) winArgs.push("--bg-io");
        winArgs.push("--cmdline", cmdline);
        child = spawn(WIN_SUPERVISE, winArgs, { cwd: opts.cwd, env: opts.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached: Boolean(opts.detach) });
      }
      child.stdin.on("error", () => {});
      const events = lineSplitter((l) => {
        let ev;
        try {
          ev = JSON.parse(l);
        } catch {
          return;
        }
        if (ev.t === "o") onBytes(Buffer.from(ev.b, "base64"), outLines);
        else if (ev.t === "e") onBytes(Buffer.from(ev.b, "base64"), errLines);
        else if (ev.t === "stat") onStat({ cpuMs: ev.cpu / 1e4, io: ev.io, active: ev.active, ...(ev.mem != null && { rss: ev.mem }) });
        else if (ev.t === "started") {
          stamp("started");
          rootPidSeen = ev.pid;
          opts.onSpawn?.(ev.pid);
          opts.onEvent?.(ev);
        } else if (ev.t === "proc") {
          procs.set(ev.pid, ev.name);
          opts.onEvent?.(ev);
          if (crashNames.has(String(ev.name).toLowerCase())) {
            // A nested compute job (its own win-supervise.exe in this tree) judges its own crashes: supervise.test.ts
            // starts a stand-in CrashReportClient.exe on purpose, and it tore down a whole `compute --here -- check`.
            const nested = [...procs.values()].some((n) => String(n).toLowerCase() === "win-supervise.exe");
            if (nested) info(`supervise: ${ev.name} (pid ${ev.pid}) started under a nested compute job; that job handles it`);
            else fire({ code: EXIT.crash, reason: "crash-reporter", detail: `crash reporter ${ev.name} (pid ${ev.pid}) started inside the job` });
          }
        } else if (ev.t === "crash") {
          info(`supervise: ${ev.name || "a process"} (pid ${ev.pid}) died on an unhandled exception`);
          opts.onEvent?.(ev);
        } else if (ev.t === "detach") {
          if (ev.ok) {
            detached = { pid: ev.pid, log: ev.log };
            child.stdout.destroy();
            child.stderr.destroy();
            child.stdin.end();
            child.unref();
            settle();
          } else kill(`detach failed: ${ev.error}`);
        } else if (ev.t === "exit") {
          stamp("empty");
          exitEv = ev;
          rootExit = ev.rootExit;
        }
      });
      child.stdout.on("data", (c) => events.push(c));
      child.stderr.on("data", (c) => opts.err?.(String(c).trimEnd()));
      child.on("error", (e) => {
        info(`supervise: ${e.message}`);
        exitEv = { reason: "spawn-failed", error: e.code ?? e.message };
        settle();
      });
      child.on("close", (code) => {
        events.end();
        if (rootExit == null && !exitEv) rootExit = code ?? 1;
        settle();
      });
    } else {
      const unit = userSystemd() ? `compute-sup-${process.pid}-${Math.random().toString(36).slice(2, 8)}` : null;
      if (!unit && opts.limits) {
        fire({ code: 69, reason: "cgroup-setup", detail: "user systemd unavailable; could not use the shared pool slice" });
        settle();
        return;
      }
      const argv = opts.argv ?? ["bash", "-c", opts.cmd];
      const io = Boolean(opts.limits) && ioDelegated();
      const scope = unit ? linuxScopeCommand(unit, argv, opts.limits, io) : null;
      const env = unit ? { ...(opts.env ?? process.env), XDG_RUNTIME_DIR: runtimeDir(opts.env ?? process.env) } : opts.env;
      // The pool slice's caps and weights are set only when its live cgroup does not already hold them (vps-guard.mjs).
      const setup = scope?.setup.length && !poolSliceIsSet(opts.limits, io) ? scope.setup : [];
      for (const args of setup) {
        const result = spawnSync("systemctl", args, { env, encoding: "utf8", timeout: 2500 });
        if (result.status !== 0) {
          fire({ code: 69, reason: "cgroup-setup", detail: result.stderr?.trim() || result.error?.message || `systemctl ${args.join(" ")} failed` });
          settle();
          return;
        }
      }
      const full = scope?.argv ?? argv;
      stamp("spawn");
      child = spawn(full[0], full.slice(1), { cwd: opts.cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
      if (opts.detach) info("supervise: --detach is Windows-only for now; the job is torn down at the event instead");
      tree = new LinuxTree(child.pid, scope?.cgroup ?? null, unit);
      rootPidSeen = child.pid;
      stamp("started");
      opts.onSpawn?.(child.pid);
      opts.onEvent?.({ t: "started", pid: child.pid });
      child.stdout.on("data", (c) => onBytes(c, outLines));
      child.stderr.on("data", (c) => onBytes(c, errLines));
      const sample = () => {
        const s = tree.stat();
        for (const p of tree.pids())
          if (!procs.has(p))
            try {
              procs.set(p, readFileSync(`/proc/${p}/comm`, "utf8").trim());
            } catch {}
        onStat(s);
      };
      statTimer = setInterval(sample, opts.statMs ?? STAT_MS);
      child.on("error", (e) => {
        info(`supervise: ${e.message}`);
        exitEv = { reason: "spawn-failed", error: e.code ?? e.message };
        settle();
      });
      // Root gone: whatever it left behind goes with it, then the pipes close.
      child.on("exit", (code, sig) => {
        rootExit = code ?? (sig ? 128 + (sig === "SIGKILL" ? 9 : 15) : 1);
        stamp("rootExit");
        tree.kill().then((r) => {
          stamp("empty");
          exitEv = { ...r, reason: exitEv?.reason ?? "root-exit" };
          // Without a scope a `setsid` grandchild escapes the group and could hold the pipes forever: stop reading instead of hanging.
          if (!tree.cg) {
            child.stdout.destroy();
            child.stderr.destroy();
          }
        });
      });
      child.on("close", async () => {
        if (!exitEv) exitEv = { ...(await tree.kill()), reason: "root-exit" };
        settle();
      });
    }
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    if (opts.signal?.aborted) onAbort();
  });
}
