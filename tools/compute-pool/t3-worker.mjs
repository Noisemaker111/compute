// Host-agnostic remote T3 Code worker host controller (GCP Spot, Boat.dev, or any flat-rate Linux SSH host).
//
// Why a separate host-agnostic controller:
//   - Past attempts tied remote threads to a live game host or left threads on the desktop PC (where worktree
//     setup, git polling, Windows Defender scans, and local builds still rammed the PC).
//   - This module drives ANY Linux host running a T3 Code server bound strictly to 127.0.0.1:3773 (zero public ports),
//     reached from the desktop PC over an authenticated local tunnel (SSH -L or `boat forward`) and linked into live
//     T3 via `t3 environment link --from - --access full-access` (zero T3 restart, zero chat store copied off the PC).
//
// Lifecycle & money safety:
//   - GCP driver: ALWAYS runs `checkGcpStartGuards` (official /api/usage/gcp-credits + dailyCapUsd) BEFORE any create
//     or start. Spot VM with --instance-termination-action=STOP and --no-boot-disk-auto-delete (no compute-pool label).
//   - Boat driver: ALWAYS runs `boatGuard` (plan hours only, never wallet/overage), stops with `boat stop` (snapshots
//     disk for 14 days at $0/h idle).
//   - SSH driver: flat-rate Linux VPS / bare metal (zero per-hour cost, always warm).
//   - Stop-when-idle: checks active remote T3 threads (running/starting/preparing/queued); after `idleStopMin` minutes
//     with 0 active threads, checkpoints dirty worktrees to `wip/cloud/<host>/<branch>` on origin, stops T3 cleanly,
//     and stops the VM (GCP / Boat).
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BOAT_TYPES, boatGuard, boatRun, readBilling } from "./boat.mjs";
import { INSTABOX_AUTO_SUSPEND, INSTABOX_DEFAULT_SNAPSHOT, instaboxGuard, instaboxRun, instaboxSpecFor, parseInstaboxJson, readUsage as readInstaboxUsage } from "./instabox.mjs";
import { checkGcpStartGuards, cpuImageArgs, GCP_EXECUTION_DISABLED, GCP_EXECUTION_DISABLED_REASON, gcloudRun, hourlyUsd, listVms, loadGcpConfig, loadPrices, specOfMachine } from "./gcp.mjs";
import { fetchOfficialGcpCredits } from "./gcp-credits.mjs";
import { namesHost, retiringHosts } from "./retired-hosts.mjs";
import { statePath } from "./state-dir.mjs";

export const workerConfigFile = () => process.env.COMPUTE_T3_WORKERS_FILE || statePath("t3-workers.json");
export const workerStateFile = () => process.env.COMPUTE_T3_WORKERS_STATE_FILE || statePath("t3-workers-state.json");
// Keep clear of 127.0.0.1:3778, which is reserved by tools/gpu-broker/gpu-broker.ts.
export const DEFAULT_WORKER_LOCAL_PORT = 13773;

export const WORKER_HOST_DEFAULTS = {
  driver: "ssh", // "gcp" | "boat" | "instabox" | "ssh"
  label: "cloud-worker-1",
  localPort: DEFAULT_WORKER_LOCAL_PORT,
  remotePort: 3773,
  idleStopMin: 20,
  user: "t3worker",
  gcp: {
    name: "t3-worker-1",
    zone: "us-central1-a",
    machine: "c3d-standard-4",
    diskGb: 100,
    diskType: "pd-balanced",
    key: "~/.ssh/t3_worker",
    snapshot: "t3-worker-warm",
  },
  boat: {
    name: "t3-worker-1",
    type: "large",
    ttlSeconds: 3600,
  },
  instabox: {
    name: "t3-worker-1",
    snapshot: INSTABOX_DEFAULT_SNAPSHOT,
    vcpus: 4,
    memMiB: 8192,
    autoSuspend: INSTABOX_AUTO_SUSPEND,
  },
  ssh: {
    host: "",
    user: "t3worker",
    key: "~/.ssh/t3_worker",
  },
};

export const ACTIVE_THREAD_STATUSES = new Set(["running", "starting", "preparing", "queued"]);
const GCP_STOPPED_STATES = new Set(["TERMINATED", "STOPPED", "SUSPENDED"]);
const home = (p) => String(p || "").replace(/^~(?=\/|\\|$)/, os.homedir());
const r2 = (n) => Math.round(n * 100) / 100;
const r4 = (n) => Math.round(n * 1e4) / 1e4;

export function loadWorkerConfig(file = workerConfigFile()) {
  try {
    if (existsSync(file)) {
      const raw = JSON.parse(readFileSync(file, "utf8"));
      if (raw && typeof raw === "object") return { defaultHost: raw.defaultHost || null, hosts: raw.hosts || {} };
    }
  } catch {}
  return { defaultHost: null, hosts: {} };
}

export function saveWorkerConfig(cfg, file = workerConfigFile()) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`);
  try {
    renameSync(tmp, file);
  } catch {
    writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`);
    rmSync(tmp, { force: true });
  }
}

export function loadWorkerRuntimeState(file = workerStateFile()) {
  try {
    if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8")) || {};
  } catch {}
  return {};
}

export function saveWorkerRuntimeState(st, file = workerStateFile()) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(st, null, 2)}\n`);
  try {
    renameSync(tmp, file);
  } catch {
    writeFileSync(file, `${JSON.stringify(st, null, 2)}\n`);
    rmSync(tmp, { force: true });
  }
}

export function resolveWorkerHost(name = null, file = workerConfigFile()) {
  const cfg = loadWorkerConfig(file);
  const key = name || cfg.defaultHost || Object.keys(cfg.hosts)[0];
  if (!key || !cfg.hosts[key]) return null;
  const h = cfg.hosts[key];
  return {
    ...WORKER_HOST_DEFAULTS,
    ...h,
    id: key,
    gcp: { ...WORKER_HOST_DEFAULTS.gcp, ...(h.gcp || {}) },
    boat: { ...WORKER_HOST_DEFAULTS.boat, ...(h.boat || {}) },
    instabox: { ...WORKER_HOST_DEFAULTS.instabox, ...(h.instabox || {}) },
    ssh: { ...WORKER_HOST_DEFAULTS.ssh, ...(h.ssh || {}) },
  };
}

/** Running and stopped $/h and $/day for a GCP worker VM (Spot compute + disk + ephemeral Spot IP). */
export function gcpWorkerRates(g = WORKER_HOST_DEFAULTS.gcp, prices = loadPrices()) {
  const spec = specOfMachine(g.machine);
  const computeH = spec ? hourlyUsd(spec, { ...prices, diskGbH: 0 }, 0) : NaN;
  const diskH = ((g.diskGb || 100) * (prices.diskGbMonth?.[g.diskType || "pd-balanced"] ?? 0.1)) / 730;
  const ipH = prices.ip?.spotVmH ?? 0.0025;
  const runningUsdH = computeH + diskH + ipH;
  const stoppedUsdH = diskH;
  return {
    runningUsdH: r4(runningUsdH),
    stoppedUsdH: r4(stoppedUsdH),
    day24hUsd: r2(runningUsdH * 24),
    day12hUsd: r2(runningUsdH * 12 + stoppedUsdH * 12),
    stoppedDayUsd: r2(stoppedUsdH * 24),
    monthly24hUsd: r2(runningUsdH * 730),
    monthly12hUsd: r2((runningUsdH * 12 + stoppedUsdH * 12) * (730 / 24)),
  };
}

/** gcloud argv that creates a GCP T3 worker Spot VM (STOP on preemption, keeps disk, zero compute-pool label, zero public T3 ports). */
export function gcpWorkerCreateArgs(host, gcpCfg, { keysFile, fromSnapshot = false }) {
  const g = host.gcp;
  return [
    "compute", "instances", "create", g.name,
    `--project=${gcpCfg.project}`,
    `--zone=${g.zone}`,
    `--machine-type=${g.machine}`,
    "--provisioning-model=SPOT",
    "--instance-termination-action=STOP",
    "--maintenance-policy=TERMINATE",
    `--boot-disk-size=${g.diskGb}GB`,
    `--boot-disk-type=${g.diskType || "pd-balanced"}`,
    "--no-boot-disk-auto-delete",
    ...(fromSnapshot ? [`--source-snapshot=${g.snapshot}`] : cpuImageArgs(gcpCfg)),
    "--labels=t3-worker=1",
    `--metadata-from-file=ssh-keys=${keysFile}`,
    "--format=json",
  ];
}

/** Local encrypted tunnel argv (never opens a public T3 port on the remote host). */
export function tunnelCommand(host, { ip = null, boatId = null, instaboxId = null } = {}) {
  const lp = Number(host.localPort) || DEFAULT_WORKER_LOCAL_PORT;
  const rp = Number(host.remotePort) || 3773;
  if (host.driver === "boat") {
    return { bin: "boat", args: ["forward", boatId || host.boat.name, `${lp}:${rp}`] };
  }
  if (host.driver === "instabox") {
    return { bin: "instabox", args: ["port-forward", instaboxId || host.instabox.name, `${lp}:${rp}`] };
  }
  const target = host.driver === "gcp"
    ? `${host.user || "t3worker"}@${ip || host.ssh?.host || host.gcp.name}`
    : (host.ssh?.host || host.id);
  const key = host.driver === "gcp" ? host.gcp?.key : host.ssh?.key;
  const reversePorts = Array.isArray(host.reversePorts) ? host.reversePorts : [];
  const reverseArgs = [...new Set(reversePorts)]
    .filter((port) => Number.isInteger(port) && port > 0 && port <= 65535)
    .flatMap((port) => ["-R", `127.0.0.1:${port}:127.0.0.1:${port}`]);
  return {
    bin: "ssh",
    args: [
      "-N",
      "-L", `127.0.0.1:${lp}:127.0.0.1:${rp}`,
      ...reverseArgs,
      "-o", "ServerAliveInterval=30",
      "-o", "ServerAliveCountMax=3",
      "-o", "ExitOnForwardFailure=yes",
      "-o", "BatchMode=yes",
      "-o", "StrictHostKeyChecking=accept-new",
      ...(key ? ["-i", home(key), "-o", "IdentitiesOnly=yes"] : []),
      target,
    ],
  };
}

/** Probe a local-tunneled T3 server's environment descriptor, with legacy fallbacks. */
export async function probeT3Server(url, { fetchImpl = fetch, timeoutMs = 3_000 } = {}) {
  for (const suffix of ["/.well-known/t3/environment", "/api/metadata/descriptor", "/api/descriptor", "/api/health"]) {
    try {
      const res = await fetchImpl(`${url.replace(/\/$/, "")}${suffix}`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) continue;
      const body = await res.json().catch(() => ({}));
      return {
        reachable: true,
        environmentId: body.environmentId ?? body.environment?.environmentId ?? null,
        label: body.label ?? body.environment?.label ?? null,
        serverVersion: body.serverVersion ?? body.version ?? null,
      };
    } catch {}
  }
  return { reachable: false, environmentId: null, label: null, serverVersion: null };
}

/**
 * Start or ensure a worker host is running.
 * - `gcp`: ALWAYS enforces `checkGcpStartGuards` (official /api/usage/gcp-credits + dailyCapUsd) BEFORE any create/start.
 * - `boat`: ALWAYS enforces `boatGuard` (plan hours only, zero wallet overage).
 * - `ssh`: returns immediately (flat-rate host, always warm).
 */
export async function workerHostUp(host, {
  gcpCfg = loadGcpConfig(),
  prices = loadPrices(),
  runGcloud = gcloudRun,
  runBoat = boatRun,
  runInstabox = instaboxRun,
  officialCredits,
  fetchOfficial = fetchOfficialGcpCredits,
  billingReader = readBilling,
  instaboxUsageReader = readInstaboxUsage,
  now = Date.now(),
  log = console.error,
} = {}) {
  if (!host) return { ok: false, reason: "no worker host configured (~/.compute-fleet/t3-workers.json)" };

  if (host.driver === "gcp") {
    if (GCP_EXECUTION_DISABLED) {
      return { ok: false, blockedBy: "disabled", reason: `refused to start GCP worker ${host.gcp?.name ?? ""}: ${GCP_EXECUTION_DISABLED_REASON}` };
    }
    if (!gcpCfg?.project) return { ok: false, reason: "GCP project not configured in gcp.json" };
    const official = officialCredits !== undefined ? officialCredits : await fetchOfficial({ cfg: gcpCfg, now });
    const vms = await listVms({ run: runGcloud, project: gcpCfg.project }).catch(() => []);
    const existing = vms.find((v) => v.name === host.gcp.name);
    const alreadyRunning = existing?.status === "RUNNING";
    const rates = gcpWorkerRates(host.gcp, prices);
    const verdict = checkGcpStartGuards({
      cfg: gcpCfg,
      official,
      vms,
      proposedStandingUsdDay: alreadyRunning ? 0 : rates.day24hUsd,
      worstUsd: rates.runningUsdH,
      now,
    });
    if (!verdict.ok) {
      return { ok: false, blockedBy: verdict.blockedBy, reason: `refused to start GCP worker ${host.gcp.name}: ${verdict.reason}`, rates };
    }
    if (alreadyRunning) {
      return { ok: true, status: "RUNNING", ip: existing.ip, started: false, rates, url: `http://127.0.0.1:${host.localPort}` };
    }
    if (existing && GCP_STOPPED_STATES.has(existing.status)) {
      const r = await runGcloud(["compute", "instances", "start", host.gcp.name, `--zone=${host.gcp.zone}`, `--project=${gcpCfg.project}`]);
      if (!r.ok) return { ok: false, reason: `gcloud start ${host.gcp.name}: ${r.err.split(/\r?\n/).pop()}` };
      log(`started stopped GCP worker ${host.gcp.name}`);
      return { ok: true, status: "RUNNING", started: true, rates, url: `http://127.0.0.1:${host.localPort}` };
    }
    // Create new Spot worker VM
    const pubPath = `${home(host.gcp.key)}.pub`;
    if (!existsSync(pubPath)) return { ok: false, reason: `missing SSH public key ${pubPath}` };
    const keysFile = path.join(os.tmpdir(), `t3-worker-keys-${process.pid}`);
    writeFileSync(keysFile, `${host.user}:${readFileSync(pubPath, "utf8").trim()}\n`);
    const snapOk = Boolean(host.gcp.snapshot) && (await runGcloud(["compute", "snapshots", "describe", host.gcp.snapshot, `--project=${gcpCfg.project}`, "--format=value(status)"])).out.trim() === "READY";
    const created = await runGcloud(gcpWorkerCreateArgs(host, gcpCfg, { keysFile, fromSnapshot: snapOk }));
    rmSync(keysFile, { force: true });
    if (!created.ok) return { ok: false, reason: `create ${host.gcp.name}: ${created.err.split(/\r?\n/).pop()}` };
    log(`created GCP worker ${host.gcp.name} (${host.gcp.machine} Spot, $${rates.runningUsdH}/h running, $${rates.stoppedUsdH}/h stopped)`);
    return { ok: true, status: "RUNNING", started: true, created: true, rates, url: `http://127.0.0.1:${host.localPort}` };
  }

  if (host.driver === "boat") {
    const rawBilling = await billingReader({ run: runBoat });
    const billing = rawBilling && "billing" in rawBilling ? (rawBilling.ok ? rawBilling.billing : null) : rawBilling;
    const typeName = host.boat?.type || "large";
    const spec = BOAT_TYPES.find((t) => t.type === typeName) || BOAT_TYPES[BOAT_TYPES.length - 1];
    const hours = Math.max(0.5, (Number(host.boat?.ttlSeconds) || 3600) / 3600);
    const guard = boatGuard(billing, { spec, hours, now });
    if (!guard.ok) {
      return { ok: false, blockedBy: "boat-plan", reason: `refused to start Boat worker ${host.boat.name}: ${guard.reason}` };
    }
    const listRes = await runBoat(["list", "--json"]);
    const sandboxes = listRes.ok ? (JSON.parse(listRes.out || "{}").sandboxes || []) : [];
    const existing = sandboxes.find((s) => s.name === host.boat.name);
    if (existing && ["running", "ready", "idle"].includes(String(existing.state).toLowerCase())) {
      return { ok: true, status: "RUNNING", boatId: existing.id, started: false, url: `http://127.0.0.1:${host.localPort}` };
    }
    if (existing && String(existing.state).toLowerCase() === "stopped") {
      const res = await runBoat(["resume", existing.id, "--json"]);
      if (!res.ok) return { ok: false, reason: `boat resume ${existing.id}: ${res.err.split(/\r?\n/).pop()}` };
      return { ok: true, status: "RUNNING", boatId: existing.id, started: true, url: `http://127.0.0.1:${host.localPort}` };
    }
    const created = await runBoat(["new", "--name", host.boat.name, "--type", host.boat.type || "large", "--ttl", `${host.boat.ttlSeconds || 3600}s`, "--no-env", "--json"]);
    if (!created.ok) return { ok: false, reason: `boat new ${host.boat.name}: ${created.err.split(/\r?\n/).pop()}` };
    const parsed = JSON.parse(created.out || "{}");
    return { ok: true, status: "RUNNING", boatId: parsed.id || host.boat.name, started: true, created: true, url: `http://127.0.0.1:${host.localPort}` };
  }

  if (host.driver === "instabox") {
    const rawUsage = await instaboxUsageReader({ run: runInstabox });
    const usage = rawUsage && "usage" in rawUsage ? (rawUsage.ok ? rawUsage.usage : null) : rawUsage;
    const ib = { ...WORKER_HOST_DEFAULTS.instabox, ...(host.instabox || {}) };
    const listRes = await runInstabox(["ls", "--json"]);
    const rawList = listRes.ok ? parseInstaboxJson(listRes.out) : [];
    const sandboxes = Array.isArray(rawList) ? rawList : Array.isArray(rawList?.sandboxes) ? rawList.sandboxes : [];
    const existing = sandboxes.find((s) => s.name === ib.name || s.id === ib.name);
    const state = String(existing?.state ?? existing?.status ?? "").toLowerCase();
    if (existing && state === "running") {
      return { ok: true, status: "RUNNING", instaboxId: existing.id, started: false, url: `http://127.0.0.1:${host.localPort}` };
    }
    const spec = instaboxSpecFor({ cores: ib.vcpus, ramGb: Math.max(1, Math.round((ib.memMiB || 8192) / 1024) - 1) }, usage);
    const guard = instaboxGuard(usage, { spec, isResume: Boolean(existing) });
    if (!guard.ok) {
      return { ok: false, blockedBy: "instabox-guard", reason: `refused to start InstaBox worker ${ib.name}: ${guard.reason}` };
    }
    if (existing && (state === "suspended" || state === "paused")) {
      const res = await runInstabox(["resume", existing.id]);
      if (!res.ok) return { ok: false, reason: `instabox resume ${existing.id}: ${res.err.split(/\r?\n/).pop()}` };
      log(`resumed paused InstaBox worker ${ib.name} (${existing.id})`);
      return { ok: true, status: "RUNNING", instaboxId: existing.id, started: true, resumed: true, url: `http://127.0.0.1:${host.localPort}` };
    }
    if (existing && state === "stopped") {
      const res = await runInstabox(["start", existing.id]);
      if (!res.ok) return { ok: false, reason: `instabox start ${existing.id}: ${res.err.split(/\r?\n/).pop()}` };
      log(`started stopped InstaBox worker ${ib.name} (${existing.id})`);
      return { ok: true, status: "RUNNING", instaboxId: existing.id, started: true, url: `http://127.0.0.1:${host.localPort}` };
    }
    const createArgs = [
      "create",
      "--name", ib.name,
      ...(ib.snapshot && ib.snapshot !== "none" ? ["--snapshot", ib.snapshot] : ["--template", "universal"]),
      "--vcpus", String(ib.vcpus || 4),
      "--mem-mib", String(ib.memMiB || 8192),
      "--auto-suspend", String(ib.autoSuspend || INSTABOX_AUTO_SUSPEND),
      "--json",
    ];
    const created = await runInstabox(createArgs);
    if (!created.ok) return { ok: false, reason: `instabox create ${ib.name}: ${created.err.split(/\r?\n/).pop()}` };
    const parsed = parseInstaboxJson(created.out) || {};
    log(`created InstaBox worker ${ib.name} (${parsed.id || ib.name}, snapshot:${ib.snapshot}, auto-suspend ${ib.autoSuspend})`);
    return { ok: true, status: "RUNNING", instaboxId: parsed.id || ib.name, started: true, created: true, url: `http://127.0.0.1:${host.localPort}` };
  }

  // Static flat-rate SSH host (Linveo, OVH, Hop One, dedicated VPS, etc.)
  return { ok: true, status: "RUNNING", started: false, url: `http://127.0.0.1:${host.localPort}` };
}

/**
 * Idle-stop decision (pure, deterministic, testable).
 * Returns `{ idle, shouldStop, idleMinutes, activeCount, nextLastActiveAt }`.
 */
export function evaluateIdleStop({ activeCount, lastActiveAt, idleStopMin = 20, now = Date.now(), driver = "gcp" }) {
  const active = Math.max(0, Number(activeCount) || 0);
  if (active > 0) {
    return { idle: false, shouldStop: false, idleMinutes: 0, activeCount: active, nextLastActiveAt: new Date(now).toISOString() };
  }
  const refMs = lastActiveAt ? Date.parse(lastActiveAt) : now;
  const idleMinutes = Number.isFinite(refMs) ? Math.max(0, (now - refMs) / 60_000) : 0;
  const stoppable = driver === "gcp" || driver === "boat" || driver === "instabox";
  const shouldStop = stoppable && idleStopMin > 0 && idleMinutes >= idleStopMin;
  return {
    idle: true,
    shouldStop,
    idleMinutes: r2(idleMinutes),
    activeCount: 0,
    nextLastActiveAt: Number.isFinite(refMs) ? new Date(refMs).toISOString() : new Date(now).toISOString(),
  };
}

/**
 * Stop a worker host cleanly: first run the remote dirty-worktree checkpoint push (so Spot/idle stop loses zero work),
 * then stop the VM (GCP -> disk-only rate; Boat -> 14-day snapshot at $0/h).
 */
export async function workerHostStop(host, {
  gcpCfg = loadGcpConfig(),
  runGcloud = gcloudRun,
  runBoat = boatRun,
  runInstabox = instaboxRun,
  runCheckpoint = null,
  log = console.error,
} = {}) {
  if (!host) return { ok: false, reason: "no worker host configured" };
  let checkpoint = { ran: false, ok: true };
  if (typeof runCheckpoint === "function") {
    checkpoint = await runCheckpoint(host);
  }
  if (host.driver === "gcp") {
    const r = await runGcloud(["compute", "instances", "stop", host.gcp.name, `--zone=${host.gcp.zone}`, `--project=${gcpCfg.project}`, "--quiet"]);
    if (!r.ok && !/not found/i.test(r.err)) return { ok: false, checkpoint, reason: `stop ${host.gcp.name}: ${r.err.split(/\r?\n/).pop()}` };
    log(`stopped GCP worker ${host.gcp.name} (disk preserved for instant resume)`);
    return { ok: true, stopped: true, checkpoint };
  }
  if (host.driver === "boat") {
    const r = await runBoat(["stop", host.boat.name, "--json"]);
    if (!r.ok) return { ok: false, checkpoint, reason: `boat stop ${host.boat.name}: ${r.err.split(/\r?\n/).pop()}` };
    log(`stopped & snapshotted Boat worker ${host.boat.name} ($0/h idle)`);
    return { ok: true, stopped: true, checkpoint };
  }
  if (host.driver === "instabox") {
    const r = await runInstabox(["suspend", host.instabox.name]);
    if (!r.ok) return { ok: false, checkpoint, reason: `instabox suspend ${host.instabox.name}: ${r.err.split(/\r?\n/).pop()}` };
    log(`paused InstaBox worker ${host.instabox.name} ($0/h idle, memory & disk preserved)`);
    return { ok: true, stopped: true, paused: true, checkpoint };
  }
  return { ok: true, stopped: false, checkpoint, note: "flat-rate SSH host stays warm ($0/h marginal)" };
}

/**
 * Exact HQ launch calls for a linked cloud worker environment, plus the PC-only work boundary.
 */
export function hqLaunchSpec({ environmentId, projectId, title = "Cloud worker task", branch = "t3/cloud-task", message = "<task brief>" }) {
  return {
    t3_thread_launch: {
      environmentId,
      projectId,
      title,
      runtimeMode: "full-access",
      workspaceStrategy: { type: "worktree", branch, baseRef: "origin/main", startFromOrigin: true },
      message,
    },
    delegate_task: {
      task: message,
      title,
      isolation: "worktree",
      target: { environmentId, projectId },
      toolSummary: "Run delegated cloud worker",
    },
    pcOnlyWork: [
      "Windows-only builds, MSI/NSIS/Electron Windows packaging, and Windows-only tests (e.g. OpenARK Windows client/payload crates, Win32 Job Objects)",
      "Tasks needing the owner's signed-in Chrome browser (existing web sessions, hosting/billing consoles, Chrome extension flows)",
      "Live game client smoke probes and GPU/rendering work needing the local RTX 3070",
      "PC-local telemetry, T3 desktop UI verification, and operations touching the local statev2.sqlite",
    ],
  };
}

/**
 * Estimate comfortable parallel worker headroom from a host's physical cores and RAM (not a fixed cap — live placement
 * still checks `t3_environment_read` pressure). Empirical active worker footprint: ~1.5 vCPU + 4 GB RAM.
 */
export function workerHeadroom({ vcpu, ramGb, reserveVcpu = 0.5, reserveRamGb = 2 }) {
  const byCpu = Math.floor(Math.max(0, vcpu - reserveVcpu) / 1.5);
  const byRam = Math.floor(Math.max(0, ramGb - reserveRamGb) / 4);
  return Math.max(0, Math.min(byCpu, byRam));
}

/**
 * Link a remote T3 server into Jon's live PC T3 without restarting T3, passing the pairing code over stdin only
 * (`t3 environment link --from - --access full-access`), never via argv, logs, or chat.
 */
export function linkViaStdin({ t3Bin, t3ServerEntry = null, url, pairingCode, access = "full-access", t3Home = path.join(os.homedir(), ".t3"), exec = spawnSync }) {
  if (!url || !pairingCode) return { ok: false, reason: "url and pairingCode are required" };
  const args = [
    ...(t3ServerEntry ? [t3ServerEntry] : []),
    "environment", "link", "--from", "-", "--access", access,
  ];
  const r = exec(t3Bin, args, {
    input: `${url} ${pairingCode}\n`,
    encoding: "utf8",
    env: { ...process.env, T3CODE_HOME: t3Home },
    windowsHide: true,
    timeout: 20_000,
  });
  return { ok: r.status === 0, code: r.status ?? 1, out: String(r.stdout || "").trim(), err: String(r.stderr || "").trim() };
}

/** Spawn a detached local tunnel process (returns pid) when not already listening on host.localPort. */
export function spawnTunnelDetached(host, opts = {}) {
  const { bin, args } = tunnelCommand(host, opts);
  const child = spawn(bin, args, { detached: true, stdio: "ignore", windowsHide: true });
  child.unref();
  return { pid: child.pid, bin, args };
}

/** Returns retiring-host metadata if a configured worker host matches a cancelled/retiring entry in hosts.json. */
export function retiringWorkerInfo(host, { hostsCfg = null, sshConfig = "", now = Date.now() } = {}) {
  if (!host || host.driver !== "ssh") return null;
  let cfg = hostsCfg;
  if (!cfg) {
    try {
      const f = statePath("hosts.json");
      if (existsSync(f)) cfg = JSON.parse(readFileSync(f, "utf8"));
    } catch {}
  }
  let ssh = sshConfig;
  if (!ssh) {
    try {
      const f = path.join(os.homedir(), ".ssh", "config");
      if (existsSync(f)) ssh = readFileSync(f, "utf8");
    } catch {}
  }
  const targets = [host.id, host.ssh?.host, host.label].filter(Boolean);
  for (const h of retiringHosts(cfg, ssh)) {
    const matched = targets.find((t) => namesHost(t, h.names));
    if (!matched) continue;
    const endMs = Date.parse(`${h.cancelDate}T00:00:00Z`);
    const daysLeft = Number.isFinite(endMs) ? Math.max(0, Math.ceil((endMs - now) / 86_400_000)) : null;
    const iso = (ms) => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + "Z";
    return { alias: h.alias, cancelDate: h.cancelDate, exitOpens: iso(h.exitOpens), deadline: iso(h.deadline), daysLeft, matched };
  }
  return null;
}

/** CLI runner for `compute worker [status | up | stop | idle-check | launch-call] [<host>] [--json]`. */
export async function workerCommand(argv = []) {
  const jsonMode = argv.includes("--json");
  const pos = argv.filter((a) => !a.startsWith("--"));
  const sub = pos[0] || "status";
  const hostName = pos[1] || null;
  const host = resolveWorkerHost(hostName);
  const emit = (obj, lines) => {
    if (jsonMode) console.log(JSON.stringify(obj, null, 2));
    else for (const l of lines) console.log(l);
  };
  if (sub === "launch-call") {
    const envId = host?.environmentId || "<cloud-env-id>";
    const projArg = argv.find((a) => a.startsWith("--project="))?.slice(10) ?? (argv.includes("--project") ? argv[argv.indexOf("--project") + 1] : "<remote-project-id>");
    const spec = hqLaunchSpec({ environmentId: envId, projectId: projArg });
    emit(spec, [
      "t3_thread_launch:",
      JSON.stringify(spec.t3_thread_launch, null, 2),
      "",
      "delegate_task:",
      JSON.stringify(spec.delegate_task, null, 2),
      "",
      "Stays on PC:",
      ...spec.pcOnlyWork.map((x) => `  - ${x}`),
    ]);
    return 0;
  }
  if (!host) {
    const msg = `No cloud T3 worker host configured yet (${workerConfigFile()}). See docs/cloud-t3-workers.md.`;
    emit({ ok: false, reason: msg, configFile: workerConfigFile() }, [msg]);
    return 0;
  }
  if (sub === "status") {
    const url = `http://127.0.0.1:${host.localPort}`;
    const probe = await probeT3Server(url);
    const rates = host.driver === "gcp" ? gcpWorkerRates(host.gcp) : null;
    const retiring = retiringWorkerInfo(host);
    const out = { host: host.id, driver: host.driver, label: host.label, url, ...probe, rates, retiring };
    emit(out, [
      `worker ${host.id} (${host.driver}, label ${host.label}): T3 ${probe.reachable ? `reachable (${probe.environmentId || "?"})` : "unreachable"} at ${url}`,
      ...(retiring ? [`  WARNING: ${host.id} points at retiring host ${retiring.alias} (${retiring.matched}, paid to ${retiring.cancelDate}${retiring.daysLeft != null ? `, ${retiring.daysLeft}d left` : ""}; exit window ${retiring.exitOpens}–${retiring.deadline})`] : []),
      ...(rates ? [`  GCP rates: $${rates.runningUsdH}/h running ($${rates.day24hUsd}/day 24/7, $${rates.day12hUsd}/day at 12h/day), $${rates.stoppedUsdH}/h stopped`] : []),
    ]);
    return 0;
  }
  if (sub === "up") {
    const res = await workerHostUp(host);
    emit(res, [res.ok ? `worker ${host.id}: ${res.status} at ${res.url}` : `worker ${host.id}: REFUSED — ${res.reason}`]);
    return res.ok ? 0 : 69;
  }
  if (sub === "stop") {
    const res = await workerHostStop(host);
    emit(res, [res.ok ? `worker ${host.id}: ${res.stopped ? "stopped" : res.note}` : `worker ${host.id}: ${res.reason}`]);
    return res.ok ? 0 : 1;
  }
  if (sub === "idle-check") {
    const st = loadWorkerRuntimeState();
    const cur = st[host.id] || {};
    const activeArg = argv.find((a) => a.startsWith("--active="))?.slice(9);
    const activeCount = activeArg != null ? Number(activeArg) || 0 : 0;
    const dec = evaluateIdleStop({ activeCount, lastActiveAt: cur.lastActiveAt, idleStopMin: host.idleStopMin, driver: host.driver });
    st[host.id] = { ...cur, lastActiveAt: dec.nextLastActiveAt, checkedAt: new Date().toISOString() };
    saveWorkerRuntimeState(st);
    let stopped = null;
    if (dec.shouldStop && argv.includes("--stop")) stopped = await workerHostStop(host);
    emit({ host: host.id, ...dec, stopped }, [
      `worker ${host.id}: active=${dec.activeCount}, idle=${dec.idleMinutes}m (stop threshold ${host.idleStopMin}m, shouldStop=${dec.shouldStop})${stopped ? ` -> ${stopped.ok ? "stopped" : stopped.reason}` : ""}`,
    ]);
    return 0;
  }
  console.error(`compute worker: unknown "${sub}" (status | up | stop | idle-check | launch-call)`);
  return 2;
}
