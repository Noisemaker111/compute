#!/usr/bin/env node
/**
 * compute-worker — portable zero-dependency Windows & Linux worker for the owner's compute fleet.
 *
 * Connects OUTBOUND over WebSocket to the Cloudflare Fleet Hub (works behind any home router/NAT),
 * reports live hardware & telemetry, obeys the owner's live CPU / RAM / GPU / Disk sliders with
 * real OS-level enforcement (Win32 Job Objects on Windows, systemd-run cgroups on Linux),
 * and streams job stdout/stderr live. A job can carry a workspace bundle (tar.gz, sent through the hub in base64
 * chunks after run_job): it is unpacked into the job dir before the command runs, and the files matching the job's
 * --out globs go back as a tar.gz in job_output chunks before job_exit. The job dir is removed afterwards.
 *
 * Owner caps: a job gets at most the stricter of the cores slider and the CPU % slider, at normal priority (never
 * throttled by priority; Windows: Job Object hard rate cap + core affinity + memory limit; Linux: cgroup CPUQuota (only
 * for a share below the whole machine) + MemoryMax; no thread caps). A GPU job is stopped (exit 75) the moment the card passes the owner's temperature limit,
 * polled every 3 s, and no GPU job starts while it is over.
 * Zero ghost processes: every job lives in one kernel container that is killed whole when the job's command exits, is
 * cancelled, or the worker stops, so even a `setsid -f` / `start /b` child that escaped its parent dies with it.
 * Windows: worker-exec.exe's kill-on-close Job Object. Linux: a transient systemd user scope (KillMode=control-group)
 * emptied with cgroup.kill. Long-lived cache daemons (kache) are started outside the job first so they stay warm.
 * Local copy-on-write (Linux, $0): if ~/.compute-worker/store/<key> exists (key = the job's `store`, else its name) and
 * the host can mount overlayfs (kernel overlay as root, else fuse-overlayfs), the job runs in an overlay with that store
 * as the read-only lower dir and a per-job upper dir, which is unmounted and wiped when the job ends; CAPS then lists
 * "overlayfs". Hosts without it run jobs in a plain job dir.
 * --ephemeral (or COMPUTE_EPHEMERAL=1): for borrowing a machine for one session. Everything lives in a fresh temp
 * folder, nothing is registered to start again, and Ctrl-C (or closing the window) stops every job, removes the
 * machine from the hub and deletes that folder. `uninstall.ps1` / `uninstall.sh` on the hub remove a normal install.
 *
 * Give (a guest's machine): --invite-token <token> instead of --token. The token is good for this one machine only; the
 * worker quits for good when the owner revokes it (close 4003, or 401 on reconnect).
 * Friend PC ("Allow resource usage" in the Give app): a paired device token (`cg_...`, from COMPUTE_DEVICE_TOKEN or
 * --device-token, never written to config.json) plus --device-id. Every job runs inside worker-exec.exe --wall (Lock 1
 * AppContainer + Lock 2 Job Object) with no opt-out; with no wall (not Windows, helper missing, self-test failed) every
 * job is refused, never run unsandboxed. COMPUTE_FRIEND_WALL=1 forces the same rule on any token. Close 4003 ("Revoked")
 * kills every job tree and the worker quits without reconnecting.
 * Local control API (the Give app talks to it): HTTP on 127.0.0.1, port and Bearer token in config.json
 * (controlPort, controlToken). GET /status; POST /limits {enabled?,maxCpuPct?,maxRamPct?,maxGpuPct?,maxGpuTempC?,
 * profile?,autoPauseOnGame?} (applied here at once and pushed to the hub with the owner token); POST /pause, /resume,
 * /stop-job {jobId?} (no jobId = every job), /disconnect (stops every job, leaves the fleet, quits).
 *
 * Usage:
 *   node compute-worker.mjs --hub https://compute.example.com --token <join-token> [--name <label>] [--ephemeral]
 *   node compute-worker.mjs --hub https://compute.example.com --invite-token <give-token> [--name <label>]
 *   COMPUTE_DEVICE_TOKEN=cg_... node compute-worker.mjs --hub https://compute.example.com --device-id friend-<hex>
 */

import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statfsSync, statSync, watch, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CoreUtilDeltaEncoder,
  encodeProcessEvent,
  encodeTelemetryDelta,
  TelemetryDeltaEncoder,
} from "../shared/telemetry-wire.ts";
import {
  parseProbe,
  PROBE_PS1,
  PROBE_SH,
  probePs1Args,
} from "../../tools/compute-pool/facts.mjs";

const IS_WIN = process.platform === "win32";
const IS_MAIN = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
export const EPHEMERAL = IS_MAIN && (process.argv.includes("--ephemeral") || process.env.COMPUTE_EPHEMERAL === "1");
const STATE_DIR =
  process.env.COMPUTE_WORKER_DIR || (EPHEMERAL ? mkdtempSync(path.join(os.tmpdir(), "compute-worker-eph-")) : path.join(os.homedir(), ".compute-worker"));
export const GPU_TEMP_DEFAULT_C = 75;
export const CPU_PCT_DEFAULT = 50;
/** A GPU job that gave the card back because it ran hot or was preempted by the owner (EX_TEMPFAIL, same as the pool's own yield code). */
export const EXIT_HOT = 75;
export const EXIT_PREEMPTED = 75;
export const DEFAULT_GPU_BROKER_URL = "http://127.0.0.1:3778";
const GPU_BROKER_CONNECT_MS = 1500;
const GPU_BROKER_RELEASE_MS = 5000;
const WORKSPACE_DIR = path.join(STATE_DIR, "work");
/** Read-only shared stores a job can overlay (Linux): store/<key>/... */
const STORE_DIR = path.join(STATE_DIR, "store");
/** Job scopes are named per state dir, so a second worker of the same login never kills this one's jobs. */
const SCOPE_PREFIX = `cw-${createHash("sha256").update(STATE_DIR).digest("hex").slice(0, 8)}-job-`;
const CONFIG_FILE = path.join(STATE_DIR, "config.json");
const WORKER_EXEC_CS = path.join(STATE_DIR, "worker-exec.cs");
const WORKER_EXEC_EXE = path.join(STATE_DIR, "worker-exec.exe");
const WORKER_EXEC_SHA = path.join(STATE_DIR, "worker-exec.sha256");
/** What this worker can do; the hub only sends a workspace or --out globs to a worker that lists them. */
export const CAPS = ["workspace", "outs", "binary-telemetry", "gpu-service"];
const ENV_VERIFY_TIMEOUT_MS = 15_000;

/** Deterministic short SHA-256 (`sha256:<16-hex>`) of LF-normalized trimmed mise.toml, or null if missing. */
export function manifestDigest(miseTomlPath) {
  if (!miseTomlPath || !existsSync(miseTomlPath)) return null;
  try {
    const normalized = readFileSync(miseTomlPath, "utf8").replace(/\r\n?/g, "\n").trim();
    return `sha256:${createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 16)}`;
  } catch {
    return null;
  }
}

/** Parses `env/verify.ts --json` stdout into `{ ok, passed, total, failed, raw }`, failing closed on errors/corruption. */
export function parseVerifyJson(stdout, exitCode = 0) {
  const failClosed = (raw = null) => ({ ok: false, passed: 0, total: 0, failed: [], raw });
  if (typeof stdout !== "string" || !stdout.trim()) return failClosed(null);
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return failClosed(null);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return failClosed(null);
  const hasOk = typeof parsed.ok === "boolean";
  const hasPassed = typeof parsed.passed === "number" && Number.isInteger(parsed.passed) && parsed.passed >= 0;
  const hasTotal = typeof parsed.total === "number" && Number.isInteger(parsed.total) && parsed.total >= 0;
  const hasResults = Array.isArray(parsed.results);
  const hasFailed = Array.isArray(parsed.failed);
  if (!hasOk || !hasPassed || !hasTotal || (!hasResults && !hasFailed) || parsed.passed > parsed.total) {
    return failClosed(parsed);
  }
  const failed = hasResults
    ? parsed.results
        .filter((r) => !r || typeof r !== "object" || r.ok !== true)
        .map((r) => (typeof r?.name === "string" && r.name.trim() ? r.name.trim() : "unknown"))
    : parsed.failed.filter((x) => typeof x === "string" && x.trim().length > 0).map((x) => x.trim());
  const ok = exitCode === 0 && parsed.ok === true && parsed.total > 0 && parsed.passed === parsed.total && failed.length === 0;
  return { ok, passed: parsed.passed, total: parsed.total, failed, raw: parsed };
}

function runEnvVerifyExec(cmd, args, { timeoutMs = ENV_VERIFY_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    try {
      const child = execFile(cmd, args, { encoding: "utf8", timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (!err) return resolve({ exitCode: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), error: null });
        const exitCode = typeof err.code === "number" ? err.code : 1;
        const timedOut = Boolean(err.killed && (err.signal === "SIGTERM" || err.signal === "SIGKILL"));
        resolve({ exitCode, stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), error: timedOut ? `timed out after ${timeoutMs}ms` : err.message || String(err) });
      });
      child.on("error", (err) => resolve({ exitCode: 1, stdout: "", stderr: "", error: err?.message || String(err) }));
    } catch (err) {
      resolve({ exitCode: 1, stdout: "", stderr: "", error: err instanceof Error ? err.message : String(err) });
    }
  });
}

/**
 * Boot-time Layer-0 verification against compute's env/mise.toml + env/verify.ts --json.
 * Returns null when COMPUTE_SKIP_ENV_VERIFY=1; never throws; fails closed on any error.
 */
export async function probeEnvVerify({ envDir = null, bunBin = process.env.BUN_BIN || "bun", timeoutMs = ENV_VERIFY_TIMEOUT_MS, run = runEnvVerifyExec, env = process.env } = {}) {
  if (env?.COMPUTE_SKIP_ENV_VERIFY === "1") return null;
  const checkedAt = new Date().toISOString();
  try {
    const dirs = envDir
      ? [envDir]
      : [env?.COMPUTE_ENV_DIR, path.join(os.homedir(), ".compute-fleet", "env"), "/opt/compute-env"].filter(
          (d) => typeof d === "string" && d.trim().length > 0,
        );
    let found = null;
    for (const d of dirs) {
      const miseToml = path.join(d, "mise.toml");
      const verifyTs = path.join(d, "verify.ts");
      if (existsSync(miseToml) && existsSync(verifyTs)) {
        found = { miseToml, verifyTs };
        break;
      }
      if (existsSync(miseToml) && !found) found = { miseToml, verifyTs: null };
    }
    if (!found?.miseToml) return { ok: false, digest: null, passed: 0, total: 0, failed: [], checkedAt, reason: "mise.toml not found" };
    const digest = manifestDigest(found.miseToml);
    if (!digest) return { ok: false, digest: null, passed: 0, total: 0, failed: [], checkedAt, reason: "could not read mise.toml" };
    if (!found.verifyTs) return { ok: false, digest, passed: 0, total: 0, failed: [], checkedAt, reason: "env/verify.ts not found" };
    const res = await run(bunBin, [found.verifyTs, "--manifest", found.miseToml, "--json"], { timeoutMs });
    const exitCode = typeof res?.exitCode === "number" ? res.exitCode : typeof res?.status === "number" ? res.status : res?.ok === true ? 0 : 1;
    const parsed = parseVerifyJson(typeof res?.stdout === "string" ? res.stdout : "", exitCode);
    if (parsed.ok) return { ok: true, digest, passed: parsed.passed, total: parsed.total, failed: [], checkedAt };
    const reason = parsed.failed.length > 0
      ? `failed tools: ${parsed.failed.join(", ")}`
      : res?.error
        ? String(res.error).slice(0, 200)
        : !parsed.raw
          ? `invalid verify.ts JSON output (exit ${exitCode})`
          : `${parsed.passed}/${parsed.total} tools passed`;
    return { ok: false, digest, passed: parsed.passed, total: parsed.total, failed: parsed.failed, checkedAt, reason };
  } catch (err) {
    return { ok: false, digest: null, passed: 0, total: 0, failed: [], checkedAt, reason: err instanceof Error ? err.message : String(err) };
  }
}

let envVerifyProbe = probeEnvVerify;
let cachedEnvVerify = null;
/** Test seam: replace the boot-time env/verify.ts probe. */
export function setEnvVerifyProbe(fn) {
  envVerifyProbe = fn ?? probeEnvVerify;
}

/** Runs boot-time env/verify.ts and adds "env-verified" to CAPS only when it passes. */
export async function initEnvVerify(opts) {
  try {
    cachedEnvVerify = await envVerifyProbe(opts);
  } catch (err) {
    cachedEnvVerify = {
      ok: false,
      digest: null,
      passed: 0,
      total: 0,
      failed: [],
      checkedAt: new Date().toISOString(),
      reason: err instanceof Error ? err.message : String(err),
    };
  }
  const idx = CAPS.indexOf("env-verified");
  if (cachedEnvVerify?.ok === true) {
    if (idx < 0) CAPS.push("env-verified");
  } else if (idx >= 0) {
    CAPS.splice(idx, 1);
  }
  return cachedEnvVerify;
}

const FACTS_PROBE_TIMEOUT_MS = 15_000;

function runFactsProbeExec(cmd, args, { input = null, timeoutMs = FACTS_PROBE_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    try {
      const child = execFile(cmd, args, { encoding: "utf8", timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
        resolve({ ok: !err, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      });
      child.on("error", () => resolve({ ok: false, stdout: "", stderr: "" }));
      if (input != null) child.stdin?.end(input);
    } catch {
      resolve({ ok: false, stdout: "", stderr: "" });
    }
  });
}

/**
 * Probes this worker's machine facts using the exact same PROBE_SH / PROBE_PS1 + parseProbe schema as `compute caps`.
 * Runs on connect and rides in the hello payload so placement sees JDKs, user systemd, tools and rust toolchains per node.
 */
export async function probeWorkerFacts({ platform = process.platform, run = runFactsProbeExec, env = process.env, persists = !EPHEMERAL } = {}) {
  if (env?.COMPUTE_SKIP_FACTS_PROBE === "1") return null;
  try {
    const r = platform === "win32"
      ? await run("powershell.exe", probePs1Args(PROBE_PS1), { timeoutMs: FACTS_PROBE_TIMEOUT_MS })
      : await run("bash", ["-s"], { input: PROBE_SH, timeoutMs: FACTS_PROBE_TIMEOUT_MS });
    const facts = parseProbe(r?.stdout ?? "", { persists, source: `worker hello (${os.hostname().toLowerCase()})` });
    return facts.os ? facts : null;
  } catch {
    return null;
  }
}

let factsProbe = probeWorkerFacts;
/** Test seam: replace the connect-time machine facts probe. */
export function setFactsProbe(fn) {
  factsProbe = fn ?? probeWorkerFacts;
}

/** Builds the hello payload sent to FleetHub; "env-verified" is stripped unless envVerify.ok === true. */
export function buildHelloMessage({ nodeId, label, ownerToken, hardware, telemetry, capabilities, facts, caps = CAPS, envVerify = cachedEnvVerify, dedicated = false }) {
  const outCaps = Array.isArray(caps) ? [...caps] : [];
  const idx = outCaps.indexOf("env-verified");
  if (envVerify?.ok !== true && idx >= 0) outCaps.splice(idx, 1);
  return {
    type: "hello",
    nodeId,
    label,
    ownerToken,
    hardware,
    telemetry,
    ...(capabilities ? { capabilities } : {}),
    ...(facts ? { facts } : {}),
    caps: outCaps,
    ...(envVerify !== undefined ? { envVerify } : {}),
    // A machine that exists for the fleet (a rented server): a new node gets the whole machine (shared/types.ts dedicatedLimits).
    ...(dedicated ? { dedicated: true } : {}),
  };
}
/** Paired friend device tokens start with this; such a worker is a friend PC (mandatory wall). */
export const DEVICE_TOKEN_PREFIX = "cg_";
/** A job refused before it started because the sandbox wall it needs is not here (nothing ran). */
export const EXIT_NO_WALL = 126;
/** Strict bounds for owner-granted unsandboxed host access (1 min .. 8 hours; never indefinite). */
export const HOST_ACCESS_MIN_SEC = 60;
export const HOST_ACCESS_MAX_SEC = 8 * 3600;
/** null = not tested, true/false = the last `worker-exec.exe --wall` self-test result. */
let wallReady = null;
export function setWallReady(v) {
  wallReady = v;
}

/** Local authoritative timed host-access state; checked against BOTH wall-clock and monotonic clock. */
let hostAccessState = { enabled: false, expiresAtMs: 0, deadlineMonoMs: 0, autoRevoke: false };
export function setHostAccessState(next) {
  hostAccessState = next
    ? {
        enabled: Boolean(next.enabled),
        expiresAtMs: Number(next.expiresAtMs) || 0,
        deadlineMonoMs: Number(next.deadlineMonoMs) || 0,
        autoRevoke: Boolean(next.autoRevoke),
      }
    : { enabled: false, expiresAtMs: 0, deadlineMonoMs: 0, autoRevoke: false };
  syncHostAccessCap();
}

export function isHostAccessActive(state = hostAccessState, nowMs = Date.now(), monoMs = performance.now()) {
  return Boolean(state?.enabled && nowMs < state.expiresAtMs && monoMs < state.deadlineMonoMs);
}

export function hostAccessSnapshot(state = hostAccessState, nowMs = Date.now(), monoMs = performance.now()) {
  if (!isHostAccessActive(state, nowMs, monoMs)) {
    return { enabled: false, expiresAt: null, remainingSec: 0, autoRevoke: false };
  }
  const remMs = Math.max(0, Math.min(state.expiresAtMs - nowMs, state.deadlineMonoMs - monoMs));
  return {
    enabled: true,
    expiresAt: new Date(state.expiresAtMs).toISOString(),
    remainingSec: Math.ceil(remMs / 1000),
    autoRevoke: Boolean(state.autoRevoke),
  };
}

function syncHostAccessCap(nowMs = Date.now(), monoMs = performance.now()) {
  const active = isHostAccessActive(hostAccessState, nowMs, monoMs);
  const idx = CAPS.indexOf("host-access");
  if (active && idx < 0) CAPS.push("host-access");
  else if (!active && idx >= 0) CAPS.splice(idx, 1);
}

/** Reads the Compute Give app's host-access env vars and clamps strictly to [0, HOST_ACCESS_MAX_SEC]. */
export function parseHostAccessEnv(env = process.env, nowMs = Date.now(), monoMs = performance.now()) {
  const untilMs = Number(env?.COMPUTE_HOST_ACCESS_UNTIL_MS || 0);
  const durMs = Number(env?.COMPUTE_HOST_ACCESS_DURATION_MS || 0);
  const autoRevoke = env?.COMPUTE_HOST_ACCESS_AUTO_REVOKE !== "0";
  if (!Number.isFinite(untilMs) || untilMs <= 0) {
    return { enabled: false, expiresAtMs: 0, deadlineMonoMs: 0, autoRevoke: false, expiredOnBoot: false };
  }
  const remWall = untilMs - nowMs;
  const remDur = Number.isFinite(durMs) && durMs > 0 ? durMs : remWall;
  const remMs = Math.min(remWall, remDur, HOST_ACCESS_MAX_SEC * 1000);
  if (!Number.isFinite(remMs) || remMs <= 0) {
    return { enabled: false, expiresAtMs: 0, deadlineMonoMs: 0, autoRevoke, expiredOnBoot: true };
  }
  return {
    enabled: true,
    expiresAtMs: nowMs + remMs,
    deadlineMonoMs: monoMs + remMs,
    autoRevoke,
    expiredOnBoot: false,
  };
}

/** A friend PC: joined with a paired device token, or forced with COMPUTE_FRIEND_WALL=1. */
export function isFriendMode({ token = "", env = process.env } = {}) {
  return String(token).startsWith(DEVICE_TOKEN_PREFIX) || env.COMPUTE_FRIEND_WALL === "1";
}

/**
 * How one job may run. requireWall (friend PC, or the hub asked): only behind worker-exec.exe --wall on Windows,
 * UNLESS this specific job requested hostAccess AND the owner's local strict timer is active. If the wall is needed
 * and unavailable (or hostAccess was requested without an active timer), the job is refused, never run unsandboxed.
 */
export function jobSandboxPlan({
  requireWall = false,
  wantWall = false,
  hostAccessAllowed = false,
  requestHostAccess = false,
  isWin = IS_WIN,
  winExecExe = null,
  wallOk = wallReady,
} = {}) {
  if (requestHostAccess) {
    if (requireWall && !hostAccessAllowed) {
      return { ok: false, reason: "full PC host access is not enabled or its timer has expired on this PC" };
    }
    return { ok: true, wall: false };
  }
  if (requireWall) {
    if (!isWin) return { ok: false, reason: "this friend PC only runs jobs inside the Windows AppContainer wall, which this OS does not have" };
    if (!winExecExe) return { ok: false, reason: "worker-exec.exe (the sandbox wall) is missing" };
    if (wallOk === false) return { ok: false, reason: "the sandbox wall failed its self-test on this PC" };
    return { ok: true, wall: true };
  }
  // the owner's machines and legacy Give scripts: the wall where asked and possible (Windows with the helper), as before.
  return { ok: true, wall: Boolean(wantWall && isWin && winExecExe) };
}

/** worker-exec.exe's argv for one job; `--wall` (and the read-only Node dir) whenever the plan says so. */
export function winExecArgs({ wall, nodeDir = null, cpuPct, ramMb, cores, cwd, cmd }) {
  const a = [];
  if (wall) {
    a.push("--wall");
    if (nodeDir) a.push("--ro", nodeDir);
  }
  a.push("--cpu-pct", String(cpuPct), "--ram-mb", String(ramMb), "--cores", String(Math.max(1, Math.round(cores))), "--cwd", cwd, "--", cmd);
  return a;
}

/** Runs a no-op inside a fresh wall once; true only if worker-exec.exe built the AppContainer and the job exited 0. */
async function probeWall(winExecExe) {
  if (!IS_WIN || !winExecExe) return false;
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-wall-probe-"));
  try {
    const r = await new Promise((resolve) => {
      execFile(winExecExe, winExecArgs({ wall: true, cpuPct: 10, ramMb: 256, cores: 1, cwd: dir, cmd: "exit 0" }), { windowsHide: true }, (err) =>
        resolve(!err),
      );
    });
    return r;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
export const TELEMETRY_INTERVAL_MS = 1000;
export const KEEPALIVE_INTERVAL_MS = 15_000;
const RELAY_CHUNK = 512 * 1024;
const TAR = IS_WIN ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";

// Copies of shared/types.ts (this file ships alone as /worker.mjs); sandbox.test.ts fails if they drift.
export const PROFILE_PRESETS = {
  away: { maxCpuPct: 90, maxRamPct: 75, maxGpuPct: 100, autoPauseOnGame: true },
  work: { maxCpuPct: 40, maxRamPct: 40, maxGpuPct: 0, autoPauseOnGame: true },
  gaming: { maxCpuPct: 10, maxRamPct: 15, maxGpuPct: 0, autoPauseOnGame: true },
};
export const LIMIT_RANGES = { maxCpuPct: [0, 100], maxRamPct: [5, 100], maxGpuPct: [0, 100], maxGpuTempC: [55, 85] };

/** The RAM a job may use, in GB: the RAM slider, capped by the RAM % slider when set. */
export function effectiveRamGb(lim, ramTotalGb) {
  const pct = lim?.maxRamPct;
  if (typeof pct !== "number" || !Number.isFinite(pct)) return lim.maxRamGb;
  return Math.min(lim.maxRamGb, Math.floor((Math.max(0, ramTotalGb) * pct) / 100));
}

/** The VRAM a GPU job may use, in GB: the VRAM slider, capped by the GPU % slider when set (0 = GPU off). */
export function effectiveVramGb(lim, vramTotalGb) {
  const pct = lim?.maxGpuPct;
  if (typeof pct !== "number" || !Number.isFinite(pct)) return lim.maxVramGb;
  return Math.min(lim.maxVramGb, Math.floor((Math.max(0, vramTotalGb) * pct) / 100));
}

/** Strips vendor trademark & frequency bloat from `os.cpus()[0].model` (matches shared/types.ts). */
export function cleanCpuModel(raw) {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/\((?:R|TM|C)\)|[®™©]/gi, "")
    .replace(/\bCPU\s*@\s*[\d.]+\s*[GM]Hz\b/gi, "")
    .replace(/@\s*[\d.]+\s*[GM]Hz\b/gi, "")
    .replace(/\b\d+-Core\s+Processor\b/gi, "")
    .replace(/\b(?:Dual|Quad|Six|Eight)-Core\s+Processor\b/gi, "")
    .replace(/\bProcessor\b\s*$/gi, "")
    .replace(/\bCPU\b\s*(?=@|$|[A-Z]\d)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Zero-spawn per-logical-CPU utilization (0..100 integer %) from two `os.cpus()` snapshots (matches shared/types.ts). */
export function computePerCoreUtil(prevCpus, nextCpus) {
  if (!Array.isArray(prevCpus) || !Array.isArray(nextCpus)) return [];
  const len = Math.min(prevCpus.length, nextCpus.length);
  const out = new Array(len);
  for (let i = 0; i < len; i++) {
    const a = prevCpus[i]?.times;
    const b = nextCpus[i]?.times;
    if (!a || !b) {
      out[i] = 0;
      continue;
    }
    const dUser = Math.max(0, b.user - a.user);
    const dNice = Math.max(0, b.nice - a.nice);
    const dSys = Math.max(0, b.sys - a.sys);
    const dIrq = Math.max(0, b.irq - a.irq);
    const dIdle = Math.max(0, b.idle - a.idle);
    const total = dUser + dNice + dSys + dIrq + dIdle;
    out[i] = total > 0 ? Math.max(0, Math.min(100, Math.round((1 - dIdle / total) * 100))) : 0;
  }
  return out;
}

/** True when any core utilization changed by at least `threshold` percentage points (matches shared/types.ts). */
export function coreUtilChanged(prev, next, threshold = 3) {
  if (!Array.isArray(next) || next.length === 0) return false;
  if (!Array.isArray(prev) || prev.length !== next.length) return true;
  for (let i = 0; i < next.length; i++) {
    if (Math.abs(next[i] - prev[i]) >= threshold) return true;
  }
  return false;
}

const SMBIOS_RAM_TYPES = {
  20: "DDR",
  21: "DDR2",
  24: "DDR3",
  26: "DDR4",
  27: "LPDDR",
  28: "LPDDR2",
  29: "LPDDR3",
  30: "LPDDR4",
  34: "DDR5",
  35: "LPDDR5",
};

export function formatSmbiosRam(memType, memSpeed, ecc = false) {
  const kind = SMBIOS_RAM_TYPES[Number(memType)];
  if (!kind) return null;
  const speed = Number(memSpeed);
  const base = Number.isFinite(speed) && speed >= 400 && speed <= 20000 ? `${kind}-${Math.round(speed)}` : kind;
  return ecc ? `${base} ECC` : base;
}

/** Parses `dmidecode -t memory` output into a concise label like `DDR4-3200 ECC` or `DDR5-5600`. */
export function parseLinuxDmiMemory(out) {
  if (typeof out !== "string" || !out.trim()) return null;
  let globalEcc = false;
  for (const block of out.split(/\r?\n\r?\n+/)) {
    if (/Error Correction Type:\s*(?:Single-bit|Multi-bit|CRC)\s*ECC/i.test(block)) {
      globalEcc = true;
    }
  }
  for (const block of out.split(/\r?\n\r?\n+/)) {
    if (!/\bMemory Device\b/i.test(block)) continue;
    if (/Size:\s*(?:No Module Installed|Not Installed|0\b)/i.test(block)) continue;
    const typeMatch = /^\s*Type:\s*(L?P?DDR\d*[A-Z]?)\b/im.exec(block);
    if (!typeMatch) continue;
    const type = typeMatch[1].toUpperCase();
    const cfgSpeedMatch = /^\s*Configured Memory Speed:\s*(\d+)\s*(?:MT\/s|MHz)/im.exec(block);
    const speedMatch = cfgSpeedMatch ?? /^\s*Speed:\s*(\d+)\s*(?:MT\/s|MHz)/im.exec(block);
    const speed = speedMatch ? Number(speedMatch[1]) : 0;
    const totalW = Number(/^\s*Total Width:\s*(\d+)\s*bits/im.exec(block)?.[1] ?? 0);
    const dataW = Number(/^\s*Data Width:\s*(\d+)\s*bits/im.exec(block)?.[1] ?? 0);
    const ecc = globalEcc || (totalW > 0 && dataW > 0 && totalW > dataW);
    const base = Number.isFinite(speed) && speed >= 400 && speed <= 20000 ? `${type}-${Math.round(speed)}` : type;
    return ecc ? `${base} ECC` : base;
  }
  return null;
}

export function parseLinuxPhysicalCores(cpuinfo) {
  if (typeof cpuinfo !== "string" || !cpuinfo) return null;
  const pairs = new Set();
  const physIds = new Set();
  let cpuCores = null;
  for (const block of cpuinfo.split(/\r?\n\r?\n+/)) {
    let phys = null;
    let core = null;
    for (const line of block.split(/\r?\n/)) {
      const m = /^([^:]+?)\s*:\s*(.*)$/.exec(line);
      if (!m) continue;
      const k = m[1].trim().toLowerCase();
      const v = m[2].trim();
      if (k === "physical id") phys = v;
      else if (k === "core id") core = v;
      else if (k === "cpu cores" && cpuCores === null) {
        const n = Number(v);
        if (Number.isInteger(n) && n > 0) cpuCores = n;
      }
    }
    if (phys !== null) physIds.add(phys);
    if (phys !== null && core !== null) pairs.add(`${phys}:${core}`);
  }
  if (pairs.size > 0) return pairs.size;
  if (cpuCores !== null) return cpuCores * Math.max(1, physIds.size);
  return null;
}


function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--") && i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
      out[a.slice(2)] = argv[++i];
    } else if (a.startsWith("--")) {
      out[a.slice(2)] = true;
    }
  }
  return out;
}

function loadConfig() {
  if (!existsSync(CONFIG_FILE)) return {};
  try {
    return JSON.parse(readFileSync(CONFIG_FILE, "utf8"));
  } catch {
    return {};
  }
}

function saveConfig(cfg) {
  writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), { mode: 0o600 });
}

function runAsync(cmd, args, timeout = 3500) {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { encoding: "utf8", timeout, windowsHide: true }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: (stdout || "").trim(), stderr: (stderr || "").trim() });
    });
    child.on("error", () => resolve({ ok: false, stdout: "", stderr: "" }));
  });
}

async function ensureWinExec(hubUrl) {
  if (!IS_WIN) return null;
  try {
    // The hub's copy wins, and the helper is rebuilt whenever it changed, so new caps reach machines on restart.
    try {
      const resp = await fetch(`${hubUrl.replace(/\/$/, "")}/worker-exec.cs`);
      if (resp.ok) writeFileSync(WORKER_EXEC_CS, await resp.text());
    } catch {}
    if (!existsSync(WORKER_EXEC_CS)) return existsSync(WORKER_EXEC_EXE) ? WORKER_EXEC_EXE : null;
    const sha = createHash("sha256").update(readFileSync(WORKER_EXEC_CS)).digest("hex");
    if (existsSync(WORKER_EXEC_EXE) && existsSync(WORKER_EXEC_SHA) && readFileSync(WORKER_EXEC_SHA, "utf8").trim() === sha) return WORKER_EXEC_EXE;
    rmSync(WORKER_EXEC_EXE, { force: true });
    const csc = path.join(process.env.WINDIR || "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
    if (existsSync(WORKER_EXEC_CS) && existsSync(csc)) {
      execFileSync(csc, ["/nologo", "/optimize+", "/target:exe", "/platform:x64", `/out:${WORKER_EXEC_EXE}`, WORKER_EXEC_CS], {
        stdio: "ignore",
        windowsHide: true,
      });
      if (existsSync(WORKER_EXEC_EXE)) {
        writeFileSync(WORKER_EXEC_SHA, sha);
        return WORKER_EXEC_EXE;
      }
    }
  } catch (err) {
    console.error("note: could not compile Windows Job Object helper:", err.message);
  }
  return null;
}

const gpuProbesDisabled = () => process.env.PC_SANDBOX_NO_GPU_PROBE === "1";

function linuxHasRenderGpu() {
  try {
    return readdirSync("/sys/class/drm").some((entry) => /^renderD\d+$/.test(entry));
  } catch {
    return false;
  }
}

function linuxHasLavapipe() {
  const overridden = process.env.VK_DRIVER_FILES || process.env.VK_ICD_FILENAMES;
  if (overridden) return overridden.split(path.delimiter).some((file) => /lvp_icd.*\.json$/.test(file) && existsSync(file));
  const dirs = [process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "/etc", "/usr/local/share", "/usr/share"];
  return dirs.some((base) => {
    try {
      return readdirSync(path.join(base, "vulkan", "icd.d")).some((file) => /^lvp_icd.*\.json$/.test(file));
    } catch {
      return false;
    }
  });
}

const D3D12_PROBE = [
  "$ErrorActionPreference = 'Stop'; Add-Type -Name Probe -Namespace Compute -MemberDefinition '",
  '[System.Runtime.InteropServices.DllImport("d3d12.dll")] public static extern int D3D12CreateDevice(System.IntPtr adapter, int level, ref System.Guid iid, System.IntPtr device);',
  "' -ErrorAction Stop; $iid = [Guid]'189819f1-1db6-4b57-be54-1821339b85f7';",
  "if ([Compute.Probe]::D3D12CreateDevice([IntPtr]::Zero, 0xb000, [ref]$iid, [IntPtr]::Zero) -lt 0) { exit 1 }",
].join(" ");

/** Startup-only probe, also used by the staged PC sandbox. Missing tools leave the API unadvertised. */
export async function detectWorkerCapabilities({
  platform = process.platform, nvidiaGpu = false, skipGpu = gpuProbesDisabled(), run = runAsync,
  hasLavapipe = linuxHasLavapipe, hasRenderGpu = linuxHasRenderGpu,
} = {}) {
  const linux = platform === "linux";
  const windows = platform === "win32";
  const darwin = platform === "darwin";
  const noProbe = { ok: false, stdout: "" };
  const [targets, rust, mingw, vulkan, d3d12, metal, rocm, hasNvidia] = await Promise.all([
    run("rustup", ["target", "list", "--installed"]),
    run("rustc", ["-vV"]),
    linux || darwin ? run("x86_64-w64-mingw32-gcc", ["-dumpmachine"]) : noProbe,
    !skipGpu && (linux || windows || darwin) ? run("vulkaninfo", ["--summary"]) : noProbe,
    !skipGpu && windows ? run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", D3D12_PROBE], 5000) : noProbe,
    !skipGpu && darwin ? run("system_profiler", ["SPDisplaysDataType", "-json"], 5000) : noProbe,
    !skipGpu && linux ? run("rocminfo", []) : noProbe,
    nvidiaGpu,
  ]);
  const host = /^host:\s+(\S+)/m.exec(rust.ok ? rust.stdout : "")?.[1];
  const crossTargets = new Set(host && targets.ok ? targets.stdout.split(/\s+/).filter((target) => target && target !== host) : []);
  if (mingw.ok && mingw.stdout === "x86_64-w64-mingw32") crossTargets.add("x86_64-pc-windows-gnu");

  const devices = vulkan.ok ? [...vulkan.stdout.matchAll(/^\s*deviceType\s*=\s*PHYSICAL_DEVICE_TYPE_(\w+)/gm)].map((match) => match[1]) : [];
  const softwareVulkan = devices.includes("CPU") || (!skipGpu && linux && devices.length === 0 && hasLavapipe());
  const hardwareVulkan = devices.some((type) => type !== "CPU");
  const cuda = !skipGpu && Boolean(hasNvidia);
  const metalSupported = metal.ok && /"spdisplays_metal"\s*:\s*"(?:spdisplays_supported|spdisplays_metal[^"]*|Metal\s+[0-9][^"]*)"/i.test(metal.stdout);
  const rocmSupported = rocm.ok && /^\s*Device Type:\s*GPU\b/m.test(rocm.stdout);
  const physicalGpu = cuda || hardwareVulkan || d3d12.ok || metalSupported || rocmSupported || (!skipGpu && linux && hasRenderGpu());
  const gpuApis = [];
  if (cuda) gpuApis.push("cuda");
  if (hardwareVulkan || softwareVulkan) gpuApis.push("vulkan");
  if (d3d12.ok) gpuApis.push("d3d12");
  if (metalSupported) gpuApis.push("metal");
  if (rocmSupported) gpuApis.push("rocm");
  return {
    os: windows ? "windows" : linux || darwin ? platform : undefined,
    gpuApis,
    gpuSoftware: softwareVulkan && !physicalGpu,
    crossTargets: [...crossTargets].sort(),
  };
}

function parseGpuSample(line) {
  const parts = line.split(",").map((s) => s.trim());
  if (parts.length < 5 || !parts[0] || !Number.isFinite(Number(parts[3]))) return null;
  const vramUsedMb = Math.round(Number(parts[2]) || 0);
  return {
    name: parts[0],
    utilPct: Number(parts[1]) || 0,
    vramUsedMb,
    vramUsedGb: Number((vramUsedMb / 1024).toFixed(2)),
    vramTotalGb: Number((Number(parts[3]) / 1024).toFixed(1)),
    tempC: Number(parts[4]) || null,
  };
}

let latestGpu = null;
let gpuChild = null;

/** One NVIDIA stream for startup and live reads, with bounded restart on driver exit. */
function startGpuTelemetry() {
  if (gpuProbesDisabled()) return Promise.resolve(null);
  return new Promise((resolve) => {
    const deadline = setTimeout(() => resolve(latestGpu), 3500);
    const ready = () => {
      clearTimeout(deadline);
      resolve(latestGpu);
    };
    let restarts = 0;
    const start = () => {
      if (shuttingDown) return ready();
      const child = spawn("nvidia-smi", [
        "--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu",
        "--format=csv,noheader,nounits", "--id=0", "--loop-ms=1000",
      ], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
      gpuChild = child;
      let buffered = "";
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        const lines = (buffered + chunk).split(/\r?\n/);
        buffered = lines.pop();
        const sample = lines.map(parseGpuSample).find(Boolean);
        if (sample) {
          latestGpu = sample;
          restarts = 0;
          ready();
        }
      });
      child.on("error", ready);
      child.on("close", () => {
        const wasSampling = Boolean(latestGpu);
        latestGpu = null;
        gpuChild = null;
        ready();
        if (!shuttingDown && (wasSampling || restarts > 0) && ++restarts <= 3) {
          setTimeout(start, 5000 * restarts).unref();
        }
      });
    };
    start();
  });
}

let winThermalSupported = true;
let lastWinThermalAt = 0;
let lastWinThermalC = null;

async function readCpuTempC() {
  if (!IS_WIN) {
    // Fast 0-subprocess sysfs scan on Linux: prefer package/CPU die sensors.
    const candidates = [];
    try {
      const thermalBase = "/sys/class/thermal";
      if (existsSync(thermalBase)) {
        for (const entry of readdirSync(thermalBase)) {
          if (!entry.startsWith("thermal_zone")) continue;
          const dir = path.join(thermalBase, entry);
          const raw = Number(readFileSync(path.join(dir, "temp"), "utf8").trim());
          if (!Number.isFinite(raw) || raw <= 0) continue;
          const c = Math.round(raw > 1000 ? raw / 1000 : raw);
          if (c < 10 || c > 130) continue;
          let type = "";
          try {
            type = readFileSync(path.join(dir, "type"), "utf8").trim().toLowerCase();
          } catch {}
          const prio = /x86_pkg_temp|k10temp|coretemp|zenpower|cpu/.test(type) ? 0 : /acpitz|soc/.test(type) ? 1 : 2;
          candidates.push({ prio, c });
        }
      }
    } catch {}
    if (candidates.length === 0) {
      try {
        const hwmonBase = "/sys/class/hwmon";
        if (existsSync(hwmonBase)) {
          for (const entry of readdirSync(hwmonBase)) {
            const dir = path.join(hwmonBase, entry);
            const tFile = path.join(dir, "temp1_input");
            if (!existsSync(tFile)) continue;
            const raw = Number(readFileSync(tFile, "utf8").trim());
            const c = Math.round(raw > 1000 ? raw / 1000 : raw);
            if (c >= 10 && c <= 130) candidates.push({ prio: 1, c });
          }
        }
      } catch {}
    }
    if (candidates.length > 0) {
      candidates.sort((a, b) => a.prio - b.prio);
      return candidates[0].c;
    }
    return null;
  }

  // On Windows, probe thermal counter at most every 15 s; disable permanently if unsupported on this board.
  if (!winThermalSupported) return null;
  const now = Date.now();
  if (lastWinThermalAt > 0 && now - lastWinThermalAt < 15_000) return lastWinThermalC;
  lastWinThermalAt = now;
  const r = await runAsync(
    "powershell",
    [
      "-NoProfile",
      "-Command",
      "(Get-CimInstance -ErrorAction SilentlyContinue Win32_PerfFormattedData_Counters_ThermalZoneInformation | Select-Object -ExpandProperty Temperature | Measure-Object -Maximum).Maximum",
    ],
    2000,
  );
  const kelvin = Number(r.stdout);
  if (r.ok && Number.isFinite(kelvin) && kelvin > 280 && kelvin < 410) {
    lastWinThermalC = Math.round(kelvin - 273.15);
    return lastWinThermalC;
  }
  winThermalSupported = false;
  return null;
}

/** Lightweight event-loop wakeup jitter tracker (0 subprocesses): tracks p99 overshoot + >16.67 ms stalls. */
function createJitterTracker() {
  const samplesMs = [];
  let dropsSinceDrain = 0;
  let expected = performance.now() + 250;
  const timer = setInterval(() => {
    const now = performance.now();
    const overshoot = Math.max(0, now - expected);
    expected = now + 250;
    samplesMs.push(overshoot);
    if (samplesMs.length > 24) samplesMs.shift();
    if (overshoot > 16.67) dropsSinceDrain++;
  }, 250);
  timer.unref?.();
  return {
    drain() {
      const drops = dropsSinceDrain;
      dropsSinceDrain = 0;
      if (samplesMs.length === 0) return { frameDrops: drops, wakeP99TenthsMs: 0 };
      const sorted = [...samplesMs].sort((a, b) => a - b);
      const p99 = sorted[Math.min(sorted.length - 1, Math.floor(0.99 * sorted.length))];
      return { frameDrops: drops, wakeP99TenthsMs: Math.round(p99 * 10) };
    },
    stop() {
      clearInterval(timer);
    },
  };
}

let jitterTracker = null;

function getDiskInfo() {
  const target = IS_WIN ? path.parse(WORKSPACE_DIR).root : "/";
  try {
    const s = statfsSync(target);
    return {
      diskTotalGb: Math.round((s.blocks * s.bsize) / 1024 ** 3),
      diskFreeGb: Math.round((s.bavail * s.bsize) / 1024 ** 3),
    };
  } catch {
    return { diskTotalGb: 0, diskFreeGb: 0 };
  }
}

function getRamInfo() {
  const ramTotalGb = Number((os.totalmem() / 1024 ** 3).toFixed(1));
  let ramFreeMb = Math.round(os.freemem() / 1048576);
  if (!IS_WIN && existsSync("/proc/meminfo")) {
    try {
      const m = /^MemAvailable:\s+(\d+)/m.exec(readFileSync("/proc/meminfo", "utf8"));
      if (m) ramFreeMb = Math.round(Number(m[1]) / 1024);
    } catch {}
  }
  const ramFreeGb = Number((ramFreeMb / 1024).toFixed(1));
  return { ramTotalGb, ramFreeGb, ramFreeMb };
}

let prevCpu = os.cpus();
function sampleCpu() {
  const cur = os.cpus();
  let idle = 0;
  let total = 0;
  for (let i = 0; i < cur.length; i++) {
    const a = prevCpu[i]?.times;
    const b = cur[i]?.times;
    if (!a || !b) continue;
    const di = Math.max(0, b.idle - a.idle);
    const dt =
      Math.max(0, b.user - a.user) +
      Math.max(0, b.nice - a.nice) +
      Math.max(0, b.sys - a.sys) +
      Math.max(0, b.irq - a.irq) +
      di;
    idle += di;
    total += dt;
  }
  const coreUtilPct = computePerCoreUtil(prevCpu, cur);
  prevCpu = cur;
  const cpuPct = total > 0 ? Math.max(0, Math.min(100, Math.round((1 - idle / total) * 100))) : 0;
  return { cpuPct, coreUtilPct };
}

function detectLinuxPhysicalCores() {
  try {
    if (existsSync("/proc/cpuinfo")) {
      const n = parseLinuxPhysicalCores(readFileSync("/proc/cpuinfo", "utf8"));
      if (n) return n;
    }
    const sysCpu = "/sys/devices/system/cpu";
    if (existsSync(sysCpu)) {
      const siblings = new Set();
      for (const entry of readdirSync(sysCpu)) {
        if (!/^cpu\d+$/.test(entry)) continue;
        for (const f of ["core_cpus_list", "thread_siblings_list"]) {
          const p = path.join(sysCpu, entry, "topology", f);
          if (!existsSync(p)) continue;
          const v = readFileSync(p, "utf8").trim();
          if (v) {
            siblings.add(v);
            break;
          }
        }
      }
      if (siblings.size > 0) return siblings.size;
    }
  } catch {}
  return null;
}

function detectLinuxDiskModel() {
  try {
    let rootBase = null;
    if (existsSync("/proc/mounts")) {
      for (const line of readFileSync("/proc/mounts", "utf8").split("\n")) {
        const parts = line.split(" ");
        if (parts[1] === "/" && parts[0]?.startsWith("/dev/")) {
          const dev = path.basename(parts[0]);
          rootBase =
            /^nvme\d+n\d+/.exec(dev)?.[0] ??
            /^mmcblk\d+/.exec(dev)?.[0] ??
            /^[a-z]+/.exec(dev)?.[0] ??
            null;
          break;
        }
      }
    }
    const readModel = (name) => {
      const p = `/sys/block/${name}/device/model`;
      if (!existsSync(p)) return null;
      const m = readFileSync(p, "utf8").replace(/_/g, " ").replace(/\s+/g, " ").trim();
      return m || null;
    };
    if (rootBase) {
      const m = readModel(rootBase);
      if (m) return m;
    }
    if (existsSync("/sys/block")) {
      const rank = (s) => (s.startsWith("nvme") ? 0 : s.startsWith("sd") ? 1 : s.startsWith("vd") ? 2 : 3);
      const entries = readdirSync("/sys/block")
        .filter((e) => !/^(?:loop|ram|dm-|sr|zram|fd)/.test(e))
        .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
      for (const e of entries) {
        const m = readModel(e);
        if (m) return m;
      }
    }
  } catch {}
  return null;
}

function detectLinuxEdacRamModel() {
  try {
    const mcBase = "/sys/devices/system/edac/mc";
    if (!existsSync(mcBase)) return null;
    for (const mc of readdirSync(mcBase)) {
      if (!/^mc\d+$/.test(mc)) continue;
      const mcDir = path.join(mcBase, mc);
      for (const dimm of readdirSync(mcDir)) {
        if (!/^(?:dimm|rank)\d+$/.test(dimm)) continue;
        const typeFile = path.join(mcDir, dimm, "dimm_mem_type");
        if (!existsSync(typeFile)) continue;
        const rawType = readFileSync(typeFile, "utf8").trim();
        const m = /\b(L?P?DDR\d*[A-Z]?)\b/i.exec(rawType);
        if (!m) continue;
        const type = m[1].toUpperCase();
        let ecc = false;
        const edacFile = path.join(mcDir, dimm, "dimm_edac_mode");
        if (existsSync(edacFile)) {
          const mode = readFileSync(edacFile, "utf8").trim();
          if (mode && !/^(?:None|Unknown)$/i.test(mode)) ecc = true;
        }
        return ecc ? `${type} ECC` : type;
      }
    }
  } catch {}
  return null;
}

async function detectLinuxRamModel() {
  const dmi = await runAsync("dmidecode", ["-t", "memory"], 1000);
  if (dmi.ok && dmi.stdout) {
    const parsed = parseLinuxDmiMemory(dmi.stdout);
    if (parsed) return parsed;
  }
  return detectLinuxEdacRamModel();
}

async function detectPlatformSpecs() {
  if (process.platform === "linux") {
    return {
      physicalCores: detectLinuxPhysicalCores(),
      ramModel: await detectLinuxRamModel(),
      diskModel: detectLinuxDiskModel(),
    };
  }
  if (process.platform === "darwin") {
    const r = await runAsync("sysctl", ["-n", "hw.physicalcpu"], 2000);
    const n = Number(r.stdout);
    return {
      physicalCores: r.ok && Number.isInteger(n) && n > 0 ? n : null,
      ramModel: null,
      diskModel: null,
    };
  }
  if (IS_WIN) {
    const driveRaw = path.parse(WORKSPACE_DIR).root.slice(0, 1).toUpperCase();
    const drive = /^[A-Z]$/.test(driveRaw) ? driveRaw : "C";
    const ps = [
      "$cpu = (Get-CimInstance -ErrorAction SilentlyContinue Win32_Processor | Measure-Object -Property NumberOfCores -Sum).Sum",
      "$mem = Get-CimInstance -ErrorAction SilentlyContinue Win32_PhysicalMemory | Select-Object -First 1 SMBIOSMemoryType,MemoryType,ConfiguredClockSpeed,Speed,DataWidth,TotalWidth",
      `$disk = Get-Partition -DriveLetter ${drive} -ErrorAction SilentlyContinue | Get-Disk -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FriendlyName`,
      "if (-not $disk) { $disk = Get-CimInstance -ErrorAction SilentlyContinue Win32_DiskDrive | Where-Object { $_.InterfaceType -ne 'USB' } | Sort-Object Index | Select-Object -First 1 -ExpandProperty Model }",
      "$mtype = if ($mem.SMBIOSMemoryType -and $mem.SMBIOSMemoryType -gt 0) { $mem.SMBIOSMemoryType } else { $mem.MemoryType }",
      "$mecc = ($mem.TotalWidth -and $mem.DataWidth -and ($mem.TotalWidth -gt $mem.DataWidth))",
      "[PSCustomObject]@{ physicalCores = $cpu; memType = $mtype; memSpeed = if ($mem.ConfiguredClockSpeed) { $mem.ConfiguredClockSpeed } else { $mem.Speed }; memEcc = [bool]$mecc; diskModel = $disk } | ConvertTo-Json -Compress",
    ].join("; ");
    const r = await runAsync("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], 4500);
    if (r.ok && r.stdout) {
      try {
        const p = JSON.parse(r.stdout);
        const cores = Number(p?.physicalCores);
        const disk = typeof p?.diskModel === "string" ? p.diskModel.replace(/\s+/g, " ").trim() : "";
        return {
          physicalCores: Number.isInteger(cores) && cores > 0 ? cores : null,
          ramModel: formatSmbiosRam(p?.memType, p?.memSpeed, p?.memEcc === true),
          diskModel: disk || null,
        };
      } catch {}
    }
  }
  return { physicalCores: null, ramModel: null, diskModel: null };
}

const KNOWN_GAMES_RE = /^(marathon|shootergame|factorio|subnautica2?|borderlands2|rob run|simulator|cs2|valorant-win64-shipping|eldenring|helldivers2)$/i;
let lastWinGameAt = 0;
let lastWinGame = null;

async function detectVisibleGame() {
  if (!IS_WIN) return null;
  const now = Date.now();
  if (lastWinGameAt > 0 && now - lastWinGameAt < 3000) return lastWinGame;
  lastWinGameAt = now;
  // Fast check via PowerShell only for processes with a MainWindowHandle != 0
  const r = await runAsync("powershell", [
    "-NoProfile",
    "-Command",
    "Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle } | Select-Object -ExpandProperty ProcessName",
  ], 2500);
  if (!r.ok || !r.stdout) {
    lastWinGame = null;
    return null;
  }
  for (const name of r.stdout.split(/\r?\n/)) {
    const clean = name.trim();
    if (KNOWN_GAMES_RE.test(clean)) {
      lastWinGame = clean;
      return clean;
    }
  }
  lastWinGame = null;
  return null;
}

export async function detectHardware(gpu = latestGpu) {
  const cpus = os.cpus();
  const { ramTotalGb } = getRamInfo();
  const { diskTotalGb } = getDiskInfo();
  const specs = await detectPlatformSpecs();
  const cpuModel = cleanCpuModel(cpus[0]?.model || "") || null;
  return {
    hostname: os.hostname(),
    platform: process.platform,
    arch: process.arch,
    cores: cpus.length,
    cpuModel,
    physicalCores: specs.physicalCores,
    ramTotalGb,
    ramModel: specs.ramModel,
    diskTotalGb,
    diskModel: specs.diskModel,
    gpuName: gpu ? gpu.name : null,
    vramTotalGb: gpu ? gpu.vramTotalGb : 0,
  };
}

/** The CPU share a job may use: the cores slider as a share of the machine, capped by the CPU % slider (same as shared/types.ts). */
export function effectiveCpuPct(lim, totalCores) {
  const byCores = (Math.max(0, Number(lim?.maxCores) || 0) / Math.max(1, totalCores)) * 100;
  const cap = Number.isFinite(lim?.maxCpuPct) ? lim.maxCpuPct : CPU_PCT_DEFAULT;
  return Math.max(1, Math.min(100, Math.round(Math.min(byCores, cap))));
}

/** Why the GPU is too hot for a job right now, or null. */
export function overTemp(lim, tempC) {
  const max = Number.isFinite(lim?.maxGpuTempC) ? lim.maxGpuTempC : GPU_TEMP_DEFAULT_C;
  return tempC != null && Number.isFinite(tempC) && tempC >= max ? `GPU at ${tempC} C, at or over the owner's ${max} C limit` : null;
}

const readLatestGpu = () => latestGpu;
let gpuProbe = readLatestGpu;
/** Test seam: replace the nvidia-smi reading. */
export function setGpuProbe(fn) {
  gpuProbe = fn ?? readLatestGpu;
}
/** Test seam: the sliders a job runs under. */
export function setLimits(lim) {
  currentLimits = lim;
}

/** Windows: killing worker-exec.exe closes its Job Object handle, and kill-on-close ends every process in the job. */
function killTree(child) {
  try {
    if (IS_WIN) spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" });
    else child.kill("SIGKILL");
  } catch {}
}

export function windowsShell(cmd) {
  // Match worker-exec.cs. Node's normal argv escaping adds backslashes to
  // quotes, which cmd.exe passes through to the program as literal quotes.
  return { args: ["/d", "/s", "/c", '"' + cmd + '"'], windowsVerbatimArguments: true };
}

// ---- Linux sandbox: one systemd user scope (one cgroup) per job, plus an optional overlayfs view of a shared store.

/** The transient systemd unit a job runs in. */
export function scopeUnit(jobId) {
  return `${SCOPE_PREFIX}${String(jobId).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80)}.scope`;
}

/**
 * The argv that runs a job's shell command on Linux. With a systemd user manager every process the command ever starts
 * is born in the job's own scope, which killScope() empties with cgroup.kill. Without one, the command leads its own
 * process group (spawn detached) and only that group can be killed: a `setsid` child escapes, so CAPS stays honest.
 */
/**
 * The job scope's CPUQuota (per-core %), or null for none: only a donor's own chosen share below the whole machine caps
 * a job. A machine that is all the fleet's (--dedicated, the owner's rented boxes) gets 100% and so no quota, and no
 * job gets a thread cap: 2026-12-21, a fixed 70% clamp gave every job on the owner's 12-core pool box CPUQuota=840%.
 */
export const linuxCpuQuotaFor = (cpuPct, totalCores) => (cpuPct >= 100 ? null : Math.max(1, cpuPct) * Math.max(1, totalCores));

export function linuxJobArgv({ unit, cmd, cpuQuotaPct, memMaxMb, memHighPct = 75, ioWeight = 50, systemd, bindTo = null, cwd = null, controllers = null }) {
  const shell = ["bash", "-o", "pipefail", "-lc", cmd];
  if (!systemd) return [shell[0], shell.slice(1)];
  const has = (c) => controllers == null || controllers.has(c);
  return [
    "systemd-run",
    [
      "--user",
      "--scope",
      "--quiet",
      "--collect",
      `--unit=${unit}`,
      ...(cwd ? [`--working-directory=${cwd}`] : []),
      "-p", "KillMode=control-group",
      "-p", "TimeoutStopSec=5s",
      // The scope is its own cgroup, outside the worker's: if the worker's service stops or restarts, so does the job.
      ...(bindTo ? ["-p", `BindsTo=${bindTo}`, "-p", `After=${bindTo}`] : []),
      ...(has("cpu") && Number.isFinite(cpuQuotaPct) && cpuQuotaPct > 0 ? ["-p", `CPUQuota=${Math.max(1, Math.round(cpuQuotaPct))}%`] : []),
      ...(has("memory") ? ["-p", `MemoryHigh=${Math.max(30, Math.min(95, Math.round(memHighPct)))}%`, "-p", `MemoryMax=${Math.max(64, Math.round(memMaxMb))}M`] : []),
      ...(has("io") ? ["-p", `IOWeight=${Math.max(1, Math.min(10000, Math.round(ioWeight)))}`] : []),
      "--",
      ...shell,
    ],
  ];
}

/** overlayfs option strings split on , and : so those characters cannot appear in any of the paths. */
const OVERLAY_SAFE_PATH = /^[^,:\\]+$/;

/** argv that mounts lower (read-only) + upper/work (the job's own) at merged. kind: "kernel" (root) or "fuse". */
export function overlayMountArgv(kind, { lower, upper, work, merged }) {
  for (const p of [lower, upper, work, merged]) if (!OVERLAY_SAFE_PATH.test(p)) throw new Error(`overlayfs: unsafe path ${p}`);
  const opts = `lowerdir=${lower},upperdir=${upper},workdir=${work}`;
  return kind === "kernel" ? ["mount", ["-t", "overlay", "overlay", "-o", opts, merged]] : ["fuse-overlayfs", ["-o", opts, merged]];
}

/** argv that unmounts a job's overlay; lazy detaches it even while something still has it open. */
export function overlayUnmountArgv(kind, merged, lazy = false) {
  if (kind === "kernel") return ["umount", lazy ? ["-l", merged] : [merged]];
  return [existsSync("/usr/bin/fusermount3") || !existsSync("/usr/bin/fusermount") ? "fusermount3" : "fusermount", lazy ? ["-u", "-z", merged] : ["-u", merged]];
}

/** "kernel" | "fuse" | null: how this host can mount a job overlay, set once by probeOverlay() at start. */
let overlayKind = null;
let hasUserSystemd = false;
/** Delegated cgroup v2 controllers under user@$UID.service (null when unknown/unprobed). */
let delegatedControllers = null;
/** The systemd user service this worker runs as (compute-worker.service), which job scopes are bound to. */
let ownUnit = null;

/** What initSandbox() learned about this host (for logs and the live proof). */
export function sandboxInfo() {
  return { hasUserSystemd, delegatedControllers: delegatedControllers ? [...delegatedControllers] : null, overlayKind, ownUnit, scopePrefix: SCOPE_PREFIX, caps: [...CAPS] };
}

function runArgv([file, args], timeout = 10_000) {
  return runAsync(file, args, timeout);
}

/** Mounts under dir from this process's mount table, [{ mount, fstype }], parents before children. */
function mountsUnder(dir) {
  try {
    const prefix = dir.endsWith("/") ? dir : `${dir}/`;
    return readFileSync("/proc/self/mountinfo", "utf8")
      .split("\n")
      .map((l) => ({ mount: (l.split(" ")[4] || "").replace(/\\040/g, " "), fstype: l.split(" - ")[1]?.split(" ")[0] || "" }))
      .filter((m) => m.mount.startsWith(prefix));
  } catch {
    return [];
  }
}

/** Mounts a tiny overlay to learn (and time) whether this host can give jobs a copy-on-write store. */
async function probeOverlay() {
  if (IS_WIN) return null;
  const kinds = [];
  if (process.getuid?.() === 0) kinds.push("kernel");
  if (existsSync("/dev/fuse") && (await runAsync("fuse-overlayfs", ["--version"], 3000)).ok) kinds.push("fuse");
  for (const kind of kinds) {
    const d = mkdtempSync(path.join(STATE_DIR, ".overlay-probe-"));
    const p = { lower: `${d}/l`, upper: `${d}/u`, work: `${d}/w`, merged: `${d}/m` };
    try {
      for (const x of Object.values(p)) mkdirSync(x);
      writeFileSync(`${p.lower}/probe`, "lower\n");
      const t0 = performance.now();
      const m = await runArgv(overlayMountArgv(kind, p));
      const ms = performance.now() - t0;
      const ok = m.ok && readFileSync(`${p.merged}/probe`, "utf8") === "lower\n";
      if (ok) writeFileSync(`${p.merged}/probe`, "upper\n");
      const lowerKept = readFileSync(`${p.lower}/probe`, "utf8") === "lower\n";
      if (m.ok && !(await runArgv(overlayUnmountArgv(kind, p.merged))).ok) await runArgv(overlayUnmountArgv(kind, p.merged, true));
      if (ok && lowerKept) {
        console.log(`Copy-on-write store: overlayfs (${kind}), probe mount ${ms.toFixed(1)} ms`);
        return kind;
      }
    } catch {
    } finally {
      if (mountsUnder(d).length === 0) rmSync(d, { recursive: true, force: true });
    }
  }
  return null;
}

/** Resolves when the cgroup has no processes left (cgroup.events "populated 0") or is gone; false only past maxMs. */
function waitCgroupEmpty(cg, maxMs = 15_000) {
  return new Promise((resolve) => {
    const events = path.join(cg, "cgroup.events");
    let watcher = null;
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      watcher?.close();
      clearTimeout(guard);
      resolve(v);
    };
    const check = () => {
      try {
        if (/^populated 0$/m.test(readFileSync(events, "utf8"))) done(true);
      } catch {
        done(true); // the cgroup is gone, so it is empty
      }
    };
    const guard = setTimeout(() => done(false), maxMs);
    try {
      watcher = watch(events, check);
    } catch {}
    check();
  });
}

/**
 * Kills every process in a job's scope at once (cgroup.kill: no fork can race it), waits until the cgroup is empty and
 * drops the unit. Returns { left: processes that were still in it, empty }.
 */
async function killScope(unit) {
  const show = await runAsync("systemctl", ["--user", "show", "-p", "ControlGroup", "--value", unit], 5000);
  const cg = show.ok && show.stdout ? path.join("/sys/fs/cgroup", show.stdout) : null;
  let left = 0;
  let killed = false;
  if (cg) {
    try {
      left = readFileSync(path.join(cg, "cgroup.procs"), "utf8").split("\n").filter(Boolean).length;
      if (left === 0) return { left, empty: true };
      writeFileSync(path.join(cg, "cgroup.kill"), "1");
      killed = true;
    } catch {}
  }
  if (!killed) await runAsync("systemctl", ["--user", "kill", "--signal=SIGKILL", unit], 5000);
  const empty = cg ? await waitCgroupEmpty(cg) : true;
  await runAsync("systemctl", ["--user", "stop", unit], 5000);
  return { left, empty };
}

/** Start: kill job scopes and unmount job overlays a previous run of this worker left behind (crash, power loss). */
async function sweepStale() {
  if (IS_WIN) return;
  if (hasUserSystemd) {
    const r = await runAsync("systemctl", ["--user", "list-units", "--plain", "--no-legend", "--all", `${SCOPE_PREFIX}*`], 5000);
    for (const unit of r.stdout.split("\n").map((l) => l.trim().split(/\s+/)[0]).filter((u) => u?.startsWith(SCOPE_PREFIX))) {
      console.log(`compute-worker: killing leftover job scope ${unit}`);
      await killScope(unit);
    }
  }
  for (const { mount, fstype } of mountsUnder(WORKSPACE_DIR).reverse()) {
    const kind = fstype.startsWith("fuse") ? "fuse" : "kernel";
    console.log(`compute-worker: unmounting leftover job overlay ${mount}`);
    if (!(await runArgv(overlayUnmountArgv(kind, mount))).ok) await runArgv(overlayUnmountArgv(kind, mount, true));
  }
}

let sandboxInit = null;
/** Learns once how this host sandboxes jobs: a systemd user manager for scopes, and overlayfs for stores (adds the cap). */
export function initSandbox() {
  sandboxInit ??= (async () => {
    if (IS_WIN) return;
    const sys = await runAsync("systemctl", ["--user", "is-system-running"], 3000);
    // "degraded" (one failed unit somewhere) still runs scopes fine; probe systemd-run itself so broken D-Bus/containers fall back cleanly.
    if (/^(running|degraded|starting|initializing)$/m.test(sys.stdout)) {
      const probe = await runAsync("systemd-run", ["--user", "--scope", "--quiet", "--", "true"], 5000);
      hasUserSystemd = probe.ok;
      if (!probe.ok) {
        console.warn(`compute-worker: systemd-run --user --scope probe failed (${(probe.stderr || probe.stdout || `exit ${probe.code}`).trim().slice(0, 200)}); falling back to process-group isolation`);
      }
      try {
        const uid = process.getuid?.();
        const sub = readFileSync(`/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/cgroup.subtree_control`, "utf8").trim();
        delegatedControllers = new Set(sub.split(/\s+/).filter(Boolean));
      } catch {
        delegatedControllers = null;
      }
    } else {
      hasUserSystemd = false;
    }
    try {
      // Only a user service: a job's scope belongs to the user manager, which cannot bind it to a system service.
      ownUnit = /\/user@\d+\.service\/(?:.*\/)?([^/]+\.service)$/m.exec(readFileSync("/proc/self/cgroup", "utf8").trim())?.[1] ?? null;
      if (ownUnit?.startsWith("user@")) ownUnit = null; // a login shell, not a worker service
    } catch {}
    mkdirSync(STATE_DIR, { recursive: true });
    overlayKind = await probeOverlay();
    if (overlayKind && !CAPS.includes("overlayfs")) CAPS.push("overlayfs");
  })();
  return sandboxInit;
}

/** Shared cache daemons start here, outside any job, so a job's teardown never kills them and builds stay warm. */
let cacheDaemonsCheckedAt = 0;
let kachePresent = true;
async function ensureCacheDaemons() {
  if (!kachePresent || Date.now() - cacheDaemonsCheckedAt < 60_000) return;
  cacheDaemonsCheckedAt = Date.now();
  const r = await runAsync("kache", ["daemon", "start"], 20_000);
  if (!r.ok && !r.stdout && !r.stderr) kachePresent = false; // not installed here
}

const runningProcs = new Map();
/** Jobs whose workspace is still arriving: jobId -> { msg, parts }. */
const inputs = new Map();
let currentLimits = null;
let cachedHardware = null;

async function collectTelemetry() {
  const { ramFreeGb, ramFreeMb } = getRamInfo();
  const { diskFreeGb } = getDiskInfo();
  const [gpu, cpuTempC] = await Promise.all([gpuProbe(), IS_WIN ? lastWinThermalC : readCpuTempC()]);
  const activeGame = lastWinGame;
  const jitter = jitterTracker ? jitterTracker.drain() : { frameDrops: 0, wakeP99TenthsMs: 0 };
  const vramUsedMb = gpu ? (gpu.vramUsedMb ?? Math.round((gpu.vramUsedGb || 0) * 1024)) : 0;
  const { cpuPct, coreUtilPct } = sampleCpu();
  return {
    cpuPct,
    coreUtilPct,
    cpuTempC,
    ramFreeGb,
    ramFreeMb,
    diskFreeGb,
    workspaceUsedGb: 0,
    gpuUtilPct: gpu ? gpu.utilPct : 0,
    vramUsedGb: gpu ? gpu.vramUsedGb : 0,
    vramUsedMb,
    gpuTempC: gpu ? gpu.tempC : null,
    frameDrops: jitter.frameDrops,
    wakeP99Ms: Number((jitter.wakeP99TenthsMs / 10).toFixed(1)),
    wakeP99TenthsMs: jitter.wakeP99TenthsMs,
    activeGame,
    activeJobs: Array.from(runningProcs.values()).map((j) => ({
      jobId: j.jobId,
      name: j.name,
      kind: j.kind,
      cmd: j.cmd,
      startedAt: j.startedAt,
    })),
    updatedAt: new Date().toISOString(),
  };
}

function telemetryToWireSample(t) {
  return {
    cpuPct: t.cpuPct,
    cpuTempC: t.cpuTempC ?? null,
    gpuUtilPct: t.gpuUtilPct,
    gpuTempC: t.gpuTempC ?? null,
    vramUsedMb: t.vramUsedMb ?? Math.round((t.vramUsedGb || 0) * 1024),
    ramFreeMb: t.ramFreeMb ?? Math.round((t.ramFreeGb || 0) * 1024),
    diskFreeGb: t.diskFreeGb,
    frameDrops: t.frameDrops ?? 0,
    wakeP99TenthsMs: t.wakeP99TenthsMs ?? Math.round((t.wakeP99Ms || 0) * 10),
    activeGame: t.activeGame ?? null,
    workspaceUsedMb: Math.round((t.workspaceUsedGb || 0) * 1024),
  };
}

function checkLocalAllowance(kind, telemetry) {
  const lim = currentLimits;
  if (!lim) return { ok: true };
  if (!lim.enabled) return { ok: false, reason: "paused by owner" };
  if (lim.maxCores < 1) return { ok: false, reason: "CPU slider is 0 cores" };
  if (kind !== "gpu" && lim.maxCpuPct === 0) return { ok: false, reason: "CPU slider is at 0%" };
  const hw = cachedHardware || { ramTotalGb: Math.round(os.totalmem() / 1024 ** 3), vramTotalGb: 0 };
  if (effectiveRamGb(lim, hw.ramTotalGb) < 1) return { ok: false, reason: "RAM slider is 0 GB" };
  if (lim.autoPauseOnGame && telemetry.activeGame) return { ok: false, reason: `paused while ${telemetry.activeGame} is running` };
  if (telemetry.diskFreeGb < lim.minFreeDiskGb) {
    return { ok: false, reason: `disk free (${telemetry.diskFreeGb} GB) below floor (${lim.minFreeDiskGb} GB)` };
  }
  if (kind === "gpu") {
    if (lim.gpuMode === "off" || effectiveVramGb(lim, hw.vramTotalGb) < 1) return { ok: false, reason: "GPU slider is Off" };
    if (lim.gpuMode === "idle" && telemetry.activeGame) return { ok: false, reason: `GPU paused while ${telemetry.activeGame} is running` };
    if (lim.gpuMode === "idle" && telemetry.gpuUtilPct >= 35) return { ok: false, reason: `GPU busy (${telemetry.gpuUtilPct}%)` };
    const hot = overTemp(lim, telemetry.gpuTempC);
    if (hot) return { ok: false, reason: hot };
  }
  return { ok: true };
}

function runTar(args, cwd) {
  return new Promise((resolve) => {
    const child = spawn(TAR, args, { cwd, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (c) => (err += c));
    child.on("close", (code) => resolve({ ok: code === 0, err: err.trim() }));
    child.on("error", (e) => resolve({ ok: false, err: e.message }));
  });
}

/** A --out glob as a RegExp over forward-slash paths relative to the job's folder: ** spans folders, * and ? do not. */
export function globToRegExp(glob) {
  let re = "";
  const g = String(glob).replace(/\\/g, "/").replace(/^\.\//, "");
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*" && g[i + 1] === "*") {
      i++;
      if (g[i + 1] === "/") {
        i++;
        re += "(?:.*/)?";
      } else re += ".*";
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

function walkFiles(root, rel = "", out = []) {
  let entries = [];
  try {
    entries = readdirSync(path.join(root, rel), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) walkFiles(root, r, out);
    else if (e.isFile()) out.push(r);
  }
  return out;
}

/**
 * Files under cwd matching the --out globs (a matched folder brings its files), each once. Returns [paths, unmatched globs].
 * A path whose real location is outside cwd (`..`, or through a link) never matches: this runs outside the wall.
 */
export function matchOuts(cwd, outs) {
  const real = existsSync(cwd) ? realpathSync(cwd) : cwd;
  const inside = (p) => {
    const rel = path.relative(real, realpathSync(p));
    return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  };
  const files = new Set();
  const missed = [];
  let all = null;
  for (const g of outs) {
    let hit = false;
    const plain = !/[*?[]/.test(g);
    if (plain) {
      const p = path.join(cwd, g);
      if (existsSync(p) && inside(p)) {
        hit = true;
        const rel = g.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/$/, "");
        if (statSync(p).isDirectory()) walkFiles(cwd, rel).forEach((x) => files.add(x));
        else files.add(rel);
      }
    } else {
      all ??= walkFiles(cwd);
      const re = globToRegExp(g);
      for (const x of all) {
        if (re.test(x)) {
          files.add(x);
          hit = true;
        } else {
          // a glob naming folders (out/*) brings everything inside them
          const parts = x.split("/");
          for (let k = 1; k < parts.length; k++) {
            if (re.test(parts.slice(0, k).join("/"))) {
              files.add(x);
              hit = true;
              break;
            }
          }
        }
      }
    }
    if (!hit) missed.push(g);
  }
  return [[...files], missed];
}

function sendChunked(send, type, jobId, buf) {
  const b64 = buf.toString("base64");
  for (let i = 0; i < b64.length; i += RELAY_CHUNK) send({ type, jobId, data: b64.slice(i, i + RELAY_CHUNK) });
}

// ---- Self-contained local gpu-broker client (127.0.0.1:3778, or COMPUTE_GPU_BROKER_URL) ----

/** Resolves the local gpu-broker base URL, or null when disabled (or under COMPUTE_ALLOW_REAL_CLOUD=0 without an explicit URL). */
export function resolveGpuBrokerUrl(overrideUrl = undefined, env = process.env) {
  if (overrideUrl === false || overrideUrl === "") return null;
  if (typeof overrideUrl === "string" && overrideUrl.trim()) return overrideUrl.trim().replace(/\/$/, "");
  const envUrl = env?.COMPUTE_GPU_BROKER_URL;
  if (envUrl === "0" || envUrl === "off" || envUrl === "false") return null;
  if (typeof envUrl === "string" && envUrl.trim()) return envUrl.trim().replace(/\/$/, "");
  if (env?.COMPUTE_ALLOW_REAL_CLOUD === "0") return null;
  const port = Number(env?.COMPUTE_GPU_BROKER_PORT) || 3778;
  return `http://127.0.0.1:${port}`;
}

async function gpuBrokerPost(url, route, body, timeoutMs) {
  const res = await fetch(`${url}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, body: json };
}

/** Fast loopback reachability probe against gpu-broker /status. */
export async function gpuBrokerUp(url = resolveGpuBrokerUrl()) {
  if (!url) return false;
  try {
    const r = await fetch(`${url}/status`, { signal: AbortSignal.timeout(GPU_BROKER_CONNECT_MS) });
    return r.ok;
  } catch {
    return false;
  }
}

/**
 * Acquires the local GPU from gpu-broker before launching a GPU job or leased GPU service.
 * Returns { state: "granted", ms, yielded } | { state: "refused", status, reason, preempted, detail } | { state: "absent", error }.
 */
export async function acquireGpuBroker(
  { jobId, label, pid = process.pid, summary = "", graceMs = 15_000 },
  { url = resolveGpuBrokerUrl() } = {},
) {
  if (!url || !(await gpuBrokerUp(url))) {
    return { state: "absent", error: `no gpu-broker reachable at ${url || "disabled"}` };
  }
  const r = await gpuBrokerPost(
    url,
    "/acquire",
    { jobId, label: label || jobId, pid, summary, resource: "pc:gpu", graceMs },
    null,
  ).catch((e) => ({ status: 0, ok: false, body: { error: e.message } }));
  if (r.status === 200 && r.body?.ok) {
    return { state: "granted", ms: r.body.ms ?? null, yielded: r.body.yielded ?? [] };
  }
  if (r.status === 0) return { state: "absent", error: r.body?.error || "gpu-broker unreachable" };
  const b = r.body || {};
  const preempted = r.status === 409 || r.status === 423 || b.reason === "owner-game" || b.reason === "held";
  const detail = b.reason === "owner-game"
    ? `owner game is active (${b.game?.name ?? b.error ?? "game"})`
    : b.reason === "held"
      ? `${b.holder?.label ?? "another job"} holds the local GPU`
      : b.reason === "yield-failed"
        ? `a resident tenant would not unload (${(b.tenants ?? []).map((t) => `${t.id}: ${t.error}`).join(", ")})`
        : (b.error ?? `broker answered ${r.status}`);
  return { state: "refused", status: r.status, reason: b.reason ?? "busy", preempted, detail };
}

/** Moves the broker's watched PID onto the spawned GPU child process. */
export async function repointGpuBroker({ jobId, pid }, { url = resolveGpuBrokerUrl() } = {}) {
  if (!url || !pid) return null;
  return gpuBrokerPost(url, "/acquire", { jobId, pid, resource: "pc:gpu" }, GPU_BROKER_CONNECT_MS).catch(() => null);
}

/** Releases a granted gpu-broker lease and reports any confirmed termination. */
export async function releaseGpuBroker({ jobId }, { url = resolveGpuBrokerUrl() } = {}) {
  if (!url) return null;
  const r = await gpuBrokerPost(url, "/release", { jobId }, GPU_BROKER_RELEASE_MS).catch(() => null);
  return r ? { revoked: r.body?.revoked ?? null, cut: r.body?.cut === true, resumed: r.body?.resumed ?? [] } : null;
}

let nextLocalJobNum = 1;

export function syncDoorRunnerCap(opts = {}) {
  const blocked = Boolean(doorRunnerJobBlock({ ...opts, isAlive: () => false }));
  const idx = CAPS.indexOf(DOOR_RUNNER_CAP);
  if (blocked && idx < 0) CAPS.push(DOOR_RUNNER_CAP);
  else if (!blocked && idx >= 0) CAPS.splice(idx, 1);
  return blocked;
}

export const DOOR_RUNNER_CAP = "door-runner";
const pidAliveDefault = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
};

/**
 * Keeps pool job scopes (cw-*-job-*) off a runner serving doors (tokens-and-context tools/door, ~/door/.runner/seats).
 * Matches runner-seats.mjs: default `seats` offers 0 job seats (doors only), so every job yields with exit 75
 * (requeued elsewhere); even when DOOR_JOB_SEATS > 0, active door seat locks block new pool jobs.
 */
export function doorRunnerJobBlock({
  doorRunnerDir = null,
  env = process.env,
  isAlive = pidAliveDefault,
  readdir = readdirSync,
  readFile = readFileSync,
  exists = existsSync,
} = {}) {
  if (env?.COMPUTE_JOBS_ON_DOOR_RUNNER === "1") return null;
  if (!doorRunnerDir && !env?.DOOR_RUNNER_DIR && env?.COMPUTE_ALLOW_REAL_CLOUD === "0") return null;
  const dir = doorRunnerDir || env?.DOOR_RUNNER_DIR || path.join(os.homedir(), "door", ".runner");
  const seatsFile = path.join(dir, "seats");
  if (!exists(seatsFile)) return null;
  let raw = "";
  try {
    raw = String(readFile(seatsFile, "utf8")).trim();
  } catch {
    return null;
  }
  const first = raw.split(/\s+/)[0];
  const offered = Number(first);
  if (!Number.isFinite(offered) || offered <= 0) {
    return { reason: `door runner: doors only (${first || 0} job seats offered in seats), so compute places this job on another box` };
  }
  let doors = 0;
  try {
    for (const name of readdir(dir)) {
      if (!/^\d+\.lock$/.test(name)) continue;
      let pid = 0;
      try {
        pid = Number(String(readFile(path.join(dir, name, "pid"), "utf8")).trim());
      } catch {}
      if (!pid || isAlive(pid)) doors++;
    }
  } catch {}
  if (doors > 0) {
    return { reason: `door runner: ${doors} door seat(s) active, so compute places this job on another box` };
  }
  return null;
}

export async function runJob(msg, ws, winExecExe, tgz = null, opts = null) {
  const { jobId, name = "job", kind = "cpu", cmd, rel = "", outs = [], serviceLease = false, localPort = null, remotePort = null } = msg;
  const send = (obj) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  };
  const emitExit = (code, reason = null, source = "command") => {
    if (serviceLease) {
      send({ type: "gpu_service_exit", leaseId: jobId, jobId, code, ...(reason ? { reason } : {}) });
    }
    send({
      type: "job_exit", jobId, code,
      ...(source === "yield" && { yielded: true, error: reason }),
      ...(source === "pool" && { poolFailure: true }),
    });
  };
  const onProcessEvent = opts?.onProcessEvent ?? null;

  // Fail closed: a job that needs the wall (friend PC, or the hub said so) never starts without it unless the owner's strict host-access timer is active.
  const requestHostAccess = msg.hostAccess === true;
  const hostAccessAllowed = () =>
    typeof opts?.hostAccessAllowed === "function" ? Boolean(opts.hostAccessAllowed()) : Boolean(opts?.hostAccessAllowed);
  const requireWall = Boolean(opts?.requireWall || msg.wall === true);
  const plan = jobSandboxPlan({
    requireWall,
    wantWall: Boolean(opts?.wall),
    hostAccessAllowed: hostAccessAllowed(),
    requestHostAccess,
    winExecExe,
  });
  if (!plan.ok) {
    const reason = `Refused: ${plan.reason}; nothing ran (jobs here only run inside the sandbox wall)`;
    send({ type: "job_error", jobId, message: reason });
    emitExit(EXIT_NO_WALL, reason, "pool");
    return;
  }
  const jobNum = nextLocalJobNum++;

  const telemetry = await collectTelemetry();
  const allow = checkLocalAllowance(kind, telemetry);
  const brokerUrl = kind === "gpu" ? resolveGpuBrokerUrl(opts?.gpuBrokerUrl) : null;
  if (!allow.ok) {
    // If a game paused a GPU job and local gpu-broker is reachable, defer to broker so FleetHub receives exit 75 (requeue).
    const gamePaused = kind === "gpu" && Boolean(telemetry.activeGame) && currentLimits?.enabled !== false && currentLimits?.gpuMode !== "off";
    if (gamePaused && brokerUrl) {
      const acq = await acquireGpuBroker(
        { jobId, label: name || jobId, pid: process.pid, summary: String(cmd || "").slice(0, 200) },
        { url: brokerUrl },
      );
      if (acq.state === "refused") {
        const reason = `gpu-broker refused: ${acq.detail}`;
        send({ type: "job_chunk", jobId, stream: "stderr", data: `compute: ${reason}; requeueing (exit ${EXIT_PREEMPTED})\n` });
        send({ type: "job_error", jobId, message: reason });
        emitExit(EXIT_PREEMPTED, reason, "yield");
        return;
      }
      if (acq.state === "granted") {
        await releaseGpuBroker({ jobId }, { url: brokerUrl });
      }
    }
    const reason = `Refused by node limits: ${allow.reason}`;
    send({ type: "job_error", jobId, message: reason });
    emitExit(125, reason, "pool");
    return;
  }

  const doorBlock = doorRunnerJobBlock({ doorRunnerDir: opts?.doorRunnerDir ?? null });
  if (doorBlock) {
    const reason = doorBlock.reason;
    send({ type: "job_chunk", jobId, stream: "stderr", data: `compute: ${reason}; requeueing (exit ${EXIT_PREEMPTED})\n` });
    send({ type: "job_error", jobId, message: reason });
    emitExit(EXIT_PREEMPTED, reason, "yield");
    return;
  }

  // Native local gpu-broker integration: acquire before launching GPU work so Tier-2 tenants yield cleanly and owner games preempt with exit 75.
  let brokerLease = null;
  let brokerReleased = false;
  let brokerRepointed = null;
  const releaseBrokerOnce = async () => {
    if (!brokerLease || brokerReleased) return null;
    brokerReleased = true;
    try {
      await brokerRepointed;
    } catch {}
    return releaseGpuBroker({ jobId }, { url: brokerUrl });
  };
  if (kind === "gpu" && brokerUrl) {
    const acq = await acquireGpuBroker(
      { jobId, label: name || jobId, pid: process.pid, summary: String(cmd || "").slice(0, 200) },
      { url: brokerUrl },
    );
    if (acq.state === "granted") {
      brokerLease = acq;
    } else if (acq.state === "refused") {
      const reason = `gpu-broker refused: ${acq.detail}`;
      send({ type: "job_chunk", jobId, stream: "stderr", data: `compute: ${reason}; requeueing (exit ${EXIT_PREEMPTED})\n` });
      send({ type: "job_error", jobId, message: reason });
      emitExit(EXIT_PREEMPTED, reason, "yield");
      return;
    }
    // state === "absent": no local gpu-broker running; fall back cleanly to nvidia-smi + game check.
  }

  const lim = currentLimits || { maxCores: Math.max(1, Math.floor(os.cpus().length / 2)), maxRamGb: 4, gpuMode: "off", maxVramGb: 0, maxCpuPct: CPU_PCT_DEFAULT, maxGpuTempC: GPU_TEMP_DEFAULT_C };
  const totalCores = Math.max(1, cachedHardware?.cores || os.cpus().length);
  const cpuPct = effectiveCpuPct(lim, totalCores);
  const ramGb = effectiveRamGb(lim, cachedHardware?.ramTotalGb ?? Math.round(os.totalmem() / 1024 ** 3));
  const vramGb = effectiveVramGb(lim, cachedHardware?.vramTotalGb ?? 0);
  const ramMb = Math.max(256, Math.round(ramGb * 1024));

  await initSandbox();
  const jobDir = path.join(WORKSPACE_DIR, jobId.replace(/[^a-z0-9_-]/gi, "_"));
  mkdirSync(jobDir, { recursive: true });

  // Copy-on-write view of a shared read-only store, when this host can mount one and the store exists.
  const storeKey = String(msg.store || name).replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "");
  const lower = storeKey ? path.join(STORE_DIR, storeKey) : "";
  const ov =
    overlayKind && lower && existsSync(lower) && statSync(lower).isDirectory()
      ? { lower, upper: path.join(jobDir, "upper"), work: path.join(jobDir, "work"), merged: path.join(jobDir, "merged") }
      : null;
  let mounted = false;

  /** Unmounts the job's overlay, then wipes the job dir; it is renamed first, so a half-deleted dir never looks like a job. */
  const cleanup = async () => {
    await releaseBrokerOnce();
    for (const f of [`${jobDir}.tgz`, `${jobDir}.out.tgz`, `${jobDir}.out.list`]) rmSync(f, { force: true });
    if (mounted) {
      if (!(await runArgv(overlayUnmountArgv(overlayKind, ov.merged))).ok) await runArgv(overlayUnmountArgv(overlayKind, ov.merged, true));
      mounted = mountsUnder(jobDir).length > 0;
      if (mounted) {
        console.error(`compute-worker: ${ov.merged} is still mounted; leaving ${jobDir} for the next start's sweep`);
        return;
      }
    }
    const gone = `${jobDir}.gone-${randomBytes(4).toString("hex")}`;
    try {
      renameSync(jobDir, gone);
      rmSync(gone, { recursive: true, force: true });
    } catch {
      rmSync(jobDir, { recursive: true, force: true });
    }
  };

  if (ov) for (const d of [ov.upper, ov.work, ov.merged]) mkdirSync(d, { recursive: true });
  if (tgz) {
    // With an overlay the workspace lands in the job's own upper dir, so it shadows the store's copy of each file.
    const into = ov ? ov.upper : jobDir;
    writeFileSync(`${jobDir}.tgz`, tgz);
    const x = await runTar(["-xzf", `${jobDir}.tgz`, "-C", into], into);
    rmSync(`${jobDir}.tgz`, { force: true });
    if (!x.ok) {
      const reason = `workspace unpack failed: ${x.err.slice(0, 300)}`;
      send({ type: "job_error", jobId, message: reason });
      emitExit(70, reason, "pool");
      await cleanup();
      return;
    }
    send({ type: "job_synced", jobId });
  }
  if (ov) {
    const t0 = performance.now();
    const m = await runArgv(overlayMountArgv(overlayKind, ov));
    if (!m.ok) {
      const reason = `copy-on-write store mount failed: ${(m.stderr || m.stdout).slice(0, 300)}`;
      send({ type: "job_error", jobId, message: reason });
      emitExit(70, reason, "pool");
      await cleanup();
      return;
    }
    mounted = true;
    console.log(`compute-worker: job ${jobId} runs on store '${storeKey}' (overlayfs ${overlayKind}, mount ${(performance.now() - t0).toFixed(1)} ms)`);
  }
  const root = ov ? ov.merged : jobDir;
  const cwd = path.join(root, ...String(rel).split("/").filter((p) => p && p !== ".."));
  mkdirSync(cwd, { recursive: true });

  const env = {
    ...process.env,
    PYTHONIOENCODING: "utf-8",
    OMP_NUM_THREADS: String(lim.maxCores),
    OPENBLAS_NUM_THREADS: String(lim.maxCores),
    COMPUTE_MAX_CORES: String(lim.maxCores),
    COMPUTE_MAX_RAM_GB: String(ramGb),
    COMPUTE_MAX_VRAM_GB: String(kind === "gpu" ? vramGb : 0),
    ...(serviceLease ? { COMPUTE_GPU_LEASE_ID: jobId } : {}),
    ...(serviceLease && (remotePort ?? localPort) != null ? { COMPUTE_GPU_LEASE_PORT: String(remotePort ?? localPort) } : {}),
  };
  if (kind !== "gpu" || lim.gpuMode === "off" || vramGb < 1) {
    env.CUDA_VISIBLE_DEVICES = "";
  }
  // The Node running this worker (a portable copy on a machine that had none) is the job's `node` too.
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  env[pathKey] = [path.dirname(process.execPath), env[pathKey]].filter(Boolean).join(path.delimiter);

  await ensureCacheDaemons();

  const unit = scopeUnit(jobId);
  const inScope = !IS_WIN && hasUserSystemd;
  let child;
  if (plan.wall && !(IS_WIN && winExecExe)) {
    // Unreachable when the plan is honest; kept so a future edit can never turn a walled job into a bare one.
    const reason = "Refused: the sandbox wall is not available; nothing ran";
    send({ type: "job_error", jobId, message: reason });
    emitExit(EXIT_NO_WALL, reason, "pool");
    await cleanup();
    return;
  }
  if (requireWall && !plan.wall && !hostAccessAllowed()) {
    // The owner ended full access during the set-up above. No await from here to the spawn, so nothing slips past.
    const reason = "Refused: full access to this machine ended before the job started; nothing ran";
    send({ type: "job_error", jobId, message: reason });
    emitExit(EXIT_NO_WALL, reason, "pool");
    await cleanup();
    return;
  }
  if (!existsSync(cwd)) {
    const reason = `working directory does not exist: ${cwd}`;
    send({ type: "job_chunk", jobId, stream: "stderr", data: `compute: ${reason}\n` });
    send({ type: "job_error", jobId, message: reason });
    emitExit(1, reason, "pool");
    await cleanup();
    return;
  }
  if (IS_WIN && winExecExe) {
    const nodeDir = path.dirname(process.execPath);
    const execArgs = winExecArgs({ wall: plan.wall, nodeDir: nodeDir && existsSync(nodeDir) ? nodeDir : null, cpuPct, ramMb, cores: lim.maxCores, cwd, cmd });
    child = spawn(winExecExe, execArgs, {
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } else if (IS_WIN) {
    const { args, windowsVerbatimArguments } = windowsShell(cmd);
    child = spawn("cmd.exe", args, { cwd, env, windowsVerbatimArguments, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  } else {
    const [file, argv] = linuxJobArgv({ unit, cmd, cpuQuotaPct: linuxCpuQuotaFor(cpuPct, totalCores), memMaxMb: ramMb, memHighPct: 75, ioWeight: 50, systemd: hasUserSystemd, bindTo: ownUnit, cwd, controllers: delegatedControllers });
    // Without a scope the command leads its own process group, the most that can be killed as one.
    child = spawn(file, argv, { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: !hasUserSystemd });
  }
  if (brokerLease && child.pid) {
    brokerRepointed = repointGpuBroker({ jobId, pid: child.pid }, { url: brokerUrl });
  }
  if (serviceLease) {
    send({ type: "gpu_service_started", leaseId: jobId, jobId, port: remotePort ?? localPort ?? null });
  }

  /** Ends every process of the job at once (scope cgroup / Job Object / process group); resolves when they are gone. */
  const killAll = async () => {
    if (IS_WIN) return killTree(child);
    if (inScope) {
      const r = await killScope(unit);
      try {
        child.kill("SIGKILL"); // a cancel that raced systemd-run before its scope existed
      } catch {}
      return r;
    }
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {}
  };

  const startedAtMs = Date.now();
  const entry = { jobId, jobNum, name, kind, cmd, walled: plan.wall, startedAt: new Date(startedAtMs).toISOString(), child, hot: null, kill: killAll };
  runningProcs.set(jobId, entry);
  let finish;
  entry.done = new Promise((resolve) => (finish = resolve));
  entry.closed = new Promise((resolve) => child.once("close", resolve));
  onProcessEvent?.({
    phase: "start",
    jobNum,
    kind: kind === "gpu" ? "gpu" : "cpu",
    cores: lim.maxCores,
    repo: name,
    cmd,
  });

  // A GPU job stops the moment the card passes the owner's limit (the start check only saw it once).
  let tempWatch = null;
  if (kind === "gpu") {
    let busy = false;
    tempWatch = setInterval(async () => {
      if (busy || entry.hot || entry.cancelled) return;
      busy = true;
      try {
        const g = await gpuProbe();
        const why = overTemp(currentLimits || lim, g?.tempC);
        if (why) {
          entry.hot = why;
          send({ type: "job_chunk", jobId, stream: "stderr", data: `compute: stopped: ${why}; the machine's owner comes first (exit ${EXIT_HOT}, rerun later)\n` });
          entry.kill();
        }
      } catch {}
      busy = false;
    }, Number(process.env.COMPUTE_TEMP_POLL_MS) || 3000);
  }

  let sawOutput = false;
  child.stdout.setEncoding("utf8").on("data", (data) => {
    if (data.length) sawOutput = true;
    send({ type: "job_chunk", jobId, stream: "stdout", data });
  });
  child.stderr.setEncoding("utf8").on("data", (data) => {
    if (data.length) sawOutput = true;
    send({ type: "job_chunk", jobId, stream: "stderr", data });
  });

  // The command is done: whatever it left running (a `setsid -f` daemon, a build server) dies now, which also closes
  // the output pipes those leftovers were holding. Windows does this inside worker-exec.exe.
  let reaped = Promise.resolve();
  child.once("exit", () => {
    if (IS_WIN) return;
    reaped = (async () => {
      const r = await killAll();
      if (r?.left > 0 && !entry.cancelled && !entry.hot)
        send({ type: "job_chunk", jobId, stream: "stderr", data: `compute: stopped ${r.left} process(es) the job left running\n` });
      if (r && !r.empty) console.error(`compute-worker: job ${jobId}: scope ${unit} still had processes after cgroup.kill`);
    })();
  });

  child.on("close", async (code, signal) => {
    if (tempWatch) clearInterval(tempWatch);
    await reaped;
    runningProcs.delete(jobId);
    const rel = await releaseBrokerOnce();
    if (!entry.cancelled && rel?.revoked && rel.cut && (IS_WIN ? code === 1 : signal === "SIGKILL")) {
      entry.revoked = rel.revoked;
      send({ type: "job_chunk", jobId, stream: "stderr", data: `compute: gpu-broker revoked lease (${rel.revoked}); requeueing (exit ${EXIT_PREEMPTED})\n` });
    }
    if (outs.length && !entry.cancelled && !entry.revoked) {
      const [files, missed] = matchOuts(cwd, outs);
      for (const g of missed) send({ type: "job_chunk", jobId, stream: "stderr", data: `compute: --out '${g}' matched nothing\n` });
      if (files.length) {
        writeFileSync(`${jobDir}.out.list`, `${files.join("\n")}\n`);
        const t = await runTar(["-czf", `${jobDir}.out.tgz`, "-T", `${jobDir}.out.list`], cwd);
        if (t.ok) sendChunked(send, "job_output", jobId, readFileSync(`${jobDir}.out.tgz`));
        else send({ type: "job_error", jobId, message: `packing --out files failed: ${t.err.slice(0, 300)}` });
      }
    }
    const exitCode = entry.revoked ? EXIT_PREEMPTED : entry.hot ? EXIT_HOT : entry.cancelled ? 130 : (code ?? 1);
    if (exitCode !== 0 && !sawOutput && !entry.cancelled && !entry.hot && !entry.revoked) {
      let detail = "";
      if (!IS_WIN && inScope) {
        const j = await runAsync("journalctl", ["--user", "-p", "warning", "-u", unit, "--lines=8", "--no-pager", "--output=cat"], 2000);
        const lines = (j.stdout || "").trim().replace(/\s+/g, " ");
        if (lines) detail = `: ${lines.slice(0, 400)}`;
      }
      send({
        type: "job_chunk",
        jobId,
        stream: "stderr",
        data: `compute: job exited ${exitCode} with no output (cwd=${cwd}${inScope ? `, unit=${unit}` : ""})${detail}\n`,
      });
    }
    onProcessEvent?.({
      phase: entry.revoked || entry.hot || entry.cancelled ? "stop" : "exit",
      jobNum,
      kind: kind === "gpu" ? "gpu" : "cpu",
      exitCode,
      durationMs: Math.max(0, Date.now() - startedAtMs),
    });
    emitExit(exitCode, entry.revoked || entry.hot || null, entry.revoked ? "yield" : entry.hot ? "pool" : "command");
    await cleanup();
    finish();
  });
  child.on("error", async (err) => {
    if (tempWatch) clearInterval(tempWatch);
    runningProcs.delete(jobId);
    await releaseBrokerOnce();
    const exitCode = 1;
    onProcessEvent?.({
      phase: "exit",
      jobNum,
      kind: kind === "gpu" ? "gpu" : "cpu",
      exitCode,
      durationMs: Math.max(0, Date.now() - startedAtMs),
    });
    send({ type: "job_error", jobId, message: err.message });
    emitExit(exitCode, err.message, "pool");
    await cleanup();
    finish();
  });
  return entry;
}

/** Starts a leased remote GPU service (`gpu_service_start` WS command) using the same sandbox + gpu-broker lifecycle. */
export function startGpuService(msg, ws, winExecExe, opts = null) {
  const leaseId = String(msg?.leaseId || msg?.id || msg?.jobId || "");
  const serviceCmd = String(msg?.serviceCmd || msg?.cmd || "");
  if (!leaseId || !serviceCmd) {
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "gpu_service_exit", leaseId, jobId: leaseId, code: 2, reason: "gpu_service_start requires leaseId and serviceCmd" }));
    }
    return Promise.resolve(null);
  }
  return runJob(
    {
      jobId: leaseId,
      name: msg.name || (msg.lesseeHost ? `gpu-lease:${msg.lesseeHost}` : "gpu-service"),
      kind: "gpu",
      cmd: serviceCmd,
      rel: msg.rel || "",
      outs: [],
      serviceLease: true,
      localPort: msg.localPort ?? null,
      remotePort: msg.remotePort ?? msg.localPort ?? null,
    },
    ws,
    winExecExe,
    null,
    opts,
  );
}

/** Stops a leased remote GPU service (`gpu_service_stop` WS command), killing its process tree and releasing gpu-broker. */
export function stopGpuService(leaseId) {
  if (!leaseId) return Promise.resolve();
  return cancelJob(String(leaseId));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const saved = loadConfig();
  const hubUrl = (args.hub || process.env.COMPUTE_HUB || saved.hubUrl || "").replace(/\/$/, "");
  // A friend PC joins with its paired device token (cg_..., kept out of config.json: the Give app holds it under DPAPI),
  // a Give machine with its own invite token, the owner's machines with the fleet join token.
  const tokenArg = String(args.token || "");
  const deviceToken = String(args["device-token"] || process.env.COMPUTE_DEVICE_TOKEN || (tokenArg.startsWith(DEVICE_TOKEN_PREFIX) ? tokenArg : ""));
  const inviteToken = deviceToken ? "" : String(args["invite-token"] || process.env.COMPUTE_INVITE_TOKEN || (args.token ? "" : saved.inviteToken) || "");
  const joinToken = deviceToken || inviteToken ? "" : String(args.token || process.env.COMPUTE_TOKEN || saved.joinToken || "");
  const wsToken = deviceToken || inviteToken || joinToken;
  const guest = Boolean(deviceToken || inviteToken);
  // No opt-out: --no-wall is ignored on a friend PC.
  const friend = isFriendMode({ token: wsToken });
  const deviceId = deviceToken ? String(args["device-id"] || process.env.COMPUTE_DEVICE_ID || saved.deviceId || "") : "";
  const label = args.name || process.env.COMPUTE_NODE_NAME || saved.label || os.hostname();
  // A new machine's id comes from its name (`compute node add <ssh-alias>` names it after the alias), so two boxes that
  // share a hostname (every fresh image of the same VPS) are told apart; a machine that joined before keeps its saved id.
  const nodeId = deviceId || saved.nodeId || `${String(label).toLowerCase().replace(/[^a-z0-9-]+/g, "-")}-${randomBytes(3).toString("hex")}`;
  const dedicated = !guest && (args.dedicated === true || process.env.COMPUTE_DEDICATED === "1" || saved.dedicated === true);
  const ownerToken = saved.ownerToken || randomBytes(24).toString("hex");

  if (!hubUrl || !wsToken || (deviceToken && !/^friend-[0-9a-f]{8}$/.test(deviceId))) {
    console.error(
      "Usage: node compute-worker.mjs --hub https://<hub> (--token <join-token> | --invite-token <give-token> | COMPUTE_DEVICE_TOKEN=cg_... --device-id friend-<hex>) [--name <label>]",
    );
    process.exit(1);
  }

  // Made here, not at import: importing the module (tests) must leave nothing behind.
  mkdirSync(WORKSPACE_DIR, { recursive: true });
  const controlToken = typeof saved.controlToken === "string" && saved.controlToken.length >= 32 ? saved.controlToken : randomBytes(24).toString("hex");
  const tokens = deviceToken ? { deviceId } : inviteToken ? { inviteToken } : { joinToken };
  saveConfig({ hubUrl, ...tokens, nodeId, label, ownerToken, controlPort: null, controlToken, ...(dedicated ? { dedicated } : {}) });
  installShutdown({ hubUrl, nodeId, ownerToken });
  jitterTracker = createJitterTracker();
  const firstGpu = startGpuTelemetry();
  const startupCapabilities = detectWorkerCapabilities({ nvidiaGpu: firstGpu });
  const initialGame = detectVisibleGame();
  if (IS_WIN) {
    // Keep polling legacy Windows sensors independently of telemetry collection.
    setInterval(detectVisibleGame, 3000).unref();
    if (!gpuProbesDisabled()) {
      void readCpuTempC();
      setInterval(readCpuTempC, 15_000).unref();
    }
  }
  cachedHardware = await detectHardware(await firstGpu);
  const capabilities = await startupCapabilities;
  await initialGame;
  const winExecExe = await ensureWinExec(hubUrl);

  const ownerUrl = `${hubUrl}/node/${encodeURIComponent(nodeId)}?token=${encodeURIComponent(ownerToken)}`;
  console.log(`compute-worker starting: ${label} (${nodeId})`);
  console.log(`Hardware: ${cachedHardware.cores} cores, ${cachedHardware.ramTotalGb} GB RAM, ${cachedHardware.diskTotalGb} GB disk${cachedHardware.gpuName ? `, GPU: ${cachedHardware.gpuName} (${cachedHardware.vramTotalGb} GB)` : ""}`);
  await initSandbox();
  await sweepStale();
  console.log(
    `OS enforcer: ${
      IS_WIN
        ? winExecExe
          ? "Win32 kill-on-close Job Object (CPU + RAM hard cap)"
          : "cmd fallback (no Job Object: a detached child can outlive its job)"
        : hasUserSystemd
          ? "systemd user scope per job (CPUQuota + MemoryMax, cgroup.kill teardown)"
          : "process group only (no systemd user manager: a setsid child can outlive its job)"
    }; copy-on-write store: ${overlayKind ? `overlayfs (${overlayKind})` : "off"}`,
  );
  let bootHostExpiredAutoRevoke = false;
  if (friend) {
    // Prove the wall works here before saying so: the hub sends a friend PC jobs only if CAPS lists "wall".
    wallReady = await probeWall(winExecExe);
    if (wallReady && !CAPS.includes("wall")) CAPS.push("wall");
    const bootHost = parseHostAccessEnv(process.env);
    setHostAccessState(bootHost);
    if (bootHost.expiredOnBoot) {
      console.log("Friend PC: timed full PC host access already expired before start");
      bootHostExpiredAutoRevoke = Boolean(bootHost.autoRevoke);
    } else if (isHostAccessActive()) {
      const snap = hostAccessSnapshot();
      console.log(`Friend PC: FULL PC HOST ACCESS active until ${snap.expiresAt} (${snap.remainingSec}s left, autoRevoke=${snap.autoRevoke})`);
    } else {
      console.log(
        wallReady
          ? "Friend PC: every job runs inside the AppContainer wall (Lock 1) + Job Object (Lock 2); no opt-out"
          : "Friend PC: the sandbox wall is not available here, so every job will be refused (nothing runs unsandboxed)",
      );
    }
  }
  cachedEnvVerify = await initEnvVerify();
  if (cachedEnvVerify === null) {
    console.log("Env verify: skipped (COMPUTE_SKIP_ENV_VERIFY=1)");
  } else if (cachedEnvVerify.ok) {
    console.log(`Env verify: OK (${cachedEnvVerify.passed}/${cachedEnvVerify.total}, ${cachedEnvVerify.digest})`);
  } else {
    console.log(`Env verify: unverified (${cachedEnvVerify.reason || `${cachedEnvVerify.passed}/${cachedEnvVerify.total}`})`);
  }
  console.log(`Sliders UI for this machine: ${ownerUrl}`);
  if (EPHEMERAL) console.log(`One-session mode: everything is in ${STATE_DIR}; Ctrl-C stops all jobs, removes this machine from the fleet and deletes that folder.`);

  let backoffMs = 1000;
  let liveWs = null;
  let lastTelemetry = null;
  /** Limit changes the hub has not taken yet (offline); pushed again on the next connect. */
  let pendingPatch = null;
  const ownerApi = `${hubUrl}/api/owner/${encodeURIComponent(nodeId)}`;

  async function pushLimits(patch) {
    try {
      const res = await fetch(`${ownerApi}/limits`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
        body: JSON.stringify(patch),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`hub said ${res.status}`);
      const body = await res.json();
      if (body?.node?.limits) currentLimits = body.node.limits;
      pendingPatch = null;
      return true;
    } catch {
      pendingPatch = { ...(pendingPatch || {}), ...patch };
      return false;
    }
  }

  /** Leaves the fleet for good: stops every job, tells the hub, forgets the tokens and quits. */
  async function leave(why) {
    if (shuttingDown) return;
    shuttingDown = true;
    clearHostAccessTimers();
    console.log(`compute-worker: ${why}; stopping ${runningProcs.size} job(s) and leaving the fleet`);
    gpuChild?.kill();
    await stopAllJobs();
    try {
      await fetch(ownerApi, { method: "DELETE", headers: { Authorization: `Bearer ${ownerToken}` }, signal: AbortSignal.timeout(5000) });
    } catch {}
    try { liveWs?.close(1000, "left"); } catch {}
    const { inviteToken: _i, joinToken: _j, deviceToken: _t, deviceId: _d, ...rest } = loadConfig();
    try { saveConfig({ ...rest, controlPort: null }); } catch {}
    process.exit(0);
  }

  let hostExpiryTimeout = null;
  let hostExpiryWatchdog = null;
  function clearHostAccessTimers() {
    if (hostExpiryTimeout) { clearTimeout(hostExpiryTimeout); hostExpiryTimeout = null; }
    if (hostExpiryWatchdog) { clearInterval(hostExpiryWatchdog); hostExpiryWatchdog = null; }
  }

  async function stopUnsandboxedJobs() {
    const ids = [...runningProcs.entries()].filter(([, e]) => !e.walled).map(([id]) => id);
    await Promise.all(ids.map(cancelJob));
    return ids.length;
  }

  async function pushHostAccess(payload) {
    try {
      const res = await fetch(`${ownerApi}/host-access`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(8000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async function enforceHostAccessEnd(reason, { fromExpiry = false } = {}) {
    const wasAutoRevoke = fromExpiry && Boolean(hostAccessState.autoRevoke);
    clearHostAccessTimers();
    setHostAccessState(null);
    const killed = await stopUnsandboxedJobs();
    if (liveWs?.readyState === WebSocket.OPEN) {
      try { liveWs.send(JSON.stringify({ type: "host_access", enabled: false, reason })); } catch {}
    }
    console.log(`compute-worker: host access ended (${reason}); stopped ${killed} unsandboxed job(s)`);
    if (wasAutoRevoke) {
      await leave(reason);
      return;
    }
    await pushHostAccess({ enabled: false });
    if (fromExpiry) {
      currentLimits = applyLimitPatch(currentLimits || defaultLimits(cachedHardware), { enabled: false });
      await pushLimits({ enabled: false });
    }
  }

  function armHostAccessTimers() {
    clearHostAccessTimers();
    if (!isHostAccessActive()) return;
    const remMs = Math.max(10, Math.min(hostAccessState.expiresAtMs - Date.now(), hostAccessState.deadlineMonoMs - performance.now()));
    hostExpiryTimeout = setTimeout(() => {
      void enforceHostAccessEnd("full PC access timer expired", { fromExpiry: true });
    }, remMs);
    hostExpiryTimeout.unref?.();
    hostExpiryWatchdog = setInterval(() => {
      if (!isHostAccessActive()) {
        void enforceHostAccessEnd("full PC access timer expired", { fromExpiry: true });
      }
    }, 1000);
    hostExpiryWatchdog.unref?.();
  }
  if (bootHostExpiredAutoRevoke) {
    await leave("full PC access timer already expired");
    return;
  }
  armHostAccessTimers();

  const control = createControlServer({
    controlToken,
    async getStatus() {
      if (!lastTelemetry || Date.now() - Date.parse(lastTelemetry.updatedAt) > TELEMETRY_INTERVAL_MS * 2) lastTelemetry = await collectTelemetry();
      return {
        connected: liveWs?.readyState === WebSocket.OPEN,
        paused: currentLimits ? currentLimits.enabled === false : false,
        wall: wallReady === true,
        hostAccess: hostAccessSnapshot(),
        hubUrl,
        nodeId,
        label,
        hardware: cachedHardware,
        telemetry: lastTelemetry,
        limits: currentLimits,
        activeJobs: lastTelemetry.activeJobs,
      };
    },
    async setLimits(patch) {
      currentLimits = applyLimitPatch(currentLimits || defaultLimits(cachedHardware), patch);
      const pushed = await pushLimits(patch);
      return { ok: true, pushed, limits: currentLimits };
    },
    async setHostAccess(body) {
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Send a JSON object");
      if (body.enabled !== true) {
        await enforceHostAccessEnd("disabled from the Give app", { fromExpiry: false });
        return { ok: true, hostAccess: hostAccessSnapshot() };
      }
      const dur = Number(body.durationSec);
      if (!Number.isFinite(dur) || !Number.isInteger(dur) || dur < HOST_ACCESS_MIN_SEC || dur > HOST_ACCESS_MAX_SEC) {
        throw new Error(`durationSec must be an integer between ${HOST_ACCESS_MIN_SEC} and ${HOST_ACCESS_MAX_SEC}`);
      }
      const autoRevoke = body.autoRevoke !== false;
      const nowMs = Date.now();
      const monoMs = performance.now();
      setHostAccessState({ enabled: true, expiresAtMs: nowMs + dur * 1000, deadlineMonoMs: monoMs + dur * 1000, autoRevoke });
      if (bootHostExpiredAutoRevoke) {
    await leave("full PC access timer already expired");
    return;
  }
  armHostAccessTimers();
      const pushed = await pushHostAccess({ enabled: true, durationSec: dur, autoRevoke });
      return { ok: true, pushed, hostAccess: hostAccessSnapshot() };
    },
    async stopJob(jobId) {
      const ids = jobId ? [jobId].filter((id) => runningProcs.has(id)) : [...runningProcs.keys()];
      await Promise.all(ids.map(cancelJob));
      return { ok: true, stopped: ids.length };
    },
    leave: () => leave("disconnect asked from the Give app"),
  });
  const controlPort = await listenLocal(control, Number(saved.controlPort) || 0);
  saveConfig({ ...loadConfig(), controlPort, controlToken });
  console.log(`Local control API on 127.0.0.1:${controlPort} (token in ${CONFIG_FILE})`);

  /** Friend PCs: the wall is required unless the owner's strict local host-access timer is active. */
  const jobOpts = (ws) => ({
    onProcessEvent: ws._emitProcessEvent,
    requireWall: friend,
    wall: friend || (Boolean(inviteToken) && !args["no-wall"]),
    hostAccessAllowed: () => isHostAccessActive(),
  });

  async function connect() {
    const wsUrl = hubUrl.replace(/^http/, "ws") + `/ws/worker?id=${encodeURIComponent(nodeId)}&token=${encodeURIComponent(wsToken)}`;
    const ws = new WebSocket(wsUrl);
    liveWs = ws;
    let hbTimer = null;
    let opened = false;

    ws.addEventListener("open", async () => {
      opened = true;
      backoffMs = 1000;
      const connectedAtMs = Date.now();
      const deltaEncoder = new TelemetryDeltaEncoder();
      const [telemetry, facts] = await Promise.all([collectTelemetry(), factsProbe().catch(() => null)]);
      syncDoorRunnerCap();
      ws.send(JSON.stringify(buildHelloMessage({
        nodeId,
        label,
        ownerToken,
        hardware: cachedHardware,
        capabilities,
        facts,
        telemetry,
        caps: CAPS,
        envVerify: cachedEnvVerify,
        dedicated,
      })));
      // Seed delta encoders with the hello snapshot so unchanged ticks send 0 bytes.
      deltaEncoder.encode(0, telemetryToWireSample(telemetry));
      const coreEncoder = new CoreUtilDeltaEncoder();
      coreEncoder.seed(telemetry.coreUtilPct);
      let lastFrameSentMs = Date.now();
      let tickInFlight = false;
      console.log(`Connected to ${hubUrl} as ${label} (1 Hz binary delta telemetry)`);
      if (pendingPatch) pushLimits(pendingPatch);

      ws._emitProcessEvent = (ev) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        const frame = encodeProcessEvent({
          nodeSlot: 0,
          phase: ev.phase,
          kind: ev.kind,
          jobNum: ev.jobNum,
          tsDeltaMs: Math.max(0, Date.now() - connectedAtMs),
          exitCode: ev.exitCode ?? null,
          durationMs: ev.durationMs ?? null,
          cores: ev.cores ?? null,
          repo: ev.repo ?? null,
          cmd: ev.cmd ?? null,
        });
        ws.send(frame);
        lastFrameSentMs = Date.now();
      };

      hbTimer = setInterval(async () => {
        if (ws.readyState !== WebSocket.OPEN || tickInFlight) return;
        tickInFlight = true;
        try {
          const t = await collectTelemetry();
          lastTelemetry = t;
          const frame = deltaEncoder.encode(0, telemetryToWireSample(t));
          const now = Date.now();
          if (frame) {
            ws.send(frame);
            lastFrameSentMs = now;
          } else if (now - lastFrameSentMs >= KEEPALIVE_INTERVAL_MS) {
            ws.send(encodeTelemetryDelta(0, 0, {}));
            lastFrameSentMs = now;
          }
          if (Array.isArray(t.coreUtilPct) && t.coreUtilPct.length > 0) {
            const coreFrame = coreEncoder.encode(0, t.coreUtilPct);
            if (coreFrame) {
              ws.send(coreFrame);
              lastFrameSentMs = now;
            }
          }
        } finally {
          tickInFlight = false;
        }
      }, TELEMETRY_INTERVAL_MS);
    });

    ws.addEventListener("message", async (ev) => {
      let msg;
      try {
        msg = JSON.parse(typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf8"));
      } catch {
        return;
      }
      if (msg.type === "limits") {
        currentLimits = msg.limits;
        console.log(`Updated sliders: ${currentLimits.enabled ? "ON" : "PAUSED"} | ${currentLimits.maxCores}c, CPU cap ${currentLimits.maxCpuPct ?? CPU_PCT_DEFAULT}% | ${currentLimits.maxRamGb}G RAM | GPU ${currentLimits.gpuMode} (${currentLimits.maxVramGb}G, stop at ${currentLimits.maxGpuTempC ?? GPU_TEMP_DEFAULT_C} C) | Disk ${currentLimits.maxDiskGb}G (keep ${currentLimits.minFreeDiskGb}G free)`);
      } else if (msg.type === "run_job") {
        // A workspace follows as wsChunks job_input messages; the job starts once the last one is in.
        if (msg.wsChunks > 0) inputs.set(msg.jobId, { msg, parts: [] });
        else runJob(msg, ws, winExecExe, null, jobOpts(ws));
      } else if (msg.type === "job_input") {
        const pend = inputs.get(msg.jobId);
        if (!pend) return;
        pend.parts[msg.seq] = String(msg.data || "");
        if (pend.parts.filter((x) => x != null).length === pend.msg.wsChunks) {
          inputs.delete(msg.jobId);
          runJob(pend.msg, ws, winExecExe, Buffer.from(pend.parts.join(""), "base64"), jobOpts(ws));
        }
      } else if (msg.type === "cancel_job") {
        inputs.delete(msg.jobId);
        cancelJob(msg.jobId);
      } else if (msg.type === "host_access_expired") {
        void enforceHostAccessEnd(String(msg.reason || "host access ended by hub"), { fromExpiry: false });
      } else if (msg.type === "gpu_service_start") {
        startGpuService(msg, ws, winExecExe, jobOpts(ws));
      } else if (msg.type === "gpu_service_stop") {
        stopGpuService(msg.leaseId || msg.id || msg.jobId);
      }
    });

    ws.addEventListener("close", async (ev) => {
      if (hbTimer) clearInterval(hbTimer);
      if (shuttingDown) return;
      // 4003 "Revoked": every job tree dies now and this worker never reconnects.
      if (guest && (ev.code === 4001 || ev.code === 4003)) return leave(`the hub ended this machine's access (${ev.reason || ev.code})`);
      if (guest && !opened) {
        // A browser-style socket hides the handshake status; the same URL over plain HTTP says 401/403/409 for a dead invite.
        const status = await fetch(wsUrl.replace(/^ws/, "http"), { signal: AbortSignal.timeout(8000) }).then((r) => r.status, () => 0);
        if (status === 401 || status === 403 || status === 409) return leave(`the hub refused this invite (${status}); ask the pool owner for a new code`);
      }
      console.error(`Disconnected (code ${ev.code}); reconnecting in ${Math.round(backoffMs / 1000)}s...`);
      setTimeout(connect, backoffMs);
      backoffMs = Math.min(30000, backoffMs * 2);
    });

    ws.addEventListener("error", () => {
      // close handler schedules reconnect
    });
  }

  connect();
}

/** Cancels one job: every process in its sandbox dies at once (exit 130). Resolves when it is fully torn down. */
export function cancelJob(jobId) {
  const entry = runningProcs.get(jobId);
  if (!entry?.child) return Promise.resolve();
  entry.cancelled = true;
  entry.kill();
  return entry.done;
}

/** Stops every running job and resolves once all their processes are gone, overlays unmounted and job dirs wiped. */
export function stopAllJobs() {
  return Promise.all([...runningProcs.keys()].map(cancelJob));
}

let shuttingDown = false;
/**
 * Ctrl-C, closing the window, or a service stop: kill every job tree and wait for it, then (one-session mode) forget
 * this machine on the hub and delete the whole state folder, so nothing of the worker is left on the machine.
 */
function installShutdown({ hubUrl, nodeId, ownerToken }) {
  const stop = async (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`compute-worker: ${sig}; stopping ${runningProcs.size} job(s)`);
    gpuChild?.kill();
    await stopAllJobs();
    if (EPHEMERAL) {
      try {
        await fetch(`${hubUrl}/api/owner/${encodeURIComponent(nodeId)}`, { method: "DELETE", headers: { Authorization: `Bearer ${ownerToken}` }, signal: AbortSignal.timeout(5000) });
      } catch {}
      try {
        rmSync(STATE_DIR, { recursive: true, force: true, maxRetries: 5 });
      } catch {}
      console.log(existsSync(STATE_DIR) ? `compute-worker: could not fully delete ${STATE_DIR}` : `compute-worker: removed ${STATE_DIR}; nothing of the worker is left`);
    }
    process.exit(0);
  };
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"]) {
    try {
      process.on(sig, () => stop(sig));
    } catch {}
  }
  if (EPHEMERAL)
    process.on("exit", () => {
      try {
        rmSync(STATE_DIR, { recursive: true, force: true });
      } catch {}
    });
}

/** The sliders before the hub has sent any (same defaults runJob uses). */
function defaultLimits(hw) {
  const cores = Math.max(1, hw?.cores || os.cpus().length);
  return { enabled: true, maxCores: Math.max(1, Math.floor(cores / 2)), maxRamGb: 4, gpuMode: "off", maxVramGb: 0, maxDiskGb: 20, minFreeDiskGb: 20, maxCpuPct: CPU_PCT_DEFAULT, maxGpuTempC: GPU_TEMP_DEFAULT_C };
}

const LIMIT_PATCH_KEYS = ["enabled", "maxCpuPct", "maxRamPct", "maxGpuPct", "maxGpuTempC", "profile", "autoPauseOnGame"];

/** The control API's limit patch: only known keys, right types; anything else is a 400, not silently dropped. */
export function parseLimitPatch(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Send a JSON object");
  const out = {};
  for (const [k, v] of Object.entries(body)) {
    if (!LIMIT_PATCH_KEYS.includes(k)) throw new Error(`Unknown field ${k}`);
    if (k === "enabled" || k === "autoPauseOnGame") {
      if (typeof v !== "boolean") throw new Error(`${k} must be true or false`);
    } else if (k === "profile") {
      if (v !== "custom" && !Object.hasOwn(PROFILE_PRESETS, v)) throw new Error("profile must be away, work, gaming or custom");
    } else if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${k} must be a number`);
    out[k] = v;
  }
  if (!Object.keys(out).length) throw new Error("Nothing to change");
  return out;
}

/** The same rules as shared/types.ts clampLimits for the fields the Give app moves: a profile applies its preset, a moved slider makes it custom. */
export function applyLimitPatch(cur, patch) {
  const preset = patch.profile && patch.profile !== "custom" ? PROFILE_PRESETS[patch.profile] : null;
  const next = { ...cur, ...(preset || {}), ...patch };
  const movedSlider = ["maxCpuPct", "maxRamPct", "maxGpuPct"].some((k) => patch[k] !== undefined);
  if (!patch.profile && movedSlider && cur.profile) next.profile = "custom";
  for (const [k, [min, max]] of Object.entries(LIMIT_RANGES)) {
    if (typeof next[k] === "number") next[k] = Math.min(max, Math.max(min, Math.round(next[k])));
  }
  return next;
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * The Give app's local API. Bound to 127.0.0.1 only; every call needs the Bearer control token from config.json, and a
 * request from a web page (an Origin header, or a Host that is not loopback) is refused, so no site can drive it.
 */
export function createControlServer({ controlToken, getStatus, setLimits, setHostAccess, stopJob, leave }) {
  return http.createServer((req, res) => {
    const send = (code, body) => {
      res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(body));
    };
    const host = String(req.headers.host || "").replace(/:\d+$/, "");
    if (req.headers.origin || (host !== "127.0.0.1" && host !== "localhost")) return send(403, { error: "Local apps only" });
    const auth = String(req.headers.authorization || "");
    if (!auth.startsWith("Bearer ") || !safeEqual(auth.slice(7), controlToken)) return send(401, { error: "Unauthorized" });
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (c) => {
      raw += c;
      if (raw.length > 16_384) req.destroy();
    });
    req.on("end", async () => {
      const route = `${req.method} ${new URL(req.url || "/", "http://127.0.0.1").pathname}`;
      try {
        const body = raw ? JSON.parse(raw) : {};
        if (route === "GET /status") return send(200, await getStatus());
        if (route === "POST /limits") return send(200, await setLimits(parseLimitPatch(body)));
        if (route === "POST /host-access" && setHostAccess) return send(200, await setHostAccess(body));
        if (route === "POST /pause") return send(200, await setLimits({ enabled: false }));
        if (route === "POST /resume") return send(200, await setLimits({ enabled: true }));
        if (route === "POST /stop-job") return send(200, await stopJob(typeof body.jobId === "string" ? body.jobId : null));
        if (route === "POST /disconnect") {
          res.on("finish", () => leave());
          return send(200, { ok: true });
        }
        send(404, { error: "Not found" });
      } catch (err) {
        send(400, { error: err instanceof Error ? err.message : String(err) });
      }
    });
  });
}

/** Listens on 127.0.0.1, on the saved port when it is free (so the Give app keeps its address), else a random one. */
export function listenLocal(server, port) {
  return new Promise((resolve, reject) => {
    const tryPort = (p) => {
      const onError = (err) => {
        if (p !== 0 && err.code === "EADDRINUSE") tryPort(0);
        else reject(err);
      };
      server.once("error", onError);
      server.listen(p, "127.0.0.1", () => {
        server.off("error", onError);
        resolve(server.address().port);
      });
    };
    tryPort(port);
  });
}

// Imported by tests for its helpers; started only when run as a program.
if (IS_MAIN) main();

// Exported for tests (runs one job against a fake hub socket).
export { runJob as runWorkerJob };
