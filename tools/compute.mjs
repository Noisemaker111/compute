#!/usr/bin/env node
/**
 * compute — one pool for all of your compute (remote Linux host, Boat.dev plan hours, Colab CU, GCP free credit, fleet machines, local PC): say what a job needs, never where.
 *
 * `compute run` picks the place (for CPU: off the local PC first, the remote Linux host, a Boat.dev VM from prepaid
 * plan hours, fleet machines, Colab, the local PC when it is idle, and a GCP Spot VM from free credit last; for GPU: Colab, a fleet
 * machine whose owner's GPU slider allows it, then GCP, and the local GPU only when asked; `compute priority` or the
 * dashboard's Routing priority reorders or switches off places), takes it
 * through a lease on the fleet hub so two threads never land on one GPU, copies your exact working tree there
 * (uncommitted edits included), streams output live, brings `--out` files back and stops what it started.
 * The pieces live in tools/compute-pool/ (place, workspace, remote, colab, gcp, boat, cost, hub, job). Same file on the PC
 * (~/.local/bin/compute.exe) and the VPS (/usr/local/bin/compute, installed by `node tools/compute-pool/vps.mjs --install`).
 *
 * Commands, flags and help are generated from one typed list, tools/compute-api/spec.ts: `compute help all`, the MCP
 * server (`compute mcp`) and docs/cli.md all come from it. The run flags stay in parseRunArgs below.
 * A job is never silent: after a minute with no printed line, compute prints one heartbeat line per minute of silence
 * (place, elapsed, the process tree's CPU % and RSS, the last output line and its age; tools/compute-pool/live.mjs).
 * On 69, 75, 78 (preflight) or 127, compute tries up to four distinct places, then waits on a compatible FleetHub worker for capacity.
 * A 127 for a file missing from the workspace (`bash: x.sh: No such file or directory`) stops at the first place.
 */

import { execFile, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statfsSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import nodeModule from "node:module";
import { mark, traceLine } from "./compute-pool/trace.mjs";
import { nativeExe } from "./native.mjs";
import { hostOverloaded, isPinnedLocal, readHostLoad } from "./compute-pool/host-guard.mjs";
import { canRepairCommand, recoverableInputs } from "./compute-pool/workspace-inputs.mjs";
import { isAllowedTool } from "./compute-pool/provision.mjs";
import { GAME_HOST, machineName } from "./compute-pool/machines.mjs";

// Every run loads ~30 modules and strips command-family.ts's types; Node's on-disk compile cache (os.tmpdir()/node-compile-cache,
// keyed by each file's contents, NODE_DISABLE_COMPILE_CACHE=1 turns it off) makes that ~45 ms cheaper. It only covers modules
// compiled after it is on, so the pool modules load below with import() instead of static imports, all at once.
nodeModule.enableCompileCache?.();
const [
  { findColabExe, localSessions, parseColabSessionsFile: parseColabSessionsFileImpl },
  { brokerStatus },
  { getRouting, hubConfigFile, hubDownRecently, hubFetch, listLeases, loadHubConfig, putRouting, stopLease },
  { configuredVpsAlias, ownerLabel, readConfig },
  { doctorCommand, initCommand },
  { assertCloudAllowed, isRealCloudBlocked },
  { deleteSandboxDetached, findBoat, listSandboxes, probeBoat, readBilling },
  {
    deleteSandboxDetached: deleteInstaboxDetached,
    findInstabox,
    listSandboxes: listInstaboxSandboxes,
    probeInstabox,
    readUsage: readInstaboxUsage,
  },
  { costLines, priceList, probeCloudflare, readUsage, summarizeUsage, withBills },
  {
    applyGcpEvent, cachedGcpStatus, checkGcpStartGuards, deleteVmDetached, findGcloud, gcpDownRow, gcpHubPayload, gcpInventoryLines, gcpUpRow, listVms, liveWarmGcpVms, loadGcpConfig, loadPrices,
    probeGcpLive, readGcpStatus, refreshPrices, saveGcpConfig, sweepOrphans, writeGcpStatus,
  },
  { EXIT_POOL, EXIT_YIELD, expandEach, openBoats, openInstaboxes, openVms, runJob, runMap, timedGitSnapshot },
  { buildCandidates, capabilitySkip, cpuRoutingOrder, mergeRoutingOrder, nodeOs, parseNeed, routingKeyOf, VPS_SSH, vpsLimits },
  { loadRepoProfile, profileNeedTokens },
  {
    cpuStatusBetween, effectiveCgroupStatus, GAME_SERVICE_ARGS, parseCgroupLimits, parseGameServices,
    poolCpuUsec, POOL_SLICE, pressureStatus, readCgroupStatus, readCpuTicks, sampleLinuxCpuStatus, USER_CGROUP, vpsGuardCommand,
  },
  { prestartWinSupervise, toRegex },
  { decisionsFile, findDecision, formatWhy },
  { catalogCommand },
  { enqueueAndWait, queueHubAllowed, runGpuLeaseCli, runQueueCli },
  { TASK_COMMANDS, taskCommand },
  { historyFor, neverStarts, recordMissingTools, recordPlaceLacks, saveCaps },
  { readLedger, repoOf, usageFile },
  { PROVEN_MATCHES, recordProof, UNSAFE },
  { commandLine, shQuote },
  { signature },
  { issueLogWarm, mayResolve },
  { localHolder, muxHolder, openBoxHop, vpsFirstIn },
  { topCommand },
  { watchCaller },
  { leaseLine, psLines, readLiveJobs, tailJob },
  { capacityFile: capacityFileName, capacityStatusLine, creditLines, readAiUsage, readCapacity, recordGcpAnchor, refreshCapacity, setManualRows, warnings: capacityWarnings },
  { costOrder, enrolledHostsFrom, pcGpuInOrder, rankKeys },
  { describeFacts, PROBE_PS1, PROBE_SH, parseProbe, probePs1Args, readFacts, saveProbe },
  { EXIT_PREFLIGHT, hasDeclaredNeeds, preflightMissing },
  { resolve: resolveEntry, SUBCOMMAND_WORDS },
  { hostShareLines, hostShareVerdict, hostSplitBetween, movedOff, passwdLogins, readHostUsage },
  { hostsLiveGames, readClosedPlaces },
  { fetchOfficialGcpCredits, officialCreditSummary },
  { readFleetPc },
] = await Promise.all([
  import("./compute-pool/colab.mjs"),
  import("./compute-pool/gpu-broker-client.mjs"),
  import("./compute-pool/hub.mjs"),
  import("./compute-pool/config.mjs"),
  import("./compute-pool/init.mjs"),
  import("./compute-pool/state-dir.mjs"),
  import("./compute-pool/boat.mjs"),
  import("./compute-pool/instabox.mjs"),
  import("./compute-pool/cost.mjs"),
  import("./compute-pool/gcp.mjs"),
  import("./compute-pool/job.mjs"),
  import("./compute-pool/place.mjs"),
  import("./compute-pool/profile.mjs"),
  import("./compute-pool/vps-guard.mjs"),
  import("./compute-pool/supervise.mjs"),
  import("./compute-pool/decisions.mjs"),
  import("./compute-pool/catalog.mjs"),
  import("./compute-pool/queue-client.mjs"),
  import("./compute-pool/tasks.mjs"),
  import("./compute-pool/history.mjs"),
  import("./compute-pool/ledger.mjs"),
  import("./compute-pool/proven.mjs"),
  import("./compute-pool/remote.mjs"),
  import("./command-family.ts"),
  import("./compute-pool/issue-log.mjs"),
  import("./compute-pool/box-lease.mjs"),
  import("./compute-pool/top.mjs"),
  import("./compute-pool/caller.mjs"),
  import("./compute-pool/live.mjs"),
  import("./compute-pool/capacity.mjs"),
  import("./compute-pool/cost-order.mjs"),
  import("./compute-pool/facts.mjs"),
  import("./compute-pool/needs.mjs"),
  import("./compute-api/spec.ts"),
  import("./compute-pool/host-share.mjs"),
  import("./compute-pool/game-host.mjs"),
  import("./compute-pool/gcp-credits.mjs"),
  import("./compute-pool/fleet-load.mjs"),
]);
mark("imports");

export const parseColabSessionsFile = parseColabSessionsFileImpl;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOME = os.homedir();
const IS_WIN = process.platform === "win32";
// On the box itself its own name is the one: its fleet entry is then known as this box, not taken for another machine.
const ON_BOX = !IS_WIN && existsSync("/srv/README.md");
export const VPS_HOSTNAME = readConfig().vps.hostname || (ON_BOX ? os.hostname() : configuredVpsAlias());
const IS_VPS = !IS_WIN && (os.hostname() === VPS_HOSTNAME || ON_BOX);

const PC_PROBE_EXE = path.join(__dirname, "compute", "pc-probe.exe");
/** pc-probe.exe rebuilt first when stale (tools/native.mjs); a build that fails leaves the probe out, as a missing exe did. */
function pcProbeExe() {
  try {
    return nativeExe("pc-probe");
  } catch (e) {
    process.stderr.write(`compute: ${e.message.split("\n")[0]}; the PC probe is skipped\n`);
    return null;
  }
}

// The remote Linux host's linked T3 environment and workspace project come from config
// (`vps.t3EnvironmentId` / `vps.t3WorkspaceProjectId`, or COMPUTE_VPS_T3_ENV_ID / COMPUTE_VPS_T3_PROJECT_ID).
const VPS_T3_TUNNEL_PORT = 3776;
const COMPUTE_DAEMON_PORT = Number(process.env.COMPUTE_DAEMON_PORT || "3777");

export async function probeFleetHub() {
  const cfg = loadHubConfig();
  if (!cfg || !queueHubAllowed(cfg)) return { configured: Boolean(cfg), nodes: [], leases: [] };
  try {
    // Routing fails open: an older hub or a slow read means the built-in order, never a failed job.
    const [fleet, leases, routing] = await Promise.all([
      hubFetch(cfg, "/api/fleet", { signal: AbortSignal.timeout(2500) }),
      listLeases(cfg).catch(() => []),
      getRouting(cfg, { signal: AbortSignal.timeout(2500) }).catch(() => null),
    ]);
    return { configured: true, hubUrl: cfg.hubUrl, reachable: true, nodes: Array.isArray(fleet.nodes) ? fleet.nodes : [], leases, routing };
  } catch (err) {
    return { configured: true, hubUrl: cfg.hubUrl, reachable: false, error: err.message, nodes: [], leases: [], routing: null };
  }
}

/**
 * Idle cores on the remote Linux machines right now (fleet machines by their telemetry and sliders, the VPS by what its
 * games leave), for `compute top --check`: the PC's saturation only counts as a failure when work had somewhere to go.
 */
export async function remoteIdleCores() {
  const [fleet, vps] = await Promise.all([probeFleetHub(), probeVps().catch(() => null)]);
  const vpsNode = findVpsNode(fleet.nodes);
  let idle = 0;
  for (const n of fleet.nodes) {
    if (!n.online || n.id === vpsNode?.id || n.id === "pc-sandbox" || n.limits?.enabled === false || nodeOs(n) === "windows") continue;
    const cores = Math.min(Number(n.hardware?.cores) || 0, Number(n.limits?.maxCores) || Infinity);
    idle += cores * Math.max(0, 1 - (Number(n.telemetry?.cpuPct ?? 100) || 0) / 100);
  }
  if (vps?.reachable) {
    const share = hostShareVerdict(vps.hostSplit, 0);
    idle += share ? share.share : Math.max(0, Number(vps.cores) - Number(vps.load1 ?? vps.cores));
  }
  return idle;
}

/** The fleet node that is the VPS itself, so it is counted once (as the VPS) and its sliders apply to pool jobs there. */
export function findVpsNode(nodes) {
  return (nodes || []).find((n) => n.hardware?.hostname === VPS_HOSTNAME || n.label === VPS_HOSTNAME) ?? null;
}

function runAsync(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = execFile(
      cmd,
      args,
      {
        encoding: "utf8",
        timeout: opts.timeout ?? 8000,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, PYTHONIOENCODING: "utf-8", ...(opts.env || {}) },
      },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          code: err ? (typeof err.code === "number" ? err.code : 1) : 0,
          stdout: (stdout || "").trim(),
          stderr: (stderr || "").trim(),
        });
      }
    );
    child.on("error", (err) => resolve({ ok: false, code: 1, stdout: "", stderr: err.message }));
    if (opts.input != null) child.stdin.end(opts.input);
  });
}

function httpJson(method, urlPath, timeoutMs = 1800) {
  return new Promise((resolve) => {
    const req = http.request(
      { hostname: "127.0.0.1", port: COMPUTE_DAEMON_PORT, path: urlPath, method, timeout: timeoutMs },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          try {
            resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, json: JSON.parse(data) });
          } catch {
            resolve({ ok: false, status: res.statusCode || 0, json: null });
          }
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      resolve({ ok: false, status: 0, json: null });
    });
    req.on("error", () => resolve({ ok: false, status: 0, json: null }));
    req.end();
  });
}

function tcpOpen(host, port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(val);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.on("connect", () => done(true));
    sock.on("error", () => done(false));
  });
}

export function parseColabUsage(text) {
  const balM = /balance:\s*(\d+(?:\.\d+)?)/i.exec(text || "");
  const rateM = /rate:\s*(\d+(?:\.\d+)?)/i.exec(text || "");
  if (!balM || !rateM) return null;
  const balanceCu = Number(balM[1]);
  const rateCuPerHour = Number(rateM[1]);
  return {
    balanceCu,
    rateCuPerHour,
    hoursLeft: rateCuPerHour > 0 ? Number((balanceCu / rateCuPerHour).toFixed(1)) : null,
  };
}

export function parseVpsProbe(text) {
  const out = {
    reachable: false,
    load1: null,
    cores: null,
    ramTotalGb: null,
    ramAvailGb: null,
    diskTotalGb: null,
    diskFreeGb: null,
    diskUsedPct: null,
    arkMapsRunning: 0,
    asaServersRunning: 0,
    gameServersRunning: 0,
    t3Active: false,
    activeJobs: [],
    vpsThreads: [],
  };
  const raw = {};
  for (const line of (text ?? "").split(/\r?\n/)) {
    const [k, ...rest] = line.split("=");
    const v = rest.join("=").trim();
    if (k === "OK") out.reachable = v === "1";
    else if (k === "LOAD1") out.load1 = Number(v);
    else if (k === "CORES") out.cores = Number(v);
    else if (k === "RAM_MB") {
      const [tot, avail] = v.split(/\s+/).map(Number);
      out.ramTotalGb = Number((tot / 1024).toFixed(1));
      out.ramAvailGb = Number((avail / 1024).toFixed(1));
    } else if (k === "DISK_GB") {
      const [tot, free, pct] = v.split(/\s+/);
      out.diskTotalGb = Number(tot);
      out.diskFreeGb = Number(free);
      out.diskUsedPct = Number((pct || "0").replace("%", ""));
    } else if (k === "ARK_MAPS") out.arkMapsRunning = Number(v) || 0;
    else if (k === "ASA_SERVERS") out.asaServersRunning = Number(v) || 0;
    else if (k === "T3_ACTIVE") out.t3Active = v === "active";
    else if (k === "JOB" && v) out.activeJobs.push(v);
    else if (k === "POOL_MEM") raw.POOL_MEM = (raw.POOL_MEM ?? "") + v + "\n";
    else raw[k] = v;
  }
  out.gameServersRunning = out.arkMapsRunning + out.asaServersRunning;
  const sample = (when) => ({
    host: readCpuTicks(raw[`CPU_${when}`] ?? ""),
    poolUsec: poolCpuUsec(raw[`POOL_STAT_${when}`] ?? ""),
    ms: Number(raw[`CPU_UPTIME_${when}`]) * 1000,
  });
  return {
    ...out,
    ...cpuStatusBetween(sample("BEFORE"), sample("AFTER"), out.cores),
    ...effectiveCgroupStatus(parseCgroupLimits(raw.USER_CPU ?? "", raw.USER_RAM ?? ""), parseCgroupLimits(raw.POOL_CPU ?? "", raw.POOL_RAM ?? ""), raw.POOL_MEM, raw.POOL_IDLE),
    ...pressureStatus((name) => raw[`SYSTEM_PSI_${name}`] ?? "", (name) => raw[`PSI_${name}`] ?? ""),
  };
}

/** nvidia-smi --query-compute-apps rows -> [{ pid, name, usedMb }], only processes holding VRAM (Windows lists every desktop app with N/A). */
export function parseGpuApps(text) {
  return (text || "")
    .split(/\r?\n/)
    .map((l) => l.split(",").map((s) => s.trim()))
    .filter((p) => p.length >= 3 && /^\d+$/.test(p[0]))
    .map(([pid, name, mb]) => ({ pid: Number(pid), name: path.basename(name.replace(/\\/g, "/")), usedMb: Number(mb) || 0 }))
    .filter((a) => a.usedMb > 0);
}

async function readLocalT3Threads() {
  const dbPath = path.join(HOME, ".t3", "userdata", "statev2.sqlite");
  if (!existsSync(dbPath)) return [];
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(dbPath, { readOnly: true });
    // The first status list repeats the WHERE of T3's partial index orchestration_v2_projection_runs_recovery_idx, so
    // SQLite searches that index instead of scanning every run: 34 ms of blocked event loop -> 0.3 ms, same rows.
    const rows = db.prepare(`
      SELECT r.thread_id, r.status, r.provider_instance_id, t.title
      FROM orchestration_v2_projection_runs r
      JOIN orchestration_v2_projection_threads t ON r.thread_id = t.thread_id
      WHERE r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
        AND r.status IN ('running', 'starting', 'preparing')
      ORDER BY r.requested_at DESC
      LIMIT 12
    `).all();
    db.close();
    return rows.map((r) => ({ threadId: r.thread_id, status: r.status, provider: r.provider_instance_id, title: r.title }));
  } catch {
    return [];
  }
}

/** Whole-machine CPU use over 300 ms, in %. */
async function sampleCpuPct(ms = 300) {
  const total = () =>
    os.cpus().reduce(
      (a, c) => {
        const t = c.times;
        a.idle += t.idle;
        a.all += t.user + t.nice + t.sys + t.irq + t.idle;
        return a;
      },
      { idle: 0, all: 0 },
    );
  const a = total();
  await new Promise((r) => setTimeout(r, ms));
  const b = total();
  const all = b.all - a.all;
  return all > 0 ? Math.round((1 - (b.idle - a.idle) / all) * 100) : null;
}

const GPU_QUERY = ["--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw", "--format=csv,noheader,nounits"];

function parseGpu(res) {
  const parts = res.ok && res.stdout ? res.stdout.split(/\r?\n/)[0].split(",").map((s) => s.trim()) : [];
  if (parts.length < 5) return null;
  const powerW = parts.length >= 6 && Number.isFinite(Number(parts[5])) ? Number(parts[5]) : null;
  return { name: parts[0], utilPct: Number(parts[1]), vramUsedMb: Number(parts[2]), vramTotalMb: Number(parts[3]), tempC: Number(parts[4]), powerW };
}

/** The card for a yield check: heat moves slowly, so one nvidia-smi serves 15 s. */
let gpuSeen = { at: 0, read: null };
function watchedGpu() {
  if (Date.now() - gpuSeen.at >= 15_000) gpuSeen = { at: Date.now(), read: runAsync("nvidia-smi", GPU_QUERY, { timeout: 4000 }).then(parseGpu) };
  return gpuSeen.read;
}

/**
 * The local PC's state. With `fast` (status --fast, cost --fast, pick thread) the 300 ms CPU-% sample, pc-probe's
 * 250 ms smoothness window and the GPU-broker read are skipped (cpuPct/smooth/gpuBroker null): no fast reader prints
 * or decides on them, and each alone blew the 0.4 s read budget. Placement probes call this without `fast` and keep all.
 * `here` (a `--here` job on this PC): only what hereCandidate reads, whether a game is up, whole-PC CPU% (from the
 * daemon's fresh host-load.json, or a 300 ms sample if the daemon isn't keeping it fresh — never null so pcOverTarget
 * judges real load when a game is active), and for a GPU need which card this is. pc-probe runs without its 250 ms
 * smoothness window (--smooth-ms 0), nvidia-smi only for a GPU need, and no broker read or T3 thread list.
 */
export async function probePc({ fast = false, here = false, gpu: wantGpu = true, watch = false } = {}) {
  if (!IS_WIN) {
    return {
      host: IS_VPS ? "local-pc (remote)" : os.hostname(),
      platform: process.platform,
      local: false,
      activeGames: [],
      agentGames: [],
      gpu: null,
      gpuApps: [],
      heavyLocal: [],
      activeThreads: [],
    };
  }

  // A running job's yield check, every few seconds: the PC meter already knows whether a game is up, so with none
  // nothing is started (a GPU job still reads the card's temperature). A game, or no fresh reading, probes in full.
  const meter = watch ? readFleetPc() : null;
  if (meter && !meter.game) return { local: true, activeGames: [], gpu: wantGpu ? await watchedGpu() : null };

  const totalRamGb = Number((os.totalmem() / 1024 ** 3).toFixed(1));
  const freeRamGb = Number((os.freemem() / 1024 ** 3).toFixed(1));
  let diskFreeGb = null;
  try {
    const s = statfsSync("C:\\");
    diskFreeGb = Number(((s.bavail * s.bsize) / 1024 ** 3).toFixed(1));
  } catch {}

  const none = Promise.resolve({ ok: false, stdout: "" });
  const light = fast || here;
  const hostLoad = here && !fast ? readHostLoad() : null;
  const cachedCpuPct = typeof hostLoad?.cpuPct === "number" && Number.isFinite(hostLoad.cpuPct) ? hostLoad.cpuPct : null;
  const sampleCpu = !fast && cachedCpuPct === null;
  let probeExe;
  const [gpuRes, appsRes, probeRes, activeThreads, cpuPct, gpuBroker] = await Promise.all([
    here && !wantGpu ? none : runAsync("nvidia-smi", GPU_QUERY, { timeout: 4000 }),
    here ? none : runAsync("nvidia-smi", ["--query-compute-apps=pid,process_name,used_memory", "--format=csv,noheader,nounits"], { timeout: 4000 }),
    // The 250 ms smoothness window feeds pcPressure, which only placement reads: fast readers and --here skip it.
    (probeExe = pcProbeExe()) && existsSync(probeExe) ? runAsync(probeExe, light ? ["--smooth-ms", "0"] : [], { timeout: 3000 }) : none,
    here ? Promise.resolve([]) : readLocalT3Threads(),
    sampleCpu ? sampleCpuPct() : Promise.resolve(cachedCpuPct),
    light ? Promise.resolve(null) : brokerStatus(),
  ]);

  const gpu = parseGpu(gpuRes);

  let activeGames = [];
  let agentGames = [];
  let heavyLocal = [];
  let smooth = null;
  if (probeRes.ok && probeRes.stdout) {
    try {
      const p = JSON.parse(probeRes.stdout);
      activeGames = Array.isArray(p.games) ? p.games : [];
      agentGames = Array.isArray(p.agentGames) ? p.agentGames : [];
      heavyLocal = Array.isArray(p.heavy) ? p.heavy : [];
      smooth = p.smooth && typeof p.smooth === "object" ? p.smooth : null;
    } catch {}
  }

  const fleetPc = !fast && activeGames.length ? readFleetPc() : null;
  const fleetGame = fleetPc?.game ? String(fleetPc.game).toLowerCase().replace(/\.exe$/, "") : null;
  const gameCpuPct =
    fleetGame &&
    typeof fleetPc.gameCpuPct === "number" &&
    Number.isFinite(fleetPc.gameCpuPct) &&
    activeGames.some((g) => String(g?.name ?? "").toLowerCase().replace(/\.exe$/, "") === fleetGame)
      ? fleetPc.gameCpuPct
      : null;

  return {
    host: os.hostname(),
    platform: process.platform,
    local: true,
    cores: os.cpus().length,
    cpuPct,
    gameCpuPct,
    ramTotalGb: totalRamGb,
    ramFreeGb: freeRamGb,
    diskFreeGb,
    activeGames,
    agentGames,
    gpu,
    gpuApps: parseGpuApps(appsRes.stdout),
    gpuBroker,
    heavyLocal,
    smooth,
    activeThreads,
  };
}

async function probeVpsLocalDirect() {
  const load1 = Number(os.loadavg()[0].toFixed(2));
  const cores = os.cpus().length;
  let ramTotalGb = Number((os.totalmem() / 1024 ** 3).toFixed(1));
  let ramAvailGb = Number((os.freemem() / 1024 ** 3).toFixed(1));
  if (existsSync("/proc/meminfo")) {
    try {
      const mem = readFileSync("/proc/meminfo", "utf8");
      const totM = /^MemTotal:\s+(\d+)/m.exec(mem);
      const avM = /^MemAvailable:\s+(\d+)/m.exec(mem);
      if (totM) ramTotalGb = Number((Number(totM[1]) / 1048576).toFixed(1));
      if (avM) ramAvailGb = Number((Number(avM[1]) / 1048576).toFixed(1));
    } catch {}
  }
  const cgroups = readCgroupStatus();
  let diskTotalGb = null;
  let diskFreeGb = null;
  let diskUsedPct = null;
  try {
    const s = statfsSync("/");
    diskTotalGb = Math.round((s.blocks * s.bsize) / 1024 ** 3);
    diskFreeGb = Math.round((s.bavail * s.bsize) / 1024 ** 3);
    diskUsedPct = diskTotalGb > 0 ? Math.round(((diskTotalGb - diskFreeGb) / diskTotalGb) * 100) : 0;
  } catch {}

  const logins = passwdLogins();
  const shareBefore = readHostUsage({ logins });
  const [games, t3Res, psRes, vpsThreads, cpu] = await Promise.all([
    runAsync("systemctl", GAME_SERVICE_ARGS, { timeout: 2000 }),
    runAsync("systemctl", ["--user", "is-active", "t3.service"], { timeout: 2000 }),
    runAsync("ps", ["-eo", "user:10,pcpu,pmem,comm", "--no-headers", "--sort=-pcpu"], { timeout: 2000 }),
    readLocalT3Threads(),
    sampleLinuxCpuStatus(),
  ]);
  const activeJobs = [];
  for (const line of psRes.stdout.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 4 && Number(parts[1]) >= 25 && parts[3] !== "ps") {
      activeJobs.push(`${parts[0]} ${parts[1]}%cpu ${parts[2]}%mem ${parts[3]}`);
      if (activeJobs.length >= 5) break;
    }
  }
  const hostSplit = hostSplitBetween(shareBefore, readHostUsage({ logins }), cores, { logins });
  return { reachable: true, load1, ...cpu, cores, ramTotalGb, ramAvailGb, diskTotalGb, diskFreeGb, diskUsedPct, ...parseGameServices(games.stdout), ...cgroups, t3Active: t3Res.stdout === "active", activeJobs, vpsThreads, hostSplit };
}

export async function probeVps() {
  // Fast path (~15 ms on VPS, ~120 ms on PC over the open SSH tunnel): compute-daemon on 127.0.0.1:3777
  const fast = await httpJson("GET", "/status", 1800);
  // Use the direct probe while an older daemon still measures pressure from the host root.
  if (fast.ok && fast.json?.reachable && fast.json.psiSource) return fast.json;
  if (IS_VPS) return probeVpsLocalDirect();
  const remoteScript = [
    "echo OK=1",
    "uid=$(id -u t3 2>/dev/null)",
    `user=${USER_CGROUP}$uid.slice; pool=$user/user@$uid.service/compute.slice/${POOL_SLICE}`,
    'sample_cpu() { read -r up _ < /proc/uptime; echo "CPU_UPTIME_$1=$up"; echo "CPU_$1=$(head -n 1 /proc/stat)"; if [ -r "$pool/cpu.stat" ]; then echo "POOL_STAT_$1=$(head -n 1 "$pool/cpu.stat")"; fi; }',
    "sample_cpu BEFORE",
    "echo LOAD1=$(awk '{print $1}' /proc/loadavg)",
    "echo CORES=$(nproc)",
    "echo RAM_MB=$(free -m | awk '/^Mem:/{print $2, $7}')",
    "echo DISK_GB=$(df -BG / | awk 'NR==2{gsub(/G/,\"\",$2); gsub(/G/,\"\",$4); print $2, $4, $5}')",
    `games=$(systemctl ${GAME_SERVICE_ARGS.map((a) => "'" + a + "'").join(" ")})`,
    "echo ARK_MAPS=$(awk '/^ark-map@/{n++} END{print n+0}' <<< \"$games\")",
    "echo ASA_SERVERS=$(awk '/^asa-.*server/{n++} END{print n+0}' <<< \"$games\")",
    "for pair in USER:$user POOL:$pool; do name=${pair%%:*}; dir=${pair#*:}; if [ -r \"$dir/cpu.max\" ]; then echo ${name}_CPU=$(cat \"$dir/cpu.max\"); fi; if [ -r \"$dir/memory.max\" ]; then echo ${name}_RAM=$(cat \"$dir/memory.max\"); fi; done", // self-throttle: ok (reads cgroup cpu.max for a status line; sets nothing)
    'if [ -r "$pool/cpu.idle" ]; then echo "POOL_IDLE=$(cat "$pool/cpu.idle")"; fi',
    'for resource in cpu memory io; do for source in system host; do if [ "$source" = system ]; then file=/sys/fs/cgroup/system.slice/$resource.pressure; key=SYSTEM_PSI; else file=/proc/pressure/$resource; key=PSI; fi; if [ -r "$file" ] && read -r some < "$file"; then echo "${key}_$resource=$some"; fi; done; done',
    "if [ -r \"$pool/memory.stat\" ]; then awk '/^(anon|shmem) /{print \"POOL_MEM=\" $0}' \"$pool/memory.stat\"; fi",
    "echo T3_ACTIVE=$(sudo -n -u t3 XDG_RUNTIME_DIR=/run/user/$uid systemctl --user is-active t3.service 2>/dev/null || echo unknown)",
    "ps -eo user:10,pcpu,pmem,comm --no-headers --sort=-pcpu | awk '$2+0 >= 25 && $4 != \"ps\" {printf \"JOB=%s %s%%cpu %s%%mem %s\\n\", $1, $2, $3, $4}' | head -n 5",
    "sample_cpu AFTER",
  ].join("; ");
  if (isRealCloudBlocked()) return { ...parseVpsProbe(""), error: "disabled (COMPUTE_ALLOW_REAL_CLOUD=0)" };
  const vpsAlias = configuredVpsAlias();
  const res = await runAsync("ssh", ["-o", "ConnectTimeout=4", "-o", "BatchMode=yes", vpsAlias, remoteScript], { timeout: 8000 });
  if (!res.ok) return { ...parseVpsProbe(""), error: res.stderr || "ssh failed" };
  return parseVpsProbe(res.stdout);
}

export async function probeColab({ fast = false } = {}) {
  const sessions = localSessions();
  const exe = findColabExe();
  if (!exe) return { available: false, error: IS_VPS ? "run from the PC for Colab CU" : "colab CLI not found", sessions };
  if (fast) return { available: true, balanceCu: null, rateCuPerHour: null, hoursLeft: null, sessions, fast: true };
  if (isRealCloudBlocked()) return { available: false, error: "disabled (COMPUTE_ALLOW_REAL_CLOUD=0)", sessions };
  // The read takes 4 to 15 s on a busy PC, so a fresh one is reused and a failed one shows the last with its age.
  const last = lastColabUsage();
  if (last && last.ageMs < COLAB_USAGE_FRESH_MS) return { available: true, ...last.usage, readAt: last.readAt, sessions };
  const uRes = await runAsync(exe, ["usage"], { timeout: 40_000, env: { COLAB_CLI_ASSIGN_RETRIES: "0" } });
  const usage = parseColabUsage(`${uRes.stdout}\n${uRes.stderr}`);
  if (usage) {
    const readAt = new Date().toISOString();
    try {
      mkdirSync(path.dirname(colabUsageFile()), { recursive: true });
      writeFileSync(colabUsageFile(), `${JSON.stringify({ readAt, usage })}\n`);
    } catch {}
    return { available: true, ...usage, readAt, sessions };
  }
  const error = (uRes.stderr || uRes.stdout || "colab usage gave no answer in 40 s").slice(0, 160);
  if (last) return { available: true, ...last.usage, readAt: last.readAt, error, sessions };
  return { available: false, error, sessions };
}

const COLAB_USAGE_FRESH_MS = 5 * 60_000;
const colabUsageFile = () => path.join(fleetStateDir(), "colab-usage.json");

/** The last balance Colab gave, with its age, or null. */
export function lastColabUsage(now = Date.now()) {
  try {
    const { readAt, usage } = JSON.parse(readFileSync(colabUsageFile(), "utf8"));
    const ageMs = now - Date.parse(readAt);
    return usage?.balanceCu != null && ageMs >= 0 ? { readAt, usage, ageMs } : null;
  } catch {
    return null;
  }
}

async function probeT3Link(vps) {
  const tunnelUp = IS_VPS ? Boolean(vps?.t3Active) : await tcpOpen("127.0.0.1", VPS_T3_TUNNEL_PORT, 800);
  const { t3EnvironmentId, t3WorkspaceProjectId } = readConfig().vps;
  return { vpsLabel: VPS_HOSTNAME, vpsEnvironmentId: t3EnvironmentId, vpsWorkspaceProjectId: t3WorkspaceProjectId, tunnelPort: VPS_T3_TUNNEL_PORT, tunnelUp: Boolean(t3EnvironmentId) && tunnelUp };
}

/** The game host's name as the owner knows it (machines.json), else the role name "game-host". */
import { placeCommand, placeThread } from "./compute-pool/place-unified.mjs";

/** Where a T3 thread should run: delegates directly to the single unified placer (`placeThread`). */
export function pickThread(snap) {
  return placeThread("cpu", snap);
}

/** Pick the T3 boundary for a repo profile: delegates directly to the single unified placer (`placeThread`). */
export function pickEnv(profile, snap) {
  const tokens = profileNeedTokens(profile);
  const need = parseNeed(tokens.join(",") || "cpu");
  const d = placeThread(need, snap);
  return { ...d, gpuApi: need.gpuApi ?? null };
}

async function pickEnvCommand(argv) {
  return placeCommand(["--kind", "thread", ...argv], {
    placementSnapshot, buildCandidates, probePc, probeVps, probeFleetHub, probeT3Link, findVpsNode, loadRepoProfile, profileNeedTokens,
  });
}

export const PC_DISK_WARN_GB = 200;
export const PC_DISK_CRIT_GB = 100;

/** Low-space warning for the PC's C: drive, or null when free space is healthy. */
export function pcDiskWarning(freeGb, warnGb = PC_DISK_WARN_GB, critGb = PC_DISK_CRIT_GB) {
  if (typeof freeGb !== "number" || !Number.isFinite(freeGb) || freeGb >= warnGb) return null;
  const level = freeGb < critGb ? "CRITICAL" : "LOW";
  return {
    level,
    tag: ` (${level} — run compute disk)`,
    line: `  PC disk ${level.toLowerCase()} (${freeGb} GB free < ${freeGb < critGb ? critGb : warnGb} GB threshold): run \`compute disk --prune-releases --prune-unpacked --prune-captures --capture-age-hours 24 --apply\` (or \`compute disk\` to inspect).`,
  };
}

export function printStatus(snap, elapsedMs, hostLoad = readHostLoad()) {
  const { pc, vps, colab, t3, fleet } = snap;
  if (pc.local) {
    const cpuPct = pc.cpuPct ?? hostLoad?.cpuPct;
    const overload = hostOverloaded(hostLoad ? { ...hostLoad, cpuPct } : { cpuPct });
    const gameStr = pc.activeGames.length ? ` | GAMING (${pc.activeGames.map((g) => g.name).join(", ")})` : "";
    let guardStr = "";
    try {
      const fl = JSON.parse(readFileSync(path.join(fleetStateDir(), "fleet-load.json"), "utf8"));
      if (fl?.pc && Date.now() - Number(fl.pc.at) <= 15_000 && fl.pc.guardCapPct != null) {
        const gUsed = fl.pc.guardCpuPct != null ? `${((fl.pc.guardCpuPct * (fl.pc.cores || 24)) / 100).toFixed(1)}c` : "?";
        const gCap = `${fl.pc.guardCapPct}% (${(((fl.pc.cores || 24) * fl.pc.guardCapPct) / 100).toFixed(1)}c)`;
        const gProcs = fl.pc.guardProcs != null ? `, ${fl.pc.guardProcs}p` : "";
        const gAff = fl.pc.guardAffinityMask ? ", half-CPU" : "";
        guardStr = ` | guard ${gUsed}/${gCap}${gProcs}${gAff}`;
      }
    } catch {}
    const gpuStr = pc.gpu
      ? `${pc.gpu.name}: ${pc.gpu.utilPct}% GPU, ${(pc.gpu.vramUsedMb / 1024).toFixed(1)}/${(pc.gpu.vramTotalMb / 1024).toFixed(1)} GB VRAM, ${pc.gpu.tempC}C`
      : "no NVIDIA GPU";
    const diskWarn = pcDiskWarning(pc.diskFreeGb);
    console.log(`PC (${pc.host}): CPU ${cpuPct == null ? "unknown" : `${cpuPct}%`}${overload ? " (overloaded)" : ""}${guardStr}${gameStr} | ${gpuStr} | RAM ${pc.ramFreeGb}/${pc.ramTotalGb} GB free | C: ${pc.diskFreeGb ?? "?"} GB free${diskWarn ? diskWarn.tag : ""}`);
    if (diskWarn) console.log(diskWarn.line);
    // The last per-machine count of agent processes nothing owns (compute-pool/ghosts.ts).
    try {
      const rows = JSON.parse(readFileSync(path.join(fleetStateDir(), "ghosts.json"), "utf8")).machines;
      console.log(`Ownerless agent processes: ${rows.map((m) => `${m.name} ${m.error ? `? (${m.error})` : m.ownerless}`).join(" | ")}`);
    } catch {}
    if (pc.gpuApps?.length) console.log(`  PC GPU held by: ${pc.gpuApps.map((a) => `${a.name}(pid ${a.pid}, ${(a.usedMb / 1024).toFixed(1)}G)`).join(", ")}`);
    if (pc.agentGames?.length) console.log(`  PC agent game tests: ${pc.agentGames.map((g) => `${g.name}(pid ${g.pid}, ${g.ramGb}G, headless/agent)`).join(", ")}`);
    if (pc.heavyLocal?.length) console.log(`  PC heavy jobs: ${pc.heavyLocal.map((h) => `${h.name}(${h.ramGb}G)`).join(", ")}`);
  }

  if (vps && vps.reachable) {
    const games = `ASE ${vps.arkMapsRunning || "off"} | ASA ${vps.asaServersRunning || "off"}`;
    const cpu = vps.cpuPct == null ? "" : `CPU ${vps.cpuPct}% | `;
    const t3Str = vps.t3Active ? (t3.tunnelUp ? `T3 linked (${machineName(GAME_HOST)} UP)` : "T3 up (PC tunnel down)") : "T3 off";
    const idle = Math.max(0, vps.cores - vps.load1).toFixed(1);
    const slider = snap.vpsNode?.limits;
    const limits = vpsLimits(vps, slider);
    const caps = [limits.cores == null ? null : `${limits.cores} cores`, limits.ramGb == null ? null : `${limits.ramGb} GB RAM`].filter(Boolean);
    const pressure = vps.psi ? [vps.psi.cpu10, vps.psi.mem10, vps.psi.io10] : [];
    const pool = [
      vps.poolCpuIdle ? "fluid SCHED_IDLE" : "pool SCHED_IDLE inactive",
      pressure.some((pct) => pct > 0) ? `PSI cpu/mem/io ${pressure.map((pct) => pct == null ? "?" : `${pct}%`).join("/")}` : null,
      slider?.enabled === false ? "pool PAUSED" : null,
      caps.length ? `slider cap ${caps.join(" / ")}` : null,
    ].filter(Boolean).join(" | ");
    console.log(`VPS (${VPS_HOSTNAME}): ${cpu}${vps.cores} cores, ~${idle} idle (load ${vps.load1}) | RAM ${vps.ramAvailGb}/${vps.ramTotalGb} GB free | Disk ${vps.diskFreeGb}/${vps.diskTotalGb} GB free | ${games} | ${t3Str} | ${pool}`);
    if (vps.activeJobs?.length) console.log(`  VPS hot procs: ${vps.activeJobs.join(" ; ")}`);
    for (const l of hostShareLines(vps.hostSplit, movedOff(decisionsFile()))) console.log(l);
  } else if (vps) {
    console.log(`VPS (${VPS_HOSTNAME}): UNREACHABLE (${vps.error || "offline"})`);
  }

  if (colab) {
    if (colab.available) {
      const sess = colab.sessions.length ? colab.sessions.map((s) => `${s.name}(${s.hardware})`).join(", ") : "none";
      const cuStr = colab.fast
        ? "CU skipped (--fast)"
        : `${colab.balanceCu != null ? colab.balanceCu.toFixed(2) : "?"} CU${colab.rateCuPerHour != null ? ` burning ${colab.rateCuPerHour.toFixed(2)} CU/h` : ""}${colab.hoursLeft != null ? `, ${Math.floor(colab.hoursLeft / 24)} days at this rate` : ""}${colab.error ? ` (read ${Math.round((Date.now() - Date.parse(colab.readAt)) / 60_000)} min ago; now: ${colab.error})` : ""}`;
      console.log(`Colab CU: ${cuStr} | live sessions: ${sess}`);
    } else if (!IS_VPS) {
      console.log(`Colab CU: unavailable (${colab.error || "not configured"})`);
    }
  }

  // Other fleet machines; the VPS's own fleet node is already the VPS line above.
  const others = (fleet?.nodes || []).filter((n) => n !== snap.vpsNode);
  if (others.length) {
    console.log(`Fleet machines (${others.filter((n) => n.online).length}/${others.length} online):`);
    for (const n of others) {
      const st = !n.online ? "OFFLINE" : n.limits.enabled ? "ONLINE" : "PAUSED";
      const osTag = n.hardware.platform === "win32" ? "Win" : n.hardware.platform === "linux" ? "Linux" : n.hardware.platform;
      const gpuAllow = n.hardware.gpuName ? `GPU ${n.limits.gpuMode} ${n.limits.gpuMode === "off" ? 0 : n.limits.maxVramGb}/${n.hardware.vramTotalGb}G` : "CPU-only";
      console.log(`  [${st}] ${n.label} (${osTag}, id:${n.id}) | allow ${n.limits.maxCores}/${n.hardware.cores}c, ${n.limits.maxRamGb}/${Math.floor(n.hardware.ramTotalGb)}G RAM, ${gpuAllow}, disk ${n.limits.maxDiskGb}G`);
    }
  }
  if (fleet?.configured && !fleet.reachable) console.log(`Fleet hub: UNREACHABLE (${fleet.error})`);

  const leases = fleet?.leases || [];
  if (leases.length) {
    console.log(`Pool jobs (${leases.length}):`);
    for (const l of leases) printLease(l);
  }

  printPrices(snap);

  const threads = [...(pc.activeThreads || []).map((t) => ({ where: "PC", ...t })), ...(vps?.vpsThreads || []).map((t) => ({ where: "VPS", ...t }))];
  if (threads.length) {
    console.log(`Live T3 threads (${threads.length}):`);
    for (const t of threads.slice(0, 8)) console.log(`  [${t.where}] ${(t.title || t.threadId).slice(0, 72)} (${t.provider || "?"})`);
  }
  console.log(`(${elapsedMs} ms)`);
}

/**
 * GCP for status and cost: the live inventory (about 3 s, cached to gcp-status.json) normally; on --fast, or on a
 * machine without gcloud, the cached one rolled forward to now (uptime, accrued $, credit) with no network.
 */
export async function statusGcp(fast) {
  if (fast || !findGcloud()) {
    const c = cachedGcpStatus();
    return c.available || findGcloud() ? c : null;
  }
  return probeGcpLive();
}

function printPrices(snap) {
  const lines = costLines({ vps: snap.vps, colab: snap.colab, gcp: snap.gcp, boat: snap.boat, instabox: snap.instabox, cloudflare: snap.cloudflare, pc: snap.pc, gcpPrices: loadPrices(), rows: snap.usageRows ?? readUsage(), capacity: snap.capacity });
  console.log("Prices and usage:");
  for (const l of lines) console.log(`  ${l}`);
  if (snap.capacity) console.log(capacityStatusLine(snap.capacity));
  if (snap.boat?.cached) console.log(`  Boat numbers from ${snap.boat.readAt} (cached for --fast; re-read live before any start)`);
  try {
    const fl = JSON.parse(readFileSync(path.join(fleetStateDir(), "fleet-load.json"), "utf8"));
    if (fl?.boat && !snap.boat?.sandboxes?.length) {
      const ageMin = fl.boat.readAt ? Math.max(0, Math.round((Date.now() - Date.parse(fl.boat.readAt)) / 60_000)) : null;
      const hrs = fl.boat.planHoursLeft != null ? `, ${fl.boat.planHoursLeft.toFixed(1)} plan h left` : "";
      console.log(`  Boat pool (cached${ageMin != null ? ` ${ageMin}m ago` : ""}): ${fl.boat.idleLarge} idle large, ${fl.boat.idleDefault} idle default, ${fl.boat.busyCount} busy${hrs}`);
    }
  } catch {}
}

// --- Boat display cache for --fast reads -----------------------------------------------------------
// `boat billing` + `boat list` cost ~0.5 s of process starts, which alone blew the 0.4 s budget of
// `status --fast`. A live (non---fast) status/cost read therefore leaves its Boat answer in
// boat-status.json; a --fast read shows it only while it is at most BOAT_STATUS_CACHE_MAX_AGE_MS old
// (marked cached, age printed) and otherwise says so honestly. Display only: placement (boatPlacement)
// and the spend guard (openBoat) NEVER read this file — they re-read Boat live before any start.

export const BOAT_STATUS_CACHE_MAX_AGE_MS = 60_000;

// Mirrors computeStateDir() in state-dir.mjs (kept local so this file's import block stays untouched).
const fleetStateDir = () => {
  const raw = process.env.COMPUTE_STATE_DIR;
  return typeof raw === "string" && raw.trim() ? path.resolve(raw.trim()) : path.join(HOME, ".compute-fleet");
};
export const boatStatusCacheFile = () => path.join(fleetStateDir(), "boat-status.json");

/** Leave a live Boat probe answer for --fast readers. Best-effort; only successful reads are cached. */
export function writeBoatStatusCache(boat, now = Date.now()) {
  if (!boat?.available) return;
  try {
    const file = boatStatusCacheFile();
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ readAt: new Date(now).toISOString(), boat })}\n`);
  } catch {}
}

/** The Boat answer a --fast read may show: the cached one while fresh, else an honest skip. */
export function cachedBoatStatus({ now = Date.now(), maxAgeMs = BOAT_STATUS_CACHE_MAX_AGE_MS } = {}) {
  let cache = null;
  try {
    const file = boatStatusCacheFile();
    if (existsSync(file)) cache = JSON.parse(readFileSync(file, "utf8"));
  } catch {}
  const readAt = cache?.boat?.available ? Date.parse(cache.readAt) : NaN;
  if (Number.isFinite(readAt)) {
    const ageMs = Math.max(0, now - readAt);
    if (ageMs <= maxAgeMs) return { ...cache.boat, cached: true, readAt: cache.readAt };
    const age = ageMs < 120_000 ? `${Math.round(ageMs / 1000)}s` : `${Math.round(ageMs / 60000)}m`;
    return { available: false, error: `skipped (--fast; last Boat read ${age} ago)` };
  }
  return { available: false, error: "skipped (--fast)" };
}

function printLease(l) {
  console.log(leaseLine(l));
}

export async function gatherSnapshot({ fast = false, localOnly = false } = {}) {
  if (localOnly) {
    if (IS_VPS) {
      const vps = await probeVps();
      return { timestamp: new Date().toISOString(), pc: await probePc({ fast }), vps, colab: null, t3: await probeT3Link(vps) };
    }
    return { timestamp: new Date().toISOString(), pc: await probePc({ fast }), vps: null, colab: null, t3: null };
  }
  // --fast never spawns Boat (two ~0.25 s process starts): it shows the cached display answer while fresh.
  const safeProbeBoat = () => {
    if (isRealCloudBlocked()) return Promise.resolve({ available: false, error: "disabled (COMPUTE_ALLOW_REAL_CLOUD=0)" });
    if (fast) return Promise.resolve(cachedBoatStatus());
    return probeBoat().then((boat) => { writeBoatStatusCache(boat); return boat; });
  };
  const safeProbeInstabox = () => {
    if (isRealCloudBlocked()) return Promise.resolve(undefined);
    if (fast || !findInstabox()) return Promise.resolve(undefined);
    return probeInstabox();
  };
  const safeStatusGcp = () => (!fast && isRealCloudBlocked() ? Promise.resolve({ available: false, error: "disabled (COMPUTE_ALLOW_REAL_CLOUD=0)" }) : statusGcp(fast));
  // The two network reads go out first: everything after them (the PC's process starts, file reads) runs while they
  // are in flight instead of before they leave (about 50 ms of a --fast read). The tunnel check needs the VPS probe
  // only on the VPS itself; elsewhere it overlaps the other probes.
  const vpsP = probeVps();
  const fleetP = probeFleetHub();
  const t3P = IS_VPS ? null : probeT3Link(null);
  const [pc, vps, colab, fleet, gcp, boat, instabox, cloudflare] = await Promise.all([probePc({ fast }), vpsP, probeColab({ fast }), fleetP, safeStatusGcp(), safeProbeBoat(), safeProbeInstabox(), probeCloudflare({ fast: true, cachedOnly: fast })]);
  const t3 = t3P ? await t3P : await probeT3Link(vps);
  const rows = readUsage();
  const capacity = refreshCapacity({ boat, colab, gcp, cloudflare, usageRows: rows });
  const snap = {
    timestamp: new Date().toISOString(),
    pc,
    vps,
    colab,
    gcp,
    boat,
    instabox,
    cloudflare,
    fleet,
    vpsNode: findVpsNode(fleet.nodes),
    t3,
    prices: priceList(loadPrices()),
    usage: { last24h: summarizeUsage(rows, { days: 1 }), last30d: summarizeUsage(rows, { days: 30 }) },
    useItOrLoseIt: capacityWarnings(capacity),
  };
  // printPrices needs the same rows: hand them over instead of parsing usage.jsonl twice (not enumerable: never in --json).
  Object.defineProperty(snap, "capacity", { value: capacity });
  return Object.defineProperty(snap, "usageRows", { value: rows });
}

/** Needs the Linux box can take with nothing but its own answer: CPU work with no capability the hub's node record holds. */
const boxOnlyNeed = (need) => !need.gpu && !need.local && !need.crossTarget && !need.gpuApi && !need.envVerified && (!need.os || need.os === "linux" || need.os === "any");

/**
 * Start the one hop to the Linux box (box-lease.mjs): over the standing ssh-mux connection from another machine, as a
 * local child on the box itself. Its first answer is the box's view (load, RAM, pressure, sliders, routing); the same
 * holder later takes the vps lease (runJob step 1). null when real resources are off (the test runs) or the mux is.
 * COMPUTE_BOX_DAEMON_PORT points the holder at another compute-daemon on the box (a side-by-side proof run).
 */
export function startBoxHop() {
  if (isRealCloudBlocked()) return null;
  const env = process.env.COMPUTE_BOX_DAEMON_PORT ? { LEASE_DAEMON_PORT: process.env.COMPUTE_BOX_DAEMON_PORT } : {};
  if (IS_VPS) return openBoxHop({ holder: localHolder, env });
  if (process.env.COMPUTE_SSH_MUX === "0") return null;
  return openBoxHop({ holder: muxHolder(VPS_SSH), env });
}

/**
 * The box's fleet facts (sliders, routing) as placement may use them, or null to ask the hub. They are pushed to the box
 * (box-lease.mjs), so they are current while the box's sockets are up (`live`); when they are not, they are still the
 * latest the hub had if this machine also cannot reach the hub (it was marked down) or no hub is configured.
 */
export function trustedBoxFleet(view, { hubOn = true, hubDown = false } = {}) {
  const f = view?.fleet;
  if (!f) return null;
  const ok = (live) => live || !hubOn || hubDown;
  if (!ok(f.limitsLive) || !ok(f.routingLive)) return null;
  return { vpsNode: f.limits ? { id: f.nodeId ?? "vps", label: VPS_HOSTNAME, limits: f.limits } : null, routing: f.routing ?? null };
}

/**
 * Only the probes a need's placement reads: the PC for local needs, the VPS and fleet for CPU, Colab sessions for both.
 * One hop first (`opts.hop`, runWithRetry's own call): for work the box can take, the box's answer replaces the daemon
 * probe, and when its pushed sliders and routing are current and put vps first, the hub is not read at all: the job
 * goes straight to the lease (`boxHop` in the snapshot, taken in runJob) with Boat, the PC and fleet machines deferred.
 * Tiered CPU placement otherwise: probe the hub and the VPS first; when the owner's order puts the VPS first, it is
 * reachable and not excluded, Boat and the PC are not probed at all and the snapshot marks them deferred
 * (`deferredPlaces`, boat.deferred) so nothing reports them as broken and runWithRetry can fall back to a full probe.
 * `opts.tier === "full"`, a VPS that is unreachable/excluded, or another place ranked first probes everything, exactly
 * as before. `opts.probes = { vps, fleet, boat, pc, hop }` is a test seam (never the network).
 */
/** Map of enrolled fleetNodeId -> local SSH host alias from ~/.compute-fleet/hosts.json (for fast ssh-mux + git delta). */
function readHostSshByNode() {
  if (isRealCloudBlocked()) return {};
  try {
    const f = process.env.COMPUTE_HOSTS_FILE || path.join(fleetStateDir(), "hosts.json");
    if (!existsSync(f)) return {};
    const raw = JSON.parse(readFileSync(f, "utf8"));
    const hosts = Array.isArray(raw) ? raw : raw?.hosts;
    const out = {};
    for (const h of hosts ?? []) {
      if (h?.fleetNodeId && h?.sshHost && h.status !== "retired" &&
          !(h.status === "cancelled" && (!h.cancelDate || h.cancelDate <= new Date().toISOString().slice(0, 10))))
        out[h.fleetNodeId] = h.sshHost;
    }
    return out;
  } catch {
    return {};
  }
}

/** Fleet node ids whose hosts.json entry holds the active `door-runner` role (pool jobs stay off them even before worker restart). */
function readDoorRunnerNodeIds() {
  if (isRealCloudBlocked()) return [];
  try {
    const f = process.env.COMPUTE_HOSTS_FILE || path.join(fleetStateDir(), "hosts.json");
    if (!existsSync(f)) return [];
    const raw = JSON.parse(readFileSync(f, "utf8"));
    const hosts = Array.isArray(raw) ? raw : raw?.hosts;
    const today = new Date().toISOString().slice(0, 10);
    return (hosts ?? [])
      .filter((h) => h?.fleetNodeId && Array.isArray(h.holds) && h.holds.includes("door-runner") &&
        h.status !== "retired" && !(h.status === "cancelled" && (!h.cancelDate || h.cancelDate <= today)))
      .map((h) => h.fleetNodeId);
  } catch {
    return [];
  }
}

export async function placementSnapshot(need, opts = {}) {
  const asked = need?.gpu || need?.local || opts?.here ? [] : import("./compute-pool/colab-runner.mjs").then((m) => m.readColabRunners());
  return { ...(await machineSnapshot(need, opts)), colabRunners: await asked };
}

async function machineSnapshot(need, opts = {}) {
  const { here = false, cloud = false, tier, exclude, probes } = opts ?? {};
  const P = {
    vps: probes?.vps ?? probeVps,
    fleet: probes?.fleet ?? probeFleetHub,
    boat: probes?.boat ?? (() => boatPlacement()),
    pc: probes?.pc ?? probePc,
    hop: probes?.hop ?? startBoxHop,
  };
  const excluded = new Set(exclude ?? []);
  // Hosts closed to pool work (game-host.mjs, hosts.json poolWork: false): never probed, never hopped to, never first.
  // A --here job on the box itself is the user's pin and keeps it (the here branch below).
  const closedPlaces = opts.closedPlaces ?? readClosedPlaces();
  const vpsClosed = closedPlaces.vps && !here ? { reachable: false, error: closedPlaces.vps } : null;
  if (vpsClosed) excluded.add("vps");
  // The built-in order from the capacity ledger (cost-order.mjs); null on a machine with no ledger. A cancelled host
  // still paid into the future counts only once the hub shows it as a fleet node, so the order is re-read with the nodes.
  const ledger = opts.costOrder === undefined ? readCapacity() : null;
  const orderFor = (nodes = []) => (opts.costOrder !== undefined ? opts.costOrder : costOrder(ledger, { enrolledHosts: enrolledHostsFrom(ledger.rows.filter((r) => r.kind === "flat"), nodes) }));
  // A quiet job can never run on the VPS, so "the VPS is first" must not stop Boat (and the PC) from being probed.
  if (need?.quiet) excluded.add("vps");
  let hop = opts.hop && boxOnlyNeed(need) && !excluded.has("vps") && (!here || IS_VPS) && !(cloud && IS_VPS) ? P.hop() : null;
  opts.onHop?.(hop);
  let view = null;
  if (hop) {
    try {
      view = await hop.view;
    } catch {
      hop = null; // the box cannot be reached: the probes below say so, and the hub places
    }
  }
  const hubCfg = loadHubConfig();
  const fleetFacts = trustedBoxFleet(view, { hubOn: Boolean(hubCfg && queueHubAllowed(hubCfg)), hubDown: hubDownRecently() != null });
  // The game host's local jobs share the same aggregate limits as jobs arriving over SSH.
  if (here && IS_VPS) {
    const [vps, fleet] = await Promise.all([view ?? P.vps(), fleetFacts ? null : P.fleet()]);
    if (fleetFacts) return { vps, vpsNode: fleetFacts.vpsNode, leases: [], onVps: true, boxHop: hop };
    return { vps, vpsNode: findVpsNode(fleet?.nodes ?? []), leases: fleet?.leases ?? [], onVps: true, boxHop: hop };
  }
  if (here) {
    const pcP = IS_WIN ? P.pc({ here: true, gpu: need.gpu }) : Promise.resolve(null);
    return { pc: await pcP, onVps: IS_VPS, colab: { available: false }, gcp: { available: false } };
  }
  const blocked = isRealCloudBlocked();
  const disabled = { available: false, error: "disabled (COMPUTE_ALLOW_REAL_CLOUD=0)" };
  // File-only prep (Colab exe/sessions, gcloud presence, prices): no network here — the credit guard, quota and
  // orphan sweep run only when a job actually opens a VM. Computed after the branch's probes are started below,
  // so these few ms overlap the network wait instead of delaying placement.
  const noInputTransport = { available: false, error: "input bundles require configured SSH" };
  const cold = () => {
    if (opts.inputFile) return { colab: noInputTransport, gcp: noInputTransport };
    const exe = findColabExe();
    const colab = blocked && !probes ? disabled : { available: Boolean(exe), sessions: localSessions(), error: exe ? null : "colab CLI not installed on this machine" };
    const gcp = blocked ? disabled : findGcloud() ? { available: true, prices: loadPrices(), warmVms: liveWarmGcpVms() } : { available: false, error: "gcloud not installed on this machine" };
    return { colab, gcp };
  };
  if (need.local) {
    const pcP = P.pc();
    const fleetP = P.fleet();
    const { colab } = cold();
    const [pc, fleet] = await Promise.all([pcP, fleetP]);
    return { pc, fleetNodes: fleet?.nodes ?? [], leases: fleet?.leases ?? [], routing: fleet?.routing ?? null, colab };
  }
  if (need.gpu) {
    // Fleet machines whose owners' GPU sliders allow it join GPU placement; owner's GPU order comes with them. The
    // RTX 3070 joins too when the cost order ranks it before GCP's credit, so only then is the PC probed.
    const order = orderFor();
    const fleetP = P.fleet();
    const pcP = pcGpuInOrder(order) && !cloud && (IS_WIN || probes?.pc) ? P.pc() : null;
    const { colab, gcp } = cold();
    const [fleet, pc] = await Promise.all([fleetP, pcP]);
    return { colab, gcp, pc, fleetNodes: fleet?.nodes ?? [], vpsNode: findVpsNode(fleet?.nodes ?? []), leases: fleet?.leases ?? [], onVps: IS_VPS, routing: fleet?.routing ?? null, costOrder: order };
  }
  const deferred = (why) => ({ boat: { available: false, deferred: true, error: `not probed: ${why}` }, pc: null, deferredPlaces: ["boat", "pc", "fleet"] });
  const early = orderFor();
  // A box whose game host share is full (host-share.mjs) cannot take new heavy work: probe Boat and the rest now.
  const shareFull = (box) => Boolean(hostShareVerdict(box?.hostSplit, 1)?.full);
  const hasOtherFleetNode = (routing) => {
    const off = new Set(routing?.disabled ?? []);
    if ((routing?.cpuOrder ?? []).some((k) => k.startsWith("fleet:") && !off.has(k))) return true;
    return Object.keys(readHostSshByNode()).some((id) => !off.has(`fleet:${id}`));
  };
  if (fleetFacts && tier !== "full" && !shareFull(view) && view?.reachable && !hostsLiveGames(view) && !excluded.has("vps") && !hasOtherFleetNode(fleetFacts.routing) && vpsFirstIn(fleetFacts.routing, early ? rankKeys(["vps", "boat", "colab", "pc", "gcp"], early.cpu).keys : null)) {
    const { colab, gcp } = cold();
    return { vps: view, vpsNode: fleetFacts.vpsNode, fleetNodes: [], leases: [], colab, gcp, onVps: IS_VPS, routing: fleetFacts.routing, costOrder: early, ...deferred("vps is first and answered for itself"), boxHop: hop };
  }
  const vpsP = vpsClosed ?? view ?? (opts.skipDeadVps ? { reachable: false, error: opts.skipDeadVps } : P.vps());
  const fleetP = P.fleet();
  const { colab, gcp } = cold();
  const [vps, fleet] = await Promise.all([vpsP, fleetP]);
  const fleetNodes = fleet?.nodes ?? [];
  const vpsNode = findVpsNode(fleetNodes);
  const hostSshByNode = readHostSshByNode();
  const doorRunnerNodeIds = readDoorRunnerNodeIds();
  const base = { vps, fleetNodes, vpsNode, hostSshByNode, doorRunnerNodeIds, leases: fleet?.leases ?? [], colab, gcp, onVps: IS_VPS, routing: fleet?.routing ?? null, boxHop: hop, costOrder: orderFor(fleetNodes), closedPlaces };
  if (opts.inputFile) return { ...base, boat: noInputTransport, pc: null };
  const first = cpuRoutingOrder({ routing: base.routing, fleetNodes, vpsNode, costOrder: base.costOrder, closedPlaces })[0];
  if (tier !== "full" && !shareFull(vps) && !hostsLiveGames(vps) && first === "vps" && vps?.reachable && !excluded.has("vps")) {
    return {
      ...base,
      boat: { available: false, deferred: true, error: "not probed: vps is first and reachable" },
      pc: null,
      deferredPlaces: ["boat", "pc"],
    };
  }
  const [boat, instabox, pc] = await Promise.all([
    blocked && !probes?.boat ? disabled : P.boat(),
    blocked && !probes?.instabox ? undefined : probes?.instabox ? probes.instabox() : findInstabox() ? instaboxPlacement() : undefined,
    !cloud && (IS_WIN || probes?.pc) ? P.pc() : null,
  ]);
  return { ...base, boat, ...(instabox !== undefined ? { instabox } : {}), pc };
}

/** InstaBox for placement: live usage + sandboxes in parallel; the spend guard runs again when a VM opens. */
export async function instaboxPlacement({ find = findInstabox, usage = readInstaboxUsage, list = listInstaboxSandboxes } = {}) {
  if (!find()) return { available: false, error: "instabox CLI not installed on this machine" };
  const [u, sandboxes] = await Promise.all([usage(), list().catch(() => [])]);
  return u.ok
    ? { available: true, usage: u.usage, sandboxes, readAtMs: Date.now() }
    : { available: false, error: `instabox usage unreadable: ${u.error}` };
}

/** Boat for placement: live billing + running sandboxes in parallel (degrades to sandboxes: [] if list fails); the guard runs again when a VM opens. */
export async function boatPlacement({ find = findBoat, billing = readBilling, list = listSandboxes } = {}) {
  if (!find()) return { available: false, error: "boat CLI not installed on this machine" };
  const [b, sandboxes] = await Promise.all([billing(), list().catch(() => [])]);
  // A billing read is a ledger refresh (capacity.mjs): placement's next cost order sees the hours Boat says are left.
  if (b.ok) refreshCapacity({ boat: { billing: b.billing } });
  // readAtMs lets openBoat (boat.mjs) reuse this read instead of asking Boat again a moment later.
  return b.ok ? { available: true, billing: b.billing, sandboxes, readAtMs: Date.now() } : { available: false, error: `boat billing unreadable: ${b.error}` };
}

/** `--gpu`, `--gpu=24` (GB of VRAM), `--gpu=h100` (a Colab tier), `--gpu=3070!` (local GPU) -> a need part. */
export function gpuNeed(v) {
  if (v == null || v === "") return "gpu";
  const s = String(v).trim().toLowerCase();
  if (s === "3070!" || s === "rtx3070!") return "rtx3070";
  if (/^(rtx)?3070$/.test(s)) throw new Error("--gpu=3070! (with the !) pins the local GPU; without it any remote GPU is used");
  if (/^\d+(\.\d+)?g?$/.test(s)) return `vram=${parseFloat(s)}`;
  return `gpu:${s}`;
}

/**
 * Flags `compute run` no longer takes, each with the one line that says what to do instead. They fail fast (exit 2)
 * rather than being ignored, so a script that leaned on one learns it the first time it runs.
 */
export const REMOVED_RUN_FLAGS = {
  "--queue": "--queue left `compute run`: use `compute queue add -- <cmd>`",
  "--priority": "--priority left `compute run`: use `compute queue add --priority <high|normal|low> -- <cmd>`",
  "--gcp-hours": "--gcp-hours is gone: every pool GCP VM already deletes itself after 2 h; drop it",
  "--keep-warm": "--keep-warm is gone; drop it (compute keeps Boat VMs warm by itself)",
  "--cpu": "--cpu is gone: CPU is the default; drop it",
  "--local-gpu": "--local-gpu is gone: use --gpu=3070!",
  "--sync": "--sync is gone: your working tree is always copied; drop it",
  "--gpu-type": "--gpu-type is gone: use --gpu=<tier>, e.g. --gpu=h100",
  "--project": "--project is gone: the pool names jobs itself; drop it",
  "--name": "--name is gone: the pool names jobs itself; drop it",
  "--script": "--script is gone: put the command after the flags",
};

/**
 * Parse `compute [flags] <cmd...>`, `run` and `map` arguments. Flags come first; the first word that is not a flag (or
 * everything after `--`) is the command.
 * Not in help, kept as debug overrides: --node <machine|boat|gcp> (pins one place, which switches off the retry and the
 * FleetHub queue), --cwd, --no-sync, --keep, --no-warm, --no-wait (return 69 instead of waiting on the FleetHub queue).
 * --cloud parses and does nothing: compute never puts a job on the PC while a vps, Boat, fleet or Colab place has room,
 * nor while a game runs (cloud-replay.test.mjs replays every recorded --cloud decision to prove it).
 */
export function parseRunArgs(argv) {
  const o = { need: null, outs: [], sync: true, cwd: process.cwd(), keep: false, noWarm: false, dryRun: false, node: null, each: null, noPaid: false, cmdParts: [], scriptFile: null, here: false, cloud: false, noWait: false, flags: [], ramGiven: false, untilLog: null, untilPort: null, untilHttp: null, failOn: null, stall: null, spin: null, sift: process.env.COMPUTE_SIFT === "1", directExec: process.env.COMPUTE_DIRECT_EXEC !== "0", detach: null };
  const parts = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      o.cmdParts = argv.slice(i + 1);
      break;
    }
    if (!a.startsWith("-") || a === "-") {
      o.cmdParts = argv.slice(i);
      break;
    }
    if (a === "--help" || a === "-h") return { ...o, help: true };
    const eq = a.indexOf("=");
    const f = a.startsWith("--") && eq > 0 ? a.slice(0, eq) : a;
    const inline = a.startsWith("--") && eq > 0 ? a.slice(eq + 1) : null;
    const val = () => {
      if (inline != null) return inline;
      if (i + 1 >= argv.length) throw new Error(`${f} needs a value`);
      return argv[++i];
    };
    if (Object.hasOwn(REMOVED_RUN_FLAGS, f)) throw new Error(REMOVED_RUN_FLAGS[f]);
    if (f === "--artifact") throw new Error("--artifact is not a flag; use --out <glob> to bring files back");
    if (f === "--need") parts.push(val());
    else if (f === "--out") o.outs.push(val());
    else if (f === "--inputs") o.inputFile = path.resolve(val());
    else if (f === "--cwd") o.cwd = path.resolve(val());
    else if (f === "--each") o.each = val();
    else if (f === "--node") o.node = val();
    else if (f === "--file" || f === "-f") o.scriptFile = val();
    else if (f === "--no-sync") o.sync = false;
    else if (f === "--keep") o.keep = true;
    else if (f === "--no-warm") o.noWarm = true;
    else if (f === "--dry-run") o.dryRun = true;
    else if (f === "--no-paid") o.noPaid = true;
    else if (f === "--here") o.here = true;
    else if (f === "--cloud") continue;
    else if (f === "--no-wait") o.noWait = true;
    else if (f === "--until-log") o.untilLog = toRegex("--until-log", val());
    else if (f === "--fail-on") o.failOn = toRegex("--fail-on", val());
    else if (f === "--until-port") {
      o.untilPort = Number(val());
      if (!(Number.isInteger(o.untilPort) && o.untilPort > 0 && o.untilPort < 65536)) throw new Error("--until-port takes a TCP port (1..65535)");
    } else if (f === "--until-http") {
      o.untilHttp = val();
      if (!/^https?:\/\//.test(o.untilHttp)) throw new Error("--until-http takes an http:// or https:// URL");
    } else if (f === "--stall") {
      o.stall = Number(val());
      if (!(o.stall > 0)) throw new Error("--stall takes seconds of no CPU, I/O and output (> 0)");
    } else if (f === "--spin") {
      o.spin = Number(val());
      if (!(o.spin > 0)) throw new Error("--spin takes seconds of silent high CPU (> 0)");
    } else if (f === "--sift") o.sift = true;
    else if (f === "--no-sift") o.sift = false;
    else if (f === "--no-direct-exec") o.directExec = false;
    else if (f === "--detach") o.detach = path.resolve(val());
    else if (f === "--gpu") parts.push(gpuNeed(inline));
    else throw new Error(`unknown flag ${f} (compute help lists the flags)`);
    if (["--here", "--no-wait", "--gpu", "--no-paid", "--until-log", "--until-port", "--until-http", "--fail-on", "--stall", "--spin", "--sift", "--no-sift", "--no-direct-exec", "--detach"].includes(f)) o.flags.push(f);
  }
  if (o.scriptFile != null) {
    if (o.cmdParts.length) throw new Error("--file cannot be combined with a trailing command");
    const raw = o.scriptFile === "-"
      ? readFileSync(0, "utf8")
      : readFileSync(existsSync(path.resolve(o.scriptFile)) ? path.resolve(o.scriptFile) : path.resolve(o.cwd, o.scriptFile), "utf8");
    const body = raw.replace(/\r\n/g, "\n");
    if (!body.trim()) throw new Error("--file input is empty");
    o.cmdParts = [body];
  }
  const text = parts.join(",") || "cpu";
  o.need = parseNeed(text);
  o.ramGiven = /(?:^|,)\s*(?:cpu:|ram=)\d/i.test(text);
  if (o.untilPort || o.untilHttp) o.here = true;
  if (o.inputFile) {
    if (o.here || o.node || o.need.local || o.need.gpu || o.each || (o.need.os && o.need.os !== "linux"))
      throw Error("--inputs requires one remote Linux CPU job on a configured SSH host");
    o.noPaid = true;
    o.cloud = true;
    o.need = parseNeed(parts.concat("os=linux").join(","));
    o.flags.push("--inputs");
  }
  if (o.detach && !(o.untilLog || o.untilPort || o.untilHttp)) throw new Error("--detach leaves a job running once its --until-log/--until-port/--until-http event fires; give one");
  if (!o.scriptFile && o.cmdParts.length === 1) {
    const encoded = /^@compute-shell:([A-Za-z0-9_-]+)$/.exec(o.cmdParts[0]);
    if (encoded) o.cmdParts = [Buffer.from(encoded[1], "base64url").toString("utf8")];
  }
  return o;
}

// Hooks pass a single shell line, while direct CLI callers usually pass argv.
// Resolve workspace shims before probing hosts or starting a speculative sync.
export function localEntry(opts) {
  if (opts.scriptFile) return opts;
  const cmd = commandLine(opts.cmdParts);
  const local = /(?:[A-Za-z]:[\\/]|[\s"']\/)[^\r\n"']*?[\\/]node_modules[\\/]|[\\/]node_modules[\\/]\.pnpm[\\/]/i.test(cmd);
  const head = /^(\s*(?:[A-Za-z_]\w*=\S+\s+)*)(vp|vitest)(?=\s|$)/i.exec(cmd);
  if (head) {
    const name = head[2];
    for (let dir = path.resolve(opts.cwd); ; dir = path.dirname(dir)) {
      const bin = path.join(dir, "node_modules", ".bin", name);
      if (existsSync(bin)) return { ...opts, localCmdParts: [head[1] + shQuote(bin.replaceAll("\\", "/")) + cmd.slice(head[0].length)] };
      if (path.dirname(dir) === dir || existsSync(path.join(dir, ".git"))) break;
    }
  }
  if (!local) return opts;
  if (opts.cloud || opts.node || opts.need.quiet || (IS_WIN && opts.need.os === "linux" && !opts.here))
    throw new Error("node_modules entry points require local execution; use a portable package script for remote jobs");
  return { ...opts, here: true };
}

export async function releaseHereUnderLoad(o, load = o.here ? readHostLoad() : null, platform = process.platform) {
  if (!o.here || o.node || o.scriptFile || o.need.local || o.need.gpu || o.untilPort || o.untilHttp || o.detach) return o;
  const pressure = hostOverloaded(load);
  if (!pressure) return o;
  const { portableHeavy } = await import("./compute-pool/hook.ts");
  const cmd = commandLine(o.cmdParts);
  if (isPinnedLocal(cmd) || !portableHeavy(cmd, o.cwd, platform)) return o;
  return { ...o, here: false, cloud: true, releasedHere: pressure };
}

/**
 * Where a job has to run, read from its repo's own marks (windows-only.ts), for every caller: the hook asked this
 * before, and an agent's own `compute -- ...` or a harness router did not. Twice on 2026-12-21 `timeout 590 cargo test
 * -p <crate>` (test-os = ["windows"]) went to a Linux box and failed with exit 101 while the PC was busy.
 *   - `// compute: here` (it changes this machine): --here, wherever the caller is.
 *   - Windows-only, caller on Windows: --here on this PC, queued for a PC slot under its Job Object ceiling
 *     (job.mjs), never a Linux box. A compile-only cargo build the cross toolchain builds whole may still leave.
 *   - Windows-only, caller elsewhere: need os=windows, so only a Windows machine takes it, or it is refused by name.
 * A need the caller typed (--need os=..., local, --node) wins. --cloud has no Windows place: refused, with the reason.
 */
export async function withPin(o, { platform = process.platform, triple } = {}) {
  if (o.node || o.scriptFile || o.need.local || o.need.os || o.need.gpu) return o;
  const cmd = commandLine(o.cmdParts);
  const { hereOnlyWhy, windowsOnlyWhy } = await import("./compute-pool/windows-only.ts");
  const here = hereOnlyWhy(cmd, o.cwd);
  if (here) {
    if (o.cloud) throw new Error(`${here}: it runs on the machine that started it, and --cloud never uses this one`);
    return { ...o, here: true, pinned: here };
  }
  const win = windowsOnlyWhy(cmd, o.cwd);
  if (!win) return o;
  if (platform !== "win32") return { ...o, need: parseNeed(`${o.need.text},os=windows`), pinned: win };
  const { cargoForPlace, hostTriple } = await import("./compute-pool/cargo-target.mjs");
  if (cargoForPlace(cmd, { hostTriple: triple ?? hostTriple(), placeOs: "linux", cwd: o.cwd, artifactsOnly: true })?.whole) return o;
  if (o.cloud) throw new Error(`needs Windows (${win}), and --cloud never uses this PC, the only Windows place`);
  return { ...o, here: true, pinned: win };
}

/**
 * A heavy build or test that runs on this Windows PC (--here, or pinned here) takes a PC slot first, waiting for one
 * when all are held (job.mjs): six workers that each start a 10-minute gate at once queue on the PC instead of freezing
 * it together (2026-12-21 01:43). Not inside another compute job (its parent already holds the slot, and waiting on
 * it would deadlock), not for a server or detached run (it would hold the slot for its whole life), not on a dry run.
 */
export async function withPcAdmission(o, { platform = process.platform, env = process.env } = {}) {
  if (platform !== "win32" || !o.here || o.dryRun || o.node || env.COMPUTE_JOB_ID) return o;
  if (o.untilLog || o.untilPort || o.untilHttp || o.detach || o.need.gpu || o.scriptFile) return o;
  const { heavyHere } = await import("./compute-pool/hook.ts");
  return heavyHere(commandLine(o.cmdParts), o.cwd) ? { ...o, pcAdmit: true } : o;
}

export function withRepoProfile(opts) {
  const profile = loadRepoProfile(opts.cwd);
  const tokens = profileNeedTokens(profile);
  if (!tokens.length && !profile.artifacts.length) return opts;
  const need = tokens.length ? parseNeed([...tokens, opts.need.text].join(",")) : opts.need;
  const vramGb = Math.max(need.vramGb, profile.gpu?.vramGb ?? 0);
  const merged = vramGb > need.vramGb ? parseNeed(`${need.text},vram=${vramGb}`) : need;
  return { ...opts, need: merged, outs: [...new Set([...opts.outs, ...profile.artifacts])] };
}

/**
 * The workspace or caller-local file an exit 127 could not find, or null when it was a missing tool. The shell says
 * "bash: .runs/x.sh: No such file or directory" for a missing script (dash: "sh: 1: ./x.sh: not found"), but
 * "bun: command not found" for a missing tool. Every place runs the same synced tree, so no other place has a missing
 * workspace file, a Windows host path (C:\...), or a caller's local /tmp script; retrying across Boat/Colab/GCP would
 * only waste boots. Other absolute paths (/opt/x/bin/tool) are machine-specific and still count as a missing tool.
 */
export function missingWorkspaceFile(stderr = "") {
  const shell = /^(?:\S*\/)?(?:ba|da|z|k)?sh(?:: line \d+|: \d+)?: ([A-Za-z]:[\\/][^\r\n:]+|[^\s:]+): (No such file or directory|not found)[ \t\r]*$/gm;
  for (const [, file, why] of String(stderr).matchAll(shell)) {
    if (/^(?:[A-Za-z]:[\\/]|\\\\|\/(?:var\/)?tmp\/)/.test(file)) return file;
    if (/^(?:\/|~)/.test(file)) continue;
    if (why === "not found" && !/[\\/]/.test(file)) continue; // dash's "sh: 1: bun: not found" is a missing tool
    return file;
  }
  return null;
}

/**
 * Non-retryable exit 127 reasons where retrying across Boat/Colab/GCP would only repeat the caller's own error:
 *   - missingWorkspaceFile (script/file not in the synced workspace, Windows C:\... path, /tmp/...)
 *   - bash quoting/escaping bugs whose "command" name contains spaces (`bash: line 1: echo ok: command not found` or `bash: line 1:  mount: command not found`)
 *   - `env -i` / custom `PATH=...` wiping PATH (`env: 'bash': No such file or directory`)
 */
export function nonRetryable127(stderr = "", cmd = "") {
  const missing = missingWorkspaceFile(stderr);
  if (missing) return `missing file ${missing}`;
  const text = String(stderr);
  // Leading whitespace or internal spaces in the command name before `: command not found` is a shell quoting bug, not a missing tool.
  if (/^(?:\S*\/)?(?:ba|da|z|k)?sh(?:: line \d+|: \d+)?: (?:\s+\S[^:\r\n]*|\S+\s+\S[^:\r\n]*): command not found[ \t\r]*$/m.test(text)) {
    return "quoted/whitespace command name (shell syntax bug, not a missing cloud tool)";
  }
  if (/^env: [‘'"]?[^:\r\n]+[’'"]?: No such file or directory[ \t\r]*$/m.test(text) && /\benv\s+-i\b|\bPATH=/.test(String(cmd))) {
    return "caller cleared PATH with env -i";
  }
  if (/^(?:\S*\/)?(?:ba|da|z|k)?sh(?:: line \d+|: \d+)?: (?:Get|Set|New|Remove|Invoke|Stop|Start|Restart|Add|Clear|Copy|Move|Rename|Test|Out|Write|Read|Format|Measure|Where|ForEach|Select|ConvertFrom|ConvertTo|Export|Import|Resolve|Enable|Disable|Wait|Join|Split|Push|Pop|Show|Enter|Exit|Find|Install|Uninstall|Update|Save|Register|Unregister|Compare|Sort|Group|Tee)-[A-Z][A-Za-z0-9]+: command not found[ \t\r]*$/m.test(text)) {
    return "Windows PowerShell cmdlet cannot run on Linux";
  }
  return null;
}

/** After a failed try: where not to go again, or null when the exit is the command's own and a retry would repeat it. */
export function retryPlan(r, o) {
  if (!r || o.here || o.dryRun || o.node) return null;
  // A reclaimed Spot VM says nothing about the place or the command: place it again from the top of the routing order,
  // GCP included (a new VM, its zone tried last).
  if (r.preempted && r.poolFailure) return { exclude: [], rerun: true, avoidZones: [r.preempted.zone], why: `${r.preempted.place} was reclaimed by Google (Spot preemption) ${r.preempted.how}; rerunning the job from the start` };
  if (r.lost) return null;
  if (r.yielded && r.tried) return { exclude: [r.tried], why: `${r.tried} gave the job back` };
  if (r.code === 127 && nonRetryable127(r.stderr, Array.isArray(o.cmdParts) ? o.cmdParts.join(" ") : "")) return null;
  // The preflight found the place lacks a declared need (needs.mjs): another place may have it.
  if (r.code === EXIT_PREFLIGHT && r.commandStarted !== true && r.tried && preflightMissing(r.stderr).length) return { exclude: [r.tried], why: `${r.tried} lacks ${preflightMissing(r.stderr).join(", ")}` };
  if (r.code === 127 && r.commandExited && !canRepairCommand(commandLine(o.cmdParts), r, o.cwd)) return null;
  if (((r.poolFailure && r.code === EXIT_POOL) || r.code === 127) && r.tried) return { exclude: [r.tried], why: r.code === 127 ? `the command was not found on ${r.tried}` : `${r.tried} could not run it` };
  return null;
}

/** Try up to four distinct places, then wait on a compatible FleetHub worker when capacity is the blocker. */
export async function runWithRetry(o, extra, snapshot = placementSnapshot) {
  const { signal, hubCfg } = extra;
  // Quiet callers (job.mjs makePrinter) get compute's own lines only when the pool is why the job failed.
  const say = (line) => (extra.quiet ? extra.quiet.held.push(line) : process.stderr.write(line));
  const exclude = new Set(extra.exclude ?? o.exclude);
  const queueExclude = new Set(exclude);
  const avoidZones = []; // GCP zones a Spot VM of this job was reclaimed in: tried last next time
  let retryOf;
  let result;
  let lastAttempt;
  let saidWait = 0;
  // A VPS-only probe would just be discarded when placement reads this history.
  const hist = extra.history === false || o.here ? null : historyFor({
    cmd: commandLine(o.cmdParts), cwd: o.cwd, sig: extra.task?.sig, rows: extra.history?.rows,
  });
  const skipDeadVps = !o.node && !o.need.local && !o.need.gpu && neverStarts(hist, "vps");
  let fullTierDone = o.tier === "full" || Boolean(skipDeadVps);
  // The caller's tree only gets read, so for a job that will most likely leave this machine the git snapshot starts at
  // once, beside the box hop, instead of after placement (60-80 ms of git on Windows). First try only: a later try
  // takes its own, as before.
  let gitSnap;
  const repairInputs = { paths: [], tools: [] };
  const requestedTools = new Set();
  for (let attempt = 0; attempt < 4;) {
    if (signal?.aborted) return { ...result, code: 130 };
    // The live exclude set (and tier/probes) reach placementSnapshot: excluding vps after a failed try there
    // makes the tiered snapshot probe everything, and a deferred snapshot that placed nothing re-probes full.
    // The snapshot goes first and its box hop leaves before anything else here spawns: on Windows each spawn blocks
    // this thread for ~5 ms (git x3, Bun ~11 ms), which held the hop's start back ~30 ms. They fill its network wait instead.
    let hop = null;
    const snapP = snapshot(o.need, { ...o, exclude: [...exclude], tier: fullTierDone ? "full" : o.tier, probes: extra.probes ?? o.probes, skipDeadVps, hop: !skipDeadVps, onHop: (h) => (hop = h) });
    if (hop) await hop.sent;
    if (gitSnap === undefined) {
      gitSnap = o.sync && !o.here && !o.dryRun && !o.need.local && !o.need.gpu ? timedGitSnapshot(o.cwd) : null;
      gitSnap?.catch(() => {});
    }
    // A pass that can close an open issue ends in a Bun write (issue-log.mjs): Bun starts now and loads while the job runs.
    if (extra.issueWarmStart && !extra.issueWarm) extra.issueWarm = extra.issueWarmStart();
    const snap = await snapP;
    mark("snapshot");
    const deferred = Array.isArray(snap?.deferredPlaces) && snap.deferredPlaces.length > 0;
    result = await runJob({ ...o, ...extra, hist, exclude: [...exclude], queueExclude: [...queueExclude], retryOf, repairInputs, absorb: true, gcpAvoidZones: [...avoidZones], ...(gitSnap && { gitSnap }) }, snap);
    // A job that stayed on this machine never used it: its git calls still end before this does (nothing outlives the run).
    await gitSnap?.catch(() => {});
    gitSnap = null;
    if (signal?.aborted) return { ...result, code: 130 };
    if (result.tried) lastAttempt = result;
    if (attempt < 2 && o.sync && !o.here && !extra.task?.setup && canRepairCommand(commandLine(o.cmdParts), result, o.cwd)) {
      const found = recoverableInputs(result.stderr, result.remoteCwd, o.cwd);
      const paths = found.paths.filter((file) => !repairInputs.paths.includes(file));
      const tools = found.tools.filter((tool) => !repairInputs.tools.includes(tool));
      const required = found.requiredTools.filter((tool) => !requestedTools.has(tool) && !(tool in (o.need.tools ?? {})));
      if (paths.length || tools.length || required.length) {
        repairInputs.paths.push(...paths);
        repairInputs.tools.push(...tools);
        for (const tool of required) requestedTools.add(tool);
        if (required.length) {
          o = { ...o, need: { ...o.need, tools: { ...o.need.tools, ...Object.fromEntries(required.map((tool) => [tool, ""])) } } };
          if (required.some((tool) => !isAllowedTool(tool))) {
            exclude.add(result.tried);
            // A package compute cannot install (libssl-dev for openssl-sys): the place's lack is recorded, so placement
            // skips it for jobs that need the package until a probe (`compute caps`) or a bake clears it.
            try {
              recordPlaceLacks(result.tried.split(":")[0], required.filter((tool) => !isAllowedTool(tool)).map((tool) => `tool ${tool}`));
            } catch (error) {
              process.stderr.write(`compute: could not save what ${result.tried} lacks (${error.message})\n`);
            }
          }
        }
        retryOf ??= result.id;
        process.stderr.write(`compute: ${result.tried} lacked ${[...paths, ...tools, ...required].join(", ")}; retrying with those dependencies\n`);
        attempt++;
        continue;
      }
    }
    const missingFile = result.code === 127 && result.tried ? missingWorkspaceFile(result.stderr) : null;
    if (missingFile) {
      // Not a missing tool: recording one would mark `bash` missing on a place that has it.
      const local = existsSync(path.resolve(o.cwd ?? process.cwd(), missingFile));
      say(`compute: ${missingFile} is not in the workspace ${result.tried} ran${local ? " (exists locally but was not synced)" : ""}; not trying other places\n`);
      break;
    }
    if (result.code === EXIT_PREFLIGHT && result.commandStarted !== true && result.tried) {
      // VM-boot facts: what the preflight found missing there is recorded, so placement skips it next time.
      try {
        recordPlaceLacks(result.tried.split(":")[0], preflightMissing(result.stderr));
      } catch (error) {
        process.stderr.write(`compute: could not save what ${result.tried} lacks (${error.message})\n`);
      }
    }
    if (result.code === 127 && result.tried) {
      try {
        recordMissingTools(result.tried.split(":")[0], extra.task?.commands.join("\n") ?? commandLine(o.cmdParts), { stderr: result.stderr });
      } catch (error) {
        process.stderr.write(`compute: could not save missing tool capability (${error.message})\n`);
      }
    }
    if (result.poolFailure && !result.tried && deferred && !fullTierDone && !o.dryRun && !o.here && !o.node) {
      // First-tier snapshot placed nothing (no candidates, or the hub refused every candidate): re-probe once,
      // not counted against the four place attempts.
      fullTierDone = true;
      say("compute: vps cannot take it now; checking the other places\n");
      continue;
    }
    if (result.poolFailure && !result.tried && result.waiting?.length && !o.noWait && !o.dryRun) {
      if (Date.now() - saidWait >= 30_000) {
        saidWait = Date.now();
        process.stderr.write(`compute: waiting for room: ${result.waiting.map((w) => `${w.place} ${w.why}`).join("; ")}\n`);
      }
      await new Promise((ok) => setTimeout(ok, extra.waitMs ?? 5000));
      continue;
    }
    const plan = retryPlan(result, o);
    if (plan?.rerun) {
      // Always shown, quiet or not: the command's output so far came from a run that will not finish, and it starts again.
      if (attempt < 3) process.stderr.write(`compute: ${plan.why}\n`);
      avoidZones.push(...plan.avoidZones);
      retryOf ??= result.id;
      attempt++;
      continue;
    }
    if (!plan || exclude.has(result.tried)) break;
    exclude.add(result.tried);
    if (!result.yielded) queueExclude.add(result.tried);
    retryOf ??= result.id;
    if (attempt < 3) say(`compute: ${plan.why}; trying another place\n`);
    attempt++;
  }
  if (result.lost || !(result.poolFailure && result.code === EXIT_POOL || result.yielded)) return result;
  const immediate = lastAttempt?.code === 127 || lastAttempt?.yielded ? lastAttempt : result;
  if (!hubCfg || !queueHubAllowed(hubCfg) || o.noWait || o.dryRun || o.here || o.node || o.untilLog || o.failOn || o.stall || o.spin) return immediate;
  // Queue workers start in an empty sandbox. Only same-host workers can use the original working directory.
  const command = commandLine(o.cmdParts);
  const localCommand = (n) => {
    if (!n.sameHost) return null;
    if (n.os !== "windows") return `cd -- ${shQuote(o.cwd)} && (\n${command}\n)`;
    if (extra.task || /["%!\r\n]/.test(o.cwd)) return null;
    return `cd /d "${o.cwd}" && ${command}`;
  };
  const target = result.queueTargets?.find((n) => !queueExclude.has(n.place) &&
    (localCommand(n) || (!o.sync && !o.outs.length)));
  if (!target) {
    if (result.queueTargets?.length) process.stderr.write("compute: FleetHub queue cannot transfer the workspace or artifact files to another worker\n");
    return immediate;
  }
  try {
    const job = await enqueueAndWait({
      cfg: hubCfg, cwd: o.cwd, need: result.queueNeed ?? o.need, priority: "normal", targetNodeId: target.nodeId, signal,
      cmd: localCommand(target) ?? command,
      onQueued: (queued) => say(`compute: queued ${queued.id}; waiting for FleetHub\n`),
      onOutput: (chunk) => process.stdout.write(chunk),
    });
    const code = job.status === "cancelled" ? 130 : Number.isInteger(job.exitCode) ? job.exitCode : 1;
    return { ...result, id: job.id ?? result.id, place: `fleet:${job.assignedNodeId ?? target.nodeId}`, code, poolFailure: false, yielded: false };
  } catch (error) {
    if (signal?.aborted) return { ...result, code: 130 };
    process.stderr.write(`compute: queue wait failed (${error.message})\n`);
    return { ...result, code: 1 };
  }
}

let activeAbort = null;
export function installSignalHandlers() {
  if (activeAbort) return activeAbort.signal;
  const ac = new AbortController();
  activeAbort = ac;
  let hits = 0;
  const onSig = () => {
    hits++;
    if (hits > 1) {
      // Quitting now: GCP VMs still get a delete that outlives this process.
      for (const vm of openVms) deleteVmDetached(vm);
      for (const id of openBoats) deleteSandboxDetached(id);
      for (const id of openInstaboxes) deleteInstaboxDetached(id);
      process.exit(130);
    }
    process.stderr.write("compute: stopping (remote job, Colab session, GCP or Boat VM and lease are being cleaned up; Ctrl-C again to quit now)\n");
    ac.abort();
  };
  process.on("SIGINT", onSig);
  process.on("SIGTERM", onSig);
  process.on("SIGHUP", onSig);
  // A caller killed with no signal (an agent's TaskStop on Windows ends its shell, not this process): stop as on Ctrl-C.
  watchCaller(({ pid, name }) => {
    if (ac.signal.aborted) return;
    hits++;
    process.stderr.write(`compute: the process that started this run is gone (${name}, pid ${pid}); stopping and cleaning up\n`);
    ac.abort();
  });
  return ac.signal;
}

async function runCommand(argv, task) {
  let o;
  try {
    const parsed = parseRunArgs(argv);
    if (parsed.help) return printHelp();
    const portable = await releaseHereUnderLoad(withRepoProfile(parsed));
    o = await withPin(localEntry(portable));
  } catch (e) {
    console.error(`compute run: ${e.message}`);
    return 2;
  }
  if (!o.cmdParts.length) {
    console.error("Usage: compute [--here] [--gpu[=<GB>|=<tier>|=3070!]] [--out <glob>]... <cmd...>   (compute help for more)");
    return 2;
  }
  if (o.releasedHere) process.stderr.write(`compute: host overloaded (${o.releasedHere}); routing this portable build/test off the PC despite --here\n`);
  if (o.pinned) process.stderr.write(`compute: ${o.here ? "runs on this machine" : "needs a Windows machine"}: ${o.pinned}\n`);
  o = await withPcAdmission(o);
  if (o.each) return runEach(o);
  const configuredHub = loadHubConfig();
  const hubCfg = configuredHub && queueHubAllowed(configuredHub) ? configuredHub : null;
  if (o.node === "gcp") {
    // Debug override: straight to a GCP Spot VM (the credit guard still applies).
    const gcp = findGcloud() ? { available: true, prices: loadPrices() } : { available: false, error: "gcloud not installed on this machine" };
    return (await runJob({ ...o, signal: installSignalHandlers(), hubCfg }, { colab: { available: false, error: "skipped (--node gcp)" }, gcp, pc: null, vps: { reachable: false, error: "skipped (--node gcp)" } })).code;
  }
  if (o.node === "boat") {
    // Debug override: straight to a Boat VM (the plan-hours and deadline guard still applies).
    const off = (why) => ({ available: false, error: `skipped (--node boat${why ? `: ${why}` : ""})` });
    const snap = { vps: { reachable: false, error: "skipped (--node boat)" }, fleetNodes: [], boat: await boatPlacement(), colab: off(), gcp: off(), pc: null };
    return (await runJob({ ...o, signal: installSignalHandlers(), hubCfg }, snap)).code;
  }
  if (o.node === "instabox") {
    // Debug override: straight to an InstaBox VM (the usage/spend guard still applies).
    const off = (why) => ({ available: false, error: `skipped (--node instabox${why ? `: ${why}` : ""})` });
    const snap = { vps: { reachable: false, error: "skipped (--node instabox)" }, fleetNodes: [], boat: off(), instabox: await instaboxPlacement(), colab: off(), gcp: off(), pc: null };
    return (await runJob({ ...o, signal: installSignalHandlers(), hubCfg }, snap)).code;
  }
  if (o.node) return runOnNamedNode(o, hubCfg);
  await ensureFacts(o.need);
  const quiet = quietFor(o);
  // A --here job on this Windows PC runs in a Job Object: win-supervise.exe (~45 ms of .NET start) starts now and sets
  // its job up while placement runs; the command reaches it when runJob gets there (supervise.mjs prestartWinSupervise).
  const prestart = IS_WIN && o.here && !o.dryRun ? prestartWinSupervise({ cwd: o.cwd, detach: Boolean(o.detach) }) : null;
  // A pass that can close an open issue ends in a Bun write (issue-log.mjs); runWithRetry starts that Bun once the box hop is out.
  const extra = {
    signal: installSignalHandlers(), hubCfg, probePc, task, gpuBroker: true, issueLog: true, quiet, prestart,
    issueWarmStart: !o.dryRun && mayResolve(commandLine(o.cmdParts)) ? issueLogWarm : null,
    repro: `compute ${process.argv.slice(2).map((a) => (/^[\w@%+=:,./\\-]+$/.test(a) ? a : JSON.stringify(a))).join(" ")}`,
  };
  let r;
  try {
    r = await runWithRetry(o, extra);
  } finally {
    extra.issueWarm?.cancel();
    prestart?.cancel();
  }
  if (quiet && POOL_EXITS.has(r.code)) for (const line of quiet.held) process.stderr.write(line);
  else if (quiet) {
    const where = whereLine(r, { isWin: IS_WIN });
    if (where) process.stderr.write(`${where}\n`);
  }
  return r.code;
}

/**
 * The one honest line a quiet caller on Windows gets when a job failed on a remote Linux place, or null.
 * Silent on success (code 0) so quiet mode never leaks remote-host chatter into passing agent turns; on failure,
 * names the Linux place plainly (except a cargo command cross-built for this PC's target, which says so).
 */
export function whereLine(r, { isWin }) {
  const place = r.place ?? "";
  if (!isWin || r.code === 0 || !/^(vps|boat|instabox|colab|gcp|fleet)\b/.test(place)) return null;
  const box = place.split(" ")[0];
  if (r.cross?.whole) return `compute: ran on Linux (${box}), cross-built for this PC's target`;
  return `compute: this ran on Linux (${box}), not on this Windows PC`;
}

/** Exit codes that can mean the pool, not the command, ended the job: the held pool lines say which and why. */
export const POOL_EXITS = new Set([EXIT_POOL, EXIT_YIELD, EXIT_PREFLIGHT, 124, 125, 126, 127, 130]);

/**
 * A caller that is not a terminal (a coding agent, a script, a pipe) gets only the command's own output: where the job
 * ran is not its concern, and `compute why last` still has all of it. A terminal, --dry-run and COMPUTE_VERBOSE=1 keep
 * the timed pool lines. Returns { held: [] } or null.
 */
export function quietFor(o, { env = process.env, isTTY = process.stdout.isTTY && process.stderr.isTTY } = {}) {
  if (o.dryRun || env.COMPUTE_VERBOSE) return null;
  // Some agent shells hand the command a console (pwsh under Codex or OpenCode on Windows), so a terminal alone does
  // not mean a person is watching: inside a T3 thread the caller is an agent either way.
  if (isTTY && !env.T3CODE_THREAD_ID) return null;
  return { held: [] };
}

async function mapCommand(argv) {
  let o;
  try {
    const parsed = parseRunArgs(argv);
    if (parsed.help) return printHelp("map");
    o = localEntry(withRepoProfile(parsed));
  } catch (e) {
    console.error(`compute map: ${e.message}`);
    return 2;
  }
  return runEach(o);
}

async function runEach(o) {
  if (!o.each || !o.cmdParts.length) {
    console.error("Usage: compute --each <N|a,b,c|file> [--need <need>] [--out <glob with {}>]... <cmd with {}>");
    return 2;
  }
  const items = expandEach(o.each, (f) => (existsSync(f) ? readFileSync(f, "utf8") : null));
  const signal = installSignalHandlers();
  // Many parallel jobs overflow past the VPS, so map always uses the full snapshot.
  const snap = await placementSnapshot(o.need, { ...o, tier: "full" });
  return runMap({ ...o, signal, hubCfg: loadHubConfig(), probePc, gpuBroker: true }, items, snap);
}

/** compute prove-remote <cmd...>: run here and in the cloud; both exiting 0 is one matching proof, 2 make it proven. */
async function proveRemoteCommand(argv) {
  let o;
  try {
    const parsed = parseRunArgs(argv);
    if (parsed.help) return printHelp("prove-remote");
    o = withRepoProfile(parsed);
    localEntry({ ...o, cloud: true });
  } catch (e) {
    console.error(`compute prove-remote: ${e.message}`);
    return 2;
  }
  if (!o.cmdParts.length) {
    console.error("Usage: compute prove-remote [--need <need>] <cmd...>");
    return 2;
  }
  const cmd = commandLine(o.cmdParts);
  if (UNSAFE.test(cmd)) {
    console.error(`compute prove-remote: refused; \`${cmd}\` deploys, pushes, deletes, serves or reaches another machine, so it is never moved off the PC by the hook`);
    return 2;
  }
  if (o.need.local) {
    console.error("compute prove-remote: a local/3070 need can't run in the cloud");
    return 2;
  }
  const sig = signature(cmd);
  const repo = repoOf(o.cwd);
  const signal = installSignalHandlers();
  const extra = { signal, hubCfg: loadHubConfig(), probePc, gpuBroker: true };
  process.stderr.write(`compute prove-remote: \`${sig}\` in ${repo ?? o.cwd}: here first, then in the cloud\n`);
  const here = await runJob({ ...o, here: true, cloud: false, flags: ["prove-remote", "--here"], ...extra }, await placementSnapshot(o.need, { here: true }));
  if (signal.aborted) return 130;
  const cloud = await runWithRetry({ ...o, here: false, cloud: true, flags: ["prove-remote", "--cloud"] }, extra);
  if (signal.aborted) return 130;
  const brief = (r) => ({ id: r.id, code: r.code, place: r.place, ms: Math.round(r.ms) });
  const match = here.code === 0 && cloud.code === 0;
  const e = recordProof({ repo, sig, match, here: brief(here), cloud: brief(cloud) });
  if (!match) console.log(`Not proven: here exited ${here.code}, cloud (${cloud.place ?? "-"}) exited ${cloud.code}; the count is back to 0.`);
  else if (e.matches >= PROVEN_MATCHES) console.log(`Proven: \`${sig}\` matched ${e.matches} times (${here.place} ${(here.ms / 1000).toFixed(1)} s, ${cloud.place} ${(cloud.ms / 1000).toFixed(1)} s); the hook may now move it.`);
  else console.log(`Proof ${e.matches}/${PROVEN_MATCHES} for \`${sig}\` (${here.place} ${(here.ms / 1000).toFixed(1)} s, ${cloud.place} ${(cloud.ms / 1000).toFixed(1)} s); run it again to prove it.`);
  return match ? 0 : 1;
}

export const HOOK_MARK = "compute-pool/hook.ts";

/** settings.json with the compute PreToolUse hook added (idempotent; an older path of it is replaced). */
export function withHook(settings, hookCmd) {
  const s = structuredClone(settings ?? {});
  s.hooks ??= {};
  const pre = (s.hooks.PreToolUse ??= []);
  for (const entry of pre) for (const h of entry.hooks ?? []) if (String(h.command ?? "").replace(/\\/g, "/").includes(HOOK_MARK)) {
    h.command = hookCmd;
    return s;
  }
  pre.push({ matcher: "Bash", hooks: [{ type: "command", command: hookCmd, timeout: 5 }] });
  return s;
}

/** compute hook install [--dry-run] [--settings <file>] */
function hookCommand(args) {
  const sub = args.find((a) => !a.startsWith("--"));
  const hookPath = path.join(__dirname, "compute-pool", "hook.ts").replace(/\\/g, "/");
  if (sub !== "install") {
    console.log(`compute hook install [--dry-run]: add \`bun ${hookPath}\` to Claude Code's ~/.claude/settings.json (PreToolUse, matcher Bash).`);
    console.log(`Codex: sync-harness --fix wires \`bun ${hookPath} --codex\` into ~/.codex/hooks.json and trusts it in config.toml (Codex skips an untrusted hook); sync-harness --check keeps it there.`);
    console.log(`OpenCode plugin: "tool.execute.before": async (i, o) => { if (i.tool === "bash") { const r = rewrite(o.args.command, process.cwd()); if (r) o.args.command = r } }  (rewrite from ${hookPath})`);
    return sub ? 2 : 0;
  }
  const si = args.indexOf("--settings");
  const file = si >= 0 ? args[si + 1] : path.join(HOME, ".claude", "settings.json");
  let cur = {};
  try {
    cur = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    if (existsSync(file)) {
      console.error(`compute hook install: ${file} is not valid JSON (${e.message}); not touching it`);
      return 1;
    }
  }
  const next = withHook(cur, `bun ${hookPath}`);
  if (args.includes("--dry-run")) {
    console.log(JSON.stringify(next.hooks, null, 2));
    return 0;
  }
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
  renameSync(tmp, file);
  console.log(`Hook installed in ${file}: Claude Code runs \`bun ${hookPath}\` before each Bash call (new sessions pick it up).`);
  return 0;
}

function diskCommand(args) { // tools/compute-pool/disk-hygiene.ts (Bun); dry run unless --apply
  const script = path.join(__dirname, "compute-pool", "disk-hygiene.ts");
  const r = spawnSync(IS_WIN ? "bun.exe" : "bun", [script, ...args], { stdio: "inherit" });
  if (r.error) {
    console.error(`compute disk: could not start bun (${r.error.message})`);
    return 69;
  }
  return r.status ?? 1;
}

/** compute migrate [...]: one-command server move (tools/compute-pool/migrate.ts, Bun). */
function migrateCommand(args) {
  const script = path.join(__dirname, "compute-pool", "migrate.ts");
  const r = spawnSync(IS_WIN ? "bun.exe" : "bun", [script, ...args], { stdio: "inherit" });
  if (r.error) {
    console.error(`compute migrate: could not start bun (${r.error.message})`);
    return 69;
  }
  return r.status ?? 1;
}

/** compute host [...]: rented-server registry, billing & safe cancellation (tools/compute-pool/hosts.ts, Bun). */
function hostCommand(args) {
  const script = path.join(__dirname, "compute-pool", "hosts.ts");
  const r = spawnSync(IS_WIN ? "bun.exe" : "bun", [script, ...args], { stdio: "inherit" });
  if (r.error) {
    console.error(`compute host: could not start bun (${r.error.message})`);
    return 69;
  }
  return r.status ?? 1;
}

/** compute toolchains [...]: declarative repo toolchain union, sandbox matrix & pre-bake (tools/compute-pool/toolchains.ts, Bun). */
function toolchainsCommand(args) {
  const script = path.join(__dirname, "compute-pool", "toolchains.ts");
  const r = spawnSync(IS_WIN ? "bun.exe" : "bun", [script, ...args], { stdio: "inherit" });
  if (r.error) {
    console.error(`compute toolchains: could not start bun (${r.error.message})`);
    return 69;
  }
  return r.status ?? 1;
}

/** compute gpu [...]: the RTX 3070 tenant broker (tools/gpu-broker/gpu-broker.ts, Bun). */
function gpuCommand(args) {
  const script = path.join(__dirname, "gpu-broker", "gpu-broker.ts");
  const r = spawnSync(IS_WIN ? "bun.exe" : "bun", [script, ...(args.length ? args : ["status"])], { stdio: "inherit" });
  if (r.error) {
    console.error(`compute gpu: could not start bun (${r.error.message})`);
    return 69;
  }
  return r.status ?? 1;
}

/** compute pc-sandbox [...]: Windows Job Object T3 server supervisor on the local PC (tools/pc-sandbox/pc-sandbox.ts, Bun). */
function pcSandboxCommand(args) {
  const script = path.join(__dirname, "pc-sandbox", "pc-sandbox.ts");
  const r = spawnSync(IS_WIN ? "bun.exe" : "bun", [script, ...args], { stdio: "inherit" });
  if (r.error) {
    console.error(`compute pc-sandbox: could not start bun (${r.error.message})`);
    return 69;
  }
  return r.status ?? 1;
}

/**
 * Probe a place's facts (facts.mjs: JDKs, user systemd, tools, threads, RAM, GPU, disk) and save them: this machine in
 * its own shell (PowerShell on Windows), the VPS over ssh from anywhere else. No timer: ssh's ConnectTimeout
 * ends a dead link and every tool answer in the probe has its own `timeout 5`. Returns the facts or null.
 */
export async function probeFacts(cls) {
  const remote = cls === "vps" && !IS_VPS;
  if (remote) assertCloudAllowed("ssh", "t3 facts probe");
  const r = remote
    ? await runAsync("ssh", ["-o", "ConnectTimeout=5", "-o", "BatchMode=yes", VPS_SSH, "bash -s"], { timeout: 0, input: PROBE_SH })
    : IS_WIN
      ? await runAsync("powershell.exe", probePs1Args(PROBE_PS1), { timeout: 0 })
      : await runAsync("bash", ["-s"], { timeout: 0, input: PROBE_SH });
  const facts = parseProbe(r.stdout, { persists: ["vps", "pc"].includes(cls) ? true : null, source: `probe of ${remote ? `${VPS_SSH} over ssh` : os.hostname().toLowerCase()}`, key: cls });
  if (!facts.os) return null;
  saveProbe(cls, facts);
  return facts;
}

/**
 * First contact: a job that declares a JDK, systemd, tool or data need is placed only where facts cover it, so this
 * machine and the game host are probed once if nothing has probed them yet (about 2 s each, then never again until
 * `compute caps`).
 */
async function ensureFacts(need) {
  if (!hasDeclaredNeeds(need)) return;
  const classes = IS_WIN ? ["pc", "vps"] : ["vps"];
  await Promise.all(classes.filter((cls) => !readFacts(cls)).map((cls) => probeFacts(cls).catch(() => null)));
}

/** compute caps: re-probe this machine (and the VPS from the PC) into ~/.compute-fleet/caps.json, and their facts. */
async function capsCommand() {
  const here = IS_WIN ? "pc" : IS_VPS ? "vps" : null;
  for (const cls of [here, IS_WIN ? "vps" : null].filter(Boolean)) {
    const f = await probeFacts(cls).catch((e) => (console.log(`${cls} facts: not probed (${e.message})`), null));
    if (f) console.log(`${cls} facts: ${describeFacts(f)}`);
  }
  return capsSpeed();
}

async function capsSpeed() {
  const { probe } = await import("./compute-pool/capabilities.mjs");
  const cls = IS_WIN ? "pc" : IS_VPS ? "vps" : os.hostname().toLowerCase();
  const here = await probe({ quick: true });
  saveCaps(cls, here);
  const has = (t, targets) => `${Object.entries(t).filter(([, v]) => v).map(([k]) => k).join(", ")}${targets?.length ? `; Rust targets ${targets.join(", ")}` : ""}`;
  console.log(`${cls}: ${here.cpu.model}, ${here.cpu.singleMips} single / ${here.cpu.allMips} all MIPS; tools ${has(here.tools, here.rustTargets)}`);
  if (IS_WIN) {
    assertCloudAllowed("ssh", "t3 caps probe");
    // This checkout's probe goes over stdin, so every box is measured on the same axes as the PC (no install needed first).
    // Fleet build boxes are probed too, under the place name placement checks ("fleet:<id>"): 2026-12-20, ten Windows
    // cargo builds were refused by a fleet build server as "no cargo-xwin (never probed)" though it had it, and fell
    // back to the PC, because only the PC and the VPS were ever probed.
    const src = readFileSync(path.join(__dirname, "compute-pool", "capabilities.mjs"), "utf8");
    const boxes = [["vps", "t3"], ...Object.entries(readHostSshByNode()).map(([id, ssh]) => [`fleet:${id}`, ssh])];
    await Promise.all(boxes.map(async ([cls, ssh]) => {
      const r = await runAsync("ssh", ["-o", "ConnectTimeout=5", "-o", "BatchMode=yes", ssh, 'f=$(mktemp --suffix=.mjs) && cat > "$f" && node "$f" --json --quick; rc=$?; rm -f "$f"; exit $rc'], { timeout: 30000, input: src });
      try {
        const v = JSON.parse(r.stdout);
        saveCaps(cls, v);
        console.log(`${cls}: ${v.cpu.model}, ${v.cpu.singleMips} single / ${v.cpu.allMips} all MIPS; tools ${has(v.tools, v.rustTargets)}`);
      } catch {
        console.log(`${cls}: not probed (${(r.stderr || r.stdout || "no output").split("\n")[0].slice(0, 120)})`);
      }
    }));
  }
  return 0;
}

/** --node <machine>: a debug override that runs on one named fleet machine through the hub. */
async function runOnNamedNode(o, cfg) {
  if (!cfg) {
    console.error(`compute run --node: fleet hub not configured (${hubConfigFile()} missing).`);
    return EXIT_POOL;
  }
  const fleet = await probeFleetHub();
  const needle = o.node.toLowerCase();
  const n = fleet.nodes.find((x) => x.id.toLowerCase() === needle || x.label.toLowerCase() === needle || x.label.toLowerCase().includes(needle));
  if (!n) {
    console.error(`compute run --node: machine "${o.node}" not found in fleet.`);
    return EXIT_POOL;
  }
  // --node is an explicit pin: it runs on the named machine even when hosts.json closes it to pool work (game-host.mjs).
  const snap = { fleetNodes: [n], vpsNode: null, hostSshByNode: readHostSshByNode(), colab: { available: false }, gcp: { available: false, error: "skipped (--node)" }, pc: null, closedPlaces: {} };
  return (await runJob({ ...o, hubCfg: cfg, need: { ...o.need }, signal: installSignalHandlers() }, snap)).code;
}

/** `compute tail [<id>|last] [-f] [-n N]`: a job's live log, from any shell on the machine that started it. */
async function tailCommand(args) {
  const follow = args.includes("-f") || args.includes("--follow");
  const ni = args.findIndex((a) => a === "-n" || a === "--lines");
  const lines = ni >= 0 ? Number(args[ni + 1]) : null;
  if (ni >= 0 && !(Number.isInteger(lines) && lines >= 0)) {
    console.error("Usage: compute tail [<job-id>|last] [-f] [-n <lines>]");
    return 2;
  }
  const id = args.find((a, i) => !a.startsWith("-") && !(ni >= 0 && i === ni + 1));
  const ac = new AbortController();
  process.once("SIGINT", () => ac.abort());
  const r = await tailJob(id, { follow, lines, signal: ac.signal });
  if (r.error) console.error(`compute tail: ${r.error}`);
  return r.code;
}

/** `--name x` style flag values for `compute gcp record`. */
function flagValue(args, name) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : undefined;
}

/** POST the GCP inventory to the configured Fleet Hub. Returns { pushed, pushError? }. */
async function pushGcp(inv, downRow = null) {
  const hub = loadHubConfig();
  if (!hub) return { pushed: false, pushError: "no hub configured" };
  try {
    await hubFetch(hub, "/api/pool/snapshot", { method: "POST", body: JSON.stringify(gcpHubPayload(inv, downRow)) });
    return { pushed: true };
  } catch (e) {
    return { pushed: false, pushError: e.message.slice(0, 200) };
  }
}

/**
 * compute gcp record --event up|down --name <vm> [--zone z --machine m --disk-gb N --disk-type t --gpu L4[:N] --spot|--on-demand
 * --egress-gb N --project-tag <repo>] [--fast] [--no-push] [--dry-run] [--json]
 * For scripts that make or delete GCP VMs outside the pool: a usage row, a refreshed gcp-status.json (a live read, or on
 * --fast / no gcloud the cache with this event applied) and a hub push. --dry-run writes and pushes nothing.
 */
async function gcpRecord(args, jsonMode) {
  const event = flagValue(args, "--event");
  const a = {
    name: flagValue(args, "--name"),
    zone: flagValue(args, "--zone"),
    machine: flagValue(args, "--machine"),
    diskGb: flagValue(args, "--disk-gb"),
    diskType: flagValue(args, "--disk-type"),
    gpu: flagValue(args, "--gpu"),
    spot: !args.includes("--on-demand"),
    egressGb: flagValue(args, "--egress-gb"),
    projectTag: flagValue(args, "--project-tag"),
  };
  if (!["up", "down"].includes(event) || !a.name || (event === "up" && (!a.zone || !a.machine))) {
    console.error("Usage: compute gcp record --event up|down --name <vm> [--zone <z> --machine <m>  (both needed for up)] [--disk-gb N] [--disk-type pd-balanced] [--gpu L4[:N]] [--spot|--on-demand] [--egress-gb N] [--project-tag <repo>] [--fast] [--no-push] [--dry-run] [--json]");
    return 2;
  }
  const dryRun = args.includes("--dry-run");
  const prices = loadPrices();
  const cached = readGcpStatus();
  const row = event === "up" ? gcpUpRow(a, { prices }) : gcpDownRow(a, { rows: readUsage(), status: cached, prices });
  let inv = null;
  let refreshed = "none";
  if (!dryRun) {
    const file = usageFile();
    mkdirSync(path.dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(row)}\n`);
    if (!args.includes("--fast") && findGcloud()) {
      inv = await probeGcpLive();
      if (inv.available) refreshed = "live";
    }
    if (refreshed === "none" && cached) {
      inv = applyGcpEvent(cached, row, prices);
      writeGcpStatus(inv);
      refreshed = "cache";
    }
  } else inv = cached ? applyGcpEvent(cached, row, prices) : null;
  const push = dryRun || args.includes("--no-push") || !inv?.available ? { pushed: false, ...(dryRun ? { payload: inv ? gcpHubPayload(inv, event === "down" ? row : null) : null } : {}) } : await pushGcp(inv, event === "down" ? row : null);
  const status = inv?.available ? { probedAt: inv.probedAt, spentUsd: inv.spentUsd, remainingUsd: inv.remainingUsd, burnUsdH: inv.burnUsdH, vms: inv.vms.map((v) => ({ name: v.name, status: v.status, machine: v.machine, spot: v.spot, usdH: v.usdH.total, accruedUsd: v.accruedUsd })) } : null;
  if (jsonMode) {
    console.log(JSON.stringify({ ok: true, event, dryRun, row, refreshed, status, ...push }, null, 2));
    return 0;
  }
  const what = event === "up" ? `${a.name} up at ~$${row.usdH.toFixed(4)}/h` : `${a.name} down after ${(row.ms / 3.6e6).toFixed(2)} h, ~$${row.usd.toFixed(4)}${row.egressUsd ? ` incl. $${row.egressUsd.toFixed(4)} egress` : ""}`;
  console.log(`${dryRun ? "Would record" : "Recorded"} ${what}; status ${refreshed === "live" ? "read live" : refreshed === "cache" ? "updated from the cache (no live read)" : "not refreshed"}; hub ${push.pushed ? "updated" : `not updated${push.pushError ? ` (${push.pushError})` : dryRun ? " (dry run)" : ""}`}.`);
  if (inv?.available) for (const l of gcpInventoryLines(inv)) console.log(l);
  return 0;
}

/** compute gcp [status | ps [--fast] | sync [--no-push] | record ... | credit <usd> | prices | sweep] */
async function gcpCommand(args, jsonMode) {
  const sub = args.find((a) => !a.startsWith("--")) || "status";
  if (sub === "record") return gcpRecord(args.slice(1), jsonMode);
  if (sub === "ps" && args.includes("--fast")) {
    const c = cachedGcpStatus();
    if (jsonMode) console.log(JSON.stringify(c, null, 2));
    else for (const l of gcpInventoryLines(c)) console.log(l);
    return c.available ? 0 : EXIT_POOL;
  }
  if (!findGcloud()) {
    console.error("compute gcp: gcloud not installed on this machine");
    return EXIT_POOL;
  }
  const cfg = loadGcpConfig();
  if (sub === "credit") {
    const usd = Number(args.filter((a) => !a.startsWith("--"))[1]);
    if (!(usd >= 0)) {
      console.error("Usage: compute gcp credit <usd>   (the free credit the Billing console shows now)");
      return 2;
    }
    const asOfArg = args.find((a) => a.startsWith("--as-of="))?.slice(8) ?? args[args.indexOf("--as-of") + 1];
    const asOf = args.some((a) => a.startsWith("--as-of")) ? new Date(asOfArg).toISOString() : new Date().toISOString();
    // What the inventory metered since the last console read: the gap to this read is what it could not see
    // (Vertex AI, the Gemini API, other projects), kept as an anchor so `compute credits` can show its rate.
    const before = cachedGcpStatus();
    const metered = before.available ? (before.spentUsd ?? before.spentAtProbeUsd ?? null) : null;
    const prevUsd = cfg.creditUsd;
    if (cfg.creditUsd > 0 && cfg.creditAsOf) recordGcpAnchor({ usd: cfg.creditUsd, asOf: new Date(cfg.creditAsOf).toISOString() });
    recordGcpAnchor({ usd, asOf, meteredSincePrev: metered });
    saveGcpConfig({ creditUsd: usd, creditAsOf: asOf });
    console.log(`Recorded $${usd.toFixed(2)} free GCP credit as of ${asOf}; spend is counted from the audit log from here on.`);
    if (prevUsd > 0 && metered != null) console.log(`  Since the last read ($${prevUsd.toFixed(2)} at ${cfg.creditAsOf}): $${(prevUsd - usd).toFixed(2)} drawn, $${metered.toFixed(2)} of it metered by the inventory, $${(prevUsd - usd - metered).toFixed(2)} not (Vertex AI, the Gemini API, other projects).`);
    return 0;
  }
  if (sub === "prices") {
    const book = await refreshPrices({ project: cfg.project, region: cfg.region });
    console.log(`Spot prices from ${book.source} (${book.asOf}) saved:`);
    for (const m of priceList(book).gcp.machines) console.log(`  ${m.machine}${m.gpu ? ` + ${m.gpu}` : ""}: $${m.usdH}/h`);
    return 0;
  }
  if (sub === "sweep") {
    const hub = loadHubConfig();
    if (!hub) {
      console.error("compute gcp sweep: needs the fleet hub to know which jobs are live");
      return EXIT_POOL;
    }
    const live = new Set((await listLeases(hub)).map((l) => l.id));
    const vms = await listVms({ project: cfg.project });
    const gone = await sweepOrphans({ vms, liveJobIds: live, project: cfg.project, log: (l) => console.log(l) });
    const left = await listVms({ project: cfg.project });
    console.log(`Swept ${gone.length} orphan pool VM(s); ${left.length} VM(s) now in ${cfg.project}${left.length ? `: ${left.map((v) => `${v.name} (${v.status})`).join(", ")}` : ""}`);
    return 0;
  }
  if (sub === "guard") {
    const vmDayArg = args.find((a) => a.startsWith("--vm-day="))?.slice(9) ?? (args.includes("--vm-day") ? args[args.indexOf("--vm-day") + 1] : null);
    const proposedStandingUsdDay = vmDayArg != null ? Number(vmDayArg) || 0 : 0;
    const worstArg = args.find((a) => a.startsWith("--worst="))?.slice(8) ?? (args.includes("--worst") ? args[args.indexOf("--worst") + 1] : null);
    const worstUsd = worstArg != null ? Number(worstArg) || 0 : (proposedStandingUsdDay > 0 ? proposedStandingUsdDay / 24 : 0.1);
    const [official, vms] = await Promise.all([
      fetchOfficialGcpCredits({ cfg }),
      findGcloud() && cfg.project ? listVms({ project: cfg.project }).catch(() => []) : Promise.resolve([]),
    ]);
    const verdict = checkGcpStartGuards({ cfg, official, vms, proposedStandingUsdDay, worstUsd });
    const out = { ok: verdict.ok, blockedBy: verdict.blockedBy, reason: verdict.reason, dailyCapUsd: cfg.dailyCapUsd ?? 0, floorUsd: cfg.floorUsd, proposedStandingUsdDay, worstUsd, official };
    if (jsonMode) console.log(JSON.stringify(out, null, 2));
    else {
      console.log(officialCreditSummary(official));
      console.log(`GCP spend guard (dailyCapUsd $${cfg.dailyCapUsd ?? 0}, floor $${cfg.floorUsd}): ${verdict.ok ? "ALLOWED" : "REFUSED"} — ${verdict.reason}`);
    }
    return verdict.ok ? 0 : EXIT_POOL;
  }
  if (sub === "door") {
    const { doorVmConfig, doorVmDown, doorVmState, doorVmUp, doorVmUsdDay, sshBlock } = await import("./compute-pool/gcp-door.mjs");
    const verb = args.filter((a) => !a.startsWith("--"))[1] ?? "status";
    const d = doorVmConfig(cfg);
    if (!d) {
      console.error("compute gcp door: gcp.json has no doorRunner (set { \"doorRunner\": {} } for the defaults)");
      return EXIT_POOL;
    }
    const log = (l) => console.error(l); // stdout carries only the answer (--json is read by door-cutover.sh)
    const s = verb === "up" ? await doorVmUp({ cfg, log }) : verb === "down" ? await doorVmDown({ cfg, log }) : await doorVmState({ d, cfg });
    if (jsonMode) console.log(JSON.stringify({ ...s, d, usdDay: doorVmUsdDay(d) }, null, 2));
    else {
      console.log(`${d.name} (${d.machine} Spot, ${d.zone}): ${s.status}${s.ip ? ` at ${s.ip}` : ""}, ~$${doorVmUsdDay(d).toFixed(2)}/day while running${s.error ? ` (${s.error})` : ""}`);
      if (verb === "up" && s.ip) console.log(`\n~/.ssh/config:\n${sshBlock(d, s.ip)}`);
    }
    if (verb === "down") return s.status === "MISSING" ? 0 : EXIT_POOL;
    return s.status === "RUNNING" || s.status === "PROVISIONING" || s.status === "STAGING" || verb === "status" ? 0 : EXIT_POOL;
  }
  if (!["status", "ps", "sync"].includes(sub)) {
    console.error(`compute gcp: unknown "${sub}" (status | ps [--fast] | sync [--no-push] | guard [--vm-day <usd>] | record | credit <usd> | prices | sweep | door [up|down|status])`);
    return 2;
  }
  // ps, sync and status all read the project live and refresh gcp-status.json; sync also updates the hub's dashboard.
  const g = await probeGcpLive({ cfg });
  const push = sub === "sync" && g.available && !args.includes("--no-push") && !args.includes("--dry-run") ? await pushGcp(g) : null;
  if (jsonMode) {
    console.log(JSON.stringify(push ? { ...g, ...push } : g, null, 2));
    return g.available ? 0 : EXIT_POOL;
  }
  if (!g.available) {
    console.log(`GCP: ${g.error}`);
    return EXIT_POOL;
  }
  if (sub === "status") {
    console.log(`GCP ${g.project}: billing ${g.billingEnabled ? "on" : "OFF"}, ${g.onCreditAccount ? "on the free-credit account" : `NOT on the free-credit account (${g.billingAccount})`}`);
    console.log(`  ${officialCreditSummary(g.officialCredits)}; dailyCapUsd $${cfg.dailyCapUsd ?? 0}; jobs refused below the $${g.floorUsd} floor; each pool VM deletes itself after ${g.maxHours} h`);
    console.log(`  quota: GPUs ${g.gpuQuota ? `${g.gpuQuota.used}/${g.gpuQuota.limit}` : "?"}, vCPUs ${g.cpuQuota ? `${g.cpuQuota.used}/${g.cpuQuota.limit}` : "?"}`);
  }
  for (const l of gcpInventoryLines(g)) console.log(l);
  if (push) console.log(push.pushed ? "Hub dashboard updated." : `Hub not updated: ${push.pushError}`);
  console.log(`(read live in ${(g.probeMs / 1000).toFixed(1)} s; cached for --fast)`);
  return 0;
}

/** Every first word that is a subcommand, from the command spec (tools/compute-api/spec.ts). */
export const SUBCOMMANDS = SUBCOMMAND_WORDS;

export function placeLabel(key) {
  const cfg = readConfig();
  const labels = {
    vps: cfg.vps.label || "Remote Linux host",
    boat: "Boat.dev",
    instabox: "InstaBox",
    colab: "Colab",
    gcp: "GCP Spot",
    pc: ownerLabel(),
  };
  return labels[key] ?? key;
}

/** Every place key the owner can rank, built-in order: fleet machines from the hub (not the VPS's own node or the PC's T3 sandbox). */
export function routingKeys(kind, nodes = []) {
  const vpsNode = findVpsNode(nodes);
  const fleet = nodes
    .filter((n) => n !== vpsNode && n.id !== "pc-sandbox" && !n.caps?.includes("t3-sandbox") && !n.caps?.includes("pc-sandbox"))
    .sort((a, b) => String(a.label).localeCompare(String(b.label)))
    .map((n) => `fleet:${n.id}`);
  return kind === "gpu" ? ["colab", ...fleet, "gcp", "pc"] : ["vps", "boat", "instabox", ...fleet, "colab", "pc", "gcp"];
}

/**
 * `compute priority` argument handling, pure: returns the new policy to PUT (full orders, so the saved list is exactly what
 * the owner sees) or { show: true }. Throws a plain message on a bad key or position.
 */
export function priorityEdit(args, policy, nodes) {
  const [verb, ...rest] = args;
  if (!verb || verb === "show" || verb === "list") return { show: true };
  const cur = { cpuOrder: policy?.cpuOrder ?? [], gpuOrder: policy?.gpuOrder ?? [], disabled: policy?.disabled ?? [] };
  const full = (kind) => mergeRoutingOrder(routingKeys(kind, nodes), kind === "gpu" ? cur.gpuOrder : cur.cpuOrder);
  const kindOf = (k) => {
    if (k !== "cpu" && k !== "gpu") throw new Error(`say cpu or gpu, not "${k ?? ""}"`);
    return k;
  };
  const checkKey = (k, kind) => {
    const known = routingKeys(kind ?? "cpu", nodes);
    if (!known.includes(k)) throw new Error(`"${k}" is not a place; use one of: ${known.join(", ")}`);
    return k;
  };
  if (verb === "reset") return { cpuOrder: [], gpuOrder: [], disabled: [] };
  if (verb === "set") {
    const kind = kindOf(rest[0]);
    const keys = [...new Set(rest.slice(1).map((k) => checkKey(k, kind)))];
    if (!keys.length) throw new Error(`list the places in order, e.g. compute priority set ${kind} ${routingKeys(kind, nodes).slice(0, 2).join(" ")}`);
    const order = mergeRoutingOrder(routingKeys(kind, nodes), keys);
    return { ...cur, [kind === "gpu" ? "gpuOrder" : "cpuOrder"]: order };
  }
  if (verb === "move") {
    const kind = kindOf(rest[0]);
    const key = checkKey(rest[1], kind);
    const pos = Number(rest[2]);
    const order = full(kind);
    if (!Number.isInteger(pos) || pos < 1 || pos > order.length) throw new Error(`position must be 1..${order.length}`);
    order.splice(order.indexOf(key), 1);
    order.splice(pos - 1, 0, key);
    return { ...cur, [kind === "gpu" ? "gpuOrder" : "cpuOrder"]: order };
  }
  if (verb === "off" || verb === "on") {
    const keys = rest.map((k) => checkKey(k, routingKeys("cpu", nodes).includes(k) ? "cpu" : "gpu"));
    if (!keys.length) throw new Error(`name the place(s) to turn ${verb}`);
    const disabled = verb === "off" ? [...new Set([...cur.disabled, ...keys])] : cur.disabled.filter((k) => !keys.includes(k));
    return { ...cur, disabled };
  }
  throw new Error(`unknown "${verb}"; use show, set, move, on, off or reset`);
}

/** Lines for `compute priority`: both orders with labels, and which places are switched off. */
export function priorityLines(policy, nodes) {
  const byId = new Map(nodes.map((n) => [`fleet:${n.id}`, n]));
  const label = (k) => (byId.has(k) ? `${byId.get(k).label}${byId.get(k).online ? "" : " (offline)"}` : placeLabel(k));
  const off = new Set(policy?.disabled ?? []);
  const lines = [];
  for (const kind of ["cpu", "gpu"]) {
    lines.push(`${kind.toUpperCase()} priority${(kind === "gpu" ? policy?.gpuOrder : policy?.cpuOrder)?.length ? "" : " (built-in order)"}:`);
    mergeRoutingOrder(routingKeys(kind, nodes), kind === "gpu" ? policy?.gpuOrder : policy?.cpuOrder).forEach((k, i) => {
      const note = off.has(k) ? "  OFF" : kind === "gpu" && k === "pc" ? "  (only jobs that ask for the RTX 3070)" : "";
      lines.push(`  #${i + 1}  ${k.padEnd(28)} ${label(k)}${note}`);
    });
  }
  if (policy?.updatedAt && Date.parse(policy.updatedAt) > 0) lines.push(`Saved ${new Date(policy.updatedAt).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })} (local time)`);
  return lines;
}

/**
 * The verbs not typed yet (spec.ts LEGACY): each still parses its own argv. A test holds this table and the spec's list
 * to the same names, so a verb cannot be in help without running, or run without help.
 */
export const LEGACY_RUN = {
  tail: (argv) => tailCommand(argv.slice(1)),
  cost: (argv) => costCommand(argv),
  usage: (argv) => costCommand(argv),
  init: (argv) => initCommand(argv.slice(1)),
  doctor: (argv) => doctorCommand(argv.slice(1)),
  "prove-remote": (argv) => proveRemoteCommand(argv.slice(1)),
  hook: (argv) => hookCommand(argv.slice(1)),
  caps: () => capsCommand(),
  queue: (argv) => runQueueCli(argv.slice(1)),
  "gpu-lease": (argv) => runGpuLeaseCli(argv.slice(1)),
  gcp: (argv) => gcpCommand(argv.slice(1), argv.includes("--json")),
  "pick-env": (argv) => pickEnvCommand(argv.slice(2)),
  place: async (argv) => (await import("./compute-pool/place-unified.mjs")).placeCommand(argv.slice(1), {
    placementSnapshot, buildCandidates, probePc, probeVps, probeFleetHub, probeT3Link, findVpsNode, loadRepoProfile, profileNeedTokens,
  }),
  "colab-runner": async (argv) => (await import("./compute-pool/colab-runner.mjs")).colabRunnerCommand(argv.slice(1)),
  disk: (argv) => diskCommand(argv.slice(1)),
  clean: async (argv) => (await import("./compute-pool/clean.mjs")).main(argv.slice(1)),
  "pc-sandbox": (argv) => pcSandboxCommand(argv.slice(1)),
  gpu: (argv) => gpuCommand(argv.slice(1)),
  catalog: (argv) => catalogCommand(argv.slice(1)),
  "vps-guard": (argv) => vpsGuardCommand(argv.slice(1), {
    isVps: IS_VPS,
    getLimits: async (home) => {
      // --apply runs as root, but the installed Hub credentials belong to the T3 account.
      const cfg = loadHubConfig(process.env.COMPUTE_STATE_DIR ? hubConfigFile() : path.join(home, ".compute-fleet", "hub.json"));
      const fleet = cfg ? await hubFetch(cfg, "/api/fleet", { signal: AbortSignal.timeout(2500) }, path.join(home, ".config", "cloudflare", "service-token.json")) : null;
      return vpsLimits({ cores: os.cpus().length }, findVpsNode(fleet?.nodes)?.limits);
    },
  }),
  guard: async (argv) => (await import("./compute-pool/guard-cli.mjs")).guardCommand(argv.slice(1)),
  migrate: (argv) => migrateCommand(argv.slice(1)),
  host: (argv) => hostCommand(argv.slice(1)),
  toolchains: (argv) => toolchainsCommand(argv.slice(1)),
  worker: async (argv) => (await import("./compute-pool/t3-worker.mjs")).workerCommand(argv.slice(1)),
  fleet: () => fleetCommand(),
  ...Object.fromEntries(["", "-stop", "-status", "-install", "-uninstall"].map((v) => [`top-meter${v}`, (argv) => topCommand(argv.slice(1), {
    isLinuxBox: !IS_WIN && process.platform === "linux",
    sshHost: VPS_SSH,
    spawnSsh: (host, args) => {
      assertCloudAllowed("ssh", "compute top " + host);
      return spawnSync("ssh", ["-o", "BatchMode=yes", host, "compute " + args.map(shQuote).join(" ")], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
    },
  })])),
};

function fleetCommand() {
  const cfg = loadHubConfig();
  if (!cfg) {
    console.error(`Fleet hub not deployed/configured yet (${hubConfigFile()} missing). Run "bun run deploy" in ~/Projects/compute/compute-fleet.`);
    return 1;
  }
  const base = cfg.hubUrl.replace(/\/$/, "");
  console.log(`Sliders UI: ${base}`);
  console.log(`Config:     ${hubConfigFile()} (holds admin & join tokens)`);
  console.log(`Add a Linux server:  compute node add <ssh-host> [--dedicated]   (service, toolchains, name from the alias)`);
  console.log(`Add Windows machine: $env:COMPUTE_TOKEN="<joinToken>"; irm ${base}/install.ps1 | iex`);
  console.log(`Add Linux machine:   curl -fsSL ${base}/install.sh | COMPUTE_TOKEN="<joinToken>" bash   (a user service with linger)`);
  console.log(`Borrow a Windows PC for one session (no startup entry, Ctrl-C stops it and wipes its folder):`);
  console.log(`                     $env:COMPUTE_TOKEN="<joinToken>"; $env:COMPUTE_EPHEMERAL="1"; irm ${base}/install.ps1 | iex`);
  console.log(`Remove from Windows: irm ${base}/uninstall.ps1 | iex   (stops the agent, removes its startup task, deletes its folders, checks nothing is left)`);
  console.log(`Remove from Linux:   curl -fsSL ${base}/uninstall.sh | bash`);
  return 0;
}

async function costCommand(argv) {
  const t0 = performance.now();
  const jsonMode = argv.includes("--json");
  const fast = argv.includes("--fast");
  const [pc, vps, colab, gcp, boat, instabox, cloudflare] = await Promise.all([
    IS_WIN ? probePc({ fast }) : null,
    probeVps(),
    probeColab({ fast }),
    statusGcp(fast),
    // --fast shows the cached Boat display answer (or an honest skip), never two live Boat process starts.
    fast ? Promise.resolve(cachedBoatStatus()) : probeBoat().then((b) => { writeBoatStatusCache(b); return b; }),
    fast || isRealCloudBlocked() || !findInstabox() ? Promise.resolve(undefined) : probeInstabox(),
    probeCloudflare({ fast, cachedOnly: fast }),
  ]);
  const rows = readUsage();
  const capacity = refreshCapacity({ boat, colab, gcp, cloudflare, usageRows: rows });
  if (jsonMode) {
    console.log(JSON.stringify({ prices: priceList(loadPrices()), usage: { last24h: summarizeUsage(rows, { days: 1 }), last30d: summarizeUsage(rows, { days: 30 }) }, gcp, colab, boat, ...(instabox !== undefined ? { instabox } : {}), cloudflare: withBills(cloudflare), useItOrLoseIt: capacityWarnings(capacity) }, null, 2));
    return 0;
  }
  for (const l of costLines({ vps, colab, gcp, boat, instabox, cloudflare, pc, gcpPrices: loadPrices(), rows, capacity })) console.log(l);
  for (const w of capacityWarnings(capacity)) console.log(`USE IT OR LOSE IT ${w}`);
  if (boat?.cached) console.log(`  Boat numbers from ${boat.readAt} (cached for --fast; re-read live before any start)`);
  console.log(`(${Math.round(performance.now() - t0)} ms; ledger ${rows.length} jobs)`);
  return 0;
}

const STATUS_ONLY = new Set(["--fast", "--local", "--json"]);

/**
 * What `compute help`, `compute --help` and `compute run --help` print: one screen, the forms that cover everyday use.
 * No flag in it is required, and none picks a machine: compute decides that (help.test.mjs snapshots this text).
 */
export const SHORT_HELP = `compute: runs a command on the best machine; output streams, changed files come back. You never pick one.

Everyday:
  compute 'bun test src/db.test.ts'      # one Bash line; pipes work: compute 'make 2>&1 | tail -20' (pipefail)
  compute check | test | build           # this repo's own check, test or build
  compute --here bun run dev             # stays on this machine (dev server, local port, Windows-only test)
  compute status                         # machines and their load
  compute why last                       # where the last job went and why; also: ps | stop <id> | cost

  --gpu             On a GPU (--gpu=24 for GB of VRAM, --gpu=h100 for a tier, --gpu=3070! for this PC's card)
  --out <glob>      Also bring back files git ignores (build output)
  --inputs <json>   Cache SHA-256 pinned inputs on a configured Linux SSH host
  --file <path|->   Run a Bash script from a file or stdin (-)
  --need quiet      A machine to itself for a timed run (a fresh VM, never a shared box); fails if none
  --until-log <re> | --until-port <port> | --fail-on <re> | --stall <s>     End on an event, never a timeout
Put compute flags first. Use -- before a command that shares a compute name, e.g. compute -- node --help.
compute help all | compute help <command>   Everything else`;

/** The `compute help all` text, generated from the command spec. */
async function fullUsage() {
  return (await import("./compute-api/cli.ts")).fullUsage();
}

/**
 * `compute help <command>`: the Usage entries for one command (lines starting `compute <command>`, with their indented
 * continuation lines), or null when it has none. `each` and `map` share an entry.
 */
export function helpFor(usage, word) {
  const words = word === "map" || word === "each" || word === "--each" ? ["--each", "map"] : word === "usage" ? ["cost"] : [String(word)];
  // `compute check | test | build | do <task>` answers for each of its words.
  const heads = words.map((w) => new RegExp(`^compute (?:[\\w-]+ \\| )*${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s|$)`));
  const out = [];
  let taking = false;
  for (const line of usage.split(/\r?\n/)) {
    const t = line.trimStart();
    if (t.startsWith("compute ")) taking = heads.some((h) => h.test(t));
    else if (!/^\s{3,}\S/.test(line)) taking = false;
    if (taking) out.push(line);
  }
  return out.length ? out.join("\n") : null;
}

const TYPO_TARGETS = ["status", "check", "test", "build", "why", "tail", "stop", "cost", "help", "doctor", "queue", "collect", "usage"];

/** One letter added, dropped, changed, or two neighbours swapped. */
function oneSlip(a, b) {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (a[i] === b[i]) i++;
  const rest = (x, y) => a.slice(x) === b.slice(y);
  return rest(i + 1, i + 1) || rest(i + 1, i) || rest(i, i + 1) || (a[i] === b[i + 1] && a[i + 1] === b[i] && rest(i + 2, i + 2));
}

/** What a command line asks for: a subcommand, `help`, `status` (nothing or only status flags), or `exec` (run a command). */
export function routeArgs(argv) {
  const a0 = argv[0];
  if (a0 === "--help" || a0 === "-h") return { sub: "help" };
  if (a0 && SUBCOMMANDS.includes(a0)) return { sub: a0 };
  // These exact inspection requests have launched jobs on up to four
  // machines each. Keep an explicit "compute -- <program>" unambiguous.
  if (a0 === "hosts" && argv.length === 1) return { hint: "compute node for fleet machines or compute host list for rented servers" };
  if (a0 === "runs" && (argv.length === 1 || argv[1] === "--limit")) return { hint: "compute ps for running jobs or compute why last for the last result" };
  if (a0 === "issues" && argv[1] === "list") return { hint: "compute why last for the last result or compute tail last for its log" };
  if (!argv.length || argv.every((a) => STATUS_ONLY.has(a))) return { sub: "status" };
  // A lone word one slip from a built-in (`compute statsu`) used to become a job on another machine.
  const near = argv.length === 1 && a0.length >= 4 && TYPO_TARGETS.find((w) => oneSlip(a0, w));
  if (near) return { hint: `compute ${near}` };
  return { sub: "exec" };
}

async function printHelp(topic) {
  if (!topic || topic === "run") console.log(SHORT_HELP);
  else if (topic === "all") console.log(await fullUsage());
  else if (topic === "api") console.log((await import("./compute-api/cli.ts")).apiUsage());
  else {
    const one = helpFor(await fullUsage(), topic);
    if (!one) {
      console.error(`compute help: no command "${topic}" (compute help all lists every one)`);
      return 2;
    }
    console.log(one);
  }
  return 0;
}

async function main() {
  const t0 = performance.now();
  mark("main");
  const argv = process.argv.slice(2);
  const route = routeArgs(argv);
  if (route.hint) {
    console.error(`compute: unknown command "${argv[0]}". Use ${route.hint}. To run the program, use compute -- ${argv[0]} ...`);
    return 2;
  }
  const cmd = route.sub;
  // fleet-telemetry: record CLI use in the local fleet store (best-effort, never fails the command).
  if (cmd) {
    try {
      const store = process.env.FLEET_TELEMETRY_STORE || path.join(os.homedir(), ".local", "share", "fleet-telemetry", "events.jsonl");
      mkdirSync(path.dirname(store), { recursive: true });
      appendFileSync(store, JSON.stringify({ v: 1, ts: new Date().toISOString(), project: "Compute", event: "cli.command", note: String(cmd).slice(0, 80) }) + "\n");
    } catch {}
  }

  if (cmd === "help") return printHelp(argv[0] === "help" ? argv[1] : undefined);
  // Typed operations (tools/compute-api): parsed, validated and run from their spec; `mcp` serves them over stdio.
  if (cmd === "mcp") return (await import("./compute-api/mcp.ts")).serve();
  if (cmd === "call") return (await import("./compute-api/cli.ts")).callCommand(argv.slice(1));
  const hit = cmd === "status" && !SUBCOMMANDS.includes(argv[0]) ? { entry: resolveEntry(["status"]).entry, used: 0 } : resolveEntry(argv);
  if (hit && !hit.entry.legacy) return (await import("./compute-api/cli.ts")).runCli(hit.entry, argv.slice(hit.used), argv.slice(0, Math.max(1, hit.used)).join(" "));
  const legacyRun = hit?.entry.legacy && LEGACY_RUN[hit.entry.name];
  if (legacyRun) return legacyRun(argv);
  if (cmd === "exec") return runCommand(argv);
  if (cmd === "run") return runCommand(argv.slice(1));
  if (TASK_COMMANDS.includes(cmd)) return taskCommand(cmd, argv.slice(1), runCommand);
  if (cmd === "map") return mapCommand(argv.slice(1));
  console.error(`Unknown subcommand "${cmd}". Run "compute --help".`);
  return 1;
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
})();
if (isMain) {
  main().then(
    async (code) => {
      mark("done");
      const t = traceLine();
      if (t) process.stderr.write(`compute: ${t}\n`);
      // A pipe on Windows writes asynchronously: exit only once the command's output has left this process.
      await Promise.all([process.stdout, process.stderr].map((s) => new Promise((resolve) => (s.writableLength ? s.write("", resolve) : resolve()))));
      process.exit(code ?? 0);
    },
    (err) => {
      console.error(`compute: ${err.stack || err.message}`);
      process.exit(1);
    },
  );
}
