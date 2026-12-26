// Persistent multiplexed SSH relay, loopback daemon, and client for compute: cuts VPS job dispatch from ~700 ms to ~35-80 ms on Windows and Linux without OpenSSH ControlMaster.
import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { assertCloudAllowed, statePath } from "./state-dir.mjs";

export const HEADER_BYTES = 9;
export const MAX_CHUNK = 64 * 1024;
export const MAX_FRAME_LEN = 16 * 1024 * 1024;

export const FRAME = Object.freeze({
  HELLO: 0,
  START: 1,
  STDIN: 2,
  STDOUT: 3,
  STDERR: 4,
  EXIT: 5,
  CANCEL: 6,
  PING: 7,
  PONG: 8,
  QUIT: 9,
});

export const DEFAULT_RELAY_CMD = "node ~/.local/lib/compute/compute-pool/ssh-mux.mjs --relay";
export const DEFAULT_RELAY_IDLE_MS = 120_000;
export const DEFAULT_KEEPALIVE_MS = 20_000;
export const DEFAULT_PING_TIMEOUT_MS = 3_000;
export const DEFAULT_LINK_IDLE_MS = 10 * 60_000;
export const DEFAULT_DAEMON_IDLE_MS = 15 * 60_000;
export const DEFAULT_DIAL_TIMEOUT_MS = 15_000;
export const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;

const EMPTY_BUF = Buffer.alloc(0);
const STREAM_KINDS = new Set([FRAME.STDIN, FRAME.STDOUT, FRAME.STDERR]);

// ---- Binary frame codec ----

function toPayloadBuffer(payload) {
  if (payload == null) return EMPTY_BUF;
  if (Buffer.isBuffer(payload)) return payload;
  if (payload instanceof Uint8Array) return Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  if (typeof payload === "string") return Buffer.from(payload, "utf8");
  return Buffer.from(JSON.stringify(payload), "utf8");
}

/** Encode one binary frame: [kind u8][id u32 LE][len u32 LE][payload bytes]. */
export function encodeFrame(kind, id = 0, payload = null) {
  const buf = toPayloadBuffer(payload);
  const out = Buffer.allocUnsafe(HEADER_BYTES + buf.length);
  out.writeUInt8(kind & 0xff, 0);
  out.writeUInt32LE(id >>> 0, 1);
  out.writeUInt32LE(buf.length >>> 0, 5);
  if (buf.length > 0) buf.copy(out, HEADER_BYTES);
  return out;
}

/** Encode a payload into one or more frames, each carrying at most `maxChunk` bytes (empty payload = 1 empty frame). */
export function encodeChunked(kind, id = 0, payload = null, maxChunk = MAX_CHUNK) {
  const buf = toPayloadBuffer(payload);
  if (buf.length === 0) return [encodeFrame(kind, id, EMPTY_BUF)];
  const frames = [];
  for (let off = 0; off < buf.length; off += maxChunk) {
    frames.push(encodeFrame(kind, id, buf.subarray(off, Math.min(off + maxChunk, buf.length))));
  }
  return frames;
}

/** Write frame(s) to a writable stream; streaming kinds (STDIN/STDOUT/STDERR) automatically chunk at <= 64 KiB. */
export function writeFrames(stream, kind, id = 0, payload = null, maxChunk = MAX_CHUNK) {
  if (!stream || stream.destroyed || stream.writableEnded) return true;
  if (STREAM_KINDS.has(kind)) {
    const buf = toPayloadBuffer(payload);
    if (buf.length === 0) return stream.write(encodeFrame(kind, id, EMPTY_BUF));
    let ok = true;
    for (let off = 0; off < buf.length; off += maxChunk) {
      const slice = buf.subarray(off, Math.min(off + maxChunk, buf.length));
      if (!stream.write(encodeFrame(kind, id, slice))) ok = false;
    }
    return ok;
  }
  return stream.write(encodeFrame(kind, id, payload));
}

export function decodeJsonPayload(buf) {
  if (!buf || buf.length === 0) return {};
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch {
    return null;
  }
}

/** Streaming O(N) binary frame decoder handling split headers/payloads, coalesced frames, and large streams. */
export class FrameDecoder {
  constructor(onFrame = null, { maxFrameLen = MAX_FRAME_LEN } = {}) {
    this.onFrame = onFrame;
    this.maxFrameLen = maxFrameLen;
    this.chunks = [];
    this.head = 0;
    this.offset = 0;
    this.buffered = 0;
    this._hdr = Buffer.allocUnsafe(HEADER_BYTES);
  }

  _peekHeader() {
    const first = this.chunks[this.head];
    if (first.length - this.offset >= HEADER_BYTES) {
      return { buf: first, off: this.offset };
    }
    let copied = 0;
    let idx = this.head;
    let off = this.offset;
    while (copied < HEADER_BYTES) {
      const c = this.chunks[idx];
      const n = Math.min(HEADER_BYTES - copied, c.length - off);
      c.copy(this._hdr, copied, off, off + n);
      copied += n;
      idx++;
      off = 0;
    }
    return { buf: this._hdr, off: 0 };
  }

  _take(n) {
    if (n === 0) return EMPTY_BUF;
    this.buffered -= n;
    const first = this.chunks[this.head];
    const avail = first.length - this.offset;
    if (avail >= n) {
      const out = first.subarray(this.offset, this.offset + n);
      this.offset += n;
      if (this.offset === first.length) {
        this.chunks[this.head] = null;
        this.head++;
        this.offset = 0;
        this._compact();
      }
      return out;
    }
    const out = Buffer.allocUnsafe(n);
    let pos = 0;
    while (pos < n) {
      const c = this.chunks[this.head];
      const takeLen = Math.min(n - pos, c.length - this.offset);
      c.copy(out, pos, this.offset, this.offset + takeLen);
      pos += takeLen;
      this.offset += takeLen;
      if (this.offset === c.length) {
        this.chunks[this.head] = null;
        this.head++;
        this.offset = 0;
      }
    }
    this._compact();
    return out;
  }

  _compact() {
    if (this.head === this.chunks.length) {
      this.chunks.length = 0;
      this.head = 0;
      this.offset = 0;
    } else if (this.head > 64 && this.head * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.head);
      this.head = 0;
    }
  }

  push(chunk) {
    if (!chunk || chunk.length === 0) return this.onFrame ? undefined : [];
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.chunks.push(buf);
    this.buffered += buf.length;
    const out = this.onFrame ? null : [];
    while (this.buffered >= HEADER_BYTES) {
      const { buf: hbuf, off } = this._peekHeader();
      const kind = hbuf.readUInt8(off);
      const id = hbuf.readUInt32LE(off + 1);
      const len = hbuf.readUInt32LE(off + 5);
      if (len > this.maxFrameLen) {
        throw new Error(`ssh-mux: frame length ${len} exceeds max ${this.maxFrameLen}`);
      }
      if (this.buffered < HEADER_BYTES + len) break;
      this._take(HEADER_BYTES);
      const payload = this._take(len);
      const frame = { kind, id, payload };
      if (this.onFrame) this.onFrame(frame);
      else out.push(frame);
    }
    return out;
  }
}

// ---- Plain SSH host detection ----

const SSH_VALUE_FLAGS = new Set(["-b", "-c", "-D", "-E", "-e", "-F", "-I", "-i", "-J", "-L", "-l", "-m", "-O", "-o", "-p", "-Q", "-R", "-S", "-W", "-w"]);
const DISALLOWED_SSH_FLAGS = new Set(["-i", "-J", "-F", "-p", "-L", "-R", "-D", "-W", "-S", "-l"]);
const DISALLOWED_SSH_OPTION_RE = /^(UserKnownHostsFile|ProxyCommand|ProxyJump|IdentityFile|ControlPath|ControlMaster)=/i;

/**
 * Extract the plain SSH host alias (e.g. "t3") from `sshArgs` if eligible for muxing, else null.
 * Rejects one-shot / proxied / custom-key SSH invocations (Colab ProxyCommand, GCP UserKnownHostsFile, custom -i/-p/-J/-F).
 */
export function extractPlainSshHost(sshArgs) {
  if (!Array.isArray(sshArgs) || sshArgs.length === 0) return null;
  const hosts = [];
  for (let i = 0; i < sshArgs.length; i++) {
    const a = String(sshArgs[i]);
    if (a === "--") {
      for (let j = i + 1; j < sshArgs.length; j++) hosts.push(String(sshArgs[j]));
      break;
    }
    if (!a.startsWith("-") || a === "-") {
      hosts.push(a);
      continue;
    }
    if (a === "-o") {
      const val = sshArgs[++i];
      if (val === undefined || DISALLOWED_SSH_OPTION_RE.test(String(val))) return null;
      continue;
    }
    if (a.startsWith("-o") && a.length > 2) {
      if (DISALLOWED_SSH_OPTION_RE.test(a.slice(2))) return null;
      continue;
    }
    if (DISALLOWED_SSH_FLAGS.has(a)) return null;
    // Joined disallowed short flag such as -i/path or -p2222
    if (a.length > 2 && DISALLOWED_SSH_FLAGS.has(a.slice(0, 2))) return null;
    if (SSH_VALUE_FLAGS.has(a)) {
      i++;
      continue;
    }
  }
  return hosts.length === 1 && hosts[0].length > 0 ? hosts[0] : null;
}

// ---- Process tree termination ----

/** Longest a cancel waits for a killed group to stop running before it reports the exit anyway. */
export const GROUP_KILL_WAIT_MS = 2000;

/**
 * Linux: pids in process group `pgid` that still run (a zombie is dead: it only waits for its parent to collect it).
 * Read from /proc/<pid>/stat: "pid (comm) state ppid pgrp ...", comm may hold spaces and parentheses.
 */
export function runningGroupPids(pgid, { list = () => readdirSync("/proc"), read = (pid) => readFileSync(`/proc/${pid}/stat`, "utf8") } = {}) {
  const out = [];
  let names;
  try {
    names = list();
  } catch {
    return out;
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    let stat;
    try {
      stat = read(name);
    } catch {
      continue; // gone between the listing and the read
    }
    const [state, , pgrp] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (Number(pgrp) === pgid && state !== "Z" && state !== "X") out.push(Number(name));
  }
  return out;
}

/** Kill a job's whole tree; resolves once it is really gone (Windows: taskkill has exited; Linux: the group is empty). */
function killProcessTree(child) {
  if (!child?.pid) return Promise.resolve();
  if (process.platform === "win32") {
    return new Promise((resolve) => {
      try {
        const tk = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" });
        tk.once("error", () => {
          try {
            child.kill("SIGKILL");
          } catch {}
          resolve();
        });
        tk.once("close", () => resolve());
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {}
        resolve();
      }
    });
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {}
  }
  if (process.platform !== "linux") return Promise.resolve();
  // SIGKILL lands asynchronously and the root can be reaped before a grandchild has stopped, so "exited" would be
  // reported with a survivor still running. Linux has no exit event for a process that is not our child, so the
  // group is re-read from /proc until it is empty (microseconds when idle, a few ms on a loaded box).
  const pgid = child.pid;
  const t0 = performance.now();
  return new Promise((resolve) => {
    const check = () => {
      if (!runningGroupPids(pgid).length || performance.now() - t0 >= GROUP_KILL_WAIT_MS) resolve();
      else setTimeout(check, 2);
    };
    check();
  });
}

function exitCodeFromClose(code, sig) {
  if (code !== null && code !== undefined) return code;
  if (sig && os.constants.signals[sig]) return 128 + os.constants.signals[sig];
  return 1;
}

// ---- Remote relay mode (`node ssh-mux.mjs --relay`) ----

/**
 * Run the remote multiplexed relay over binary stdin/stdout streams.
 * Never writes anything except binary frames to `stdout`.
 */
export function runRelay({ stdin = process.stdin, stdout = process.stdout, idleMs = Number(process.env.COMPUTE_SSH_MUX_RELAY_IDLE_MS) || DEFAULT_RELAY_IDLE_MS, exitOnShutdown = false } = {}) {
  const jobs = new Map();
  const pausedStreams = new Set();
  let idleTimer = null;
  let shuttingDown = false;

  const onDrain = () => {
    for (const s of pausedStreams) {
      if (!s.destroyed) s.resume();
    }
    pausedStreams.clear();
  };
  stdout.on("drain", onDrain);

  const send = (kind, id, payload, pauseSource = null) => {
    if (shuttingDown) return;
    const ok = writeFrames(stdout, kind, id, payload);
    if (!ok && pauseSource && !pauseSource.destroyed) {
      pauseSource.pause();
      pausedStreams.add(pauseSource);
    }
  };

  const shutdown = (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearTimeout(idleTimer);
    stdout.removeListener("drain", onDrain);
    const kills = [];
    for (const job of jobs.values()) {
      try {
        job.child.stdin?.end();
      } catch {}
      kills.push(job.killing ?? killProcessTree(job.child));
    }
    jobs.clear();
    pausedStreams.clear();
    // Exit only once every job's tree is gone: the relay must never look finished while its job is still dying.
    // (It used to send the kill and exit at once; under load a watcher then saw the job alive for a few ms.)
    // Not process.exit on Linux: Node 24 can deadlock there (main thread joining a V8 worker that waits on a GC), and two
    // relays whose caller had gone sat in that state for 9 and 14 hours on 2026-12-26.
    const leave = () => (process.platform === "linux" ? process.kill(process.pid, "SIGKILL") : process.exit(exitCode));
    if (exitOnShutdown) Promise.all(kills).then(leave);
  };

  // The idle timer is for a relay nobody uses any more. It must never end a relay that still runs a job: a job that
  // prints steadily kept the daemon from pinging, so the relay heard nothing for idleMs and killed every job on it at
  // exactly 120 s (they were then rerun from scratch elsewhere). A caller that is really gone closes stdin instead.
  const resetIdle = () => {
    clearTimeout(idleTimer);
    if (idleMs > 0 && !shuttingDown) {
      idleTimer = setTimeout(() => (jobs.size ? resetIdle() : shutdown(0)), idleMs);
    }
  };

  const onFrame = ({ kind, id, payload }) => {
    resetIdle();
    if (kind === FRAME.HELLO) return;
    if (kind === FRAME.PING) {
      send(FRAME.PONG, id, payload);
      return;
    }
    if (kind === FRAME.QUIT) {
      shutdown(0);
      return;
    }
    if (kind === FRAME.START) {
      const spec = decodeJsonPayload(payload);
      if (!spec || !Array.isArray(spec.argv) || spec.argv.length === 0 || typeof spec.argv[0] !== "string") {
        send(FRAME.EXIT, id, { code: 1, error: "invalid START payload" });
        return;
      }
      if (jobs.has(id)) {
        send(FRAME.EXIT, id, { code: 1, error: `duplicate job id ${id}` });
        return;
      }
      let child;
      try {
        child = spawn(spec.argv[0], spec.argv.slice(1), {
          stdio: ["pipe", "pipe", "pipe"],
          detached: process.platform !== "win32",
          windowsHide: true,
          cwd: typeof spec.cwd === "string" && spec.cwd ? spec.cwd : undefined,
          env: spec.env && typeof spec.env === "object" ? { ...process.env, ...spec.env } : process.env,
        });
      } catch (err) {
        send(FRAME.EXIT, id, { code: 127, error: err.message });
        return;
      }
      const job = { child, cancelled: false, killing: null, done: false };
      jobs.set(id, job);
      child.stdin.on("error", () => {});
      child.stdout.on("data", (chunk) => send(FRAME.STDOUT, id, chunk, child.stdout));
      child.stderr.on("data", (chunk) => send(FRAME.STDERR, id, chunk, child.stderr));
      const finish = (exitPayload) => {
        if (job.done) return;
        job.done = true;
        jobs.delete(id);
        pausedStreams.delete(child.stdout);
        pausedStreams.delete(child.stderr);
        if (!shuttingDown) send(FRAME.EXIT, id, exitPayload);
        resetIdle(); // idle is counted from the last job's end, not from the caller's last frame
      };
      child.on("error", (err) => finish({ code: 127, error: err.message }));
      child.on("close", (code, sig) => {
        const done = () => finish({ code: exitCodeFromClose(code, sig), ...(sig ? { signal: sig } : {}) });
        if (job.killing) job.killing.then(done);
        else done();
      });
      return;
    }
    if (kind === FRAME.STDIN) {
      const job = jobs.get(id);
      if (!job || job.done) return;
      if (payload.length === 0) {
        if (!job.child.stdin.destroyed && !job.child.stdin.writableEnded) job.child.stdin.end();
      } else if (!job.child.stdin.destroyed && !job.child.stdin.writableEnded) {
        job.child.stdin.write(payload);
      }
      return;
    }
    if (kind === FRAME.CANCEL) {
      const job = jobs.get(id);
      if (!job || job.cancelled || job.done) return;
      job.cancelled = true;
      try {
        if (!job.child.stdin.destroyed && !job.child.stdin.writableEnded) job.child.stdin.end();
      } catch {}
      job.killing = killProcessTree(job.child);
    }
  };

  const decoder = new FrameDecoder(onFrame);
  stdin.on("data", (chunk) => {
    try {
      decoder.push(chunk);
    } catch {
      shutdown(1);
    }
  });
  stdin.on("end", () => shutdown(0));
  stdin.on("close", () => shutdown(0));
  stdin.on("error", () => shutdown(0));
  stdout.on("error", () => shutdown(0));

  if (exitOnShutdown) {
    process.on("SIGTERM", () => shutdown(0));
    process.on("SIGINT", () => shutdown(0));
    process.on("SIGHUP", () => shutdown(0));
  }

  resetIdle();
  send(FRAME.HELLO, 0, { v: 1, pid: process.pid });
  return { shutdown, jobs };
}

// ---- Daemon info file (~/.compute-fleet/ssh-mux.json) ----

export function defaultInfoFile(env = process.env) {
  // A daemon born in a Windows run job ends with that run. Never lend it to a sibling.
  const scope = /^[a-f0-9]{32}$/.test(env.COMPUTE_RUN_JOB) ? "-" + env.COMPUTE_RUN_JOB : "";
  return env.COMPUTE_SSH_MUX_INFO || statePath(`ssh-mux${scope}.json`);
}

export function readDaemonInfo(infoFile = defaultInfoFile()) {
  try {
    if (!existsSync(infoFile)) return null;
    const data = JSON.parse(readFileSync(infoFile, "utf8"));
    if (!data || typeof data.port !== "number" || typeof data.token !== "string" || data.port <= 0) return null;
    return data;
  } catch {
    return null;
  }
}

function writeDaemonInfo(infoFile, info) {
  const dir = path.dirname(infoFile);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${infoFile}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(info, null, 2) + "\n", { mode: 0o600 });
  if (process.platform !== "win32") {
    try {
      chmodSync(tmp, 0o600);
    } catch {}
  }
  renameSync(tmp, infoFile);
}

function removeOwnDaemonInfo(infoFile, pid, token) {
  try {
    const cur = readDaemonInfo(infoFile);
    if (cur && cur.pid === pid && cur.token === token) unlinkSync(infoFile);
  } catch {}
}

function tokenMatches(given, expected) {
  if (typeof given !== "string" || typeof expected !== "string") return false;
  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

// ---- Local mux daemon ----

export function defaultSpawnRelay(host, { relayCmd = DEFAULT_RELAY_CMD } = {}) {
  assertCloudAllowed("ssh", `ssh-mux relay to ${host}`);
  return spawn("ssh", ["-o", "BatchMode=yes", "-o", "ServerAliveInterval=15", "-T", host, relayCmd], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
}

/**
 * Create and start a local loopback SSH mux daemon.
 * Maintains one lazy persistent SSH relay per target host, authenticates local clients via 32-byte token on HELLO,
 * pings quiet links every `keepaliveMs` (tearing down after `pingTimeoutMs`), closes idle links after `linkIdleMs`,
 * and shuts down after `daemonIdleMs` with zero links/clients.
 */
export async function createMuxDaemon({
  infoFile = defaultInfoFile(),
  writeInfo = true,
  token = randomBytes(32).toString("hex"),
  host = "127.0.0.1",
  port = 0,
  spawnRelay = defaultSpawnRelay,
  dialTimeoutMs = DEFAULT_DIAL_TIMEOUT_MS,
  keepaliveMs = DEFAULT_KEEPALIVE_MS,
  pingTimeoutMs = DEFAULT_PING_TIMEOUT_MS,
  linkIdleMs = DEFAULT_LINK_IDLE_MS,
  daemonIdleMs = DEFAULT_DAEMON_IDLE_MS,
  authTimeoutMs = 5_000,
  onShutdown = null,
} = {}) {
  const links = new Map();
  const clients = new Set();
  let daemonIdleTimer = null;
  let closed = false;
  let totalDials = 0;

  function cancelDaemonIdle() {
    clearTimeout(daemonIdleTimer);
    daemonIdleTimer = null;
  }

  function refreshDaemonIdle() {
    clearTimeout(daemonIdleTimer);
    daemonIdleTimer = null;
    if (closed || daemonIdleMs <= 0) return;
    if (links.size === 0 && clients.size === 0) {
      daemonIdleTimer = setTimeout(() => {
        if (links.size === 0 && clients.size === 0) close();
      }, daemonIdleMs);
    }
  }

  class SshLink {
    constructor(targetHost) {
      this.host = targetHost;
      this.ready = false;
      this.closed = false;
      this.nextJobId = 1;
      this.pingSeq = 0;
      this.jobs = new Map();
      this.pausedSockets = new Set();
      this.stderrBuf = "";
      this.keepaliveTimer = null;
      this.pingTimer = null;
      this.idleTimer = null;
      this.dialTimer = null;

      totalDials++;
      this.readyPromise = new Promise((resolve, reject) => {
        this._resolveReady = resolve;
        this._rejectReady = reject;
      });
      // Prevent unhandled rejection when a link fails before any caller awaits it.
      this.readyPromise.catch(() => {});

      try {
        this.ssh = spawnRelay(targetHost);
      } catch (err) {
        this.destroy(`ssh mux spawn error: ${err.message}`);
        return;
      }

      if (dialTimeoutMs > 0) {
        this.dialTimer = setTimeout(() => this.destroy("ssh mux dial timed out"), dialTimeoutMs);
      }

      this.ssh.stdin.on("error", () => {});
      this.ssh.stdin.on("drain", () => {
        for (const s of this.pausedSockets) {
          if (!s.destroyed) s.resume();
        }
        this.pausedSockets.clear();
      });
      this.ssh.stderr?.on("data", (c) => {
        if (this.stderrBuf.length < 2048) this.stderrBuf += c.toString("utf8");
      });
      const decoder = new FrameDecoder((frame) => this._onRelayFrame(frame));
      this.ssh.stdout.on("data", (c) => {
        try {
          decoder.push(c);
        } catch (err) {
          this.destroy(`ssh mux protocol error: ${err.message}`);
        }
      });
      this.ssh.on("error", (err) => this.destroy(`ssh mux spawn error: ${err.message}`));
      this.ssh.on("close", (code, sig) => this.destroy(`ssh mux link closed (${code ?? sig ?? "eof"})`));
    }

    allocJobId() {
      let id = this.nextJobId;
      while (id === 0 || this.jobs.has(id)) {
        id = (id + 1) >>> 0;
      }
      this.nextJobId = (id + 1) >>> 0 || 1;
      return id;
    }

    writeToRelay(kind, id, payload, pauseSocket = null) {
      if (this.closed || !this.ssh?.stdin || this.ssh.stdin.destroyed) return false;
      const ok = writeFrames(this.ssh.stdin, kind, id, payload);
      if (!ok && pauseSocket && !pauseSocket.destroyed) {
        pauseSocket.pause();
        this.pausedSockets.add(pauseSocket);
      }
      return ok;
    }

    _onRelayFrame({ kind, id, payload }) {
      if (this.closed) return;
      if (kind === FRAME.HELLO) {
        if (!this.ready) {
          this.ready = true;
          clearTimeout(this.dialTimer);
          this.dialTimer = null;
          this._resolveReady(this);
          this.scheduleKeepalive();
          this.refreshIdle();
        }
        return;
      }
      // Any frame from the relay proves it is alive, so it answers a ping in flight (a PONG can queue behind a busy
      // job's output). The next ping still goes out keepaliveMs after the last one however busy the relay is: the
      // relay only hears this side's frames, and postponing the ping on every output line starved it of them.
      clearTimeout(this.pingTimer);
      this.pingTimer = null;
      if (!this.keepaliveTimer) this.scheduleKeepalive();
      if (kind === FRAME.PONG) return;

      if (kind === FRAME.STDOUT || kind === FRAME.STDERR) {
        const entry = this.jobs.get(id);
        if (!entry) return;
        writeFrames(entry.socket, kind, entry.clientJobId, payload);
        return;
      }
      if (kind === FRAME.EXIT) {
        const entry = this.jobs.get(id);
        if (!entry) return;
        this.jobs.delete(id);
        entry.clientJobs.delete(entry.clientJobId);
        writeFrames(entry.socket, FRAME.EXIT, entry.clientJobId, payload);
        this.refreshIdle();
      }
    }

    scheduleKeepalive() {
      clearTimeout(this.keepaliveTimer);
      this.keepaliveTimer = null;
      if (this.closed || !this.ready || keepaliveMs <= 0 || this.pingTimer) return;
      this.keepaliveTimer = setTimeout(() => this._sendPing(), keepaliveMs);
    }

    _sendPing() {
      if (this.closed || !this.ready) return;
      this.keepaliveTimer = null;
      this.pingSeq = (this.pingSeq + 1) >>> 0 || 1;
      this.writeToRelay(FRAME.PING, this.pingSeq, null);
      if (pingTimeoutMs > 0) {
        this.pingTimer = setTimeout(() => this.destroy("ssh mux keepalive ping timeout"), pingTimeoutMs);
      }
    }

    cancelIdle() {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }

    refreshIdle() {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
      if (this.closed || !this.ready || linkIdleMs <= 0) return;
      if (this.jobs.size === 0) {
        this.idleTimer = setTimeout(() => {
          if (this.jobs.size === 0) this.closeGracefully();
        }, linkIdleMs);
      }
    }

    closeGracefully() {
      if (this.closed) return;
      const hung = !this.ready || Boolean(this.pingTimer);
      try {
        if (this.ssh?.stdin && !this.ssh.stdin.destroyed && !this.ssh.stdin.writableEnded) {
          if (!hung) writeFrames(this.ssh.stdin, FRAME.QUIT, 0, null);
          this.ssh.stdin.end();
        }
      } catch {}
      if (this.ssh && !hung) {
        const proc = this.ssh;
        const t = setTimeout(() => killProcessTree(proc), 1_500);
        t.unref();
        proc.once("close", () => clearTimeout(t));
      }
      this.destroy("ssh mux link idle timeout", !hung);
    }

    destroy(reason, graceful = false) {
      if (this.closed) return;
      this.closed = true;
      clearTimeout(this.dialTimer);
      clearTimeout(this.keepaliveTimer);
      clearTimeout(this.pingTimer);
      clearTimeout(this.idleTimer);
      this.dialTimer = null;
      this.keepaliveTimer = null;
      this.pingTimer = null;
      this.idleTimer = null;

      if (links.get(this.host) === this) links.delete(this.host);
      const detail = this.stderrBuf.trim() ? `${reason}: ${this.stderrBuf.trim()}` : reason;
      if (!this.ready) this._rejectReady(new Error(detail));

      for (const [, entry] of this.jobs) {
        entry.clientJobs.delete(entry.clientJobId);
        if (!entry.socket.destroyed) {
          writeFrames(entry.socket, FRAME.EXIT, entry.clientJobId, { code: 255, error: detail });
        }
      }
      this.jobs.clear();
      for (const s of this.pausedSockets) {
        if (!s.destroyed) s.resume();
      }
      this.pausedSockets.clear();

      if (this.ssh && !graceful) {
        try {
          if (!this.ssh.stdin.destroyed && !this.ssh.stdin.writableEnded) this.ssh.stdin.end();
        } catch {}
        killProcessTree(this.ssh);
      }
      refreshDaemonIdle();
    }
  }

  function getOrCreateLink(targetHost) {
    let link = links.get(targetHost);
    if (link && (link.closed || link.ssh?.exitCode !== null || link.ssh?.killed || link.ssh?.stdin?.destroyed)) {
      link.destroy("ssh mux link dead");
      link = null;
    }
    if (!link) {
      cancelDaemonIdle();
      link = new SshLink(targetHost);
      if (!link.closed) links.set(targetHost, link);
    }
    return link;
  }

  const server = net.createServer((socket) => {
    socket.setNoDelay(true);
    clients.add(socket);
    cancelDaemonIdle();

    let authed = false;
    const clientJobs = new Map();
    const authTimer = authTimeoutMs > 0 ? setTimeout(() => {
      if (!authed && !socket.destroyed) socket.destroy();
    }, authTimeoutMs) : null;

    const cleanupSocket = () => {
      clearTimeout(authTimer);
      clients.delete(socket);
      for (const [, jobState] of clientJobs) {
        jobState.cancelled = true;
        if (jobState.ready && jobState.link && !jobState.link.closed) {
          jobState.link.jobs.delete(jobState.remoteId);
          jobState.link.writeToRelay(FRAME.CANCEL, jobState.remoteId, null);
          jobState.link.refreshIdle();
        }
      }
      clientJobs.clear();
      refreshDaemonIdle();
    };

    const decoder = new FrameDecoder(({ kind, id, payload }) => {
      if (!authed) {
        if (kind !== FRAME.HELLO) {
          writeFrames(socket, FRAME.EXIT, id, { code: 1, error: "unauthorized: expected HELLO" });
          socket.end();
          return;
        }
        const hello = decodeJsonPayload(payload);
        if (!hello || !tokenMatches(hello.token, token)) {
          writeFrames(socket, FRAME.EXIT, id, { code: 1, error: "unauthorized: invalid auth token" });
          socket.end();
          return;
        }
        authed = true;
        clearTimeout(authTimer);
        writeFrames(socket, FRAME.HELLO, 0, { ok: true, pid: process.pid });
        return;
      }

      if (kind === FRAME.PING) {
        writeFrames(socket, FRAME.PONG, id, payload);
        return;
      }
      if (kind === FRAME.QUIT) {
        if (writeInfo && infoFile) removeOwnDaemonInfo(infoFile, process.pid, token);
        writeFrames(socket, FRAME.PONG, id, null);
        close();
        return;
      }
      if (kind === FRAME.START) {
        const spec = decodeJsonPayload(payload);
        if (!spec || typeof spec.host !== "string" || !spec.host || !Array.isArray(spec.argv) || spec.argv.length === 0) {
          writeFrames(socket, FRAME.EXIT, id, { code: 1, error: "invalid START frame: host and argv required" });
          return;
        }
        if (clientJobs.has(id)) {
          writeFrames(socket, FRAME.EXIT, id, { code: 1, error: `duplicate client job id ${id}` });
          return;
        }
        const link = getOrCreateLink(spec.host);
        const jobState = { link, remoteId: null, ready: false, cancelled: false, queue: [] };
        clientJobs.set(id, jobState);

        link.readyPromise.then(
          () => {
            if (jobState.cancelled || socket.destroyed) {
              clientJobs.delete(id);
              return;
            }
            if (link.closed) {
              clientJobs.delete(id);
              writeFrames(socket, FRAME.EXIT, id, { code: 255, error: "ssh mux link closed before START" });
              return;
            }
            const remoteId = link.allocJobId();
            jobState.remoteId = remoteId;
            jobState.ready = true;
            link.cancelIdle();
            link.jobs.set(remoteId, { socket, clientJobId: id, clientJobs });
            const startPayload = { argv: spec.argv };
            if (spec.env && typeof spec.env === "object") startPayload.env = spec.env;
            if (typeof spec.cwd === "string" && spec.cwd) startPayload.cwd = spec.cwd;
            link.writeToRelay(FRAME.START, remoteId, startPayload);
            for (const queued of jobState.queue) {
              link.writeToRelay(FRAME.STDIN, remoteId, queued, socket);
            }
            jobState.queue.length = 0;
          },
          (err) => {
            clientJobs.delete(id);
            if (!socket.destroyed && !jobState.cancelled) {
              writeFrames(socket, FRAME.EXIT, id, { code: 255, error: err?.message || "ssh mux dial failed" });
            }
          },
        );
        return;
      }
      if (kind === FRAME.STDIN) {
        const jobState = clientJobs.get(id);
        if (!jobState || jobState.cancelled) return;
        if (!jobState.ready) {
          jobState.queue.push(Buffer.from(payload));
        } else if (!jobState.link.closed) {
          jobState.link.writeToRelay(FRAME.STDIN, jobState.remoteId, payload, socket);
        }
        return;
      }
      if (kind === FRAME.CANCEL) {
        const jobState = clientJobs.get(id);
        if (!jobState || jobState.cancelled) return;
        jobState.cancelled = true;
        if (jobState.ready && !jobState.link.closed) {
          jobState.link.writeToRelay(FRAME.CANCEL, jobState.remoteId, null);
        } else if (!jobState.ready) {
          clientJobs.delete(id);
          writeFrames(socket, FRAME.EXIT, id, { code: 130, error: "cancelled" });
        }
      }
    });

    socket.on("data", (chunk) => {
      try {
        decoder.push(chunk);
      } catch {
        socket.destroy();
      }
    });
    socket.on("close", cleanupSocket);
    socket.on("error", () => {
      socket.destroy();
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const info = { port: addr.port, token, pid: process.pid, startedAt: new Date().toISOString() };
  if (writeInfo && infoFile) writeDaemonInfo(infoFile, info);
  refreshDaemonIdle();

  let closePromise = null;
  function close() {
    if (closePromise) return closePromise;
    closed = true;
    cancelDaemonIdle();
    closePromise = new Promise((resolve) => {
      for (const link of [...links.values()]) link.closeGracefully();
      links.clear();
      for (const s of [...clients]) s.destroy();
      clients.clear();
      if (writeInfo && infoFile) removeOwnDaemonInfo(infoFile, process.pid, token);
      server.close(() => {
        onShutdown?.();
        resolve();
      });
    });
    return closePromise;
  }

  return {
    info,
    port: addr.port,
    token,
    server,
    links,
    getStats: () => ({
      port: addr.port,
      links: links.size,
      clients: clients.size,
      totalDials,
      jobs: [...links.values()].reduce((n, l) => n + l.jobs.size, 0),
    }),
    close,
  };
}

// ---- Client connection & auto-daemon startup ----

function dialDaemonOnce({ port, token, connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const socket = net.createConnection({ host: "127.0.0.1", port });
    socket.setNoDelay(true);

    const timer = connectTimeoutMs > 0 ? setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error("ssh-mux: daemon connect timed out"));
    }, connectTimeoutMs) : null;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(err);
    };

    const queuedFrames = [];
    let frameHandler = null;
    const decoder = new FrameDecoder((frame) => {
      if (!settled) {
        if (frame.kind === FRAME.HELLO) {
          const msg = decodeJsonPayload(frame.payload);
          if (msg?.ok) {
            settled = true;
            clearTimeout(timer);
            resolve({
              socket,
              setFrameHandler(fn) {
                frameHandler = fn;
                while (queuedFrames.length > 0) frameHandler(queuedFrames.shift());
              },
            });
            return;
          }
          fail(new Error("ssh-mux: unexpected HELLO response"));
          return;
        }
        if (frame.kind === FRAME.EXIT) {
          const msg = decodeJsonPayload(frame.payload);
          fail(new Error(`ssh-mux: ${msg?.error || "rejected by daemon"}`));
          return;
        }
        fail(new Error(`ssh-mux: unexpected frame kind ${frame.kind} during handshake`));
        return;
      }
      if (frameHandler) frameHandler(frame);
      else queuedFrames.push(frame);
    });

    socket.on("connect", () => {
      writeFrames(socket, FRAME.HELLO, 0, { v: 1, token });
    });
    socket.on("data", (chunk) => {
      try {
        decoder.push(chunk);
      } catch (err) {
        fail(err);
      }
    });
    socket.on("error", (err) => fail(err));
    socket.on("close", () => fail(new Error("ssh-mux: daemon closed connection during handshake")));
  });
}

function startDetachedDaemon(infoFile, timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const scriptPath = fileURLToPath(import.meta.url);
    const child = spawn(process.execPath, [scriptPath, "--daemon", "--info-file", infoFile], {
      detached: true,
      windowsHide: true,
      // The daemon outlives its caller: it must not pin the caller's folder (a worktree could not be removed while it ran),
      // nor its info file's folder: stopDaemon returns when the socket closes, before the process is gone, and a removed
      // state dir then failed with EPERM 8 times in 8 on Windows (2026-12-14). The home folder is never removed.
      cwd: os.homedir(),
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: { ...process.env, COMPUTE_SSH_MUX_INFO: infoFile },
    });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.disconnect();
      } catch {}
      child.unref();
      reject(new Error("ssh-mux: timed out waiting for daemon startup"));
    }, timeoutMs);

    const finish = (err, info) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (child.connected) child.disconnect();
      } catch {}
      child.unref();
      if (err) reject(err);
      else resolve(info);
    };

    child.once("message", (msg) => {
      if (msg?.ready && typeof msg.port === "number" && typeof msg.token === "string") {
        finish(null, { port: msg.port, token: msg.token, pid: msg.pid });
      } else {
        finish(new Error("ssh-mux: invalid daemon ready message"));
      }
    });
    child.once("error", (err) => finish(err));
    child.once("exit", (code) => finish(new Error(`ssh-mux: daemon exited early (${code})`)));
  });
}

/** Connect and authenticate to a running mux daemon, lazily auto-starting one unless `daemonInfo` was explicitly given. */
export async function connectToDaemon({ daemonInfo = null, infoFile = defaultInfoFile(), connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS, autoStart = true } = {}) {
  if (daemonInfo) {
    return dialDaemonOnce({ port: daemonInfo.port, token: daemonInfo.token, connectTimeoutMs });
  }
  const existing = readDaemonInfo(infoFile);
  if (existing) {
    try {
      return await dialDaemonOnce({ port: existing.port, token: existing.token, connectTimeoutMs });
    } catch {
      // Stale info file or crashed daemon — start a fresh one below.
    }
  }
  if (!autoStart) throw new Error("ssh-mux: daemon not running");
  const started = await startDetachedDaemon(infoFile, connectTimeoutMs);
  return dialDaemonOnce({ port: started.port, token: started.token, connectTimeoutMs });
}

/** Gracefully stop a running mux daemon. */
export async function stopDaemon({ daemonInfo = null, infoFile = defaultInfoFile(), connectTimeoutMs = 2_000 } = {}) {
  const info = daemonInfo ?? readDaemonInfo(infoFile);
  if (!info) return false;
  try {
    const conn = await dialDaemonOnce({ port: info.port, token: info.token, connectTimeoutMs });
    await new Promise((resolve) => {
      const done = () => resolve();
      conn.socket.once("close", done);
      writeFrames(conn.socket, FRAME.QUIT, 0, null);
    });
    conn.socket.destroy();
    return true;
  } catch {
    return false;
  }
}

// ---- ChildProcess-like client adapter & high-level muxExec ----

/**
 * Spawn a remote command over the persistent SSH mux daemon, returning a ChildProcess-compatible
 * EventEmitter with `.stdin`, `.stdout`, `.stderr`, `.kill()`, `"close"`, and `"error"`.
 */
export function spawnViaMux({ host, argv, env = null, cwd = null, signal = null, daemonInfo = null, infoFile = defaultInfoFile(), connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS, autoStart = true }) {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const jobId = 1;

  let socket = null;
  let connected = false;
  let draining = false;
  let closed = false;
  let cancelled = false;
  const pendingStdin = []; // array of { buf, cb } or { eof: true, cb }

  emitter.stdout = stdout;
  emitter.stderr = stderr;
  emitter.killed = false;
  emitter.exitCode = null;
  emitter.muxError = null;

  const flushPendingStdin = () => {
    while (!closed && !draining && pendingStdin.length > 0 && socket && !socket.destroyed) {
      const item = pendingStdin.shift();
      const payload = item.eof ? EMPTY_BUF : item.buf;
      const ok = writeFrames(socket, FRAME.STDIN, jobId, payload);
      if (ok) {
        item.cb();
      } else {
        draining = true;
        socket.once("drain", () => {
          draining = false;
          item.cb();
          if (!closed) flushPendingStdin();
        });
        break;
      }
    }
  };

  const enqueueStdin = (item) => {
    if (closed) return item.cb();
    pendingStdin.push(item);
    if (connected && !draining) flushPendingStdin();
  };

  const stdin = new Writable({
    write(chunk, _enc, cb) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      enqueueStdin({ buf, cb });
    },
    final(cb) {
      enqueueStdin({ eof: true, cb });
    },
  });
  stdin.on("error", () => {});
  emitter.stdin = stdin;

  const finishClose = (code, errMsg = null) => {
    if (closed) return;
    closed = true;
    if (errMsg) emitter.muxError = errMsg;
    emitter.exitCode = code;
    signal?.removeEventListener("abort", onAbort);
    while (pendingStdin.length > 0) pendingStdin.shift().cb();
    stdout.end();
    stderr.end();
    if (socket && !socket.destroyed) socket.end();
    emitter.emit("close", code, null);
  };

  const failError = (err) => {
    if (closed) return;
    closed = true;
    emitter.muxError = err?.message || String(err);
    signal?.removeEventListener("abort", onAbort);
    while (pendingStdin.length > 0) pendingStdin.shift().cb();
    stdout.end();
    stderr.end();
    if (socket && !socket.destroyed) socket.destroy();
    emitter.emit("error", err instanceof Error ? err : new Error(String(err)));
  };

  const kill = () => {
    emitter.killed = true;
    if (closed || cancelled) return;
    cancelled = true;
    if (connected && socket && !socket.destroyed) {
      writeFrames(socket, FRAME.CANCEL, jobId, null);
    } else if (!connected) {
      finishClose(130, "cancelled");
    }
  };
  emitter.kill = kill;

  const onAbort = () => kill();
  if (signal?.aborted) {
    queueMicrotask(() => kill());
    return emitter;
  }
  signal?.addEventListener("abort", onAbort, { once: true });

  connectToDaemon({ daemonInfo, infoFile, connectTimeoutMs, autoStart }).then(
    (conn) => {
      if (closed) {
        conn.socket.destroy();
        return;
      }
      socket = conn.socket;
      connected = true;

      conn.setFrameHandler(({ kind, id, payload }) => {
        if (closed || id !== jobId) return;
        if (kind === FRAME.STDOUT) {
          if (payload.length > 0) stdout.write(payload);
        } else if (kind === FRAME.STDERR) {
          if (payload.length > 0) stderr.write(payload);
        } else if (kind === FRAME.EXIT) {
          const msg = decodeJsonPayload(payload);
          const code = typeof msg?.code === "number" ? msg.code : 1;
          finishClose(code, msg?.error ?? null);
        }
      });

      socket.on("close", () => {
        if (!closed) finishClose(255, "ssh mux daemon disconnected");
      });
      socket.on("error", () => {
        if (!closed) finishClose(255, "ssh mux socket error");
      });

      const startPayload = { host, argv };
      if (env && typeof env === "object") startPayload.env = env;
      if (typeof cwd === "string" && cwd) startPayload.cwd = cwd;
      writeFrames(socket, FRAME.START, jobId, startPayload);
      // Like a ChildProcess's "spawn": the command is on its way; a caller can start other work without delaying it.
      emitter.emit("spawn");

      if (cancelled) {
        writeFrames(socket, FRAME.CANCEL, jobId, null);
      } else {
        flushPendingStdin();
      }
    },
    (err) => failError(err),
  );

  return emitter;
}

/**
 * Execute one command over the persistent SSH mux relay.
 * Streams output through `onStdout`/`onStderr` when given, or buffers and returns `{ code, stdout, stderr, error }`.
 */
export function muxExec({ host, argv, env = null, cwd = null, stdinChunks = undefined, onStdout = null, onStderr = null, signal = null, daemonInfo = null, infoFile = defaultInfoFile(), connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS, autoStart = true }) {
  return new Promise((resolve, reject) => {
    const child = spawnViaMux({ host, argv, env, cwd, signal, daemonInfo, infoFile, connectTimeoutMs, autoStart });
    const outChunks = onStdout ? null : [];
    const errChunks = onStderr ? null : [];

    child.stdout.on("data", (c) => {
      if (onStdout) onStdout(c);
      else outChunks.push(c);
    });
    child.stderr.on("data", (c) => {
      if (onStderr) onStderr(c);
      else errChunks.push(c);
    });
    child.on("error", (err) => reject(err));
    child.on("close", (code) => {
      resolve({
        code,
        stdout: outChunks ? Buffer.concat(outChunks) : Buffer.alloc(0),
        stderr: errChunks ? Buffer.concat(errChunks) : Buffer.alloc(0),
        error: child.muxError,
      });
    });

    (async () => {
      try {
        if (stdinChunks === undefined) {
          child.stdin.end();
        } else if (stdinChunks !== null) {
          if (typeof stdinChunks === "string" || Buffer.isBuffer(stdinChunks) || stdinChunks instanceof Uint8Array) {
            child.stdin.write(stdinChunks);
          } else {
            for await (const c of stdinChunks) {
              if (!child.stdin.write(c)) {
                await new Promise((r) => child.stdin.once("drain", r));
              }
            }
          }
          child.stdin.end();
        }
      } catch {
        try {
          child.stdin.end();
        } catch {}
      }
    })();
  });
}

// ---- CLI entrypoint (--relay | --daemon | --stop) ----

async function runDaemonCli(argv) {
  const idx = argv.indexOf("--info-file");
  const infoFile = idx >= 0 && argv[idx + 1] ? argv[idx + 1] : defaultInfoFile();

  // If another daemon already beat us to startup, hand back its info and exit cleanly.
  const existing = readDaemonInfo(infoFile);
  if (existing) {
    try {
      const conn = await dialDaemonOnce({ port: existing.port, token: existing.token, connectTimeoutMs: 1_000 });
      conn.socket.destroy();
      if (process.send) {
        process.send({ ready: true, port: existing.port, token: existing.token, pid: existing.pid });
        process.disconnect();
      }
      process.exit(0);
    } catch {
      // Existing info is stale; proceed to start our own daemon.
    }
  }

  const daemon = await createMuxDaemon({
    infoFile,
    writeInfo: true,
    onShutdown: () => process.exit(0),
  });
  process.on("SIGTERM", () => daemon.close());
  process.on("SIGINT", () => daemon.close());
  if (process.send) {
    process.send({ ready: true, port: daemon.info.port, token: daemon.info.token, pid: daemon.info.pid });
    process.disconnect();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.includes("--relay")) {
    const idleIdx = args.indexOf("--idle-ms");
    const idleMs = idleIdx >= 0 && args[idleIdx + 1] ? Number(args[idleIdx + 1]) : undefined;
    runRelay({ ...(Number.isFinite(idleMs) ? { idleMs } : {}), exitOnShutdown: true });
  } else if (args.includes("--daemon")) {
    runDaemonCli(args).catch(() => process.exit(1));
  } else if (args.includes("--stop")) {
    stopDaemon().then((stopped) => process.exit(stopped ? 0 : 1));
  } else {
    console.error("usage: node ssh-mux.mjs --relay | --daemon [--info-file <path>] | --stop");
    process.exit(2);
  }
}
