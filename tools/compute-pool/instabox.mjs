// InstaBox burst & per-thread Linux sandboxes for the compute pool: warm snapshot boots (`t3os-base`),
// automatic idle-pause to $0 (`--auto-suspend 10m`), and live usage/spend guard before every create or resume.
//
// Spend guard: before every sandbox start, `instabox usage --json` is read live and the job is refused unless
// the start is free (`nextStartUsd === 0`), machine quota has room, and included monthly allowance + credits
// stay above the reserve (no silent overage unless COMPUTE_INSTABOX_MAX_OVERAGE_USD is explicitly raised).
// Every sandbox is created with `--auto-suspend` so an idle box pauses itself to $0/h automatically.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { configuredInstaboxAutoSuspend, configuredInstaboxSnapshot } from "./config.mjs";
import { assertCloudAllowed } from "./state-dir.mjs";

/** Default warm golden snapshot name (override via config.instabox.snapshot or COMPUTE_INSTABOX_SNAPSHOT). */
export const INSTABOX_DEFAULT_SNAPSHOT = "t3os-base";
/** Fallback template when snapshot is "none" or fails to boot. */
export const INSTABOX_DEFAULT_TEMPLATE = "universal";
/** Default idle auto-pause duration (paid plans accept 5m-30m or 0; pauses to $0/h idle). */
export const INSTABOX_AUTO_SUSPEND = "10m";
/** Included allowance/credit reserve kept untouched so pool jobs do not silently cross into overage. */
export const INSTABOX_RESERVE_USD = 0.25;
/** Prefix for compute-pool managed sandboxes. */
export const INSTABOX_POOL_PREFIX = "pool-";

// InstaBox Pro machine sizes (2/4, 4/8, 8/16).
export const INSTABOX_SPECS = [
  { type: "small", vcpus: 2, memMiB: 4096, ramGb: 4 },
  { type: "default", vcpus: 4, memMiB: 8192, ramGb: 8 },
  { type: "large", vcpus: 8, memMiB: 16384, ramGb: 16 },
];

/** Where instabox lives: COMPUTE_INSTABOX, PATH, then ~/.local/bin. Returns the path or null. */
export function findInstabox({ env = process.env, platform = process.platform, exists = existsSync, home = os.homedir() } = {}) {
  const win = platform === "win32";
  const join = win ? path.win32.join : path.posix.join;
  const names = win ? ["instabox.exe", "instabox.cmd"] : ["instabox"];
  const tries = [env.COMPUTE_INSTABOX];
  for (const dir of String(env.PATH || env.Path || "").split(win ? ";" : ":").filter(Boolean)) {
    for (const n of names) tries.push(join(dir, n));
  }
  for (const n of names) tries.push(join(home, ".local", "bin", n));
  return tries.filter(Boolean).find((p) => exists(p)) ?? null;
}

/**
 * Resolve INSTABOX_API_KEY from env or ~/.secrets/instabox-api-key.txt.
 * Never logs or exposes the key value.
 */
export function resolveInstaboxApiKey({ env = process.env, exists = existsSync, readFile = readFileSync, home = os.homedir() } = {}) {
  const direct = String(env?.INSTABOX_API_KEY ?? "").trim();
  if (direct) return direct;
  const secretPath = path.join(home, ".secrets", "instabox-api-key.txt");
  try {
    if (exists(secretPath)) {
      const val = String(readFile(secretPath, "utf8")).trim();
      if (val) return val;
    }
  } catch {}
  return "";
}

/** Run `instabox` CLI to completion. Injects INSTABOX_API_KEY if saved locally. Returns { ok, code, out, err }. */
export async function instaboxRun(args, { bin, signal, env = process.env } = {}) {
  assertCloudAllowed("instabox", Array.isArray(args) ? args.join(" ") : String(args ?? ""));
  const resolvedBin = bin === undefined ? findInstabox({ env }) : bin;
  if (!resolvedBin) return { ok: false, code: 127, out: "", err: "instabox CLI not installed on this machine" };
  const apiKey = resolveInstaboxApiKey({ env });
  const childEnv = {
    ...env,
    ...(apiKey ? { INSTABOX_API_KEY: apiKey } : {}),
    INSTABOX_NO_UPDATE_CHECK: "1",
    INSTABOX_NO_TELEMETRY: "1",
    INSTABOX_QUIET: "1",
  };
  return new Promise((resolve) => {
    const child = spawn(resolvedBin, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: childEnv });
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

/** Extract the final JSON object or array from CLI stdout (tolerates progress lines before JSON). */
export function parseInstaboxJson(text) {
  const s = String(text || "").trim();
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {}
  // Progress lines may precede the JSON object/array.
  const idxObj = s.indexOf("{");
  const idxArr = s.indexOf("[");
  const start = idxObj >= 0 && idxArr >= 0 ? Math.min(idxObj, idxArr) : Math.max(idxObj, idxArr);
  if (start >= 0) {
    try {
      return JSON.parse(s.slice(start));
    } catch {}
  }
  return null;
}

/** Parse `instabox usage --json` into the normalized fields the spend guard and status display need. */
export function parseUsage(json) {
  if (!json || typeof json !== "object") return null;
  const limits = json.limits ?? {};
  const cost = json.cost ?? {};
  const starts = cost.starts ?? {};
  const windows = Array.isArray(starts.windows) ? starts.windows : [];
  const win = (name) => {
    const w = windows.find((x) => x.window === name);
    if (!w) return null;
    const max = Number(w.max ?? w.included ?? 0);
    const used = Number(w.used ?? 0);
    return { max, used, remaining: Math.max(0, max - used) };
  };
  const specs = Array.isArray(limits.machineSpecs) && limits.machineSpecs.length
    ? limits.machineSpecs.map((s) => ({
        vcpus: Number(s.vcpus),
        memMiB: Number(s.memMiB),
        ramGb: Math.round(Number(s.memMiB) / 1024),
        type: Number(s.vcpus) <= 2 ? "small" : Number(s.vcpus) <= 4 ? "default" : Number(s.vcpus) <= 8 ? "large" : `${s.vcpus}c`,
      })).sort((a, b) => a.vcpus - b.vcpus || a.memMiB - b.memMiB)
    : INSTABOX_SPECS;
  return {
    tier: json.org?.tier ?? null,
    machines: Number(json.machines ?? 0),
    running: Number(cost.running ?? 0),
    snapshots: Number(json.snapshots ?? 0),
    maxMachines: Number(limits.maxMachines ?? 0),
    machineSpecs: specs,
    periodEnd: cost.periodEnd ?? null,
    costUsd: Number(cost.costUSD ?? 0),
    allowanceUsd: Number(cost.allowanceUSD ?? 0),
    creditRemainingUsd: Number(cost.creditRemainingUSD ?? 0),
    creditsUsd: Number(cost.creditsUSD ?? 0),
    overageUsd: Number(cost.overageUSD ?? 0),
    autoTopUp: Boolean(cost.autoTopUp),
    nextStartUsd: Number(starts.nextStartUSD ?? 0),
    extraStarts: starts.extraStarts ?? "fail",
    startsMinute: win("minute"),
    startsHour: win("hour"),
    startsDay: win("day"),
  };
}

/** Pick the smallest allowed InstaBox machine spec that satisfies the job's core and RAM need. */
export function instaboxSpecFor(need, usage = null) {
  const specs = usage?.machineSpecs?.length ? usage.machineSpecs : INSTABOX_SPECS;
  const reqRam = Number(need?.ramGb) || 2;
  const reqCores = Math.max(1, Number(need?.cores) || 1);
  const fits = specs.filter((s) => s.ramGb - 1 >= reqRam);
  if (!fits.length) return null;
  const wantVcpus = need?.quiet || reqCores > 4 || reqRam > 7 ? 8 : reqCores > 2 || reqRam > 3 ? 4 : 2;
  return fits.find((s) => s.vcpus >= wantVcpus) ?? fits.at(-1);
}

/**
 * May an InstaBox sandbox start or resume now?
 * Refuses when usage is unreadable, machine quota is full, the next start would incur an extra start fee,
 * or included allowance + credits are at or below reserve (unless maxOverageUsd explicitly allows overage).
 */
export function instaboxGuard(
  usage,
  {
    spec,
    reserveUsd = Number(process.env.COMPUTE_INSTABOX_RESERVE_USD ?? INSTABOX_RESERVE_USD),
    maxOverageUsd = Number(process.env.COMPUTE_INSTABOX_MAX_OVERAGE_USD ?? 0),
    isResume = false,
  } = {},
) {
  if (!usage) return { ok: false, reason: "could not read `instabox usage`" };
  if (!spec && !isResume) return { ok: false, reason: "no InstaBox machine size fits this need" };
  if (!isResume && usage.maxMachines > 0 && usage.machines >= usage.maxMachines) {
    return { ok: false, reason: `InstaBox sandbox quota reached (${usage.machines}/${usage.maxMachines})` };
  }
  if (!isResume && usage.nextStartUsd > 0) {
    const win =
      usage.startsMinute?.remaining === 0 ? `${usage.startsMinute.max}/min start limit reached`
      : usage.startsHour?.remaining === 0 ? `${usage.startsHour.max}/hour start limit reached`
      : usage.startsDay?.remaining === 0 ? `${usage.startsDay.max}/day start limit reached`
      : null;
    return {
      ok: false,
      burst: Boolean(win),
      reason: `InstaBox ${win ? `${win}; ` : ""}refusing $${usage.nextStartUsd.toFixed(2)} extra start charge`,
    };
  }
  const safeMaxOverage = Number.isFinite(maxOverageUsd) && maxOverageUsd > 0 ? maxOverageUsd : 0;
  if (usage.overageUsd > safeMaxOverage) {
    return {
      ok: false,
      reason: `InstaBox overage $${usage.overageUsd.toFixed(2)} exceeds cap $${safeMaxOverage.toFixed(2)}`,
    };
  }
  const safeReserve = Number.isFinite(reserveUsd) && reserveUsd >= 0 ? reserveUsd : INSTABOX_RESERVE_USD;
  const availableCredit = usage.creditRemainingUsd + usage.creditsUsd;
  if (safeMaxOverage === 0 && usage.allowanceUsd > 0 && availableCredit <= safeReserve) {
    return {
      ok: false,
      reason: `InstaBox included credit low ($${availableCredit.toFixed(2)} left <= $${safeReserve.toFixed(2)} reserve); refusing unapproved overage`,
    };
  }
  return { ok: true, reason: null };
}

export async function readUsage({ run = instaboxRun, signal } = {}) {
  const r = await run(["usage", "--json"], { signal });
  if (!r.ok) return { ok: false, error: (r.err || r.out || `instabox usage exit ${r.code}`).slice(0, 200) };
  const parsed = parseUsage(parseInstaboxJson(r.out));
  if (!parsed) return { ok: false, error: `instabox usage returned invalid JSON: ${r.out.slice(0, 120)}` };
  return { ok: true, usage: parsed };
}

export async function listSandboxes({ run = instaboxRun, signal } = {}) {
  const r = await run(["ls", "--json"], { signal });
  if (!r.ok) throw new Error((r.err || r.out || `instabox ls exit ${r.code}`).slice(0, 200));
  const raw = parseInstaboxJson(r.out);
  const items = Array.isArray(raw) ? raw : Array.isArray(raw?.sandboxes) ? raw.sandboxes : [];
  return items.map((s) => ({
    id: s.id,
    name: s.name ?? "",
    state: String(s.state ?? s.status ?? "?").toLowerCase(),
    vcpus: Number(s.vcpus ?? s.spec?.vcpus ?? 0),
    memMiB: Number(s.memMiB ?? s.spec?.memMiB ?? 0),
    autoSuspendAfterSeconds: Number(s.autoSuspendAfterSeconds ?? 0),
    createdAt: s.createdAt ?? null,
  }));
}

export async function listSnapshots({ run = instaboxRun, signal } = {}) {
  const r = await run(["snapshot", "ls", "--json"], { signal });
  if (!r.ok) throw new Error((r.err || r.out || `instabox snapshot ls exit ${r.code}`).slice(0, 200));
  const raw = parseInstaboxJson(r.out);
  return Array.isArray(raw) ? raw : Array.isArray(raw?.snapshots) ? raw.snapshots : [];
}

/** Pause a sandbox to $0/h idle (preserves memory & disk for instant resume). */
export async function suspendSandbox({ id, run = instaboxRun }) {
  const r = await run(["suspend", id]);
  return { ok: r.ok, out: (r.out || r.err).slice(0, 200) };
}

/** Resume a paused sandbox. */
export async function resumeSandbox({ id, run = instaboxRun }) {
  const r = await run(["resume", id]);
  return { ok: r.ok, out: (r.out || r.err).slice(0, 200) };
}

/** Delete a sandbox and confirm it is gone from `instabox ls`. Returns { gone, out }. */
export async function deleteSandbox({ id, run = instaboxRun }) {
  const d = await run(["rm", id, "--yes"]);
  try {
    const left = await listSandboxes({ run });
    const still = left.find((s) => s.id === id || s.name === id);
    return { gone: !still, out: still ? `still listed (${still.state})` : (d.out || "deleted").slice(0, 160) };
  } catch (e) {
    return { gone: false, out: `rm exit ${d.code}; ls failed: ${e.message}` };
  }
}

/** Fire-and-forget delete that outlives this process (second Ctrl-C). */
export function deleteSandboxDetached(id, bin) {
  assertCloudAllowed("instabox", `rm ${id}`);
  const resolvedBin = bin === undefined ? findInstabox() : bin;
  if (!resolvedBin || !id) return;
  const apiKey = resolveInstaboxApiKey();
  const child = spawn(resolvedBin, ["rm", id, "--yes"], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: {
      ...process.env,
      ...(apiKey ? { INSTABOX_API_KEY: apiKey } : {}),
      INSTABOX_NO_UPDATE_CHECK: "1",
      INSTABOX_NO_TELEMETRY: "1",
      INSTABOX_QUIET: "1",
    },
  });
  child.unref();
}

export const INSTABOX_SNAPSHOT_MAX_AGE_MS = 5000;

/**
 * Open an InstaBox sandbox for one compute job:
 *   1. Live `instabox usage --json` (or fresh placement snapshot < 5s) + `instaboxGuard`.
 *   2. `instabox create --name pool-<tag> --snapshot t3os-base --vcpus N --mem-mib M --auto-suspend 10m --json`
 *      (falls back to `--template universal` if the snapshot is missing or fails to boot).
 */
export async function openInstabox({
  need,
  id,
  run = instaboxRun,
  now = () => Date.now(),
  signal,
  log = () => {},
  snapshot = configuredInstaboxSnapshot() || INSTABOX_DEFAULT_SNAPSHOT,
  autoSuspend = configuredInstaboxAutoSuspend() || INSTABOX_AUTO_SUSPEND,
  instaboxSnapshot = null,
  snapshotMaxAgeMs = INSTABOX_SNAPSHOT_MAX_AGE_MS,
}) {
  const snapAgeMs = instaboxSnapshot && Number.isFinite(Number(instaboxSnapshot.readAtMs)) ? now() - Number(instaboxSnapshot.readAtMs) : NaN;
  const freshSnap = Boolean(instaboxSnapshot?.usage && Number.isFinite(snapAgeMs) && snapAgeMs >= 0 && snapAgeMs <= snapshotMaxAgeMs);
  const u = freshSnap ? { ok: true, usage: instaboxSnapshot.usage } : await readUsage({ run, signal });
  if (!u.ok) return { ok: false, reason: `instabox usage unreadable: ${u.error}` };
  const spec = instaboxSpecFor(need, u.usage);
  const g = instaboxGuard(u.usage, { spec });
  if (!g.ok) return { ok: false, reason: g.reason };

  const tag = String(id || Math.random().toString(16).slice(2, 10)).replace(/^cj-/, "");
  const name = `${INSTABOX_POOL_PREFIX}${tag}`;
  const t0 = performance.now();

  const create = async (fromSnap) => {
    const args = [
      "create",
      "--name", name,
      ...(fromSnap
        ? ["--snapshot", fromSnap]
        : ["--template", INSTABOX_DEFAULT_TEMPLATE, "--vcpus", String(spec.vcpus), "--mem-mib", String(spec.memMiB)]),
      "--auto-suspend", String(autoSuspend),
      "--json",
    ];
    const r = await run(args, { signal });
    const parsed = parseInstaboxJson(r.out);
    if (r.ok && parsed?.id) return { ok: true, sandbox: { id: parsed.id, name: parsed.name || name } };
    if (parsed?.id) await deleteSandbox({ id: parsed.id, run });
    return { ok: false, why: (r.err || r.out || `exit ${r.code}`).slice(-200) };
  };

  let from = snapshot && snapshot !== "none" ? snapshot : null;
  let c = await create(from);
  if (!c.ok && from && !signal?.aborted) {
    log(`instabox: snapshot ${from} did not boot (${c.why.replace(/\s+/g, " ").slice(0, 120)}); falling back to template ${INSTABOX_DEFAULT_TEMPLATE}`);
    from = null;
    c = await create(null);
  }
  if (!c.ok) return { ok: false, reason: `instabox create failed: ${c.why}` };

  log(`instabox: ${spec.vcpus} vCPU/${spec.ramGb} GB VM ${c.sandbox.id} (${c.sandbox.name}${from ? `, snapshot:${from}` : `, template:${INSTABOX_DEFAULT_TEMPLATE}`}) ready in ${((performance.now() - t0) / 1000).toFixed(1)} s, auto-suspend ${autoSuspend}`);
  return { ok: true, sandbox: c.sandbox, spec, usage: u.usage, from, autoSuspend };
}

/** For `compute status` and `compute cost`. Never throws. */
export async function probeInstabox({ run = instaboxRun, bin = findInstabox() } = {}) {
  if (!bin) return { available: false, error: "instabox CLI not installed on this machine" };
  const [u, list] = await Promise.all([readUsage({ run }), listSandboxes({ run }).catch((e) => ({ error: e.message }))]);
  if (!u.ok) return { available: false, error: u.error };
  const spec = instaboxSpecFor({ ramGb: 2 }, u.usage);
  const g = instaboxGuard(u.usage, { spec });
  return {
    available: true,
    ...u.usage,
    usage: u.usage,
    sandboxes: Array.isArray(list) ? list : [],
    listError: list.error ?? null,
    guard: g,
    spec,
    snapshot: configuredInstaboxSnapshot() || INSTABOX_DEFAULT_SNAPSHOT,
    autoSuspend: configuredInstaboxAutoSuspend() || INSTABOX_AUTO_SUSPEND,
  };
}

/** One line for `compute status` / `compute cost`. */
export function instaboxLine(p) {
  if (!p) return "InstaBox: not probed";
  if (!p.available) return `InstaBox: ${p.error}`;
  const credit = Number(p.creditRemainingUsd ?? 0) + Number(p.creditsUsd ?? 0);
  const running = (p.sandboxes || []).filter((s) => s.state === "running").length;
  const paused = (p.sandboxes || []).filter((s) => s.state === "suspended" || s.state === "paused").length;
  return `InstaBox (${p.tier || "plan"}): $${credit.toFixed(2)} credit left ($${Number(p.costUsd ?? 0).toFixed(2)} used, $${Number(p.overageUsd ?? 0).toFixed(2)} overage) | ${running} running, ${paused} paused ($0/h) | default snapshot:${p.snapshot || INSTABOX_DEFAULT_SNAPSHOT}${p.guard?.ok ? "" : ` | REFUSING: ${p.guard?.reason}`}`;
}
