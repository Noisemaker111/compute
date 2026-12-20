// compute door: every build on build-box runs in the idle build pool, whoever starts it (ssh, agents, services, scripts).
//
// Why a door and not a wrapper: builds reach the box through ssh sessions (game-test vps, the load test), agents running
// cargo inside T3, example-java tools and systemd units. A cargo/rustc shim misses absolute paths, rustup proxies, make/cc
// trees and javac; a miss costs the whole box (Dec 13: load 157, ssh > 60 s). The kernel sees every exec, so the door
// listens there: the proc connector (NETLINK_CONNECTOR, CN_IDX_PROC, the same source cgrulesengd and ananicy-cpp use),
// one message per exec/exit, no polling.
//
// What it does with a build: moves the process (and any children it already forked) into
//   /compute.slice/compute-pool.slice/compute-builds.service/<origin>   (systemd: compute.slice has CPUWeight=idle)
// Idle at the ROOT of the cgroup tree is the point: a build there runs only on CPU time that system.slice (the maps, sshd)
// and user.slice (T3, ssh shells, agents) leave unused, and every wakeup of theirs preempts it. Idle deeper down only
// yields to siblings in the same parent. Everything forked afterwards inherits the pool cgroup, so nested builds (build.rs,
// cc, ld, cargo inside cargo) need no further moves; compilers forked before the move are caught by their own exec.
//
// Lifetime stays with the origin: a build keeps no life of its own. When the unit it came from is empty (stopped, killed,
// session closed), its builds are killed at once (cgroup.kill), the same as systemd would have done had they stayed.
// Never moved: anything already in a compute pool (compute run jobs, supervised there), the program a `cargo run|bench`
// starts (its rustc children still move), and a process whose move would leave its unit empty.
//
// A build already running here cannot move to another machine; spilling happens where builds are placed: `compute run`.
//
//   bun door.ts            run the door (compute-door.service, root)
//   bun door.ts --sweep    one pass over /proc, print what it would move, change nothing
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmdirSync, writeFileSync, writeSync } from "node:fs";
import { posix as path } from "node:path"; // Linux paths, also when the tests run on Windows

export const POOL_REL = "compute.slice/compute-pool.slice/compute-builds.service";
export const HOLDER_UNIT = "compute-builds.service";
export const STATE_FILE = "/run/compute-door/mirrors.json";

/** Programs that are a build by name alone. comm is the exec'd file's basename, cut to 15 bytes by the kernel. */
const BUILD_COMM = /^(?:cargo-[\w-]+|rustc|rustdoc|clippy-driver|cc1(?:plus|obj)?|cc|c\+\+|gcc(?:-\d+)?|g\+\+(?:-\d+)?|clang(?:\+\+)?(?:-\d+)?|collect2|ld(?:\.(?:bfd|gold|lld|mold))?|lld|mold|javac|kotlinc|make|gmake|ninja)$/;
/** Programs that need their argv to tell: cargo (run/bench start the program it builds), java (gradle/maven), go. */
const ARGV_COMM = new Set(["cargo", "java", "go"]);
const JAVA_BUILD = /^(?:org\.gradle\.|org\.codehaus\.plexus\.classworlds\.)/;
const CARGO_VALUE_OPTS = new Set(["-C", "-Z", "--config", "--manifest-path", "--color", "--target-dir", "-p", "--package"]);

/** "tree": move it and its descendants. "none": leave it. Pure: comm and argv come from /proc. */
export function classify(comm: string, argv: string[] = []): "tree" | "none" {
  if (BUILD_COMM.test(comm)) return "tree";
  if (comm === "cargo") {
    const sub = cargoSubcommand(argv);
    // `cargo run`/`cargo bench` start the program they build (a server, a benchmark): it is not build work, and a
    // benchmark measured at idle weight would lie. Their rustc children are still caught one by one.
    return sub === "run" || sub === "bench" || sub === "r" ? "none" : "tree";
  }
  if (comm === "java") return argv.some((a) => JAVA_BUILD.test(a)) ? "tree" : "none";
  if (comm === "go") return ["build", "test", "vet", "install"].includes(argv[1] ?? "") ? "tree" : "none";
  return "none";
}

export function needsArgv(comm: string) {
  return ARGV_COMM.has(comm);
}

export function cargoSubcommand(argv: string[]) {
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") return null;
    if (CARGO_VALUE_OPTS.has(a)) { i++; continue; }
    if (a.startsWith("-") || a.startsWith("+")) continue;
    return a;
  }
  return null;
}

/** Cgroups the door never takes from: the pools (already placed and supervised), the root, PID 1's scope, itself. */
export function skipCgroup(cg: string) {
  return cg === "" || cg === "/" || cg === "/init.scope" || cg.startsWith("/compute.slice/") ||
    /\/compute\.slice(?:\/|$)/.test(cg) || cg.startsWith("/system.slice/compute-door.service");
}

/** The login that owns an origin cgroup: "system" for services, the passwd name of user-<uid>.slice, else "other". */
export function loginOfOrigin(cg: string, users: Record<string, string> = {}) {
  if (cg.startsWith("/system.slice/")) return "system";
  const m = /^\/user\.slice\/user-(\d+)\.slice/.exec(cg);
  return m ? users[m[1]] ?? "uid" + m[1] : "other";
}

/** A readable, unique cgroup name for the builds of one origin: <login>-<origin leaf>-<4 hex of the full path>. */
export function mirrorName(origin: string, users: Record<string, string> = {}) {
  const leaf = origin.split("/").filter(Boolean).pop() ?? "root";
  const clean = leaf.replace(/\\x2d/g, "-").replace(/[^A-Za-z0-9._@-]/g, "_").slice(0, 60);
  return `${loginOfOrigin(origin, users)}-${clean}-${createHash("sha1").update(origin).digest("hex").slice(0, 4)}`;
}

export function readUsers(passwd: string) {
  const users: Record<string, string> = {};
  for (const line of passwd.split("\n")) {
    const [name, , uid] = line.split(":");
    if (name && /^\d+$/.test(uid ?? "")) users[uid] = name;
  }
  return users;
}

// ---------- proc connector messages (linux/connector.h, linux/cn_proc.h) ----------
export const PROC_EVENT_EXEC = 0x2;
export const PROC_EVENT_EXIT = 0x80000000;
const NLMSG_HDR = 16, CN_MSG = 20, EV = NLMSG_HDR + CN_MSG; // proc_event: what u32, cpu u32, ts u64, then event data

/** One datagram from the proc connector -> { what, pid, tgid } (exec and exit carry the pid and tgid first). */
export function parseProcEvent(buf: Uint8Array, len: number) {
  if (len < EV + 24) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, len);
  return { what: dv.getUint32(EV, true), pid: dv.getUint32(EV + 16, true), tgid: dv.getUint32(EV + 20, true) };
}

/** nlmsghdr + cn_msg + PROC_CN_MCAST_LISTEN, the subscribe request. */
export function listenMessage(portId: number) {
  const m = new DataView(new ArrayBuffer(40));
  m.setUint32(0, 40, true); m.setUint16(4, 3 /* NLMSG_DONE */, true); m.setUint32(12, portId, true);
  m.setUint32(16, 1 /* CN_IDX_PROC */, true); m.setUint32(20, 1 /* CN_VAL_PROC */, true); m.setUint16(32, 4, true);
  m.setUint32(36, 1 /* PROC_CN_MCAST_LISTEN */, true);
  return new Uint8Array(m.buffer);
}

// ---------- the door ----------
export type Io = {
  read(file: string): string; // "" when missing
  write(file: string, text: string): boolean; // false when the kernel refused (process gone, cgroup gone)
  exists(file: string): boolean;
  mkdir(dir: string): void;
  rmdir(dir: string): boolean;
  list(dir: string): string[];
  log(line: string): void;
  ensureHolder(): void; // start compute-builds.service when its cgroup is missing
};

export function realIo(): Io {
  return {
    read: (f) => { try { return readFileSync(f, "utf8"); } catch { return ""; } },
    write: (f, t) => {
      try {
        const fd = openSync(f, "w");
        try { writeSync(fd, t); } finally { closeSync(fd); }
        return true;
      } catch { return false; }
    },
    exists: existsSync,
    mkdir: (d) => mkdirSync(d, { recursive: true }),
    rmdir: (d) => { try { rmdirSync(d); return true; } catch { return false; } },
    list: (d) => { try { return readdirSync(d); } catch { return []; } },
    log: (line) => { try { writeSync(1, line + "\n"); } catch { /* journal gone */ } },
    ensureHolder: () => { Bun.spawnSync(["systemctl", "start", HOLDER_UNIT]); },
  };
}

type Mirror = { origin: string; moved: number; since: number; killed?: boolean };

export class Door {
  mirrors = new Map<string, Mirror>();
  users: Record<string, string>;
  constructor(readonly io: Io, readonly cg = "/sys/fs/cgroup", readonly proc = "/proc", readonly stateFile = STATE_FILE, readonly dryRun = false) {
    this.users = readUsers(io.read("/etc/passwd"));
    this.load();
  }

  get pool() { return path.join(this.cg, POOL_REL); }

  cgroupOf(pid: number) {
    return /^0::(.*)$/m.exec(this.io.read(`${this.proc}/${pid}/cgroup`))?.[1] ?? "";
  }

  procsOf(rel: string) {
    return this.io.read(path.join(this.cg, rel, "cgroup.procs")).split("\n").filter(Boolean).map(Number);
  }

  /** pid and every live descendant that is still in the same cgroup (forked before the move). */
  tree(pid: number, origin: string) {
    const out = [pid];
    for (let i = 0; i < out.length && out.length < 4096; i++) {
      for (const tid of this.io.list(`${this.proc}/${out[i]}/task`)) {
        for (const c of this.io.read(`${this.proc}/${out[i]}/task/${tid}/children`).split(" ").filter(Boolean).map(Number)) {
          if (!out.includes(c) && this.cgroupOf(c) === origin) out.push(c);
        }
      }
    }
    return out;
  }

  /** One exec: decide, and move when it is a build outside the pool. Returns what it did, for logs and tests. */
  onExec(tgid: number): string | null {
    const comm = this.io.read(`${this.proc}/${tgid}/comm`).trim();
    if (!comm || !(BUILD_COMM.test(comm) || needsArgv(comm))) return null;
    const argv = needsArgv(comm) ? this.io.read(`${this.proc}/${tgid}/cmdline`).split("\0").filter(Boolean) : [];
    if (classify(comm, argv) !== "tree") return null;
    const origin = this.cgroupOf(tgid);
    if (skipCgroup(origin)) return null;
    return this.move(tgid, origin, comm);
  }

  move(pid: number, origin: string, comm: string) {
    const pids = this.tree(pid, origin);
    const name = mirrorName(origin, this.users);
    let m = this.mirrors.get(name);
    if (!m || !this.io.exists(path.join(this.pool, name))) {
      // Moving a unit's last process out would end the unit, and the build with it (the origin-empty rule).
      const stays = this.procsOf(origin).filter((p) => !pids.includes(p));
      if (!stays.length) return `skip ${comm} ${pid}: it is all of ${origin}`;
      if (this.dryRun) return `would move ${comm} ${pid} (+${pids.length - 1}) from ${origin} to ${name}`;
      if (!this.io.exists(this.pool)) this.io.ensureHolder();
      // Per-pool memory, IO and pids accounting for `compute top` (accounting only; no pool gets a limit).
      const ctl = path.join(this.pool, "cgroup.subtree_control");
      if (!/\bmemory\b/.test(this.io.read(ctl))) this.io.write(ctl, "+cpu +io +memory +pids");
      this.io.mkdir(path.join(this.pool, name));
      m = { origin, moved: 0, since: Date.now() };
      this.mirrors.set(name, m);
      this.save();
      this.io.log(`pool ${name}: builds from ${origin}`);
    }
    if (this.dryRun) return `would move ${comm} ${pid} (+${pids.length - 1}) to ${name}`;
    let n = 0;
    for (const p of pids) if (this.io.write(path.join(this.pool, name, "cgroup.procs"), String(p))) n++;
    m.moved += n;
    return n ? `moved ${comm} ${pid}${pids.length > 1 ? ` (+${pids.length - 1})` : ""} to ${name}` : null;
  }

  populated(rel: string) {
    const ev = this.io.read(path.join(this.cg, rel, "cgroup.events"));
    return ev ? /^populated 1$/m.test(ev) : null; // null: the cgroup is gone
  }

  /** On every process exit: a pool whose origin ended is killed; an empty pool is removed. */
  onExit() {
    for (const [name, m] of this.mirrors) {
      const rel = path.join(POOL_REL, name);
      const mine = this.populated(rel);
      if (mine === null) { this.forget(name); continue; }
      if (mine && !this.populated(m.origin)) {
        // cgroup.kill is asynchronous: the exits it causes call this again before the pool is empty; kill and say so once.
        if (!m.killed) {
          this.io.write(path.join(this.cg, rel, "cgroup.kill"), "1");
          this.io.log(`pool ${name}: ${m.origin} ended, killed its builds`);
          m.killed = true;
        }
        continue;
      }
      if (!mine) {
        if (this.io.rmdir(path.join(this.cg, rel))) {
          this.io.log(`pool ${name}: done, ${m.moved} processes moved in ${((Date.now() - m.since) / 1000).toFixed(0)} s`);
          this.forget(name);
        }
      }
    }
  }

  forget(name: string) {
    this.mirrors.delete(name);
    this.save();
  }

  /** Every build already running outside the pool (at start, and after the kernel dropped events). */
  sweep() {
    const done: string[] = [];
    for (const p of this.io.list(this.proc)) {
      if (!/^\d+$/.test(p)) continue;
      const r = this.onExec(Number(p));
      if (r) done.push(r);
    }
    this.onExit();
    return done;
  }

  load() {
    try {
      const saved = JSON.parse(this.io.read(this.stateFile) || "{}") as Record<string, Mirror>;
      for (const [name, m] of Object.entries(saved)) if (this.io.exists(path.join(this.pool, name))) this.mirrors.set(name, m);
    } catch { /* fresh start */ }
    // Pools left from a door that died before saving them: no origin known, so they finish on their own.
    for (const name of this.io.list(this.pool)) {
      if (name !== "holder" && !this.mirrors.has(name) && this.io.exists(path.join(this.pool, name, "cgroup.procs"))) {
        this.mirrors.set(name, { origin: "/compute.slice", moved: 0, since: Date.now() });
      }
    }
  }

  save() {
    if (this.dryRun) return;
    this.io.mkdir(path.dirname(this.stateFile));
    this.io.write(this.stateFile, JSON.stringify(Object.fromEntries(this.mirrors)));
  }
}

// ---------- the netlink loop (Linux, root) ----------
async function main() {
  const dryRun = process.argv.includes("--sweep");
  const door = new Door(realIo(), "/sys/fs/cgroup", "/proc", STATE_FILE, dryRun);
  if (dryRun) {
    for (const line of door.sweep()) console.log(line);
    return;
  }
  const { dlopen, FFIType, ptr } = await import("bun:ffi");
  const libc = dlopen("libc.so.6", {
    socket: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    bind: { args: [FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    setsockopt: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    send: { args: [FFIType.i32, FFIType.ptr, FFIType.u64, FFIType.i32], returns: FFIType.i64 },
    recv: { args: [FFIType.i32, FFIType.ptr, FFIType.u64, FFIType.i32], returns: FFIType.i64 },
    getpid: { args: [], returns: FFIType.i32 },
  }).symbols;
  const fd = libc.socket(16 /* AF_NETLINK */, 2 /* SOCK_DGRAM */, 11 /* NETLINK_CONNECTOR */);
  if (fd < 0) throw new Error("cannot open the proc connector (needs root)");
  const rcvbuf = new Int32Array([8 << 20]);
  libc.setsockopt(fd, 1 /* SOL_SOCKET */, 33 /* SO_RCVBUFFORCE */, ptr(rcvbuf), 4);
  const portId = libc.getpid();
  const addr = new DataView(new ArrayBuffer(12));
  addr.setUint16(0, 16, true); addr.setUint32(4, portId, true); addr.setUint32(8, 1 /* CN_IDX_PROC */, true);
  if (libc.bind(fd, ptr(addr.buffer), 12) !== 0) throw new Error("cannot bind the proc connector");
  const listen = listenMessage(portId);
  if (Number(libc.send(fd, ptr(listen), listen.length, 0)) !== listen.length) throw new Error("cannot subscribe to process events");
  // Subscribed first, then swept: a build that starts in between is seen twice, never missed (a second move is a no-op).
  for (const line of door.sweep()) door.io.log(line);
  door.io.log(`door open: ${door.mirrors.size} pools, listening for execs`);
  const buf = new Uint8Array(4096);
  for (;;) {
    const n = Number(libc.recv(fd, ptr(buf), buf.length, 0));
    if (n < 0) {
      // ENOBUFS: the kernel dropped events while we were behind. /proc still has the truth.
      for (const line of door.sweep()) door.io.log(line);
      continue;
    }
    const ev = parseProcEvent(buf, n);
    if (!ev) continue;
    if (ev.what === PROC_EVENT_EXEC) {
      const r = door.onExec(ev.tgid);
      if (r && !r.startsWith("moved rustc") && !r.startsWith("moved cc1")) door.io.log(r);
    } else if (ev.what === PROC_EVENT_EXIT && ev.pid === ev.tgid && door.mirrors.size) door.onExit();
  }
}

if (import.meta.main) await main();
