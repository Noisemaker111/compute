// fleet-load — one small file anyone can read for "how busy is the fleet right now", with no ssh and no PowerShell:
//
//   ~/.compute-fleet/fleet-load.json (COMPUTE_STATE_DIR moves it)
//   {
//     at,                         // ms epoch of the last write (the daemon rewrites it with host-load.json, every 5 s)
//     pc: { cpuPct, cores, game, gameCpuPct, targetPct, at },
//                                 // whole-PC CPU % over the last tick; game = name of Jon's running game or null (a known
//                                 // game exe not started by an agent); gameCpuPct = that game's share of the whole PC
//                                 // over the last closed minute; targetPct = the whole-PC target compute places against
//     runners: [{ name, cores, busyPct, doorBusyPct, afterBusyPct, load1, load5, loadPct, state, at, error }],
//                                 // each door runner (~/.door/config.json runners). busyPct: the CPU really in use over 1 s
//                                 // (/proc/stat), doorBusyPct on the door's cores, afterBusyPct on the after-land fence's
//                                 // (door.mjs corePlan: the first quarter of the cores). Read these, not loadPct: the fence
//                                 // queues ~30 runnable tasks on 3 cores, so load1 read 120-330% while the door's 9 cores
//                                 // sat idle (12:12Z). load1/load5 and loadPct (load1/cores as %) stay for the record;
//                                 // state ("up", or Boat's "idle"/"stopped"..., where load1 is 0 and nothing runs),
//                                 // sampled at most once a minute (daemon-timers.mjs "runner load"), async, never on the tick
//     runnersAt                   // when the runner sample finished
//   }
//
// Why: Ops' 10-minute sweep sets how many workers may run from Jon's PC load and the runners' load, and logs the night
// for the morning digest. Reading two numbers must cost nothing on the PC, so the daemon (which already samples the
// PC every 5 s for placement) writes them here instead of each reader spawning ssh or PowerShell.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { statePath } from "./state-dir.mjs";

export const FLEET_LOAD_STATE = "fleet-load.json";
export const BOAT_STATUS_STATE = "boat-status.json";

/** Lightweight summary of Boat sandboxes and plan hours from the cached boat-status.json (zero spawns). */
export function readBoatSummary(file = statePath(BOAT_STATUS_STATE)) {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    const boat = raw?.boat;
    if (!boat || !Array.isArray(boat.sandboxes)) return null;
    const idleLarge = boat.sandboxes.filter((s) => s.state === "idle" && s.type === "large").length;
    const idleDefault = boat.sandboxes.filter((s) => s.state === "idle" && s.type === "default").length;
    const busyCount = boat.sandboxes.filter((s) => s.state === "running" || s.state === "cloning" || s.state === "provisioned").length;
    return {
      readAt: raw.readAt ?? null,
      total: boat.sandboxes.length,
      idleLarge,
      idleDefault,
      busyCount,
      planHoursLeft: Number.isFinite(Number(boat.planHoursLeft)) ? Number(boat.planHoursLeft) : null,
    };
  } catch {
    return null;
  }
}

/** Game executables (lowercase) Jon plays; the same list pc-probe.cs keeps in KnownGames. */
export const KNOWN_GAMES = new Set([
  "marathon.exe", "shootergame.exe", "factorio.exe", "subnautica2.exe", "subnautica.exe",
  "borderlands2.exe", "rob run.exe", "simulator.exe", "cs2.exe",
  "valorant-win64-shipping.exe", "eldenring.exe", "helldivers2.exe",
]);

/** Jon's running game from a PcMeter's process table: a known game exe that no agent started. */
export function ownerGame(meter) {
  for (const p of meter?.procs?.values?.() ?? []) {
    if (KNOWN_GAMES.has(String(p.name).toLowerCase()) && !p.agent) return p.name;
  }
  return null;
}

/** The game's share of the whole PC (%) over the meter's last closed minute, or null. */
export function gameCpuPct(meter, game) {
  const b = meter?.ring?.at?.(-1);
  if (!game || !b || !b.secs || !meter.cores) return null;
  const f = b.fam?.[String(game).toLowerCase().replace(/\.exe$/, "")];
  if (!f) return 0;
  return Math.round(((f[0] + f[1]) / (b.secs * meter.cores)) * 100);
}

/** Door runners from ~/.door/config.json (`runners`, else `runner`). */
export function doorRunners(file = path.join(os.homedir(), ".door", "config.json")) {
  try {
    const c = JSON.parse(readFileSync(file, "utf8"));
    const list = Array.isArray(c.runners) ? c.runners : c.runner ? [c.runner] : [];
    return list.map(String).filter(Boolean);
  } catch {
    return [];
  }
}

/** The door's core plan (door.mjs corePlan): the after-land fence on the first quarter of the cores, the door on the rest. */
export function corePlan(cores) {
  if (!(cores >= 2)) return null;
  const k = Math.max(1, Math.floor(cores / 4));
  return { after: Array.from({ length: k }, (_, i) => i), door: Array.from({ length: cores - k }, (_, i) => k + i) };
}

const cpuLines = (lines) => {
  const m = new Map();
  for (const l of lines) {
    const f = /^cpu(\d+)\s+(.*)$/.exec(l.trim());
    if (!f) continue;
    const v = f[2].split(/\s+/).map(Number);
    const total = v.slice(0, 8).reduce((a, b) => a + (b || 0), 0);
    m.set(Number(f[1]), { total, idle: (v[3] || 0) + (v[4] || 0) });
  }
  return m;
};

/** Busy % of `cpus` between two /proc/stat cpuN snapshots, or null. */
const busyOf = (a, b, cpus) => {
  let busy = 0;
  let all = 0;
  for (const c of cpus) {
    const x = a.get(c);
    const y = b.get(c);
    if (!x || !y) return null;
    all += y.total - x.total;
    busy += y.total - x.total - (y.idle - x.idle);
  }
  return all > 0 ? Math.round((busy / all) * 100) : null;
};

/** `LOAD_CMD` output -> { cores, load1, load5, busyPct, doorBusyPct, afterBusyPct } (busy fields null without /proc/stat). */
export function parseLoad(text) {
  const lines = String(text).trim().split(/\r?\n/);
  const [load1, load5] = String(lines[1] ?? "").split(/\s+/).map(Number);
  const split = lines.indexOf("--");
  const a = cpuLines(split > 0 ? lines.slice(2, split) : []);
  const b = cpuLines(split > 0 ? lines.slice(split + 1) : []);
  // The box's cores are its /proc/stat cpuN lines when there are any: `nproc` counts only this shell's affinity, and the
  // door's runner guard pins an untagged ssh shell to the after-land cores (2026-12-21: a 12-core runner read 3 cores,
  // 878% load, and its "door" busy % was the after-land fence's).
  const cores = a.size || Number(lines[0]);
  if (!Number.isFinite(cores) || cores <= 0 || !Number.isFinite(load1)) return null;
  const plan = corePlan(cores);
  const all = Array.from({ length: cores }, (_, i) => i);
  return {
    cores, load1, load5: Number.isFinite(load5) ? load5 : null,
    busyPct: busyOf(a, b, all), doorBusyPct: plan ? busyOf(a, b, plan.door) : null, afterBusyPct: plan ? busyOf(a, b, plan.after) : null,
  };
}

const runOut = (bin, args, timeoutMs, spawnImpl = spawn) =>
  new Promise((resolve) => {
    let out = "";
    let err = "";
    let child;
    try {
      child = spawnImpl(bin, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, BOAT_NO_UPDATE: "1" } });
    } catch (e) {
      return resolve({ code: -1, out: "", err: String(e.message) });
    }
    const t = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => (err += e.message));
    child.on("close", (code) => {
      clearTimeout(t);
      resolve({ code, out, err });
    });
  });

const LOAD_CMD = "nproc --all; cat /proc/loadavg; grep '^cpu[0-9]' /proc/stat; echo --; sleep 1; grep '^cpu[0-9]' /proc/stat";
export const boatBin = () => process.env.DOOR_BOAT || [path.join(os.homedir(), ".ascii", "bin", process.platform === "win32" ? "boat.exe" : "boat")].find((p) => existsSync(p)) || "boat";

/** One runner's load. ssh alias: one ssh. "boat:<name>": one `boat list`; one `boat ssh` only when the box is running. */
export async function sampleRunner(spec, { run = runOut } = {}) {
  const at = Date.now();
  if (!spec.startsWith("boat:")) {
    const r = await run("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", spec, LOAD_CMD], 20_000);
    const l = r.code === 0 ? parseLoad(r.out) : null;
    return l ? { name: spec, ...l, loadPct: Math.round((l.load1 / l.cores) * 100), state: "up", at, error: null } : { name: spec, cores: null, load1: null, loadPct: null, state: "unreachable", at, error: (r.err || `exit ${r.code}`).trim().slice(0, 160) };
  }
  const name = spec.slice(5);
  // Stopped boxes too (the door's reachRunner does the same): plain `boat list` shows only running ones, so a stopped
  // door-runner read "missing" here and Ops counted a runner the door would resume as gone.
  const ls = await run(boatBin(), ["list", "--filter", "rsp", "--json"], 30_000);
  let box = null;
  try {
    const named = (JSON.parse(ls.out).sandboxes ?? []).filter((s) => s.name === name);
    box = named.find((s) => /^(?:ready|idle|running)$/.test(s.state)) ?? named[0] ?? null;
  } catch {}
  if (!box) return { name: spec, cores: null, load1: null, loadPct: null, state: "missing", at, error: (ls.err || "no sandbox by that name").trim().slice(0, 160) };
  if (box.state !== "running") return { name: spec, cores: box.vcpu ?? null, load1: 0, load5: 0, loadPct: 0, busyPct: 0, doorBusyPct: 0, afterBusyPct: 0, state: box.state, at, error: null };
  const r = await run(boatBin(), ["ssh", box.id, LOAD_CMD], 30_000);
  const l = r.code === 0 ? parseLoad(r.out) : null;
  return l ? { name: spec, ...l, loadPct: Math.round((l.load1 / l.cores) * 100), state: "up", at, error: null } : { name: spec, cores: box.vcpu ?? null, load1: null, loadPct: null, state: "unreachable", at, error: (r.err || `exit ${r.code}`).trim().slice(0, 160) };
}

/** The writer the daemon holds: pc() on every host-load write, runners() at most every `runnerEveryMs`. */
export function fleetLoadWriter({ file = statePath(FLEET_LOAD_STATE), boatFile = statePath(BOAT_STATUS_STATE), runners = doorRunners, sample = sampleRunner, runnerEveryMs = 600_000, now = Date.now } = {}) {
  let pc = null;
  let runnerRows = [];
  let runnersAt = null;
  let boat = null;
  let lastSampleStart = 0;
  let sampling = null;
  const write = () => {
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ at: now(), pc, boat, runners: runnerRows, runnersAt }));
      renameSync(tmp, file);
    } catch {} // a state file must never stop the daemon
  };
  const sampleRunners = () => {
    if (sampling || now() - lastSampleStart < runnerEveryMs) return sampling;
    lastSampleStart = now();
    sampling = Promise.all(runners().map((r) => sample(r).catch((e) => ({ name: r, state: "error", error: String(e?.message ?? e), at: now() }))))
      .then((rows) => {
        runnerRows = rows;
        runnersAt = now();
        write();
      })
      .finally(() => (sampling = null));
    return sampling;
  };
  return {
    /** pc: { cpuPct, cores, game, gameCpuPct, targetPct, guardCpuPct?, guardCapPct?, guardProcs?, guardAffinityMask? } */
    pc(next) {
      pc = { ...next, at: now() };
      boat = readBoatSummary(boatFile);
      write();
      sampleRunners();
    },
    sampleRunners,
    get state() {
      return { pc, boat, runners: runnerRows, runnersAt };
    },
  };
}

/** The PC part of fleet-load.json when it is under `staleMs` old, else null (the daemon is down: a broken measurement). */
export function readFleetPc(file = statePath(FLEET_LOAD_STATE), { now = Date.now(), staleMs = 15_000 } = {}) {
  try {
    const f = JSON.parse(readFileSync(file, "utf8"));
    return f?.pc && typeof f.pc.at === "number" && now - f.pc.at <= staleMs ? f.pc : null;
  } catch {
    return null;
  }
}

/**
 * The meter died (pc-meter-supervisor.mjs): `pc` becomes null and `meterDown` says when and why, so a reader of the
 * file sees "unknown" at once rather than the last reading. Runner rows stay with their own `runnersAt`. The next
 * meter's first write replaces the whole file. Never throws.
 */
export function markPcDown(file = statePath(FLEET_LOAD_STATE), down) {
  try {
    const f = JSON.parse(readFileSync(file, "utf8"));
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ ...f, pc: null, meterDown: down }));
    renameSync(tmp, file);
  } catch {}
}

export const PC_MINUTES_LOG = "pc-minutes.jsonl";
export const PC_MINUTES_MAX_BYTES = 8 << 20; // ~40 days at ~150 bytes a minute; one old file kept

/**
 * One line per closed PC-meter minute: { t, cpuPct, agentPct, game, gamePct, defenderPct, top }, so a window with Jon's game running is
 * on record whenever it happens (the meter's own ring forgets after an hour). defenderPct is Defender (MsMpEng) as a share of
 * the whole PC, and top the 5 busiest process families in CPU-s: an hour of Defender and of who used the PC survives a
 * meter restart, which the ring does not. Returns a function the daemon calls on each tick; it writes only when a new
 * minute has closed.
 */
export function pcMinuteLogger(meter, { file = statePath(PC_MINUTES_LOG), maxBytes = PC_MINUTES_MAX_BYTES, gameOf = ownerGame } = {}) {
  let lastT0 = meter?.ring?.at?.(-1)?.t0 ?? null;
  return () => {
    const b = meter?.ring?.at?.(-1);
    if (!b || b.t0 === lastT0 || !b.secs || !meter.cores) return null;
    lastT0 = b.t0;
    const pct = (s) => Math.round((s / (b.secs * meter.cores)) * 1000) / 10;
    const game = gameOf(meter);
    const g = game ? b.fam?.[String(game).toLowerCase().replace(/\.exe$/, "")] : null;
    const famS = Object.entries(b.fam ?? {}).map(([k, f]) => [k, Math.round((f[0] + f[1]) * 10) / 10]);
    const def = famS.find(([k]) => k === "msmpeng");
    const top = Object.fromEntries(famS.sort((x, y) => y[1] - x[1]).slice(0, 5));
    const ioRows = Object.entries(b.fam ?? {})
      .map(([k, f]) => [k, f[3] ?? 0, f[4] ?? 0])
      .filter(([, rb, wb]) => rb + wb > 0)
      .sort((x, y) => (y[1] + y[2]) - (x[1] + x[2]))
      .slice(0, 3);
    const toGBd = (bytes) => Math.round(((bytes * 86400) / b.secs / (1024 ** 3)) * 10) / 10;
    const row = {
      t: new Date(b.t1).toISOString(),
      cpuPct: pct(b.busyS),
      agentPct: pct(b.agentS),
      game,
      gamePct: g ? pct(g[0] + g[1]) : null,
      defenderPct: def ? pct(def[1]) : 0,
      top,
      ...(ioRows.length ? { topIo: Object.fromEntries(ioRows.map(([k, rb, wb]) => [k, { rGBd: toGBd(rb), wGBd: toGBd(wb) }])) } : {}),
    };
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      try {
        if (statSync(file).size > maxBytes) renameSync(file, `${file}.1`);
      } catch {}
      appendFileSync(file, JSON.stringify(row) + "\n");
    } catch {} // a log must never stop the daemon
    return row;
  };
}
