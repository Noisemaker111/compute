// Boat.dev burst CPU for the pool: VMs from prepaid plan hours, deleted when their job ends.
//
// Spend guard: before every VM, `boat billing --json` is read live and the job is refused unless the start is free
// (nextStartDollars 0, no "keep going" wallet mode), the plan still covers the VM's whole worst case (rate x TTL in
// plan hours, kept above a reserve), and the VM's TTL ends before the plan period ends (30 min safety buffer, or an
// optional COMPUTE_BOAT_DEADLINE cap). The wallet and overage are never used. A VM gets --ttl so a killed runner can't
// hold it, the job deletes it on exit, error or Ctrl-C and checks it is gone, and every open first sweeps pool-*
// sandboxes whose hub lease is gone.
// The job reaches the VM through `boat ssh <id>`, which passes binary stdin through, so it speaks the same
// warm/marker protocol as the VPS, Colab and GCP (remote.mjs runOverSsh); it is run with --no-env so none of the
// account's stored secrets land on a pool VM. Plan hours are counted in `default` VM-hours: small burns 0.5x, large 2x.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { configuredBoatSnapshot } from "./config.mjs";
import { assertCloudAllowed, statePath } from "./state-dir.mjs";

/** Optional hard deadline override (ISO timestamp); when unset, boatGuard enforces 30 min before billing.planEnd. */
export const BOAT_DEADLINE = process.env.COMPUTE_BOAT_DEADLINE || null;
/** Plan hours always left untouched, so a VM never reaches the wallet. */
export const BOAT_RESERVE_H = 5;
export const BOAT_MAX_HOURS = 2;
/** Warm Boat VM reuse: pool-warm-<type>-<6hex> VMs kept alive briefly between jobs so short runs burn 0 starts. */
export const BOAT_WARM_PREFIX = "pool-warm-";
/** 30 min hard Boat --ttl ceiling so a forgotten warm VM always self-deletes (override via COMPUTE_BOAT_WARM_TTL_S). */
export const BOAT_WARM_TTL_S = 1800;
/** 10 min idle reap window for unleased warm VMs (override via COMPUTE_BOAT_WARM_IDLE_S). */
export const BOAT_WARM_IDLE_S = 600;
/** Max warm VMs kept idle at once during parallel waves (scales down automatically as plan hours drop). */
export const BOAT_MAX_WARM = 4;
/** Skip reusing a warm Boat VM within this many seconds of its hard TTL so a job never lands on a dying sandbox. */
export const BOAT_WARM_MIN_REMAINING_S = 90;

export function boatMaxWarm(planHoursLeft) {
  if (planHoursLeft == null || !Number.isFinite(Number(planHoursLeft))) return BOAT_MAX_WARM;
  if (planHoursLeft < BOAT_RESERVE_H + 10) return 0;
  if (planHoursLeft < 50) return 2;
  return BOAT_MAX_WARM;
}

/** True when a warm Boat sandbox is within BOAT_WARM_MIN_REMAINING_S of its TTL expiry (avoid `machine_not_running`). */
export function isWarmSandboxNearExpiry(sbx, { now = Date.now(), minRemainingS = BOAT_WARM_MIN_REMAINING_S } = {}) {
  const exp = Date.parse(sbx?.expiresAt ?? sbx?.expires_at ?? "");
  if (Number.isFinite(exp) && exp - now < minRemainingS * 1000) return true;
  const created = Date.parse(sbx?.createdAt ?? sbx?.created_at ?? "");
  const ttlS = Number(sbx?.ttl ?? sbx?.ttlSeconds ?? 0);
  if (Number.isFinite(created) && ttlS > 0 && created + ttlS * 1000 - now < minRemainingS * 1000) return true;
  return false;
}
export const BOAT_WARM_STATE = statePath("boat-warm.json");
export const boatWarmStateFile = () => process.env.COMPUTE_BOAT_WARM_FILE || statePath("boat-warm.json");

export function boatWarmTtlS(env = process.env) {
  const raw = env?.COMPUTE_BOAT_WARM_TTL_S;
  if (raw == null || raw === "") return BOAT_WARM_TTL_S;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : BOAT_WARM_TTL_S;
}

export function boatWarmIdleS(env = process.env) {
  const raw = env?.COMPUTE_BOAT_WARM_IDLE_S;
  if (raw == null || raw === "") return BOAT_WARM_IDLE_S;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : BOAT_WARM_IDLE_S;
}

/** Parse a warm pool VM name (`pool-warm-<type>-<6hex>`) -> { type, tag } or null. */
export function parseWarmName(name) {
  const m = /^pool-warm-([a-z0-9]+)-([0-9a-f]{6,})$/.exec(String(name ?? ""));
  return m ? { type: m[1], tag: m[2] } : null;
}

/** True when `sbx` is a warm pool sandbox managed by Compute (`pool-warm-<type>-<hex>`). */
export function isWarmPoolSandbox(sbx) {
  return Boolean(sbx && parseWarmName(sbx.name));
}

const LIVE_SANDBOX_STATES = new Set(["ready", "running", "idle"]);
const BOOTING_SANDBOX_STATES = new Set(["provisioned", "cloning"]);
const DEAD_SANDBOX_STATES = new Set(["stopped", "failed", "error", "expired", "terminated", "exited", "dead", "deleted"]);

/**
 * States in which a warm sandbox can be reused: Boat's own `limits.activeStates` minus the booting ones
 * (`provisioned`/`cloning`) when billing carries a list, else the hard-coded fallback (ready/running/idle).
 * Live `boat list` reports a kept warm VM as "idle" between jobs, so idle must count as reusable.
 */
export function warmReadyStates(billing) {
  const active = Array.isArray(billing?.activeStates) ? billing.activeStates.map((s) => String(s).toLowerCase()).filter(Boolean) : [];
  if (!active.length) return LIVE_SANDBOX_STATES;
  return new Set(active.filter((s) => !BOOTING_SANDBOX_STATES.has(s)));
}

/** True when a Boat sandbox is running/ready to accept `boat ssh` (including an idle warm VM). */
export function isWarmSandboxReady(sbx, billing) {
  return warmReadyStates(billing).has(String(sbx?.state ?? "").toLowerCase());
}

/** Dead only on an explicit dead state: an unknown state is never dead (it may be a new live state Boat added). */
export function isSandboxDead(sbx) {
  return DEAD_SANDBOX_STATES.has(String(sbx?.state ?? "").toLowerCase());
}

/** Read local warm VM last-used timestamps (~/.compute-fleet/boat-warm.json). Never throws. */
export function readWarmState(file = boatWarmStateFile()) {
  try {
    if (!existsSync(file)) return {};
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Atomically save local warm VM state (~/.compute-fleet/boat-warm.json). Never throws. */
export function writeWarmState(state, file = boatWarmStateFile()) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    const body = `${JSON.stringify(state, null, 2)}\n`;
    writeFileSync(tmp, body);
    try {
      renameSync(tmp, file);
    } catch {
      writeFileSync(file, body);
      rmSync(tmp, { force: true });
    }
  } catch {
    try {
      rmSync(tmp, { force: true });
    } catch {}
  }
}

/** Record `lastUsedMs` for a warm sandbox in ~/.compute-fleet/boat-warm.json. */
export function touchWarmSandbox(id, now = Date.now(), file = boatWarmStateFile(), extra = {}) {
  if (!id) return {};
  const state = readWarmState(file);
  const prev = state[id] && typeof state[id] === "object" ? state[id] : {};
  state[id] = { ...prev, ...extra, lastUsedMs: now };
  writeWarmState(state, file);
  return state;
}

/** Remove a deleted sandbox id from ~/.compute-fleet/boat-warm.json. */
export function forgetWarmSandbox(id, file = boatWarmStateFile()) {
  if (!id) return;
  const state = readWarmState(file);
  if (!(id in state)) return;
  delete state[id];
  writeWarmState(state, file);
}

function warmLastUsedMs(sbx, state) {
  const rec = state?.[sbx.id];
  const recorded = typeof rec === "number" ? rec : Number(rec?.lastUsedMs);
  if (Number.isFinite(recorded) && recorded > 0) return recorded;
  const created = sbx?.createdAt ? Date.parse(sbx.createdAt) : NaN;
  return Number.isFinite(created) ? created : null;
}
// Machine sizes Boat offers on box_20 (xlarge needs $100/mo). rate = plan hours burned per VM hour.
export const BOAT_TYPES = [
  { type: "small", vcpu: 2, ramGb: 4, rate: 0.5 },
  { type: "default", vcpu: 4, ramGb: 8, rate: 1 },
  { type: "large", vcpu: 8, ramGb: 16, rate: 2 },
];
// Wallet price of one default VM-hour beyond the plan (billing.overagePrices.vmHourDollars), for the receipt only.
export const BOAT_HOUR_USD = 0.036;
/** Optional saved warm snapshot name (configured via `compute init --boat-snapshot` or COMPUTE_BOAT_SNAPSHOT).
 *  Empty or "none" boots a plain VM. If a configured snapshot is gone, the VM falls back to plain and logs why. */
export const BOAT_SNAPSHOT = "";

/** Where boat lives: COMPUTE_BOAT, PATH, then ~/.ascii/bin. Returns the path or null. */
export function findBoat({ env = process.env, platform = process.platform, exists = existsSync, home = os.homedir() } = {}) {
  const win = platform === "win32";
  const join = win ? path.win32.join : path.posix.join;
  const names = win ? ["boat.exe", "boat.cmd"] : ["boat"];
  const tries = [env.COMPUTE_BOAT];
  for (const dir of String(env.PATH || env.Path || "").split(win ? ";" : ":").filter(Boolean)) for (const n of names) tries.push(join(dir, n));
  for (const n of names) tries.push(join(home, ".ascii", "bin", n));
  return tries.filter(Boolean).find((p) => exists(p)) ?? null;
}

/** Run boat to completion with BOAT_NO_UPDATE (no wall-clock timeout; stops on abort). Returns { ok, code, out, err }. */
export async function boatRun(args, { bin, signal } = {}) {
  assertCloudAllowed("boat", Array.isArray(args) ? args.join(" ") : String(args ?? ""));
  const resolvedBin = bin === undefined ? findBoat() : bin;
  if (!resolvedBin) return { ok: false, code: 127, out: "", err: "boat CLI not installed on this machine" };
  return new Promise((resolve) => {
    const child = spawn(resolvedBin, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, BOAT_NO_UPDATE: "1" } });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    const onAbort = () => child.kill();
    signal?.addEventListener("abort", onAbort, { once: true });
    child.on("close", (code) => {
      signal?.removeEventListener("abort", onAbort);
      resolve({ ok: code === 0, code: code ?? 1, out: out.trim(), err: err.trim() });
    });
    child.on("error", (e) => resolve({ ok: false, code: 127, out: "", err: e.message }));
  });
}

/** JSON lines boat printed (it streams events); the last object wins for each key a caller reads. */
export function parseJsonLines(text) {
  const rows = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const s = line.trim();
    if (!s.startsWith("{")) continue;
    try {
      rows.push(JSON.parse(s));
    } catch {}
  }
  return rows;
}

/** The numbers the guard needs from `boat billing --json`. */
export function parseBilling(json) {
  const l = json?.limits ?? json ?? {};
  const inc = l.planIncluded ?? {};
  return {
    plan: l.sandboxPlanKey ?? null,
    planEnd: inc.periodEnd ?? l.subscriptionCurrentPeriodEnd ?? null,
    planHoursLeft: Number(inc.vmHoursRemaining ?? (l.subscriptionRemainingSeconds ?? 0) / 3600),
    planHours: Number(inc.vmHours ?? 0),
    cancelsAtEnd: Boolean(l.subscriptionCancelAtPeriodEnd),
    walletUsd: Number(l.wallet?.balanceDollars ?? json?.walletStatus?.balanceDollars ?? 0),
    // A prepaid hours pack (bought separately from the plan; capacity.mjs files it as its own row).
    packHoursLeft: Number(l.packBalanceHours ?? 0),
    packUsd: Number(l.packBalanceDollars ?? 0),
    keepGoing: Boolean(l.keepGoing?.enabled),
    nextStartUsd: Number(l.nextStartDollars ?? 0),
    canStart: l.canStart !== false,
    blocked: l.startBlockedReason || l.blockedReason || null,
    startsLeftToday: l.starts?.day?.remaining ?? null,
    // Boat's free start limits (12 a minute, 60 an hour, 200 a day): past one, nextStartDollars turns non-zero until
    // that window rolls over, so the guard can say which window it is instead of "costs wallet money".
    startsLeftMinute: l.starts?.minute?.remaining ?? null,
    startsLeftHour: l.starts?.hour?.remaining ?? null,
    startsLimitMinute: l.starts?.minute?.limit ?? l.startLimits?.perMinute ?? null,
    startsLimitHour: l.starts?.hour?.limit ?? l.startLimits?.perHour ?? null,
    startsLimitDay: l.starts?.day?.limit ?? l.startLimits?.perDay ?? null,
    // Boat's own live-state list (e.g. ["provisioned","cloning","ready","idle","running"]); null when absent.
    activeStates: Array.isArray(l.activeStates) ? l.activeStates.map((s) => String(s).toLowerCase()).filter(Boolean) : null,
    types: Object.fromEntries((l.machineTypes ?? []).map((t) => [t.type, t.available !== false])),
  };
}

/** The type a need runs on: large while the plan has room (its hours expire unused on Jan 7), smaller as it runs low. */
export function typeFor(need, billing) {
  const fits = BOAT_TYPES.filter((t) => t.ramGb - 1 >= (need?.ramGb ?? 2) && billing?.types?.[t.type] !== false);
  if (!fits.length) return null;
  const left = billing?.planHoursLeft ?? 0;
  const pref = BOAT_TYPES.findIndex((t) => t.type === (left > 50 ? "large" : left > 20 ? "default" : "small"));
  // The preferred size, else the biggest that fits below it, else the smallest that fits at all.
  return [...fits].reverse().find((t) => BOAT_TYPES.indexOf(t) <= pref) ?? fits[0];
}

/**
 * May a VM of `spec` start now, for up to `hours`? Returns { ok, reason, ttlS, worstPlanH }.
 * Refuses past the deadline, when the start would cost wallet money, or when the plan can't cover rate x TTL + reserve.
 * The TTL is cut so the VM can't outlive the deadline; under 10 minutes left refuses.
 */
export function boatGuard(billing, { spec, hours = BOAT_MAX_HOURS, now = Date.now(), deadline = BOAT_DEADLINE, reserveH = BOAT_RESERVE_H }) {
  const capMs = deadline ? Date.parse(deadline) : Infinity;
  const planEndMs = billing?.planEnd ? Date.parse(billing.planEnd) - 30 * 60e3 : Infinity;
  const end = Math.min(capMs, planEndMs);
  if (Number.isFinite(end) && !(now < end)) return { ok: false, reason: `the paid Boat period is over (no VM may run past ${new Date(end).toISOString()}); the wallet is never used` };
  if (!billing) return { ok: false, reason: "could not read `boat billing`" };
  if (!spec) return { ok: false, reason: "no Boat machine fits this need" };
  if (billing.blocked || !billing.canStart) return { ok: false, reason: `Boat refuses starts (${billing.blocked || "canStart false"})` };
  if (billing.keepGoing) return { ok: false, reason: "Boat 'keep going' wallet mode is on (`boat billing extra-starts off`); refusing so the wallet is never billed" };
  if (billing.nextStartUsd > 0) {
    const win =
      billing.startsLeftMinute === 0 ? `${billing.startsLimitMinute ?? 12}/min free start burst limit reached (resets in <60s`
      : billing.startsLeftHour === 0 ? `${billing.startsLimitHour ?? 60}/hour free start limit reached (resets within the hour`
      : billing.startsLeftToday === 0 ? `${billing.startsLimitDay ?? 200}/day free start limit reached (resets tomorrow`
      : null;
    if (win) return { ok: false, burst: true, reason: `Boat ${win}; ${billing.planHoursLeft.toFixed(0)} plan h left); refusing $${billing.nextStartUsd} wallet overage` };
  }
  if (billing.nextStartUsd > 0) return { ok: false, reason: `the next start would cost $${billing.nextStartUsd} from the wallet` };
  const ttlS = Number.isFinite(end) ? Math.floor(Math.min(hours * 3600, (end - now) / 1000)) : Math.floor(hours * 3600);
  if (ttlS < 600) return { ok: false, reason: `under 10 minutes before the Boat deadline ${new Date(end).toISOString()}` };
  const worstPlanH = (spec.rate * ttlS) / 3600;
  if (billing.planHoursLeft - worstPlanH < reserveH)
    return { ok: false, reason: `plan hours exhausted: ${billing.planHoursLeft.toFixed(1)} h left, a ${spec.type} VM may burn ${worstPlanH.toFixed(1)} h, ${reserveH} h kept in reserve` };
  return { ok: true, reason: null, ttlS, worstPlanH };
}

/**
 * May an already-running warm Boat VM be reused? Uses 0 starts, so daily/hourly/minute start caps and
 * nextStartUsd > 0 do not block it — only the paid period deadline and the plan-hours reserve do.
 */
export function boatWarmGuard(billing, { now = Date.now(), deadline = BOAT_DEADLINE, reserveH = BOAT_RESERVE_H } = {}) {
  const capMs = deadline ? Date.parse(deadline) : Infinity;
  const planEndMs = billing?.planEnd ? Date.parse(billing.planEnd) - 30 * 60e3 : Infinity;
  const end = Math.min(capMs, planEndMs);
  if (Number.isFinite(end) && !(now < end)) return { ok: false, reason: `the paid Boat period is over (no VM may run past ${new Date(end).toISOString()}); the wallet is never used` };
  if (billing && !(billing.planHoursLeft > reserveH)) {
    return { ok: false, reason: `plan hours at or below reserve (${billing.planHoursLeft.toFixed(1)} h left <= ${reserveH} h reserve)` };
  }
  return { ok: true, reason: null };
}

export async function readBilling({ run = boatRun, signal } = {}) {
  const r = await run(["billing", "--json"], { signal });
  const row = parseJsonLines(r.out).find((x) => x.limits);
  if (!row) return { ok: false, error: (r.err || r.out || `boat billing exit ${r.code}`).slice(0, 200) };
  return { ok: true, billing: parseBilling(row) };
}

export async function listSandboxes({ run = boatRun, signal } = {}) {
  const r = await run(["list", "--all", "--json"], { signal });
  const row = parseJsonLines(r.out).find((x) => Array.isArray(x.sandboxes));
  if (!row) throw new Error((r.err || r.out || `boat list exit ${r.code}`).slice(0, 200));
  return row.sandboxes.map((s) => ({
    id: s.id,
    name: s.name ?? "",
    state: s.state ?? s.status ?? "?",
    type: s.type ?? s.machineType ?? null,
    createdAt: s.createdAt ?? s.created_at ?? null,
    expiresAt: s.expiresAt ?? s.expires_at ?? null,
  }));
}

/** Delete a sandbox and confirm it is gone from `boat list --all`. Returns { gone, out }. */
export async function deleteSandbox({ id, run = boatRun }) {
  const d = await run(["delete", id, "--yes", "--json"]);
  try {
    const left = await listSandboxes({ run });
    const still = left.find((s) => s.id === id);
    return { gone: !still, out: still ? `still listed (${still.state})` : d.out.slice(0, 160) };
  } catch (e) {
    return { gone: false, out: `delete exit ${d.code}; list failed: ${e.message}` };
  }
}

/** Fire-and-forget delete that outlives this process (second Ctrl-C). */
export function deleteSandboxDetached(id, bin) {
  assertCloudAllowed("boat", `delete ${id}`);
  const resolvedBin = bin === undefined ? findBoat() : bin;
  if (!resolvedBin || !id) return;
  const child = spawn(resolvedBin, ["delete", id, "--yes"], { detached: true, stdio: "ignore", windowsHide: true, env: { ...process.env, BOAT_NO_UPDATE: "1" } });
  child.unref();
}

/**
 * Sweep orphaned pool sandboxes:
 * - Legacy single-use sandboxes (`pool-<hex>`) whose job holds no live hub lease.
 * - Warm sandboxes (`pool-warm-*`) not held by a live hub lease (`!livePlaces.has("boat:" + s.id)`):
 *   deleted if stopped/failed, idle past BOAT_WARM_IDLE_S (from boat-warm.json or createdAt), or over BOAT_MAX_WARM.
 * Returns the ids deleted.
 */
export async function sweepOrphans({
  sandboxes,
  liveJobIds = new Set(),
  livePlaces = new Set(),
  isLeased = null,
  now = Date.now(),
  run = boatRun,
  log = () => {},
  maxWarm = BOAT_MAX_WARM,
  idleS = boatWarmIdleS(),
  warmStateFile = boatWarmStateFile(),
}) {
  const state = readWarmState(warmStateFile);
  const toDelete = [];
  const idleWarm = [];
  for (const s of sandboxes || []) {
    if (/^pool-[0-9a-f]+$/.test(s.name)) {
      if (!liveJobIds.has(`cj-${s.name.slice(5)}`) && !livePlaces.has(`boat:${s.id}`)) {
        toDelete.push({ s, why: "its job has no lease", dead: false });
      }
      continue;
    }
    const warm = parseWarmName(s.name);
    if (!warm) continue;
    if (livePlaces.has(`boat:${s.id}`) || liveJobIds.has(`cj-${warm.tag}`)) continue;
    if (isSandboxDead(s)) {
      toDelete.push({ s, why: `warm VM is ${s.state}`, dead: true });
      continue;
    }
    const lastMs = warmLastUsedMs(s, state);
    if (lastMs != null && now - lastMs >= idleS * 1000) {
      toDelete.push({ s, why: `warm VM idle ${Math.round((now - lastMs) / 1000)} s (>= ${idleS} s)`, dead: false });
      continue;
    }
    idleWarm.push({ s, lastMs: lastMs ?? 0 });
  }
  if (idleWarm.length > maxWarm) {
    idleWarm.sort((a, b) => b.lastMs - a.lastMs);
    for (const extra of idleWarm.slice(maxWarm)) {
      toDelete.push({ s: extra.s, why: `over BOAT_MAX_WARM (${maxWarm})`, dead: false });
    }
  }
  const reapedIds = [];
  await Promise.all(
    toDelete.map(async ({ s, why, dead }) => {
      // Re-check live lease & concurrent touchWarmSandbox right before deleting (prevents TOCTOU against concurrent leaseWarm).
      if (isLeased && (await isLeased(s))) return;
      if (!dead && isWarmPoolSandbox(s)) {
        const currentLast = readWarmState(warmStateFile)[s.id]?.lastUsedMs ?? null;
        const scannedLast = state[s.id]?.lastUsedMs ?? null;
        if (currentLast != null && (scannedLast == null || currentLast > scannedLast)) return;
      }
      const r = await deleteSandbox({ id: s.id, run });
      if (r.gone) reapedIds.push(s.id);
      log(r.gone ? `boat: deleted orphan pool sandbox ${s.name} (${s.id}; ${why})` : `boat: could not delete orphan ${s.id}: ${r.out}`);
    }),
  );
  if (reapedIds.length) {
    // Re-read warm state after deletes so concurrent touchWarmSandbox writes for other VMs are never clobbered.
    const latest = readWarmState(warmStateFile);
    let stateDirty = false;
    for (const id of reapedIds) {
      if (id in latest) {
        delete latest[id];
        stateDirty = true;
      }
    }
    if (stateDirty) writeWarmState(latest, warmStateFile);
  }
  return reapedIds;
}

/** How old an already-read placement snapshot (`{ billing, sandboxes, readAtMs }`) may be and still be reused. */
export const BOAT_SNAPSHOT_MAX_AGE_MS = 5000;

/**
 * Open a VM for one job: live billing read, guard, orphan sweep, `boat new --from <snapshot>` (plain if the snapshot
 * won't boot). When `warm` is true and planHoursLeft > BOAT_RESERVE_H + 10, names it `pool-warm-<type>-<hex>` with
 * TTL capped to BOAT_WARM_TTL_S so subsequent jobs can reuse it.
 * `boatSnapshot` (the placement snapshot, `{ billing, sandboxes, readAtMs }`) is reused in place of the live
 * `boat billing` + `boat list` reads only when it is younger than BOAT_SNAPSHOT_MAX_AGE_MS; the spend guard
 * still runs on that billing on every call, never skipped.
 * Returns { ok, reason?, sandbox: { id, name }, spec, ttlS, warm, billing, from }.
 */
export async function openBoat({
  need,
  id,
  hours = BOAT_MAX_HOURS,
  warm = false,
  liveJobIds,
  livePlaces,
  run = boatRun,
  now = () => Date.now(),
  signal,
  log = () => {},
  snapshot = configuredBoatSnapshot() || BOAT_SNAPSHOT,
  boatSnapshot = null,
  snapshotMaxAgeMs = BOAT_SNAPSHOT_MAX_AGE_MS,
  warmStateFile = boatWarmStateFile(),
}) {
  const snapAgeMs = boatSnapshot && Number.isFinite(Number(boatSnapshot.readAtMs)) ? now() - Number(boatSnapshot.readAtMs) : NaN;
  const freshSnap = Boolean(boatSnapshot?.billing && Number.isFinite(snapAgeMs) && snapAgeMs >= 0 && snapAgeMs <= snapshotMaxAgeMs);
  const b = freshSnap ? { ok: true, billing: boatSnapshot.billing } : await readBilling({ run, signal });
  if (!b.ok) return { ok: false, reason: `boat billing unreadable: ${b.error}` };
  const spec = typeFor(need, b.billing);
  const g = boatGuard(b.billing, { spec, hours, now: now() });
  if (!g.ok) return { ok: false, reason: g.reason };
  const isWarm = Boolean(warm && b.billing.planHoursLeft > BOAT_RESERVE_H + 10);
  const ttlS = isWarm ? Math.min(g.ttlS, boatWarmTtlS()) : g.ttlS;
  const worstPlanH = (spec.rate * ttlS) / 3600;
  log(`boat: plan ${b.billing.planHoursLeft.toFixed(1)} h left until ${String(b.billing.planEnd).slice(0, 10)}; this ${spec.type} VM (${spec.vcpu} vCPU, ${spec.ramGb} GB) may burn ${worstPlanH.toFixed(1)} h of it, $0 extra`);
  if (liveJobIds || livePlaces) {
    try {
      const sandboxes = freshSnap && Array.isArray(boatSnapshot.sandboxes) ? boatSnapshot.sandboxes : await listSandboxes({ run, signal });
      await sweepOrphans({ sandboxes, liveJobIds: liveJobIds ?? new Set(), livePlaces: livePlaces ?? new Set(), now: now(), run, log, warmStateFile });
    } catch (e) {
      log(`boat: orphan sweep skipped (${e.message})`);
    }
  }
  const tag = id.replace(/^cj-/, "");
  const name = isWarm ? `${BOAT_WARM_PREFIX}${spec.type}-${tag}` : `pool-${tag}`;
  const t0 = performance.now();
  const base = ["new", "--type", spec.type, "--name", name, "--ttl", String(ttlS), "--no-env", "--json"];
  const create = async (from) => {
    const r = await run(from ? [...base, "--from", from] : base, { signal });
    const rows = parseJsonLines(r.out);
    const ready = rows.find((x) => x.event === "ready") ?? null;
    const created = rows.find((x) => x.id);
    // A create that got an id but never went ready is still deleted.
    if (!ready && created?.id) await deleteSandbox({ id: created.id, run });
    return { ready, why: (r.err || r.out).slice(-200) };
  };
  let from = snapshot && snapshot !== "none" ? snapshot : null;
  let c = await create(from);
  if (!c.ready && from && !signal?.aborted) {
    log(`boat: snapshot ${from} did not boot (${c.why.replace(/\s+/g, " ").slice(0, 120)}); booting a plain VM (Bun 1.3.14, no JDK/Go/Rust)`);
    from = null;
    c = await create(null);
  }
  if (!c.ready) return { ok: false, reason: `boat new failed: ${c.why}` };
  const ready = c.ready;
  if (isWarm) touchWarmSandbox(ready.id, now(), warmStateFile, { type: spec.type, name });
  log(`boat: ${spec.type} VM ${ready.id} (${name}${from ? `, from ${from}` : ", plain"}) ready in ${((performance.now() - t0) / 1000).toFixed(1)} s, TTL ${(ttlS / 3600).toFixed(1)} h`);
  return { ok: true, sandbox: { id: ready.id, name }, spec, ttlS, warm: isWarm, billing: b.billing, from };
}

/** For status and cost: billing plus what runs now. Never throws. */
export async function probeBoat({ run = boatRun, bin = findBoat(), now = Date.now() } = {}) {
  if (!bin) return { available: false, error: "boat CLI not installed on this machine" };
  const [b, list] = await Promise.all([readBilling({ run }), listSandboxes({ run }).catch((e) => ({ error: e.message }))]);
  if (!b.ok) return { available: false, error: b.error };
  const spec = typeFor({ ramGb: 2 }, b.billing);
  const g = boatGuard(b.billing, { spec, now });
  return { available: true, ...b.billing, sandboxes: Array.isArray(list) ? list : [], listError: list.error ?? null, guard: g, type: spec?.type ?? null, deadline: BOAT_DEADLINE };
}

/** One line for `compute status` / `compute cost`. */
export function boatLine(p) {
  if (!p) return "Boat.dev: not probed";
  if (!p.available) return `Boat.dev: ${p.error}`;
  const capMs = BOAT_DEADLINE ? Date.parse(BOAT_DEADLINE) : Infinity;
  const planMs = p.planEnd ? Date.parse(p.planEnd) : Infinity;
  const endMs = Math.min(capMs, planMs);
  const ends = Number.isFinite(endMs) ? new Date(endMs).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }) : "unbounded";
  const large = BOAT_TYPES.find((t) => t.type === "large");
  return `Boat.dev: ${p.planHoursLeft.toFixed(1)} plan h left (~${(p.planHoursLeft / large.rate).toFixed(0)} h of large 8 vCPU/16 GB), $0 extra, Ends ${ends} | wallet $${p.walletUsd.toFixed(2)} never used | ${p.sandboxes.length} sandboxes now${p.guard?.ok ? "" : ` | REFUSING: ${p.guard?.reason}`}`;
}
