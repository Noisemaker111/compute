// Game host share: build-box is also the game host, so live ARK maps and OpenARK measurement testmaps
// come first for CPU at all times, and nothing else may take CPU from them (Jon, Dec 14: "it shouldnt be possible").
//
// Two halves:
//   1. Weights (renderHostShareUnits, installed by `compute vps-guard --apply`): every login slice (user-<uid>.slice) is
//      CPUWeight=idle by a `user-.slice.d` default, except the game logins (GAME_LOGINS: `ark`, whose user manager runs the
//      testmaps and parity runs), which keep normal weight. So T3, its agent shells and everything they start, MC Hyper's
//      Java servers, ssh shells and compute jobs only get CPU the maps and testmaps leave unused, and every wakeup of a
//      game task preempts them. Live maps (system.slice/system-ark\x2dmap.slice) and ASA (system.slice/asa-*server*) are
//      not touched: they sit in system.slice at normal weight, 10x user.slice already.
//   2. Admission (hostShareVerdict, used by place.mjs): the host is full for new heavy work when what the non-game (idle)
//      slices already use plus the request would pass the cores games, testmaps and system services leave. Measured from
//      cgroup cpu.stat usage over the daemon's rolling window, never from load average (idle-weight work raises load
//      without taking anything from a game). New heavy work then goes to Boat/GCP/Colab first.
//
// `compute status` and `compute vps-guard --status` show the split (game, measurement, system, idle cores; the busiest
// idle-slice units; whether each login slice really is idle) and what was moved off and where (decisions.jsonl).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const CGROUP = "/sys/fs/cgroup";
/** Logins whose whole slice is game work: `ark` runs OpenARK's testmaps (ark-test-*.service) and parity units. */
export const GAME_LOGINS = ["ark"];
/** Live game services in system.slice: the ARK map template slice and ASA server units. */
export const LIVE_GAME_RE = /^(?:system-ark\\x2dmap\.slice|asa-\S*server\S*\.service)$/;
/** Sorts after compute's 50-compute-guard.conf (CPUWeight=20) and set-property's 50-CPUWeight.conf, so it wins. */
export const HOST_SHARE_DROPIN = "60-compute-host-share.conf";
/** One core kept free for game wakeups and system services' bursts before non-game work counts as fitting. */
export const HOST_SHARE_HEADROOM_CORES = 1;
/** Seconds of history the share is judged over (the daemon samples once a second). */
export const HOST_SHARE_WINDOW_S = 10;

function read(file) {
  try { return readFileSync(file, "utf8").trim(); } catch { return ""; }
}
const usecOf = (stat) => {
  const m = /^usage_usec (\d+)$/m.exec(stat);
  return m ? Number(m[1]) : null;
};

/** uid -> login from /etc/passwd text. */
export function passwdLogins(text = read("/etc/passwd")) {
  const out = {};
  for (const line of text.split("\n")) {
    const [name, , uid] = line.split(":");
    if (name && /^\d+$/.test(uid ?? "")) out[uid] = name;
  }
  return out;
}

/** The drop-ins that make every login slice idle-weight except the game logins'. Paths are absolute on the host. */
export function renderHostShareUnits(gameUids) {
  const units = {
    [`/etc/systemd/system/user-.slice.d/${HOST_SHARE_DROPIN}`]: [
      "# compute host share: every login is idle-weight beside the game logins (compute-pool/host-share.mjs)", "[Slice]", "CPUWeight=idle", "",
    ].join("\n"),
  };
  for (const uid of gameUids) {
    if (!Number.isSafeInteger(uid) || uid <= 0) throw new Error(`game login uid ${uid} is not a non-root uid`);
    units[`/etc/systemd/system/user-${uid}.slice.d/${HOST_SHARE_DROPIN}`] = [
      "# compute host share: a game login (testmaps, parity) keeps normal weight", "[Slice]", "CPUWeight=100", "",
    ].join("\n");
  }
  return units;
}

/** Login slices running now (user-<uid>.slice under user.slice). */
export function listUserSlices(root = CGROUP) {
  try { return readdirSync(path.posix.join(root, "user.slice")).filter((n) => /^user-\d+\.slice$/.test(n)); } catch { return []; }
}

/** `systemctl` args that give running non-game login slices the idle weight at once (the drop-ins cover new logins). */
export function hostShareRuntimeArgs(slices, gameUidList) {
  const games = new Set(gameUidList.map((u) => `user-${u}.slice`));
  return slices.filter((s) => !games.has(s)).map((s) => ["set-property", "--runtime", s, "CPUWeight=idle"]);
}

/** The game logins' uids on this host. */
export function gameUids(logins = passwdLogins()) {
  return Object.entries(logins).filter(([, name]) => GAME_LOGINS.includes(name)).map(([uid]) => Number(uid));
}

/** Leaf cgroups under dir (depth-limited), with their usage_usec. A leaf is a dir with no child dirs that hold processes. */
function leaves(fs, dir, rel, depth, out) {
  let kids = [];
  try { kids = fs.readdir(dir).filter((n) => /\.(?:slice|service|scope)$/.test(n)); } catch { return; }
  if (!kids.length || depth <= 0) {
    const u = usecOf(fs.read(path.posix.join(dir, "cpu.stat")));
    if (u != null) out[rel] = u;
    return;
  }
  for (const k of kids) leaves(fs, path.posix.join(dir, k), rel + "/" + k, depth - 1, out);
}

const realFs = {
  read: (f) => read(f),
  readdir: (d) => readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name),
};

/**
 * One reading of every class's CPU counter (usage_usec) and of the units inside the game and idle slices.
 * classes: game (live maps, ASA), measure (game logins: testmaps, parity), system (the rest of system.slice),
 * idle (every other login slice and compute.slice, the door's root idle pool).
 */
export function readHostUsage({ root = CGROUP, logins = passwdLogins(), fs = realFs, units = true } = {}) {
  const at = (rel) => path.posix.join(root, rel);
  const classes = { game: 0, measure: 0, system: 0, idle: 0 };
  const unitUsec = {};
  const slices = [];
  const unitKind = {};
  const sysTotal = usecOf(fs.read(at("system.slice/cpu.stat")));
  let sysGame = 0;
  let sysKids = [];
  try { sysKids = fs.readdir(at("system.slice")); } catch {}
  for (const k of sysKids) {
    if (!LIVE_GAME_RE.test(k)) continue;
    sysGame += usecOf(fs.read(at(`system.slice/${k}/cpu.stat`))) ?? 0;
    if (units) {
      const out = {};
      leaves(fs, at(`system.slice/${k}`), `system.slice/${k}`, 1, out);
      for (const [u, v] of Object.entries(out)) { unitUsec[u] = v; unitKind[u] = "game"; }
    }
  }
  classes.game = sysGame;
  classes.system = Math.max(0, (sysTotal ?? 0) - sysGame);
  let userKids = [];
  try { userKids = fs.readdir(at("user.slice")); } catch {}
  for (const k of userKids) {
    const m = /^user-(\d+)\.slice$/.exec(k);
    if (!m) continue;
    const login = logins[m[1]] ?? `uid${m[1]}`;
    const kind = GAME_LOGINS.includes(login) ? "measure" : "idle";
    const dir = at(`user.slice/${k}`);
    classes[kind] += usecOf(fs.read(path.posix.join(dir, "cpu.stat"))) ?? 0;
    slices.push({ slice: k, login, kind, idle: fs.read(path.posix.join(dir, "cpu.idle")) === "1", weight: fs.read(path.posix.join(dir, "cpu.weight")) || null });
    if (units) {
      const out = {};
      // user-<uid>.slice/user@<uid>.service/app.slice/<unit> and deeper agent scopes; sessions sit at depth 1.
      leaves(fs, dir, `user.slice/${k}`, 6, out);
      for (const [u, v] of Object.entries(out)) { unitUsec[u] = v; unitKind[u] = kind; }
    }
  }
  const pool = usecOf(fs.read(at("compute.slice/cpu.stat")));
  if (pool != null) {
    classes.idle += pool;
    slices.push({ slice: "compute.slice", login: "compute door", kind: "idle", idle: fs.read(at("compute.slice/cpu.idle")) === "1", weight: fs.read(at("compute.slice/cpu.weight")) || null });
    if (units) {
      const out = {};
      leaves(fs, at("compute.slice"), "compute.slice", 4, out);
      for (const [u, v] of Object.entries(out)) { unitUsec[u] = v; unitKind[u] = "idle"; }
    }
  }
  return { ms: performance.now(), classes, slices, unitUsec, unitKind, present: sysTotal != null };
}

const round1 = (x) => Math.round(x * 10) / 10;
/** A readable unit name: the last path part, with its login for user units. */
export function unitLabel(rel, logins = {}) {
  const login = /user-(\d+)\.slice/.exec(rel)?.[1];
  const leaf = rel.split("/").at(-1).replace(/\\x2d/g, "-");
  return login ? `${logins[login] ?? `uid${login}`}:${leaf}` : leaf;
}

/** Cores each class used between two readings, and the busiest units of the game, measurement and idle classes. */
export function hostSplitBetween(before, after, cores, { logins = {}, top = 6 } = {}) {
  const sec = (after.ms - before.ms) / 1000;
  if (!before.present || !after.present || !(sec > 0)) return null;
  const c = (a, b) => (a == null || b == null || b < a ? 0 : (b - a) / 1e6 / sec);
  const split = { cores, windowS: round1(sec) };
  for (const k of ["game", "measure", "system", "idle"]) split[k + "Cores"] = round1(c(before.classes[k], after.classes[k]));
  const used = [];
  for (const [u, v] of Object.entries(after.unitUsec ?? {})) {
    const x = c(before.unitUsec?.[u], v);
    if (x >= 0.05) used.push({ unit: unitLabel(u, logins), kind: after.unitKind[u], cores: round1(x) });
  }
  used.sort((a, b) => b.cores - a.cores);
  for (const kind of ["game", "measure", "idle"]) split[kind + "Units"] = used.filter((u) => u.kind === kind).slice(0, top).map(({ unit, cores }) => ({ unit, cores }));
  split.slices = after.slices;
  split.notIdle = after.slices.filter((s) => s.kind === "idle" && !s.idle).map((s) => s.slice);
  return split;
}

/** Cores non-game work may use: what games, testmaps and system services leave, less the headroom. */
export function hostShareCores(split) {
  return Math.max(0, round1(split.cores - split.gameCores - split.measureCores - split.systemCores - HOST_SHARE_HEADROOM_CORES));
}

/**
 * Whether new non-game work of reqCores fits the game host's share. Returns { full, share, reason }. A host with no
 * reading (older daemon, not Linux) returns null: the caller keeps its other checks.
 */
export function hostShareVerdict(split, reqCores) {
  if (!split || split.gameCores == null) return null;
  const share = hostShareCores(split);
  const full = split.idleCores + reqCores > share;
  const parts = `game ${split.gameCores} + measurement ${split.measureCores} + system ${split.systemCores} of ${split.cores} cores, ${HOST_SHARE_HEADROOM_CORES} kept free`;
  return {
    full,
    share,
    reason: full
      ? `game host share full: non-game work ${split.idleCores} + ${reqCores} requested > ${share} cores left (${parts})`
      : `game host share: non-game work ${split.idleCores} + ${reqCores} requested fits ${share} cores left (${parts})`,
  };
}

/**
 * A rolling window of readings (the daemon pushes one a second): split over the oldest reading still within windowS.
 * Keeps memory bounded to the window.
 */
export function rollingSplit(window, reading, cores, { windowS = HOST_SHARE_WINDOW_S, logins } = {}) {
  window.push(reading);
  while (window.length > 2 && reading.ms - window[1].ms >= windowS * 1000) window.shift();
  return window.length < 2 ? null : hostSplitBetween(window[0], reading, cores, { logins });
}

/** The daemon's last verdict for a 1-core job, for readers that must not sample (the agent shell hook). */
export const HOST_SHARE_STATE = "host-share.json";
/** A verdict older than this is no answer: the daemon is down, so nothing is moved on its word. */
export const HOST_SHARE_STALE_MS = 30_000;

/** What the daemon writes each time `full` flips, and every 10 s, so a reader can tell it is fresh. */
export function hostShareState(split, now = Date.now()) {
  const v = hostShareVerdict(split, 1);
  return v ? { at: now, full: v.full, share: v.share, idleCores: split.idleCores, reason: v.reason } : null;
}

/** Why heavy work should leave this host now (its game share is full), else null; null when the file is stale or missing. */
export function readHostShareFull(file, now = Date.now()) {
  let s;
  try { s = JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
  return s?.full && now - Number(s.at) < HOST_SHARE_STALE_MS ? String(s.reason) : null;
}

/** Jobs placed away from this host because its game share was full: newest first, from decisions.jsonl. */
export function movedOff(file, limit = 5) {
  if (!file || !existsSync(file)) return [];
  const out = [];
  const lines = read(file).split("\n");
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
    let d;
    try { d = JSON.parse(lines[i]); } catch { continue; }
    const why = (d.passed ?? []).find((n) => /game host share full/.test(n));
    if (!why || !d.chosen || /^vps\b/.test(d.chosen)) continue;
    out.push({ ts: d.ts, id: d.id, cmd: String(d.cmd ?? "").slice(0, 80), to: d.chosen, why });
  }
  return out;
}

/** Plain lines for `compute status`. */
export function hostShareLines(split, moved = []) {
  if (!split) return [];
  const v = hostShareVerdict(split, 0);
  const units = (list) => list?.length ? list.map((u) => `${u.unit} ${u.cores}`).join(", ") : "none";
  const lines = [
    `  Host split (${split.windowS} s): game ${split.gameCores} | measurement ${split.measureCores} | system ${split.systemCores} | idle slice ${split.idleCores} of ${split.cores} cores; non-game share ${v.share} cores${v.full ? " (FULL: new heavy work goes to Boat/GCP/Colab)" : ""}`,
    `    game: ${units(split.gameUnits)}`,
    `    measurement: ${units(split.measureUnits)}`,
    `    idle slice: ${units(split.idleUnits)}`,
  ];
  if (split.notIdle?.length) lines.push(`    NOT idle-weight yet: ${split.notIdle.join(", ")} (run: sudo compute vps-guard --apply)`);
  for (const m of moved) lines.push(`    moved off: ${m.id} \`${m.cmd}\` -> ${m.to} at ${m.ts}`);
  return lines;
}
