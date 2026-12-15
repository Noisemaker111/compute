// compute top: what is using a Linux box, from the kernel's own cgroup v2 accounting (cpu.stat, memory.current,
// memory.swap.current, io.stat, *.pressure) and /proc, never guesses. Grouped two ways:
//   logins: system.slice (services), and each user-<uid>.slice named by its login (/srv/<project> accounts)
//   units:  every .service / .scope, descending through user@<uid>.service so `systemd --user` units and
//           compute-pool job scopes show by name
// A live sample is two reads of the same counters over a window. The last hour comes from compute-daemon, which keeps
// one snapshot of the cumulative counters per minute in memory (its existing 1 s sampler takes every 60th tick).
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const CGROUP = "/sys/fs/cgroup";
const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
export const HISTORY_EVERY_TICKS = 60;
export const HISTORY_SNAPSHOTS = 61; // 60 one-minute gaps = the last hour
const BUILDS_HOLDER = "compute-builds.service"; // the build door's pool (door.ts): one child cgroup per origin

function read(file) {
  try { return readFileSync(file, "utf8"); } catch { return ""; }
}

/** usage_usec from cpu.stat, or null when the controller is off for that cgroup. */
export function parseCpuUsec(stat) {
  const m = /^usage_usec (\d+)$/m.exec(stat);
  return m ? Number(m[1]) : null;
}

/** Bytes read + written over all devices in an io.stat. */
export function parseIoBytes(stat) {
  let sum = 0, seen = false;
  for (const m of stat.matchAll(/\b[rw]bytes=(\d+)/g)) { sum += Number(m[1]); seen = true; }
  return seen ? sum : null;
}

export function parsePressure(text) {
  const m = /^some[ \t]+avg10=(\d+(?:\.\d+)?)/m.exec(text);
  return m ? Number(m[1]) : null;
}

const num = (s) => /^\d+$/.test(s.trim()) ? Number(s.trim()) : null;

/** Which login a cgroup belongs to: "system" for system.slice, the login of user-<uid>.slice, else the top dir. */
export function loginOf(rel, users = {}) {
  const top = rel.split("/")[0];
  if (top === "system.slice") return "system";
  if (top === "compute.slice") return "compute-pool"; // builds the door caught (door.ts), from any login
  const m = /^user\.slice\/user-(\d+)\.slice/.exec(rel);
  if (m) return users[m[1]] ?? "uid " + m[1];
  return top || "/";
}

/** Short unit label: systemd's escaped dashes undone, the user manager and slices folded away. */
export function unitLabel(rel) {
  const parts = rel.split("/");
  const leaf = parts[parts.length - 1].replace(/\\x2d/g, "-");
  const um = parts.findIndex((p) => /^user@\d+\.service$/.test(p));
  if (um >= 0 && um < parts.length - 1) return leaf + " (user)";
  if (parts.at(-2) === BUILDS_HOLDER) return leaf + " (pool)";
  return leaf;
}

/**
 * The cgroups worth a row: logins (system.slice and every user.slice/user-N.slice) and units (.service/.scope). A unit
 * is a leaf for this view; the one exception is user@N.service, which holds a login's whole `systemd --user` tree.
 */
export function walkCgroups(root = CGROUP, list = (dir) => readdirSync(dir, { withFileTypes: true })) {
  const dirs = (rel) => { try { return list(path.join(root, rel)).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return []; } };
  const top = dirs("");
  const logins = ["system.slice", ...dirs("user.slice").filter((n) => /^user-\d+\.slice$/.test(n)).map((n) => "user.slice/" + n), ...(top.includes("compute.slice") ? ["compute.slice"] : [])];
  const units = [];
  const visit = (rel, depth) => {
    for (const name of dirs(rel)) {
      const child = rel + "/" + name;
      // compute-builds.service holds one cgroup per origin the door took builds from; each is a row, its holder is not.
      if (rel.endsWith("/" + BUILDS_HOLDER)) { if (name !== "holder") units.push(child); }
      else if (/\.(service|scope)$/.test(name) && !/^user@\d+\.service$/.test(name) && name !== BUILDS_HOLDER) units.push(child);
      else if (depth < 8) visit(child, depth + 1);
    }
  };
  visit("system.slice", 1);
  visit("user.slice", 1);
  if (top.includes("compute.slice")) visit("compute.slice", 1);
  if (top.includes("init.scope")) units.push("init.scope");
  return { logins, units };
}

/** One read of a cgroup's cumulative counters plus its current memory. */
export function readCgroup(rel, root = CGROUP) {
  const dir = path.join(root, rel);
  return {
    cpuUsec: parseCpuUsec(read(path.join(dir, "cpu.stat"))),
    ioBytes: parseIoBytes(read(path.join(dir, "io.stat"))),
    mem: num(read(path.join(dir, "memory.current"))),
    swap: num(read(path.join(dir, "memory.swap.current"))),
    cpuPsi: parsePressure(read(path.join(dir, "cpu.pressure"))),
    memPsi: parsePressure(read(path.join(dir, "memory.pressure"))),
    weight: read(path.join(dir, "cpu.idle")).trim() === "1" ? "idle" : num(read(path.join(dir, "cpu.weight"))),
  };
}

export function readUsers(passwd = read("/etc/passwd")) {
  const users = {};
  for (const line of passwd.split("\n")) {
    const [name, , uid] = line.split(":");
    if (name && /^\d+$/.test(uid ?? "")) users[uid] = name;
  }
  return users;
}

/** Per-process CPU ticks and RSS from /proc/<pid>/stat (fields after the ")" of comm, which may hold spaces). */
export function parseProcStatLine(text) {
  const close = text.lastIndexOf(")");
  if (close < 0) return null;
  const comm = text.slice(text.indexOf("(") + 1, close);
  const f = text.slice(close + 2).split(" ");
  // f[0] is field 3 (state): utime=14, stime=15, rss=24 -> f[11], f[12], f[21]
  return { comm, state: f[0], ticks: Number(f[11]) + Number(f[12]), rssPages: Number(f[21]) };
}

export function readProcs(procRoot = "/proc") {
  const out = new Map();
  let pids;
  try { pids = readdirSync(procRoot).filter((p) => /^\d+$/.test(p)); } catch { return out; }
  for (const pid of pids) {
    const st = parseProcStatLine(read(path.join(procRoot, pid, "stat")));
    if (st) out.set(pid, st);
  }
  return out;
}

export function procDetail(pid, procRoot = "/proc") {
  const cg = /^0::(.*)$/m.exec(read(path.join(procRoot, pid, "cgroup")))?.[1] ?? "";
  const uid = /^Uid:\s+(\d+)/m.exec(read(path.join(procRoot, pid, "status")))?.[1];
  const cmd = read(path.join(procRoot, pid, "cmdline")).replace(/\0+$/, "").replace(/\0/g, " ");
  return { cgroup: cg.replace(/^\//, ""), uid, cmd };
}

/** Everything one window needs from the kernel. */
export function snapshot({ root = CGROUP, procRoot = "/proc", procs = true } = {}) {
  const { logins, units } = walkCgroups(root);
  const cg = {};
  for (const rel of [...logins, ...units]) cg[rel] = readCgroup(rel, root);
  return { t: Date.now(), logins, units, cg, procs: procs ? readProcs(procRoot) : null };
}

export function hostInfo(procRoot = "/proc") {
  const load = read(path.join(procRoot, "loadavg")).split(" ").slice(0, 3).map(Number);
  const mi = {};
  for (const m of read(path.join(procRoot, "meminfo")).matchAll(/^(\w+):\s+(\d+) kB/gm)) mi[m[1]] = Number(m[2]) * 1024;
  const psi = {};
  for (const r of ["cpu", "memory", "io"]) psi[r] = parsePressure(read(path.join(procRoot, "pressure", r)));
  const stat = read(path.join(procRoot, "stat"));
  const running = Number(/^procs_running (\d+)/m.exec(stat)?.[1] ?? NaN);
  const blocked = Number(/^procs_blocked (\d+)/m.exec(stat)?.[1] ?? NaN);
  return {
    load, running, blocked, psi,
    memTotal: mi.MemTotal ?? null, memAvailable: mi.MemAvailable ?? null,
    swapTotal: mi.SwapTotal ?? null, swapUsed: mi.SwapTotal != null ? mi.SwapTotal - (mi.SwapFree ?? 0) : null,
  };
}

/** Rates between two snapshots of the same cgroups: cores (1.0 = one CPU busy), IO bytes/s, memory now. */
export function cgroupRates(a, b, rels) {
  const secs = (b.t - a.t) / 1000;
  const rows = [];
  for (const rel of rels) {
    const x = a.cg[rel], y = b.cg[rel];
    if (!y) continue;
    const d = (k) => x && x[k] != null && y[k] != null && y[k] >= x[k] ? (y[k] - x[k]) : null;
    const cpu = d("cpuUsec"), io = d("ioBytes");
    rows.push({
      rel, cores: cpu == null || secs <= 0 ? null : cpu / 1e6 / secs, ioBps: io == null || secs <= 0 ? null : io / secs,
      mem: y.mem, swap: y.swap, cpuPsi: y.cpuPsi, memPsi: y.memPsi, weight: y.weight,
    });
  }
  return rows;
}

export function procRates(a, b, { hz = 100, pageSize = 4096, top = 12, detail = procDetail } = {}) {
  const secs = (b.t - a.t) / 1000;
  const rows = [];
  for (const [pid, y] of b.procs ?? []) {
    const x = a.procs?.get(pid);
    const ticks = x ? y.ticks - x.ticks : 0;
    rows.push({ pid: Number(pid), comm: y.comm, state: y.state, cores: secs > 0 ? ticks / hz / secs : 0, rss: y.rssPages * pageSize });
  }
  const busy = rows.filter((r) => r.cores > 0.01 || r.state === "D").sort((p, q) => q.cores - p.cores || q.rss - p.rss).slice(0, top);
  for (const r of busy) Object.assign(r, detail(String(r.pid)));
  return busy;
}

/** History ring kept by compute-daemon: cumulative counters only (rates come from differences), plus memory peaks. */
export function historySample(snap) {
  const cg = {};
  for (const rel of [...snap.logins, ...snap.units]) {
    const c = snap.cg[rel];
    cg[rel] = [c.cpuUsec, c.ioBytes, c.mem, c.swap];
  }
  return { t: snap.t, cg };
}

export function pushHistory(ring, sample, max = HISTORY_SNAPSHOTS) {
  ring.push(sample);
  while (ring.length > max) ring.shift();
  return ring;
}

/** Average cores and IO over the ring, and the peak memory any one snapshot saw. Units that came and went count too. */
export function historyRates(ring) {
  if (!ring?.length || ring.length < 2) return null;
  const first = ring[0], last = ring[ring.length - 1];
  const secs = (last.t - first.t) / 1000;
  const out = {};
  const rels = new Set(ring.flatMap((s) => Object.keys(s.cg)));
  for (const rel of rels) {
    let cpu = 0, io = 0, peakMem = 0, peakSwap = 0;
    for (let i = 1; i < ring.length; i++) {
      const x = ring[i - 1].cg[rel], y = ring[i].cg[rel];
      if (y) { peakMem = Math.max(peakMem, y[2] ?? 0); peakSwap = Math.max(peakSwap, y[3] ?? 0); }
      if (!y) continue;
      // A unit born inside the gap: count its whole counter; one restarted (counter went down): count from zero.
      const base = (k) => (x && x[k] != null && y[k] != null && y[k] >= x[k] ? x[k] : 0);
      if (y[0] != null) cpu += y[0] - base(0);
      if (y[1] != null) io += y[1] - base(1);
    }
    out[rel] = { cores: secs > 0 ? cpu / 1e6 / secs : null, ioBps: secs > 0 ? io / secs : null, peakMem, peakSwap };
  }
  return { secs, from: first.t, to: last.t, cg: out };
}

/** The whole report as data: what `--json` prints and what the text view formats. */
export function buildReport(a, b, { host, users, cores, history, hz, pageSize, detail } = {}) {
  const named = (rows, key) => rows.map((r) => ({ ...r, name: key(r.rel) }));
  const logins = named(cgroupRates(a, b, b.logins), (rel) => loginOf(rel, users));
  const units = named(cgroupRates(a, b, b.units), unitLabel).map((r) => ({ ...r, login: loginOf(r.rel, users) }));
  const hist = historyRates(history);
  const withHour = (rows) => rows.map((r) => ({ ...r, hour: hist?.cg[r.rel] ?? null }));
  return {
    windowSecs: (b.t - a.t) / 1000, cores, host,
    logins: withHour(logins).sort((p, q) => (q.cores ?? 0) - (p.cores ?? 0)),
    units: withHour(units),
    procs: procRates(a, b, { hz, pageSize, detail }),
    history: hist ? { secs: hist.secs, from: hist.from, to: hist.to } : null,
    // Why there is no hour view: the daemon did not answer, or it has not kept two minute-samples yet.
    historyNote: hist ? null : history == null ? "no hour history: compute-daemon did not answer on 127.0.0.1:3777"
      : `hour history starts once compute-daemon has 2 minute-samples (has ${history.length})`,
    hourUnits: hist ? Object.entries(hist.cg).filter(([rel]) => /\.(service|scope)$/.test(rel))
      .map(([rel, h]) => ({ rel, name: unitLabel(rel), login: loginOf(rel, users), ...h })) : [],
  };
}

const f1 = (x) => x == null ? "-" : x.toFixed(x >= 10 ? 0 : 1);
const gb = (x) => x == null ? "-" : (x / GIB).toFixed(1);
const mbs = (x) => x == null ? "-" : (x / MIB).toFixed(x >= 10 * MIB ? 0 : 1);
const pad = (s, n) => String(s).length >= n ? String(s).slice(0, n) : String(s).padEnd(n);
const lpad = (s, n) => String(s).padStart(n);

export function formatReport(r, { units = 12, label = "" } = {}) {
  const h = r.host;
  const pct = (c) => c == null || !r.cores ? "-" : Math.round(100 * c / r.cores) + "%";
  const busyCores = r.logins.reduce((s, x) => s + (x.cores ?? 0), 0);
  const lines = [];
  lines.push(`${label || "box"}: load ${h.load.map((x) => x.toFixed(1)).join(" ")} (${h.running} running, ${h.blocked} waiting on disk), CPU ${pct(busyCores)} of ${r.cores} cores` +
    `, RAM ${gb(h.memTotal - h.memAvailable)}/${gb(h.memTotal)} GB, swap ${gb(h.swapUsed)}/${gb(h.swapTotal)} GB` +
    `, pressure cpu ${f1(h.psi.cpu)} mem ${f1(h.psi.memory)} io ${f1(h.psi.io)}`);
  const hourHead = r.history ? `  ${lpad("1h cores", 8)} ${lpad("1h peak", 7)}` : "";
  const row = (name, x, extra = "") => `  ${pad(name, 34)} ${lpad(f1(x.cores), 5)} ${lpad(pct(x.cores), 5)} ${lpad(gb(x.mem), 6)} ${lpad(gb(x.swap), 5)} ${lpad(mbs(x.ioBps), 6)} ${lpad(f1(x.cpuPsi), 5)} ${lpad(x.weight ?? "-", 6)}` +
    (r.history ? `  ${lpad(f1(x.hour?.cores), 8)} ${lpad(gb(x.hour?.peakMem), 7)}` : "") + extra;
  const head = (title) => `  ${pad(title, 34)} ${lpad("cores", 5)} ${lpad("box", 5)} ${lpad("RAM", 6)} ${lpad("swap", 5)} ${lpad("IO MB/s", 6)} ${lpad("wait", 5)} ${lpad("weight", 6)}${hourHead}`;
  lines.push("", `By login (last ${f1(r.windowSecs)} s${r.history ? `, and the last ${Math.round(r.history.secs / 60)} min` : `; ${r.historyNote ?? "no hour history"}`})`, head("login"));
  for (const x of r.logins) lines.push(row(x.name, x));
  const top = [...r.units].sort((p, q) => (q.cores ?? 0) - (p.cores ?? 0) || (q.mem ?? 0) - (p.mem ?? 0)).slice(0, units);
  // Login first in a fixed column, so a long unit name is cut instead of the login.
  const unitName = (x) => `${pad(x.login, 8)} ${x.name}`;
  lines.push("", "Top units now", head(`${pad("login", 8)} unit`));
  for (const x of top) lines.push(row(unitName(x), x));
  if (r.history) {
    const hourTop = [...r.hourUnits].sort((p, q) => (q.cores ?? 0) - (p.cores ?? 0)).slice(0, units);
    lines.push("", `Top units over the last ${Math.round(r.history.secs / 60)} min`, `  ${pad(`${pad("login", 8)} unit`, 34)} ${lpad("cores", 5)} ${lpad("box", 5)} ${lpad("peak RAM", 8)} ${lpad("peak swap", 9)} ${lpad("IO MB/s", 7)}`);
    for (const u of hourTop) lines.push(`  ${pad(unitName(u), 34)} ${lpad(f1(u.cores), 5)} ${lpad(pct(u.cores), 5)} ${lpad(gb(u.peakMem), 8)} ${lpad(gb(u.peakSwap), 9)} ${lpad(mbs(u.ioBps), 7)}`);
  }
  lines.push("", "Top processes now", `  ${lpad("pid", 7)} ${lpad("cores", 5)} ${lpad("RSS GB", 6)} st ${pad("unit", 28)} command`);
  for (const p of r.procs) {
    lines.push(`  ${lpad(p.pid, 7)} ${lpad(f1(p.cores), 5)} ${lpad(gb(p.rss), 6)} ${pad(p.state, 2)} ${pad(unitLabel(p.cgroup || "?"), 28)} ${(p.cmd || p.comm).slice(0, 90)}`);
  }
  lines.push("", "cores = CPUs busy (1.0 = one core); wait = cpu pressure some avg10 inside that cgroup; weight = cpu.weight (idle = SCHED_IDLE pool)");
  return lines.join("\n");
}

const USAGE = `Usage: compute top [vps|<ssh-host>] [--window <s>] [--units <n>] [--json]
       compute top [start|stop|status|install|uninstall]        (the PC meter, Windows)
  What is using the box: per login and per systemd unit (CPU cores, RAM, swap, IO, CPU wait) from cgroup accounting,
  the busiest processes, and averages over the last hour from compute-daemon. On the VPS it reads the kernel directly;
  from another machine it runs itself there over ssh.
  On the Windows PC, bare \`compute top\` is the PC's last hour from its meter (compute-daemon on 127.0.0.1:3779): total
  CPU, agent work vs everything else, and the top process families (pc-top.mjs); \`compute top vps\` is the VPS.`;
const METER_VERBS = new Set(["start", "stop", "status", "install", "uninstall"]);

export function parseTopArgs(args) {
  const o = { host: null, window: 2, units: 12, json: false, help: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--json") o.json = true;
    else if (a === "--window") o.window = Number(args[++i]);
    else if (a === "--units") o.units = Number(args[++i]);
    else if (a === "-h" || a === "--help") o.help = true;
    else if (!a.startsWith("-") && o.host == null) o.host = a;
    else throw new Error("compute top: unknown argument " + a);
  }
  if (!(o.window > 0 && o.window <= 60)) throw new Error("compute top: --window is seconds, 0-60");
  if (!(o.units > 0)) throw new Error("compute top: --units must be a positive number");
  return o;
}

async function fetchHistory(port = Number(process.env.COMPUTE_DAEMON_PORT || "3777")) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/top-history`, { signal: AbortSignal.timeout(1500) });
    return res.ok ? (await res.json()).ring : null;
  } catch { return null; }
}

/** Reads this box. Exported for the daemon test and for `compute top` on the box itself. */
export async function localReport({ window = 2, cores, hz = 100, pageSize = 4096 } = {}) {
  const os = await import("node:os");
  const a = snapshot();
  const history = fetchHistory();
  await new Promise((r) => setTimeout(r, window * 1000)); // watch-run: ok — a rate is a delta of kernel counters over this window
  const b = snapshot();
  return buildReport(a, b, { host: hostInfo(), users: readUsers(), cores: cores ?? os.cpus().length, history: await history, hz, pageSize });
}

export async function topCommand(args, { isLinuxBox, sshHost, spawnSsh, platform = process.platform }) {
  let o;
  try { o = parseTopArgs(args); } catch (err) { console.error(err.message + "\n" + USAGE); return 2; }
  if (o.help) { console.log(USAGE); return 0; }
  if (platform === "win32" && (o.host == null || o.host === "pc" || METER_VERBS.has(o.host))) {
    const pc = await import("./pc-top.mjs");
    if (METER_VERBS.has(o.host)) return pc.pcMeterCommand(o.host);
    return pc.pcTopView({ json: o.json, units: o.units });
  }
  const local = o.host == null ? isLinuxBox : false;
  if (!local) {
    const host = o.host == null || o.host === "vps" ? sshHost : o.host;
    const remoteArgs = ["top", "--json", "--window", String(o.window)];
    const r = spawnSsh(host, remoteArgs);
    if (r.status !== 0) { process.stderr.write(r.stderr || ""); console.error(`compute top: ssh ${host} failed (exit ${r.status})`); return 1; }
    const report = JSON.parse(r.stdout);
    console.log(o.json ? JSON.stringify(report, null, 2) : formatReport(report, { units: o.units, label: o.host ?? "vps" }));
    return 0;
  }
  if (process.platform !== "linux") { console.error("compute top reads Linux cgroups; from here use: compute top vps"); return 2; }
  const report = await localReport({ window: o.window });
  console.log(o.json ? JSON.stringify(report) : formatReport(report, { units: o.units }));
  return 0;
}
