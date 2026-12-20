// A running job is never silent: every pool job keeps a live log and a state file on the machine that runs `compute`,
// and prints a heartbeat for every minute its command says nothing.
//
// Files, per job, under the compute state dir (~/.compute-fleet/jobs, or COMPUTE_STATE_DIR/jobs):
//   <id>.log   every line the caller sees (job stdout/stderr and compute's own lines), as printed; `compute tail <id> [-f]`
//   <id>.json  { id, pid, host, cmd, place, startedAt, lastLine, lastOutAt, cpuPct, rssBytes, remote, updatedAt, done, code }
//              rewritten every few seconds while it runs; `compute ps` joins it to the hub's leases
// Both are kept 7 days after the job ends (pruned when the next job starts).
//
// Heartbeat (2026-12-14: a Colab Ghidra job whose own script filtered its output ran 80+ min and nobody could tell
// progress from a hang): after HEARTBEAT_MS without a printed line, one line per minute of silence,
//   compute: cj-x still running on colab:pool-x, 4m, job CPU 98% RSS 1.20 GB (remote process tree), last output 3m ago: <line>
// It is never suppressed: silence is exactly when it must print. CPU is the process tree's CPU over the last minute as
// a percent of one core (400% = four cores busy); RSS is its resident memory now. Local jobs get both from the
// supervisor (win-supervise.exe Job Object, Linux cgroup), remote ones from the job script's STAT sampler (remote.mjs).
import { closeSync, createWriteStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, unwatchFile, watchFile, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { statePath } from "./state-dir.mjs";

export const HEARTBEAT_MS = 60_000;
export const KEEP_DAYS = 7;
/** A live job rewrites its state file every <=5 s; past this much silence on its own host, treat a reused PID as dead. */
export const STALE_LOST_MS = 5 * 60_000;

export const jobsDir = () => statePath("jobs");
export const jobLogFile = (id, dir = jobsDir()) => path.join(dir, `${id}.log`);
export const jobStateFile = (id, dir = jobsDir()) => path.join(dir, `${id}.json`);
const stopFile = (dir, id, key) => path.join(dir, `${id}.${key}.stop`);

// Only the runner can tear down its supervised tree. Never signal a PID from a
// state file (it may have been reused), or deliver an old request to a new job.
export async function stopLocalJob(id, dir = jobsDir()) {
  if (!/^cj-[a-f0-9]{6}$/.test(id)) return null;
  const file = jobStateFile(id, dir);
  const read = () => JSON.parse(readFileSync(file, "utf8"));
  let job;
  try { job = read(); } catch { return null; }
  if (job.id !== id || job.done || job.remote || job.host !== os.hostname() ||
      !/^[a-f0-9]{32}$/.test(job.stopKey) || !pidAlive(job.pid)) return null;
  const request = stopFile(dir, id, job.stopKey);
  try {
    writeFileSync(request, "", { flag: "wx" });
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  }
  return new Promise((resolve, reject) => {
    const finish = (state) => {
      clearTimeout(backstop);
      unwatchFile(file, check);
      if (state) {
        try { rmSync(request, { force: true }); } catch {}
        resolve({ job: id, place: state.place, code: state.code });
      } else reject(new Error(`Stop requested for ${id}, but the runner did not confirm exit. Check compute tail ${id}.`));
    };
    const check = () => {
      let current;
      try { current = read(); } catch { return; }
      if (current.stopKey !== job.stopKey) return finish(null);
      if (current.done) finish(current);
    };
    const backstop = setTimeout(() => finish(null), 30_000);
    watchFile(file, { interval: 100 }, check);
    check(); // The runner may already have finished.
  });
}

/** "45s", "2m", "1h05m": an age as a person reads it (whole minutes from one minute on). */
export function ago(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

export const gb = (bytes) => (bytes == null ? "?" : `${(bytes / 1e9).toFixed(2)} GB`);

/** "job CPU 98% RSS 1.20 GB (remote process tree)", or why there is none. */
export function usageText({ cpuPct, rssBytes, remote, sampled }) {
  if (!sampled) return `job CPU/RSS not reported${remote ? " by this place" : ""}`;
  return `job CPU ${cpuPct == null ? "?" : Math.round(cpuPct)}% RSS ${gb(rssBytes)} (${remote ? "remote " : ""}process tree)`;
}

export const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

/** Live log + state + heartbeat of one job. now() is a seam for tests; info(line) prints a `compute:` line. */
export class JobLive {
  constructor({ id, cmd, label = null, heartbeatMs = HEARTBEAT_MS, dir = jobsDir(), now = Date.now, tickMs = null }) {
    Object.assign(this, { id, cmd, label, heartbeatMs, dir, now });
    this.tickMs = tickMs ?? Math.min(5000, Math.max(50, Math.floor(heartbeatMs / 4)));
    this.startedAt = now();
    this.lastAnyAt = this.startedAt;
    this.lastOutAt = null;
    this.lastLine = null;
    this.lastInfo = null;
    this.place = null;
    this.remote = false;
    this.samples = []; // { at, cpuMs, rss }
    this.info = null;
    this.timer = null;
    this.log = null;
    this.done = false;
    this.wroteAt = -Infinity;
  }

  /** Opens the log, writes the first state, starts the heartbeat clock. */
  start(info) {
    this.info = info;
    try {
      mkdirSync(this.dir, { recursive: true });
      pruneOld(this.dir, this.now());
      this.log = createWriteStream(jobLogFile(this.id, this.dir), { flags: "a" });
      this.log.on("error", () => (this.log = null));
    } catch {
      this.log = null;
    }
    this.writeState();
    this.timer = setInterval(() => this.tick(), this.tickMs);
    this.timer.unref?.();
    return this;
  }

  /** Every printed line, as the caller saw it (with its stamp and newline). */
  print(text) {
    this.lastAnyAt = this.now();
    this.log?.write(text);
  }

  /** A line of the job's own output (stdout or stderr). */
  output(line) {
    if (line == null) return;
    const t = String(line).trim();
    if (!t) return;
    const first = this.lastLine == null;
    this.lastLine = t.slice(0, 400);
    this.lastOutAt = this.now();
    // `compute ps` sees a new line at once (the job's first line always; then at most one state write a second, the
    // tick writes the rest). Without the first-line write, a setPlace write just before it hid the line until the tick.
    if (first || this.lastOutAt - this.wroteAt >= 1000) this.writeState();
  }

  /** compute's own line (placement, sync, ...): shown as the last line until the job prints one of its own. */
  note(line) {
    const s = String(line);
    // Never let a heartbeat line overwrite lastInfo and nest inside the next heartbeat.
    if (s.startsWith(`${this.id} still running on `)) return;
    this.lastInfo = s.slice(0, 400);
  }

  setPlace(place, { remote = this.remote } = {}) {
    this.place = place;
    this.remote = remote;
    this.writeState();
  }

  listenForStop(abort) {
    this.stopKey = randomBytes(16).toString("hex");
    this.request = stopFile(this.dir, this.id, this.stopKey);
    this.onRequest = (stat) => {
      if (!stat.nlink) return;
      unwatchFile(this.request, this.onRequest);
      abort();
    };
    watchFile(this.request, { interval: 200, persistent: false }, this.onRequest);
  }

  /** A CPU/RSS sample of the job's process tree: cpuMs is cumulative CPU, rss bytes resident now. */
  stat({ cpuMs, rss }) {
    const at = this.now();
    this.samples.push({ at, cpuMs: Number(cpuMs) || 0, rss: rss == null ? null : Number(rss) });
    // Keep a minute and a bit; one older sample stays as the window's start.
    while (this.samples.length > 2 && this.samples[1].at < at - this.heartbeatMs - this.tickMs) this.samples.shift();
  }

  /** CPU % of one core over the last heartbeat window (or since the first sample), RSS now. */
  usage() {
    const s = this.samples;
    if (!s.length) return { sampled: false, remote: this.remote, cpuPct: null, rssBytes: null };
    const last = s.at(-1);
    const from = s.find((x) => x.at >= last.at - this.heartbeatMs) ?? s[0];
    const first = from === last && s.length > 1 ? s.at(-2) : from;
    const dt = last.at - first.at;
    const cpuPct = dt > 0 ? Math.max(0, ((last.cpuMs - first.cpuMs) / dt) * 100) : null;
    return { sampled: true, remote: this.remote, cpuPct, rssBytes: last.rss };
  }

  heartbeatLine(now = this.now()) {
    const shown = this.lastLine ?? this.lastInfo;
    const lastText = this.lastOutAt != null ? `last output ${ago(now - this.lastOutAt)} ago: ${this.lastLine}` : shown ? `no output from the job yet (last compute line: ${shown})` : "no output yet";
    return `${this.id} still running on ${this.place ?? "a place being opened"}, ${ago(now - this.startedAt)}, ${usageText(this.usage())}, ${lastText}`;
  }

  /** The clock: rewrites the state file and prints a heartbeat once HEARTBEAT_MS passed with nothing printed. */
  tick() {
    if (this.done) return;
    const now = this.now();
    if (now - this.lastAnyAt >= this.heartbeatMs) this.info?.(this.heartbeatLine(now));
    this.writeState();
  }

  state(extra = {}) {
    const u = this.usage();
    return {
      id: this.id,
      thread: process.env.T3CODE_THREAD_ID,
      pid: process.pid,
      stopKey: this.stopKey,
      host: os.hostname(),
      label: this.label,
      cmd: String(this.cmd ?? "").slice(0, 300),
      place: this.place,
      remote: this.remote,
      startedAt: new Date(this.startedAt).toISOString(),
      lastLine: this.lastLine ?? this.lastInfo,
      lastOutAt: this.lastOutAt == null ? null : new Date(this.lastOutAt).toISOString(),
      cpuPct: u.cpuPct == null ? null : Math.round(u.cpuPct),
      rssBytes: u.rssBytes,
      sampled: u.sampled,
      updatedAt: new Date(this.now()).toISOString(),
      done: false,
      code: null,
      ...extra,
    };
  }

  writeState(extra) {
    this.wroteAt = this.now();
    try {
      const f = jobStateFile(this.id, this.dir);
      const tmp = `${f}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.state(extra)));
      renameSync(tmp, f);
    } catch {}
  }

  /** The job is over: final state, log closed. Resolves once the log is flushed. */
  close(code, place) {
    if (this.done) return Promise.resolve();
    clearInterval(this.timer);
    if (this.request) {
      unwatchFile(this.request, this.onRequest);
      try { rmSync(this.request, { force: true }); } catch {}
    }
    if (place) this.place = place;
    this.writeState({ done: true, code, endedAt: new Date(this.now()).toISOString() });
    this.done = true;
    const log = this.log;
    this.log = null;
    return log ? new Promise((r) => log.end(r)) : Promise.resolve();
  }
}

function pruneOld(dir, now) {
  // Thousands of historical logs may exist. Do not stat all of them on every command.
  const marker = path.join(dir, ".pruned");
  if (existsSync(marker) && now - statSync(marker).mtimeMs < 3600_000) return;
  writeFileSync(marker, "");
  const cut = now - KEEP_DAYS * 86400e3;
  for (const f of readdirSync(dir)) {
    const p = path.join(dir, f);
    try {
      if (statSync(p).mtimeMs < cut) rmSync(p, { force: true });
    } catch {}
  }
}

/**
 * Every job state in the jobs dir, newest first. A job whose runner process is gone without a final state is marked
 * `lost` (its compute was killed); the rest are `running` or `done`.
 */
export function readLiveJobs({ dir = jobsDir(), alive = pidAlive, host = os.hostname(), now = Date.now(), exact } = {}) {
  if (!existsSync(dir)) return [];
  const jobs = [];
  const hostLc = String(host ?? "").toLowerCase();
  for (const f of exact && /^cj-[a-f0-9]{6}$/.test(exact) ? [`${exact}.json`] : readdirSync(dir)) {
    if (!f.endsWith(".json")) continue;
    try {
      const j = JSON.parse(readFileSync(path.join(dir, f), "utf8"));
      if (f !== `${j.id}.json`) continue;
      const sameHost = String(j.host ?? "").toLowerCase() === hostLc;
      const updated = j.updatedAt ? Date.parse(j.updatedAt) : NaN;
      const stale = Number.isFinite(updated) && now - updated > STALE_LOST_MS;
      j.status = j.done ? "done" : sameHost && (!alive(j.pid) || stale) ? "lost" : "running";
      jobs.push(j);
    } catch {}
  }
  return jobs.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
}

/** The indented second line `compute ps` prints under a job it has a live state for. */
export function liveLine(j, now = Date.now()) {
  const last = j.lastOutAt ? `last output ${ago(now - Date.parse(j.lastOutAt))} ago: ${j.lastLine}` : j.lastLine ? `no output from the job yet (${j.lastLine})` : "no output yet";
  const stale = j.status === "running" && now - Date.parse(j.updatedAt) > 30_000 ? ` (state ${ago(now - Date.parse(j.updatedAt))} old)` : "";
  return `    ${String(last).slice(0, 160)} | ${usageText({ cpuPct: j.cpuPct, rssBytes: j.rssBytes, remote: j.remote, sampled: j.sampled })}${stale} | compute tail ${j.id}`;
}

/** One hub lease as `compute ps` and `compute status` print it. */
export function leaseLine(l, now = Date.now()) {
  const mins = ((now - Date.parse(l.startedAt)) / 60000).toFixed(1);
  return `  ${l.id} on ${l.place}${l.detail ? ` (${l.detail})` : ""} | need ${l.need || "cpu"} | ${mins} min | from ${l.host}${l.thread ? ` thread ${l.thread.slice(0, 8)}` : ""} | ${String(l.cmd ?? "").slice(0, 80)}`;
}

/** Lines for `compute ps`: hub leases (with this PC's live state under each) plus running jobs here the hub doesn't list. */
export function psLines(leases, live, now = Date.now()) {
  const lines = [];
  const byId = new Map(live.map((j) => [j.id, j]));
  for (const l of leases) {
    lines.push(leaseLine(l, now));
    const j = byId.get(l.id);
    if (j) lines.push(liveLine(j, now));
  }
  const leased = new Set(leases.map((l) => l.id));
  for (const j of live) {
    if (leased.has(j.id) || j.status !== "running") continue;
    const mins = ((now - Date.parse(j.startedAt)) / 60000).toFixed(1);
    lines.push(`  ${j.id} on ${j.place ?? "?"} | no lease | ${mins} min | from ${j.host} | ${String(j.cmd ?? "").slice(0, 80)}`);
    lines.push(liveLine(j, now));
  }
  return lines;
}

/** The job a `compute tail` argument names: an id, a unique id prefix, or nothing/"last" for the newest job. */
export function resolveJob(arg, { dir = jobsDir(), jobs, alive, thread = process.env.T3CODE_THREAD_ID } = {}) {
  if (!jobs && /^(?:cj-)?[a-f0-9]{6}$/.test(arg)) {
    const exact = arg.startsWith("cj-") ? arg : `cj-${arg}`;
    const [job] = readLiveJobs({ dir, alive, exact });
    if (job) return { job };
  }
  jobs ??= readLiveJobs({ dir, alive });
  if (!jobs.length) return { error: `no job logs in ${dir}` };
  if (!arg || arg === "last") return { job: (thread && jobs.find((j) => j.thread === thread)) || jobs[0] };
  const exact = jobs.find((j) => j.id === arg || j.id === `cj-${arg}`);
  if (exact) return { job: exact };
  const pre = jobs.filter((j) => j.id.startsWith(arg) || j.id.startsWith(`cj-${arg}`));
  if (pre.length === 1) return { job: pre[0] };
  return { error: pre.length ? `"${arg}" matches ${pre.length} jobs: ${pre.slice(0, 6).map((j) => j.id).join(", ")}` : `no job "${arg}" in ${dir} (ids: compute ps)` };
}

/**
 * `compute tail <id> [-f] [-n N]`: print the job's log (its last N lines with -n). With follow, keep printing new lines
 * until the job ends (its state says done, or its runner is gone). Resolves to { code, job }.
 */
export async function tailJob(arg, { follow = false, lines = null, dir = jobsDir(), write = (s) => process.stdout.write(s), signal, pollMs = 250, alive = pidAlive } = {}) {
  const r = resolveJob(arg, { dir, alive });
  if (r.error) return { code: 1, error: r.error };
  const { id } = r.job;
  const file = jobLogFile(id, dir);
  let pos = 0;
  const readNew = () => {
    let fd;
    try {
      fd = openSync(file, "r");
    } catch {
      return "";
    }
    try {
      const size = statSync(file).size;
      if (size <= pos) return "";
      const buf = Buffer.alloc(size - pos);
      const n = readSync(fd, buf, 0, buf.length, pos);
      pos += n;
      return buf.subarray(0, n).toString("utf8");
    } finally {
      closeSync(fd);
    }
  };
  let first = readNew();
  if (lines != null) {
    const all = first.split("\n");
    const tailEnd = all.at(-1) === "" ? all.slice(0, -1) : all;
    first = tailEnd.slice(-lines).join("\n") + (first.endsWith("\n") && tailEnd.length ? "\n" : "");
  }
  if (first) write(first);
  if (!follow) return { code: 0, job: r.job };
  const state = () => {
    try {
      return JSON.parse(readFileSync(jobStateFile(id, dir), "utf8"));
    } catch {
      return null;
    }
  };
  const isOver = () => {
    const s = state();
    return !s || s.done || (s.host === os.hostname() && !alive(s.pid));
  };
  await new Promise((resolve) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      unwatchFile(file, onChange);
      clearInterval(guard);
      signal?.removeEventListener("abort", finish);
      const rest = readNew();
      if (rest) write(rest);
      resolve();
    };
    const onChange = () => {
      const s = readNew();
      if (s) write(s);
      if (isOver()) finish();
    };
    // watchFile stats the log (a change wakes us); the guard catches a job that ended without writing anything more.
    watchFile(file, { interval: pollMs }, onChange);
    const guard = setInterval(() => isOver() && finish(), Math.max(pollMs * 4, 1000));
    signal?.addEventListener("abort", finish, { once: true });
    if (isOver()) finish();
  });
  const s = state();
  const end = s?.done ? `compute: ${id} exited ${s.code} on ${s.place ?? "?"}\n` : `compute: ${id}'s runner is gone (pid ${s?.pid ?? "?"}); its log ends here\n`;
  write(end);
  return { code: 0, job: r.job };
}
