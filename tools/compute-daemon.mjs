#!/usr/bin/env node
/**
 * compute-daemon — the Linux box's loopback answer for placement and `compute status` (127.0.0.1:3777).
 *
 * GET /box: what a job needs to decide on this box, with no process spawned (a few ms): load, CPU % (from a 1 s
 *   sampler), RAM, disk, pool cgroup use and limits, pressure, and in `fleet` the two facts the hub owns, kept current by
 *   the hub's own pushes, so no job has to ask the hub before its command starts:
 *   - limits: this box's sliders, read live from the fleet worker on this box (compute-worker's local control API; the
 *     hub pushes every slider change to that worker). limitsLive is false while the worker is not connected to the hub.
 *   - routing: the owner's routing order, from one hub socket this daemon holds (/ws/dashboard: the hub pushes `routing`
 *     on every change; it is read once with GET /api/routing each time the socket opens). routingLive is false while
 *     that socket is down.
 *   The box-lease holder reads /box in the same hop as the vps lease (compute-pool/box-lease.mjs).
 * GET /top-history: one snapshot of every cgroup's cumulative CPU/IO counters and memory per minute for the last hour
 *   (compute-pool/top.mjs; `compute top` turns two ends of it into averages). Memory only, taken by the 1 s sampler.
 * GET /status: /box plus game servers, the T3 service, busy processes and T3 threads (these spawn; `compute status`).
 * On Windows it is the PC meter instead (mainWin): the last hour of CPU by process family and agent work, on 127.0.0.1:3779.
 *
 * Running pool jobs are leases (box-lease.mjs on this box, reported to the fleet hub); this daemon keeps no ledger.
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statfsSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { getGuardPolicy, getRouting, loadHubConfig, postGuardMetrics, serviceTokenHeaders } from "./compute-pool/hub.mjs";
import { daemonServer, ownerRoute } from "./compute-pool/owner-watch.mjs";
import { runJobs } from "./compute-pool/run-jobs.mjs";
import { meterRuntimeFile, PC_DAEMON_PORT, PcMeter, startProbe } from "./compute-pool/pc-top.mjs";
import { HISTORY_EVERY_TICKS, historySample, pushHistory, snapshot } from "./compute-pool/top.mjs";
import { timer } from "./compute-pool/daemon-timers.mjs";
import { cpuStatusBetween, GAME_SERVICE_ARGS, parseGameServices, readCgroupStatus, readLinuxCpuSample, reapAbandonedZombies } from "./compute-pool/vps-guard.mjs";
import { HOST_SHARE_STATE, hostShareState, passwdLogins, readHostUsage, rollingSplit } from "./compute-pool/host-share.mjs";
import { collectGuardMetrics, writeGuardPolicy, writeHostLoad } from "./compute-pool/host-guard.mjs";
import { statePath } from "./compute-pool/state-dir.mjs";
import { fleetLoadWriter, gameCpuPct, ownerGame, pcMinuteLogger } from "./compute-pool/fleet-load.mjs";
import { createGuardCapController } from "./compute-pool/guard-cap.mjs";
import { PC_TARGET_PCT } from "./compute-pool/pc-budget.mjs";
import { unsupervisedFromAgent } from "./compute-pool/pc-meter-supervisor.mjs";
import { doorVmKeeper } from "./compute-pool/gcp-door.mjs";

const T3_DB = path.join(os.homedir(), ".t3", "userdata", "statev2.sqlite");

// fleet-telemetry: append one event to the local fleet store; never throws into the daemon.
function fleetEmit(event, note = "") {
  try {
    const store = process.env.FLEET_TELEMETRY_STORE || path.join(os.homedir(), ".local", "share", "fleet-telemetry", "events.jsonl");
    mkdirSync(path.dirname(store), { recursive: true });
    appendFileSync(store, JSON.stringify({ v: 1, ts: new Date().toISOString(), project: "Compute", event, note: String(note).slice(0, 200) }) + "\n");
  } catch {}
}
export const WORKER_CONFIG = () => process.env.COMPUTE_WORKER_CONFIG || path.join(os.homedir(), ".compute-worker", "config.json");
const ROUTING_RETRY_MAX_MS = 30_000;

function safeExec(cmd, args) {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", timeout: 2500, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

async function readLocalT3RunsAsync() {
  if (!existsSync(T3_DB)) return [];
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(T3_DB, { readOnly: true });
    const rows = db.prepare(`
      SELECT r.thread_id, r.status, r.provider_instance_id, t.title
      FROM orchestration_v2_projection_runs r
      JOIN orchestration_v2_projection_threads t ON r.thread_id = t.thread_id
      WHERE r.status IN ('running', 'starting', 'preparing')
      ORDER BY r.requested_at DESC
      LIMIT 12
    `).all();
    db.close();
    return rows.map((r) => ({ threadId: r.thread_id, status: r.status, provider: r.provider_instance_id, title: r.title }));
  } catch {
    return [];
  }
}

/** The box from /proc, /sys and statfs alone: no process is spawned, so this is the cheap part every job reads. */
export function boxView({ cpu = { cpuPct: null, poolCpuPct: null }, cores = os.cpus().length } = {}) {
  const load1 = Number(os.loadavg()[0].toFixed(2));
  let ramTotalGb = Number((os.totalmem() / 1024 ** 3).toFixed(1));
  let ramAvailGb = Number((os.freemem() / 1024 ** 3).toFixed(1));
  try {
    const mem = readFileSync("/proc/meminfo", "utf8");
    const totM = /^MemTotal:\s+(\d+)/m.exec(mem);
    const avM = /^MemAvailable:\s+(\d+)/m.exec(mem);
    if (totM) ramTotalGb = Number((Number(totM[1]) / 1048576).toFixed(1));
    if (avM) ramAvailGb = Number((Number(avM[1]) / 1048576).toFixed(1));
  } catch {}
  let diskTotalGb = null;
  let diskFreeGb = null;
  let diskUsedPct = null;
  try {
    const s = statfsSync("/");
    diskTotalGb = Math.round((s.blocks * s.bsize) / 1024 ** 3);
    diskFreeGb = Math.round((s.bavail * s.bsize) / 1024 ** 3);
    diskUsedPct = diskTotalGb > 0 ? Math.round(((diskTotalGb - diskFreeGb) / diskTotalGb) * 100) : 0;
  } catch {}
  return { reachable: true, host: os.hostname(), load1, ...cpu, cores, ramTotalGb, ramAvailGb, diskTotalGb, diskFreeGb, diskUsedPct, ...readCgroupStatus() };
}

/**
 * This box's sliders as the fleet worker on it holds them (the hub pushes each change to it): { limits, live, nodeId }.
 * live is false when the worker is not running or not connected to the hub, so the caller asks the hub instead.
 */
export async function workerLimits({ file = WORKER_CONFIG(), fetchImpl = fetch } = {}) {
  let cfg;
  try {
    cfg = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return { limits: null, live: false, why: "no fleet worker on this box" };
  }
  if (!cfg?.controlPort || !cfg?.controlToken) return { limits: null, live: false, why: "fleet worker has no control port" };
  try {
    const res = await fetchImpl(`http://127.0.0.1:${cfg.controlPort}/status`, { headers: { Authorization: `Bearer ${cfg.controlToken}` }, signal: AbortSignal.timeout(1000) });
    const s = await res.json();
    if (!res.ok) return { limits: null, live: false, why: `fleet worker answered HTTP ${res.status}` };
    return { limits: s.limits ?? null, live: Boolean(s.connected && s.limits), nodeId: s.nodeId ?? cfg.nodeId ?? null, why: s.connected ? null : "fleet worker is not connected to the hub" };
  } catch (e) {
    return { limits: null, live: false, why: `fleet worker unreachable (${e.message})` };
  }
}

/**
 * The owner's routing order, pushed: one /ws/dashboard socket to the hub, GET /api/routing each time it opens, then the
 * hub's `routing` messages. While the socket is down `live` is false and `policy` is the last one seen. No hub
 * configured means the built-in order, which nothing can change, so that is live. Returns the state object it keeps current.
 */
export function watchRouting({ cfg = loadHubConfig(), WebSocketImpl = globalThis.WebSocket, routing = getRouting, retryMs = 1000 } = {}) {
  const state = { policy: null, live: false, at: null, why: "connecting" };
  if (!cfg) return Object.assign(state, { live: true, why: "no hub configured: the built-in order" });
  let backoff = retryMs;
  let stopped = false;
  let ws = null;
  const retry = (why) => {
    state.live = false;
    state.why = why;
    if (stopped) return;
    setTimeout(connect, backoff).unref?.();
    backoff = Math.min(backoff * 2, ROUTING_RETRY_MAX_MS);
  };
  function connect() {
    if (stopped) return;
    const url = `${cfg.hubUrl.replace(/^http/, "ws").replace(/\/$/, "")}/ws/dashboard?token=${encodeURIComponent(cfg.adminToken)}`;
    const headers = serviceTokenHeaders(cfg);
    let sock;
    try {
      sock = Object.keys(headers).length ? new WebSocketImpl(url, { headers }) : new WebSocketImpl(url);
    } catch (e) {
      retry(`hub socket: ${e.message}`);
      return;
    }
    ws = sock;
    try {
      sock.binaryType = "arraybuffer"; // telemetry frames are ignored; skip making a Blob of each
    } catch {}
    let pushed = false;
    sock.addEventListener("open", async () => {
      pushed = false;
      try {
        const policy = await routing(cfg, { signal: AbortSignal.timeout(5000) });
        // A push that came in while the read was on its way is newer than the read.
        if (!pushed) state.policy = policy;
        Object.assign(state, { live: true, at: Date.now(), why: null });
        backoff = retryMs;
        // Also pull the current hand-dialed GuardPolicy once on connect so local guard-policy.json matches the hub.
        getGuardPolicy(cfg, { signal: AbortSignal.timeout(5000) })
          .then((gp) => gp && writeGuardPolicy(gp))
          .catch(() => {});
      } catch (e) {
        state.why = `routing read failed: ${e.message}`;
        try {
          sock.close();
        } catch {}
      }
    });
    sock.addEventListener("message", (ev) => {
      if (typeof ev.data !== "string") return;
      if (!ev.data.includes('"routing"') && !ev.data.includes('"guard-policy"')) return;
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg?.type === "routing") {
        pushed = true;
        state.policy = msg.routing ?? null;
        state.at = Date.now();
      } else if (msg?.type === "guard-policy" && msg.guardPolicy) {
        state.guardPolicy = writeGuardPolicy(msg.guardPolicy);
        state.at = Date.now();
      }
    });
    sock.addEventListener("close", () => ws === sock && retry(state.why && !state.live ? state.why : "hub socket closed"));
    sock.addEventListener("error", () => {}); // close follows
  }
  connect();
  state.stop = () => {
    stopped = true;
    try {
      ws?.close();
    } catch {}
  };
  return state;
}

/** GET /box: the cheap view plus the fleet facts, `{ ..., fleet: { limits, limitsLive, nodeId, routing, routingLive, why } }`. */
export async function boxAnswer({ cpu, routingState, limitsRead = workerLimits } = {}) {
  const view = boxView({ cpu });
  const w = await limitsRead();
  const why = [w.live ? null : w.why, routingState?.live ? null : `routing: ${routingState?.why ?? "not watched"}`].filter(Boolean).join("; ") || null;
  return {
    ...view,
    fleet: { limits: w.limits, limitsLive: w.live, nodeId: w.nodeId ?? null, routing: routingState?.policy ?? null, routingLive: Boolean(routingState?.live), why },
  };
}

async function statusAnswer(base) {
  const games = parseGameServices(safeExec("systemctl", GAME_SERVICE_ARGS));
  const t3Active = safeExec("systemctl", ["--user", "is-active", "t3.service"]) === "active";
  const psOut = safeExec("ps", ["-eo", "user:10,pcpu,pmem,comm", "--no-headers", "--sort=-pcpu"]);
  const activeJobs = [];
  for (const line of psOut.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 4 && Number(parts[1]) >= 25 && parts[3] !== "ps") {
      activeJobs.push(`${parts[0]} ${parts[1]}%cpu ${parts[2]}%mem ${parts[3]}`);
      if (activeJobs.length >= 5) break;
    }
  }
  return { ...base, ...games, t3Active, activeJobs, vpsThreads: await readLocalT3RunsAsync() };
}

/**
 * Windows (the PC): the PC meter on 127.0.0.1:3779 (3777 here is the ssh tunnel to the VPS daemon). The same 1 s tick
 * asks `pc-probe cpu` for one process-table delta; PcMeter keeps the last hour by process family (compute-pool/pc-top.mjs).
 *   GET /top-history  { kind: "win", cores, ring: [minute buckets], open, probe: { answers, lastMs, maxMs, error } }
 *   GET /health       { ok, pid, port, startedAt }
 *   POST /own         held open by a compute run for its remote job's life (compute-pool/owner-watch.mjs)
 */
export function mainWin({ port = PC_DAEMON_PORT(), tickMs = timer("pc meter").everyS * 1000 } = {}) {
  const meter = new PcMeter({ minuteTicks: Math.max(1, Math.round(60_000 / tickMs)) }); // one bucket a minute at any tick
  const probe = startProbe(meter);
  const runs = runJobs(probe, T3_DB);
  let lastLoad = null;
  let lastLoadWrittenAt = 0;
  // fleet-load.json: whole-PC CPU and Jon's game for Ops' sweep, plus each door runner's load (one ssh / boat call per
  // runner at most once a minute, async), so no reader needs ssh or PowerShell (fleet-load.mjs).
  const fleet = fleetLoadWriter({ runnerEveryMs: timer("runner load").everyS * 1000 });
  // Dynamic OS CPU rate + half-CPU affinity ceiling on main-t3-guard (everything T3 starts, whatever it is called).
  const guardCap = createGuardCapController();
  // pc-minutes.jsonl: one line per closed minute (whole-PC CPU, agent share, Jon's game and its share, Defender, the top 5
  // families), the record of how the ~70% target holds with the game up (pc-budget.mjs).
  const logMinute = pcMinuteLogger(meter);
  const saveWinLoad = (forceWrite = false) => {
    const totalGb = Number((os.totalmem() / 1024 ** 3).toFixed(1));
    const freeGb = Number((os.freemem() / 1024 ** 3).toFixed(1));
    const ramUsedPct = totalGb > 0 ? Math.round(((totalGb - freeGb) / totalGb) * 100) : null;
    const cpuPct = meter.lastCpuPct;
    const game = ownerGame(meter);
    const guard = guardCap.tick({ pcCpuPct: cpuPct, cores: meter.cores, game });
    const now = Date.now();
    // Write to disk at most every 5s (still 3x fresher than HOST_LOAD_STALE_MS=15s) or on big jumps,
    // avoiding 86,400 atomic renameSync writes/day on SSD while keeping in-memory /load fresh every 1s.
    const cpuDelta = lastLoad?.cpuPct != null && cpuPct != null ? Math.abs(cpuPct - lastLoad.cpuPct) : 999;
    const ramDelta = lastLoad?.ramUsedPct != null && ramUsedPct != null ? Math.abs(ramUsedPct - lastLoad.ramUsedPct) : 999;
    if (forceWrite || !lastLoad || now - lastLoadWrittenAt >= 5000 || cpuDelta >= 5 || ramDelta >= 2) {
      lastLoad = writeHostLoad({
        host: os.hostname(),
        platform: "win32",
        cores: meter.cores,
        cpuPct,
        ramUsedPct,
        ramFreeGb: freeGb,
        ramTotalGb: totalGb,
        enforcedCpuCapPct: guard?.enabled ? guard.guardCapPct : null,
      });
      lastLoadWrittenAt = now;
      fleet.pc({
        cpuPct,
        cores: meter.cores,
        game,
        gameCpuPct: gameCpuPct(meter, game),
        targetPct: PC_TARGET_PCT,
        guardCpuPct: guard?.guardCpuPct ?? null,
        guardCapPct: guard?.guardCapPct ?? null,
        guardProcs: guard?.guardProcs ?? null,
        guardAffinityMask: guard?.guardAffinityMask ?? 0,
      });
    } else {
      lastLoad = { ...lastLoad, at: now, cpuPct, ramUsedPct, ramFreeGb: freeGb, ramTotalGb: totalGb };
    }
  };
  probe.ask();
  saveWinLoad(true);
  // Subscribe to hub /ws/dashboard on Windows PC too so GuardPolicy dial edits reach guard-policy.json in <50 ms.
  const hubCfg = loadHubConfig();
  const routingState = hubCfg ? watchRouting({ cfg: hubCfg }) : null;
  const pushMetrics = () => {
    if (!hubCfg) return;
    try {
      const m = collectGuardMetrics({ hostLoad: lastLoad });
      postGuardMetrics(hubCfg, m, { signal: AbortSignal.timeout(5000) }).catch(() => {});
    } catch {}
  };
  // Agent processes that outlive their thread are stopped at the source (the kill-on-close session job); the ghosts check
  // (compute-pool/ghosts.mjs) runs in gates and Ops' sweep, never on a timer here.
  let winTicks = 0;
  const pushEvery = Math.max(1, Math.round((timer("guard metrics push").everyS * 1000) / tickMs));
  setInterval(() => {
    runs.reconcile();
    probe.ask();
    saveWinLoad();
    logMinute();
    if (++winTicks === 1 || winTicks % pushEvery === 0) pushMetrics();
  }, tickMs).unref();
  // The GCP door runner: started again when a Spot preemption stopped it (gcp-door.mjs; nothing when none is configured).
  const keepDoorVm = doorVmKeeper();
  if (keepDoorVm) {
    keepDoorVm();
    setInterval(keepDoorVm, timer("door vm").everyS * 1000).unref();
  }
  const startedAt = new Date().toISOString();
  // The supervisor's pid when pc-meter-supervisor.mjs started this meter (the compute-pc-meter scheduled task), else null.
  const supervisor = Number(process.env.COMPUTE_PC_METER_SUPERVISED) || null;
  const server = daemonServer((req, res) => {
    fleetEmit("http.request", `${req.method} ${(req.url || "/").split("?")[0]} (pc-meter)`);
    if (runs.route(req, res)) return;
    if (ownerRoute(req, res)) return;
    res.setHeader("Content-Type", "application/json");
    const url = new URL(req.url || "/", `http://127.0.0.1:${port}`);
    if (req.method === "GET" && url.pathname === "/top-history") {
      const { child, ask, close, ...p } = probe;
      res.end(JSON.stringify({ ...meter.history(), probe: p }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/load") {
      res.end(JSON.stringify(lastLoad ?? {}));
      return;
    }
    if (req.method === "GET" && url.pathname === "/health") {
      res.end(JSON.stringify({ ok: !probe.error, pid: process.pid, port, startedAt, supervisor, error: probe.error, hubLive: Boolean(routingState?.live), runJobs: runs.status() }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not found" }));
  });
  server.on("error", (e) => {
    console.error(`compute-daemon: could not listen on 127.0.0.1:${port} (${e.message})`);
    process.exit(1);
  });
  server.listen(port, "127.0.0.1", () => {
    console.log(`compute-daemon (PC meter) listening on 127.0.0.1:${port}`);
    fleetEmit("daemon.start", `pc-meter port=${port}`);
    try {
      mkdirSync(path.dirname(meterRuntimeFile()), { recursive: true });
      writeFileSync(meterRuntimeFile(), JSON.stringify({ pid: process.pid, port, startedAt, supervisor }));
    } catch {}
  });
  return { meter, probe, server };
}

function main() {
  if (process.platform === "win32") {
    const refused = unsupervisedFromAgent(process.env);
    if (refused) {
      console.error(refused);
      process.exit(64);
    }
    return mainWin();
  }
  const PORT = Number(process.env.COMPUTE_DAEMON_PORT || "3777");
  const cores = os.cpus().length;
  let cpuSample = readLinuxCpuSample();
  let cpu = { cpuPct: null, poolCpuPct: null };
  const topRing = [];
  let tick = 0;
  const keepTop = () => { try { pushHistory(topRing, historySample(snapshot({ procs: false }))); } catch {} };
  keepTop();
  // The game host split (host-share.mjs): game, measurement, system and idle-slice cores over a rolling window. It rides
  // in `cpu`, so /box (placement) and /status both carry it.
  const logins = passwdLogins();
  const shareWindow = [];
  let hostSplit = null;
  // The verdict for readers that must not sample (compute-pool/hook.ts hostShareFull, asked by agent shell hooks).
  let shareWritten = { full: null, at: 0 };
  const saveShareState = () => {
    const s = hostShareState(hostSplit);
    if (!s || (s.full === shareWritten.full && s.at - shareWritten.at < 10_000)) return;
    try {
      const file = statePath(HOST_SHARE_STATE);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file + ".tmp", JSON.stringify(s));
      renameSync(file + ".tmp", file);
      shareWritten = s;
    } catch {} // a state file must never stop the daemon
  };
  let lastLoad = null;
  setInterval(() => {
    const next = readLinuxCpuSample();
    if (process.platform === "linux") {
      hostSplit = rollingSplit(shareWindow, readHostUsage({ logins }), cores, { logins });
      saveShareState();
    }
    cpu = { ...cpuStatusBetween(cpuSample, next, cores), hostSplit };
    cpuSample = next;
    if (process.platform === "linux") {
      const v = boxView({ cpu, cores });
      const ramUsedPct = v.ramTotalGb > 0 ? Math.round(((v.ramTotalGb - v.ramAvailGb) / v.ramTotalGb) * 100) : null;
      lastLoad = writeHostLoad({
        host: v.host,
        platform: "linux",
        cores,
        cpuPct: cpu.cpuPct,
        ramUsedPct,
        ramFreeGb: v.ramAvailGb,
        ramTotalGb: v.ramTotalGb,
      });
    }
    if (++tick % HISTORY_EVERY_TICKS === 0) {
      keepTop();
      if (process.platform === "linux") {
        try {
          for (const z of reapAbandonedZombies()) {
            console.error(`compute-daemon: reaped abandoned zombie pid=${z.pid} scope=${z.scope} (${z.cmd})`);
          }
        } catch {}
      }
    }
  }, 1000).unref();
  const routingState = watchRouting();

  const server = daemonServer(async (req, res) => {
    fleetEmit("http.request", `${req.method} ${(req.url || "/").split("?")[0]} (linux)`);
    if (ownerRoute(req, res)) return;
    res.setHeader("Content-Type", "application/json");
    try {
      const url = new URL(req.url || "/", `http://127.0.0.1:${PORT}`);
      if (req.method === "GET" && url.pathname === "/box") {
        res.end(JSON.stringify(await boxAnswer({ cpu, routingState })));
        return;
      }
      if (req.method === "GET" && url.pathname === "/load") {
        res.end(JSON.stringify(lastLoad ?? {}));
        return;
      }
      if (req.method === "GET" && url.pathname === "/top-history") {
        res.end(JSON.stringify({ ring: topRing }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/status") {
        res.end(JSON.stringify(await statusAnswer(boxView({ cpu, cores }))));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not found" }));
    } catch (err) {
      res.statusCode = 500;
      res.end(JSON.stringify({ error: err.message }));
    }
  });
  server.listen(PORT, "127.0.0.1", () => {
    console.log(`compute-daemon listening on 127.0.0.1:${PORT}`);
    fleetEmit("daemon.start", `linux port=${PORT}`);
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
