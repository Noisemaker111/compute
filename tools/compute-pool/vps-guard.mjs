// compute vps-guard: inspect system.slice PSI and pool cgroup usage, or install fluid systemd weights for the VPS.
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sampleInterval } from "node:timers/promises";
import { parseProcStat } from "./capabilities.mjs";
import { LINUX_IO_WEIGHT, LINUX_MEM_HIGH_PCT, linuxSliceCeiling } from "./host-guard.mjs";
import { gameUids, hostShareRuntimeArgs, hostSplitBetween, listUserSlices, passwdLogins, readHostUsage, renderHostShareUnits } from "./host-share.mjs";

export const POOL_SLICE = "compute-pool.slice";
export const POOL_CPU_WEIGHT = "idle";
export const POOL_IO_WEIGHT = LINUX_IO_WEIGHT;
const T3_WEIGHT = 20;
const GIB = 1024 ** 3;
const CGROUP = "/sys/fs/cgroup";
const T3_USER = "t3";

function read(file) {
  try { return readFileSync(file, "utf8").trim(); } catch { return ""; }
}

export function readCpuTicks(stat = read("/proc/stat")) {
  const ticks = parseProcStat(stat);
  if (!ticks || !Number.isFinite(ticks.total) || !Number.isFinite(ticks.idle)) return null;
  return { total: ticks.total, idle: ticks.idle };
}

export function cpuPctBetween(before, after) {
  if (!before || !after || after.total <= before.total || after.idle < before.idle) return null;
  return Math.round(100 * Math.max(0, 1 - (after.idle - before.idle) / (after.total - before.total)));
}

export function readLinuxCpuSample(uid = t3Account()?.uid ?? process.getuid?.()) {
  const pool = cgroupPaths(CGROUP, uid).pool;
  return { host: readCpuTicks(), poolUsec: poolCpuUsec(read(path.join(pool, "cpu.stat"))), ms: performance.now() };
}

export function poolCpuUsec(stat) {
  const usec = /^usage_usec (\d+)$/m.exec(stat)?.[1];
  return usec == null ? null : Number(usec);
}

/** Pool CPU use as a percentage of all host cores over the sample interval. */
export function cpuStatusBetween(before, after, cores = os.cpus().length) {
  const elapsedUsec = (after.ms - before.ms) * 1000;
  const used = after.poolUsec == null || before.poolUsec == null ? null : after.poolUsec - before.poolUsec;
  return {
    cpuPct: cpuPctBetween(before.host, after.host),
    poolCpuPct: used != null && used >= 0 && elapsedUsec > 0 && cores > 0
      ? Math.min(100, Math.round(100 * used / elapsedUsec / cores)) : null,
  };
}

export async function sampleLinuxCpuStatus(uid) {
  const before = readLinuxCpuSample(uid);
  if (!before.host) return { cpuPct: null, poolCpuPct: null };
  await sampleInterval(100); // watch-run: ok — the CPU measurement is a delta over a 100 ms window
  return cpuStatusBetween(before, readLinuxCpuSample(uid));
}

export const GAME_SERVICE_ARGS = ["list-units", "--type=service", "--state=running", "--no-legend", "--plain", "ark-map@*.service", "asa-*server*.service"];

export function parseGameServices(out) {
  const arkMapsRunning = (out.match(/^ark-map@\S+\.service\s/gm) ?? []).length;
  const asaServersRunning = (out.match(/^asa-\S*server\S*\.service\s/gm) ?? []).length;
  return { arkMapsRunning, asaServersRunning, gameServersRunning: arkMapsRunning + asaServersRunning };
}

export function parsePsi(text) {
  const avg10 = /^some[ \t]+avg10=(\d+(?:\.\d+)?)(?=\s|$)/m.exec(text)?.[1];
  return avg10 == null ? null : Number(avg10);
}

const PSI_RESOURCES = { cpu: "cpu10", memory: "mem10", io: "io10" };

/** Use system-service pressure so idle-weight pool jobs queueing behind each other do not force spillover. */
export function pressureStatus(system, host) {
  const psi = {};
  let systemCount = 0;
  for (const [resource, key] of Object.entries(PSI_RESOURCES)) {
    const value = parsePsi(system(resource));
    if (value != null) systemCount++;
    psi[key] = value ?? parsePsi(host(resource));
  }
  return { psi, psiSource: systemCount === 3 ? "system.slice" : systemCount === 0 ? "host" : "mixed" };
}

export function readPsi(root = CGROUP, pressureRoot = "/proc/pressure") {
  return pressureStatus(
    (name) => read(path.join(root, "system.slice", `${name}.pressure`)),
    (name) => read(path.join(pressureRoot, name)),
  );
}

function t3Account() {
  const line = read("/etc/passwd").split("\n").find((entry) => entry.startsWith(T3_USER + ":"));
  if (!line) return null;
  const [, , uid, , , home] = line.split(":");
  return { uid: Number(uid), home };
}

/** Where systemd puts a slice unit in the cgroup tree: each dash is a parent ("compute-pool.slice" -> "compute.slice/compute-pool.slice", systemd.slice(5)). */
export function slicePath(slice) {
  const parts = slice.replace(/\.slice$/, "").split("-");
  return parts.map((_, i) => parts.slice(0, i + 1).join("-") + ".slice").join("/");
}

/** The user manager's cgroup and the dirs under it; every `systemd-run --user --scope --slice=<s>` lands in manager/slicePath(s)/<unit>.scope. */
export function cgroupPaths(root = CGROUP, uid = process.getuid?.()) {
  const user = path.join(root, "user.slice", "user-" + uid + ".slice");
  const manager = path.join(user, "user@" + uid + ".service");
  return { user, manager, pool: path.join(manager, slicePath(POOL_SLICE)) };
}

/**
 * True when the slice's live cgroup already holds every value poolSystemdArgs(limits, io) would set, so a job can start
 * without the two `systemctl` round trips. Reads the kernel's own files each time (no remembered state): a slice that is
 * not running, or any value that differs (a slider moved), is false and the caller sets it as before.
 */
export function poolSliceIsSet(limits, io = false, { root = CGROUP, uid = process.getuid?.() } = {}) {
  const dir = path.join(cgroupPaths(root, uid).manager, slicePath(limits.slice));
  const [quota, period] = read(path.join(dir, "cpu.max")).split(/\s+/);
  if (!quota) return false;
  if (limits.cores == null ? quota !== "max" : !(Math.abs(Number(quota) / Number(period) - limits.cores) < 0.01)) return false;
  const idle = read(path.join(dir, "cpu.idle")) === "1";
  if (String(limits.cpuWeight) === "idle" ? !idle : idle || read(path.join(dir, "cpu.weight")) !== String(limits.cpuWeight)) return false;
  const mem = read(path.join(dir, "memory.max"));
  if (limits.ramGb == null ? mem !== "max" : !(Math.abs(Number(mem) - limits.ramGb * GIB) < 2 ** 20)) return false;
  if (limits.memHighPct != null) {
    const mh = read(path.join(dir, "memory.high"));
    if (!mh || mh === "max") return false;
  }
  return !io || read(path.join(dir, "io.weight")) === "default " + limits.ioWeight;
}

export function parseCgroupLimits(cpuMax, memoryMax) {
  const [quota, period] = cpuMax.trim().split(/\s+/).map(Number);
  const bytes = Number(memoryMax);
  return {
    cores: quota > 0 && period > 0 && Number.isFinite(quota + period) ? quota / period : null,
    ramGb: /^\d+$/.test(memoryMax.trim()) && Number.isFinite(bytes) ? bytes / GIB : null,
  };
}

export function effectiveCgroupStatus(user, pool, poolMemory = "", poolIdle = "") {
  const effective = (a, b) => a == null ? b : b == null ? a : Math.min(a, b);
  return {
    cgroupQuotaCores: effective(user.cores, pool.cores),
    cgroupMemMaxGb: effective(user.ramGb, pool.ramGb),
    cgroupLimits: { user, pool },
    poolCpuIdle: poolIdle.trim() === "1",
    // File cache is already included in MemAvailable. Credit only anonymous and shared pool memory.
    poolRamUsedGb: Array.from(poolMemory.matchAll(/^(?:anon|shmem) (\d+)$/gm))
      .reduce((sum, m) => sum + Number(m[1]) / GIB, 0),
  };
}

export function readCgroupStatus({ root = CGROUP, uid = t3Account()?.uid ?? process.getuid?.(), pressureRoot = "/proc/pressure" } = {}) {
  const paths = cgroupPaths(root, uid);
  const limits = (dir) => parseCgroupLimits(read(path.join(dir, "cpu.max")), read(path.join(dir, "memory.max")));
  const poolRead = (name) => read(path.join(paths.pool, name));
  return {
    ...effectiveCgroupStatus(limits(paths.user), limits(paths.pool), poolRead("memory.stat"), poolRead("cpu.idle")),
    ...readPsi(root, pressureRoot),
  };
}

// Shared with the SSH runner, whose target need only have Bash and systemd.
export const USER_CGROUP = CGROUP + "/user.slice/user-";
export function ioDelegated(uid = process.getuid?.(), root = CGROUP) {
  return read(path.join(cgroupPaths(root, uid).manager, "cgroup.subtree_control")).split(/\s+/).includes("io");
}

export function poolSystemdArgs(limits, io = false) {
  // No CPU cap and no idle weight on the pool: both are reset (an empty assignment clears an older runtime value), and
  // seats and placement are the only throttle. RAM stays bounded.
  const props = [
    "CPUQuota=",
    "CPUWeight=",
    "MemoryMax=" + (limits.ramGb == null ? "infinity" : limits.ramGb + "G"),
  ];
  if (limits.memHighPct != null) props.push("MemoryHigh=" + Math.round(limits.memHighPct) + "%");
  if (io) props.push("IOWeight=" + limits.ioWeight);
  return {
    start: ["--user", "start", limits.slice],
    set: ["--user", "set-property", "--runtime", limits.slice, ...props],
    scope: ["--slice=" + limits.slice],
  };
}

const T3_WEIGHTS = ["CPUWeight=" + T3_WEIGHT, "IOWeight=" + T3_WEIGHT];
/**
 * sshd stays reachable when every core and the disk are saturated: its unit (the listener and every pre-auth child)
 * wins the CPU and the disk against its system.slice siblings, and the kernel never reclaims its memory into swap.
 * Weights and protection only, so an idle box gives builds every core as before.
 */
export const SSHD_UNIT = "ssh.service";
export const SSHD_PROPS = ["CPUWeight=10000", "IOWeight=10000", "MemoryMin=256M"];
export const GAME_SLICE_UNIT = "system-ark\\x2dmap.slice";
export const GAME_PROPS = ["CPUWeight=10000", "IOWeight=10000"];

/**
 * The build door (`compute-door` Blood binary, with `door.ts` kept as Bun fallback): builds that skip `compute run`
 * (plain ssh, agents' cargo, services) are moved by a root daemon into compute.slice, which sits beside system.slice
 * and user.slice at the ROOT of the cgroup tree with CPUWeight=idle, so they get every core nothing else wants and
 * yield to the maps, sshd, T3 and shells on every wakeup. A cgroup's idle flag only ranks it against its siblings,
 * which is why the pool has to be at the root (and why the user pool's parent, user@<uid>.service/compute.slice, is
 * made idle too: its only sibling that matters is app.slice, where t3.service runs). compute-builds.service holds the
 * delegated subtree the door writes into; stopping it kills every caught build.
 */
export const DOOR_SRC = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "door.ts");
export const DOOR_DEST = "/usr/local/lib/compute/door.ts";
export const DOOR_BIN_DEST = "/usr/local/bin/compute-door";
export const DOOR_BUN_EXEC = "/usr/local/bin/bun " + DOOR_DEST;
export const DOOR_UNITS = ["compute-door.service", "compute-builds.service"];

export function probeDoorBinary(bin) {
  if (!bin || !existsSync(bin)) return false;
  try {
    const out = execFileSync(bin, ["--version"], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] });
    return out.trim().startsWith("compute-door ");
  } catch {
    return false;
  }
}

/** Prefer a healthy staged/installed native Blood `compute-door` binary; fall back to Bun + `door.ts`. */
export function resolveDoorBinary({ home = "", env = process.env, dest = DOOR_BIN_DEST, probe = probeDoorBinary } = {}) {
  const candidates = [
    env?.COMPUTE_DOOR_BIN || "",
    home ? path.join(home, ".cache", "blood-bins", "compute-door") : "",
    dest,
  ];
  const seen = new Set();
  for (const cand of candidates) {
    if (!cand || seen.has(cand)) continue;
    seen.add(cand);
    if (probe(cand)) return { kind: "blood", src: cand, dest, execStart: dest };
  }
  return { kind: "bun", src: DOOR_SRC, dest: DOOR_DEST, execStart: DOOR_BUN_EXEC };
}

/** Atomically install the root-owned `compute-door` binary (temp file + rename avoids ETXTBSY while running). */
export function installDoorBinary(src, dest = DOOR_BIN_DEST) {
  mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp.${process.pid}`;
  try {
    copyFileSync(src, tmp);
    chmodSync(tmp, 0o755);
    renameSync(tmp, dest);
  } catch (err) {
    try { unlinkSync(tmp); } catch {}
    throw err;
  }
}

export function renderGuardUnits({ uid, io = false, cores = os.cpus().length, doorExecStart = DOOR_BIN_DEST }) {
  if (!Number.isSafeInteger(uid) || uid <= 0) throw new Error("A non-root T3 UID is required");
  const ceil = linuxSliceCeiling({ cores });
  const idle = (desc, ioWeight) => [
    "[Unit]", "Description=" + desc, "",
    "[Slice]",
    "CPUWeight=" + POOL_CPU_WEIGHT,
    "CPUQuota=" + ceil.cpuQuotaPct + "%",
    "MemoryHigh=" + ceil.memHighPct + "%",
    ...(ceil.memHighPct != null ? ["MemoryMax=" + Math.min(95, ceil.memHighPct + 5) + "%", "MemorySwapMax=0"] : []),
    ...(ioWeight ? ["IOWeight=" + POOL_IO_WEIGHT] : []),
    "",
  ].join("\n");
  return {
    ["/etc/systemd/system/user-" + uid + ".slice.d/50-compute-guard.conf"]: ["[Slice]", ...T3_WEIGHTS, ""].join("\n"),
    ["/etc/systemd/user/" + POOL_SLICE]: idle("Compute pool jobs", io),
    "/etc/systemd/user/compute.slice": idle("Compute pool (idle beside app.slice)", io),
    ["/etc/systemd/system/" + SSHD_UNIT + ".d/50-compute-guard.conf"]: ["[Service]", ...SSHD_PROPS, ""].join("\n"),
    ["/etc/systemd/system/" + GAME_SLICE_UNIT + ".d/50-compute-guard.conf"]: ["[Slice]", ...GAME_PROPS, ""].join("\n"),
    // The root cgroup always has the io controller, so the system pool always gets its IO weight.
    "/etc/systemd/system/compute.slice": idle("Builds on this box, idle beside system.slice and user.slice", true),
    ["/etc/systemd/system/" + POOL_SLICE]: idle("Builds the compute door caught", true),
    "/etc/systemd/system/compute-builds.service": [
      "[Unit]", "Description=Holds the build pool the compute door moves builds into", "",
      "[Service]", "Type=exec", "ExecStart=/usr/bin/sleep infinity", "Slice=" + POOL_SLICE, "Delegate=yes", "DelegateSubgroup=holder", "",
    ].join("\n"),
    "/etc/systemd/system/compute-door.service": [
      "[Unit]", "Description=compute door: every build on this box runs in the idle build pool", "Wants=compute-builds.service", "After=compute-builds.service", "",
      "[Service]", "ExecStart=" + doorExecStart, "Restart=always", "RestartSec=1", "",
      "[Install]", "WantedBy=multi-user.target", "",
    ].join("\n"),
  };
}

/** Durable 75% MemoryHigh / IOWeight=50 cgroup v2 slices + sshd protection for any Linux worker host (a fleet server, Boat, GCP); no CPU cap (seats and placement are the throttle). */
export function renderLinuxHostGuardUnits({ cores = os.cpus().length, io = true } = {}) {
  const ceil = linuxSliceCeiling({ cores });
  const sliceBody = (desc, withIo) => [
    "[Unit]", "Description=" + desc, "",
    "[Slice]",
    "MemoryHigh=" + ceil.memHighPct + "%",
    ...(withIo ? ["IOWeight=" + ceil.ioWeight] : []),
    "",
  ].join("\n");
  return {
    ["/etc/systemd/system/" + SSHD_UNIT + ".d/50-compute-guard.conf"]: ["[Service]", ...SSHD_PROPS, ""].join("\n"),
    "/etc/systemd/system/compute.slice": sliceBody("Compute worker (RAM bounded, no CPU cap)", true),
    ["/etc/systemd/system/" + POOL_SLICE]: sliceBody("Compute pool jobs (RAM bounded, no CPU cap)", true),
    "/etc/systemd/user/compute.slice": sliceBody("Compute user worker (RAM bounded, no CPU cap)", io),
    ["/etc/systemd/user/" + POOL_SLICE]: sliceBody("Compute user pool jobs (RAM bounded, no CPU cap)", io),
  };
}

/** Confirmed headless test-client / orphan patterns that should never survive inside an abandoned SSH session scope. */
export const ABANDONED_ZOMBIE_RE = /\b(?:Xvfb|mchyper-real-client|RealClientTest)\b/;
/** Daemons and live game servers that must NEVER be touched by abandoned-session cleanup. */
export const ABANDONED_KEEP_RE = /\b(?:kache-engine|deadbolt|compute-daemon|compute-worker|ShooterGameServer|ArkAscendedServer|ark-server|mchyper-server|t3\.service)\b/i;
export const ABANDONED_ZOMBIE_MIN_AGE_MS = 5 * 60_000;

/**
 * Pure filter: given a list of `{ scope, subState, ageMs, procs: [{ pid, cmd }] }` under the pool user's slice,
 * returns the zombie PIDs that live in `abandoned` session scopes older than `minAgeMs` and match ABANDONED_ZOMBIE_RE
 * without matching ABANDONED_KEEP_RE. Never touches active sessions, user services, or daemons/game servers.
 */
export function findAbandonedZombies(scopes = [], { minAgeMs = ABANDONED_ZOMBIE_MIN_AGE_MS } = {}) {
  const targets = [];
  for (const s of scopes) {
    if (!s?.scope || !/^session-\d+\.scope$/.test(s.scope)) continue;
    if (s.subState !== "abandoned") continue;
    if (s.ageMs != null && s.ageMs < minAgeMs) continue;
    for (const p of s.procs ?? []) {
      const cmd = String(p?.cmd ?? "");
      if (!p?.pid || !cmd) continue;
      if (ABANDONED_KEEP_RE.test(cmd)) continue;
      if (!ABANDONED_ZOMBIE_RE.test(cmd)) continue;
      targets.push({ scope: s.scope, pid: p.pid, cmd: cmd.slice(0, 140) });
    }
  }
  return targets;
}

/**
 * Inspect this user's own `session-*.scope` units on Linux and terminate confirmed abandoned test-client zombies
 * (e.g. orphaned `Xvfb` + `RealClientTest` JVMs from dead SSH sessions that otherwise pin the VPS's CPU for days).
 */
export function reapAbandonedZombies({ uid = process.getuid?.(), root = CGROUP, minAgeMs = ABANDONED_ZOMBIE_MIN_AGE_MS, nowMs = Date.now(), killFn = (pid) => process.kill(pid, "SIGTERM") } = {}) {
  if (process.platform !== "linux" || uid == null || uid === 0) return [];
  const userDir = path.join(root, "user.slice", `user-${uid}.slice`);
  let entries;
  try {
    entries = readdirSync(userDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const scopes = [];
  for (const d of entries) {
    if (!d.isDirectory() || !/^session-\d+\.scope$/.test(d.name)) continue;
    const scopeDir = path.join(userDir, d.name);
    let subState = "";
    try {
      subState = execFileSync("systemctl", ["show", "-p", "SubState", "--value", d.name], { encoding: "utf8", timeout: 1500, stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      continue;
    }
    if (subState !== "abandoned") continue;
    let ageMs = null;
    try {
      ageMs = Math.max(0, nowMs - statSync(scopeDir).ctimeMs);
    } catch {}
    const pids = read(path.join(scopeDir, "cgroup.procs")).split(/\s+/).map(Number).filter((n) => Number.isInteger(n) && n > 1);
    const procs = pids.map((pid) => {
      let cmd = "";
      try { cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0+/g, " ").trim(); } catch {}
      return { pid, cmd };
    });
    scopes.push({ scope: d.name, subState, ageMs, procs });
  }
  const targets = findAbandonedZombies(scopes, { minAgeMs });
  const reaped = [];
  for (const t of targets) {
    try {
      killFn(t.pid);
      reaped.push(t);
    } catch {}
  }
  return reaped;
}

/** What `vps-guard --status` says about the door: is it running, and which pools hold builds now. */
export function doorStatus({ active = "", mirrors = "" } = {}) {
  let pools = {};
  try { pools = JSON.parse(mirrors || "{}"); } catch { /* unreadable: report none */ }
  return { door: active.trim() || "unknown", pools: Object.entries(pools).map(([name, m]) => ({ name, origin: m.origin, moved: m.moved })) };
}

const USAGE = "Usage: compute vps-guard [--status | --dry-run | --apply]";

export async function vpsGuardCommand(args, { isVps, getLimits }) {
  const mode = args[0] ?? "--status";
  if (args.length > 1 || !["--status", "--dry-run", "--apply", "--help", "-h"].includes(mode)) {
    console.error(USAGE);
    return 2;
  }
  if (mode === "--help" || mode === "-h") {
    console.log(USAGE);
    return 0;
  }
  if (!isVps) {
    console.error("compute vps-guard runs locally on the VPS");
    return 2;
  }
  const t3 = t3Account();
  const uid = t3?.uid;
  const logins = passwdLogins();
  const printStatus = async () => {
    const before = readHostUsage({ logins });
    const cpu = await sampleLinuxCpuStatus(uid);
    const hostSplit = hostSplitBetween(before, readHostUsage({ logins }), os.cpus().length, { logins });
    let active = "";
    try { active = execFileSync("systemctl", ["is-active", DOOR_UNITS[0]], { encoding: "utf8" }); } catch (e) { active = String(e.stdout ?? ""); }
    const door = doorStatus({ active, mirrors: read("/run/compute-door/mirrors.json") });
    console.log(JSON.stringify({ uid, ...readCgroupStatus({ uid }), ...cpu, ...door, hostSplit }, null, 2));
  };
  if (mode === "--status") {
    await printStatus();
    return 0;
  }
  if (mode === "--apply" && process.getuid() !== 0) {
    console.error("compute vps-guard --apply requires root on the VPS");
    return 2;
  }
  const io = ioDelegated(uid);
  // The game host share (host-share.mjs): every login slice idle-weight but the game logins'.
  const games = gameUids(logins);
  const doorBin = resolveDoorBinary({ home: t3.home });
  const units = { ...renderGuardUnits({ uid, io, doorExecStart: doorBin.execStart }), ...renderHostShareUnits(games) };
  const pool = mode === "--apply" ? poolSystemdArgs(await getLimits(t3.home), io) : null;
  // Always keep a root-owned copy of door.ts alongside the Blood binary for instant rollback or fallback.
  units[DOOR_DEST] = readFileSync(DOOR_SRC, "utf8");
  for (const [file, body] of Object.entries(units)) {
    if (mode === "--apply") {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, body);
    }
    console.log(file === DOOR_DEST ? `${file} (${body.length} bytes from ${DOOR_SRC})` : file + "\n" + body);
  }
  if (doorBin.kind === "blood") {
    if (mode === "--apply" && path.resolve(doorBin.src) !== path.resolve(doorBin.dest)) {
      installDoorBinary(doorBin.src, doorBin.dest);
    }
    console.log(
      path.resolve(doorBin.src) === path.resolve(doorBin.dest)
        ? `${doorBin.dest} (existing Blood binary)`
        : `${doorBin.dest} (Blood binary from ${doorBin.src})`,
    );
  }
  if (pool) {
    const run = (cmd, runArgs) => execFileSync(cmd, runArgs, { stdio: "inherit" });
    const userCtl = (args) => run("runuser", ["-u", T3_USER, "--", "env", "XDG_RUNTIME_DIR=/run/user/" + uid, "systemctl", "--user", ...args]);
    run("systemctl", ["daemon-reload"]);
    run("systemctl", ["set-property", "--runtime", "user-" + uid + ".slice", ...T3_WEIGHTS, "CPUQuota=", "MemoryMax=infinity"]);
    run("systemctl", ["set-property", "--runtime", SSHD_UNIT, ...SSHD_PROPS]);
    run("systemctl", ["set-property", "--runtime", GAME_SLICE_UNIT, ...GAME_PROPS]);
    // Raise running ASA server services to match ark-map@* without restarting them.
    try {
      const asaOut = execFileSync("systemctl", ["list-units", "--type=service", "--state=running", "--no-legend", "--plain", "asa-*server*.service"], { encoding: "utf8" });
      for (const line of asaOut.split(/\r?\n/)) {
        const unit = line.trim().split(/\s+/)[0];
        if (unit) run("systemctl", ["set-property", "--runtime", unit, ...GAME_PROPS]);
      }
    } catch {}
    run("systemctl", ["enable", DOOR_UNITS[0]]);
    run("systemctl", ["restart", DOOR_UNITS[0]]); // pools live in compute-builds.service, so a restart drops no build
    userCtl(["daemon-reload"]);
    userCtl(["set-property", "--runtime", "compute.slice", "CPUWeight=" + POOL_CPU_WEIGHT]);
    userCtl(pool.start.slice(1));
    userCtl(pool.set.slice(1));
    // Running login slices take the new weight now, not at their next login (after the T3 weights above, so idle wins).
    for (const args of hostShareRuntimeArgs(listUserSlices(), games)) run("systemctl", args);
    await printStatus();
  }
  return 0;
}
