// Colab driver for the pool: start a session down a GPU cascade, reach it over real SSH through `colab ssh --proxy-mode`, and stop it when its job ends.
//
// The CLI lives in its own venv at ~/.local/share/compute/colab-venv (google-colab-cli 0.8.1 from PyPI), not in any
// project's scratch folder. The CLI never retries a refusal (COLAB_CLI_ASSIGN_RETRIES=0). On 2026-12-07 Colab's
// server itself took about 33 s to answer 503 (a 412 about 6 s), so the GPU cascade asks every tier at once
// (startSession) instead of one after another. The
// session's SSH key is ~/.ssh/compute_pool_ed25519, made on first use. Nothing here holds a kernel open with
// `colab exec --timeout 0`: the job runs under sshd and streams over the SSH channel.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { withLocalLock } from "./local-lock.mjs";
import { assertCloudAllowed, statePath } from "./state-dir.mjs";
import { warmDrops } from "./warm-cap.mjs";

const HOME = os.homedir();
const IS_WIN = process.platform === "win32";
export const COLAB_VENV = path.join(HOME, ".local", "share", "compute", "colab-venv");
export const COLAB_SESSIONS_FILE = path.join(HOME, ".config", "colab-cli", "sessions.json");
export const POOL_KEY = path.join(HOME, ".ssh", "compute_pool_ed25519");
/**
 * Warm Colab CPU sessions kept between jobs (GPU runtimes always stop on exit). The account runs two sessions at once
 * and `door` has one (colab-runner.mjs), so the pool keeps one, high-RAM like every CPU session it starts: 8 cores and
 * 50 GB for 0.26 units an hour, where a standard one is 2 cores and 12 GB for 0.08. Sessions are scarce, units are not.
 */
export const COLAB_MAX_WARM = 1;
export const COLAB_WARM_IDLE_S = 600;
/** Backoff after Colab 503/capacity refusal so subsequent jobs don't burn 33s each retrying a dry tier. */
export const COLAB_BACKOFF_MS = 5 * 60_000;
export const colabWarmStateFile = () => process.env.COMPUTE_COLAB_WARM_FILE || statePath("colab-warm.json");
export const colabBackoffFile = () => process.env.COMPUTE_COLAB_BACKOFF_FILE || statePath("colab-backoff.json");

function readJsonObj(file) {
  try {
    if (!existsSync(file)) return {};
    const p = JSON.parse(readFileSync(file, "utf8"));
    return p && typeof p === "object" && !Array.isArray(p) ? p : {};
  } catch {
    return {};
  }
}

function writeJsonObj(file, obj) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    const body = `${JSON.stringify(obj, null, 2)}\n`;
    writeFileSync(tmp, body);
    try {
      renameSync(tmp, file);
    } catch {
      writeFileSync(file, body);
      rmSync(tmp, { force: true });
    }
  } catch {
    try { rmSync(tmp, { force: true }); } catch {}
  }
}

/** Record a Colab 503/capacity refusal for `tier` ("CPU"|"T4"|"L4"|...) so placement skips it during cooldown. */
export function recordColabBackoff(tier, reason = "", { file = colabBackoffFile(), now = Date.now(), ttlMs = COLAB_BACKOFF_MS } = {}) {
  if (!tier) return;
  const st = readJsonObj(file);
  st[String(tier).toUpperCase()] = { untilMs: now + ttlMs, reason: String(reason ?? "").slice(0, 140), atMs: now };
  writeJsonObj(file, st);
}

/** Clear backoff for `tier` once a session starts cleanly. */
export function clearColabBackoff(tier, { file = colabBackoffFile() } = {}) {
  if (!tier) return;
  const st = readJsonObj(file);
  const k = String(tier).toUpperCase();
  if (k in st) {
    delete st[k];
    writeJsonObj(file, st);
  }
}

/** Active capacity backoff entry `{ untilMs, remainingS, reason }` for `tier`, or null when ready. */
export function colabBackoff(tier, { file = colabBackoffFile(), now = Date.now() } = {}) {
  if (!tier) return null;
  const e = readJsonObj(file)[String(tier).toUpperCase()];
  if (!e || !(e.untilMs > now)) return null;
  return { untilMs: e.untilMs, remainingS: Math.ceil((e.untilMs - now) / 1000), reason: e.reason || "capacity refusal" };
}

export function readColabWarm(file = colabWarmStateFile()) {
  return readJsonObj(file);
}

export function touchColabWarm(session, extra = {}, { file = colabWarmStateFile(), now = Date.now() } = {}) {
  if (!session) return {};
  const st = readJsonObj(file);
  const prev = st[session] && typeof st[session] === "object" ? st[session] : {};
  st[session] = { ...prev, ...extra, session, lastUsedMs: now, createdMs: prev.createdMs ?? now, busyBy: null, busyAtMs: null };
  writeJsonObj(file, st);
  return st;
}

export function markColabBusy(session, jobId, { file = colabWarmStateFile(), now = Date.now() } = {}) {
  if (!session) return;
  const st = readJsonObj(file);
  const prev = st[session] && typeof st[session] === "object" ? st[session] : {};
  st[session] = { ...prev, session, lastUsedMs: now, busyBy: jobId || "job", busyAtMs: now };
  writeJsonObj(file, st);
}

export function clearColabBusy(session, jobId = null, { file = colabWarmStateFile(), now = Date.now() } = {}) {
  if (!session) return;
  const st = readJsonObj(file);
  if (!st[session]) return;
  if (jobId && st[session].busyBy && st[session].busyBy !== jobId) return;
  st[session] = { ...st[session], lastUsedMs: now, busyBy: null, busyAtMs: null };
  writeJsonObj(file, st);
}

export function forgetColabWarm(session, { file = colabWarmStateFile() } = {}) {
  if (!session) return;
  const st = readJsonObj(file);
  if (session in st) {
    delete st[session];
    writeJsonObj(file, st);
  }
}

/** True when a warm Colab session is currently held by another job (prevents HTTP 429 concurrent SSH collisions). */
export function isColabWarmBusy(session, { file = colabWarmStateFile(), now = Date.now(), leases = null } = {}) {
  if (!session) return false;
  if (Array.isArray(leases) && leases.some((l) => l.place === `colab:${session}`)) return true;
  const e = readJsonObj(file)[session];
  // Local busy lock auto-expires after 2h in case a runner crashed hard.
  return Boolean(e?.busyBy && e.busyAtMs && now - e.busyAtMs < 2 * 3600_000);
}

/** Reap idle or excess warm Colab CPU sessions so we never leave stale sessions lingering. */
export async function reapIdleColabWarm({ maxWarm = COLAB_MAX_WARM, idleS = COLAB_WARM_IDLE_S, keepSession = null, stop = stopSession, log = () => {}, file = colabWarmStateFile(), now = Date.now() } = {}) {
  // A session a job runs on is never stopped, not even over COLAB_MAX_WARM (warm-cap.mjs). Chosen and removed from the
  // state at once under a lock (no other reaper here decides from the same entries, no job picks one being let go).
  const reaped = await withLocalLock(`colab-warm-reap:${path.resolve(file)}`, () => {
    const st = readJsonObj(file);
    const out = warmDrops(Object.values(st).filter((e) => e && e.session), { key: "session", keep: keepSession, maxWarm, idleS, now });
    for (const e of out) delete st[e.session];
    if (out.length) writeJsonObj(file, st);
    return out;
  });
  for (const e of reaped) {
    await stop(e.session).catch(() => {});
    log(`colab: reaped idle/excess warm session ${e.session}`);
  }
  return reaped.map((e) => e.session);
}

export function findColabExe() {
  const candidates = [
    process.env.COMPUTE_COLAB_EXE,
    path.join(COLAB_VENV, IS_WIN ? "Scripts" : "bin", IS_WIN ? "colab.exe" : "colab"),
  ].filter(Boolean);
  return candidates.find((p) => existsSync(p)) ?? null;
}

export function colabEnv(extra = {}) {
  return { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1", COLAB_CLI_ASSIGN_RETRIES: "0", COLUMNS: "200", ...extra };
}

/** Run the colab CLI to completion; never a wall-clock timeout, but stops on abort. */
export async function colabRun(args, { signal } = {}) {
  assertCloudAllowed("colab", Array.isArray(args) ? args.join(" ") : String(args ?? ""));
  const exe = findColabExe();
  if (!exe) return { ok: false, code: 127, out: "colab CLI not installed (see tools/compute-pool/colab.mjs)" };
  return new Promise((resolve) => {
    const child = spawn(exe, args, { env: colabEnv(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    const onAbort = () => child.kill();
    signal?.addEventListener("abort", onAbort, { once: true });
    child.on("close", (code) => {
      signal?.removeEventListener("abort", onAbort);
      resolve({ ok: code === 0, code: code ?? 1, out: out.trim() });
    });
    child.on("error", (e) => resolve({ ok: false, code: 127, out: e.message }));
  });
}

/**
 * The sessions in the colab CLI's sessions.json that can still be reached warm. A session whose runtime token has
 * expired is left out: the CLI refreshes that token on every use (common.py get_session, 5 min early), so an expired
 * one means no job touched the session since, longer than Colab keeps an idle runtime. Two such sessions (expired
 * 2026-12-11 20:40Z and 2026-12-12 07:42Z) were offered as "warm" in every placement for a day. A session with no
 * expiry recorded (after `colab logout`) is kept: the CLI re-checks it with Colab on use. The file is the CLI's; it is
 * never edited here (the CLI prunes a dead session itself the next time it is asked for).
 */
export function parseColabSessionsFile(raw, now = Date.now()) {
  try {
    const data = JSON.parse(raw || "{}");
    const map = data.sessions || data;
    if (!map || typeof map !== "object") return [];
    const out = [];
    for (const [key, val] of Object.entries(map)) {
      if (!val || typeof val !== "object") continue;
      const expires = Date.parse(val.token_expires_at ?? "");
      if (expires <= now) continue;
      const hw = val.accelerator && val.accelerator !== "NONE" ? val.accelerator : val.variant || "CPU";
      const highMem = val.machine_shape === "HIGH_RAM";
      out.push({ name: val.name || key, hardware: hw, ...(highMem ? { highMem: true } : {}) });
    }
    return out;
  } catch {
    return [];
  }
}

export function localSessions() {
  if (!existsSync(COLAB_SESSIONS_FILE)) return [];
  try {
    return parseColabSessionsFile(readFileSync(COLAB_SESSIONS_FILE, "utf8"));
  } catch {
    return [];
  }
}

export function isCapacityError(text) {
  return /unavailable|capacity|quota|503|cannot currently connect|too many|limit/i.test(text || "");
}

/**
 * Start a session on the cheapest tier with capacity, asking every tier at once: each has its own session name
 * (`<name>-<tier>`), and the cheapest yes wins once every cheaper tier has said no, so the wait is the slowest refusal
 * before the winner rather than the sum of them. A start is never killed mid-request unless the job is stopped; every
 * session other than the winner that came up (or may have, when stopped) is stopped as soon as its answer is in.
 * Returns { ok, tier, session, tried: [{tier, message}], settled } where settled resolves once those extras are stopped.
 */
export async function startSession(name, tiers, { highMem = false, signal, log = () => {}, run = colabRun, stop = stopSession } = {}) {
  const tried = [];
  const nameFor = (tier) => (tiers.length === 1 ? name : `${name}-${tier.toLowerCase()}`);
  if (tiers.length > 1) log(`colab: asking ${tiers.join(", ")} at once; keeping the cheapest that says yes`);
  const attempts = tiers.map((tier) => {
    const args = ["start", "-s", nameFor(tier)];
    if (tier !== "CPU") args.push("--gpu", tier);
    if (highMem && ["CPU", "T4", "A100", "H100", "G4"].includes(tier)) args.push("--high-mem");
    const t0 = performance.now();
    return run(args, { signal }).then((r) => ({ tier, session: nameFor(tier), r, secs: ((performance.now() - t0) / 1000).toFixed(1), stopped: Boolean(signal?.aborted) }));
  });
  let chosen = null;
  for (const pending of attempts) {
    const a = await pending;
    if (a.r.ok && !signal?.aborted) {
      chosen = a;
      log(`colab: ${a.session} is up on ${a.tier} (${a.secs} s)`);
      break;
    }
    if (a.r.ok) continue;
    const message = a.r.out.split(/\r?\n/).filter(Boolean).slice(-1)[0] || `exit ${a.r.code}`;
    tried.push({ tier: a.tier, message });
    log(`colab: ${a.tier} refused in ${a.secs} s: ${message.slice(0, 160)}`);
    if (signal?.aborted || !isCapacityError(a.r.out)) break;
  }
  const settled = Promise.all(
    attempts.map(async (pending) => {
      const a = await pending;
      if (a === chosen || !(a.r.ok || a.stopped)) return;
      const s = await stop(a.session);
      if (a.r.ok) log(s.ok ? `colab: stopped extra ${a.tier} session ${a.session}` : `colab: could not stop extra session ${a.session}: ${String(s.out).slice(0, 120)}`);
    }),
  );
  return chosen ? { ok: true, tier: chosen.tier, session: chosen.session, tried, settled } : { ok: false, tier: null, session: null, tried, settled };
}

export async function stopSession(name) {
  return colabRun(["stop", "-s", name]);
}

/** The pool's SSH key (Colab sessions and GCP VMs), made on first use. */
export function ensurePoolKey() {
  if (existsSync(POOL_KEY) && existsSync(`${POOL_KEY}.pub`)) return;
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "compute-pool", "-f", POOL_KEY], { stdio: "ignore", windowsHide: true });
}

/** ssh options + destination that reach session `name` through the Colab websocket bridge. */
export function colabSshArgs(name, knownHostsFile, { force = false, connectTimeout = 20 } = {}) {
  ensurePoolKey();
  const exe = (findColabExe() ?? "colab").replace(/\\/g, "/");
  const pub = `${POOL_KEY}.pub`.replace(/\\/g, "/");
  const forceFlag = force ? " --force" : "";
  return [
    "-o", `ProxyCommand=${exe} ssh --proxy-mode${forceFlag} -s ${name} -i ${pub}`,
    "-i", POOL_KEY,
    "-o", "IdentitiesOnly=yes",
    "-o", "StrictHostKeyChecking=no",
    "-o", `UserKnownHostsFile=${knownHostsFile}`,
    "-o", "BatchMode=yes",
    "-o", `ConnectTimeout=${connectTimeout}`,
    "-o", "LogLevel=ERROR",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=8",
    `root@colab-${name}`,
  ];
}
