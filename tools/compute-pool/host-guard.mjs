// Hand-dialable OS resource ceilings (Layer 1), live-load spillover policy (Layer 2), and real 48 h measurement collector.
//
// Every threshold (CPU hard-cap %, RAM cap %, spillover CPU/RAM %, thread ratio %, normalizer mode, pinnedLocal) comes
// from ~/.compute-fleet/guard-policy.json (synced live from Fleet Hub /api/guard-policy over WebSocket or `compute guard set`),
// with fallback defaults used only before any policy has been dialed.
//
// Shared by:
//   - supervise.mjs + win-supervise.exe (Windows Job Object hard CPU/RAM/priority/I/O ceiling)
//   - vps-guard.mjs + remote.mjs + compute-worker.mjs (Linux systemd cgroup v2 CPUQuota / MemoryHigh / IOWeight)
//   - compute-daemon.mjs (writes host-load.json every 1 s, syncs guard-policy.json over WS, pushes live measurements)
//   - hook.ts + compute/tools/cloud-route.ts + place.mjs (spills OS-agnostic work when host crosses dialed thresholds)
//   - ~/.compute-fleet/cmd-history.jsonl (logs os-clamp, spillover, os-normalize, and env-failure rows cleanly)
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { computeStateDir, statePath } from "./state-dir.mjs";

export const WIN_CPU_CAP_PCT = 70;
export const WIN_RAM_CAP_PCT = 60;
export const LINUX_CPU_CAP_PCT = 70;
export const LINUX_MEM_HIGH_PCT = 75;
export const LINUX_IO_WEIGHT = 50;
export const PARALLELISM_CORE_RATIO = 0.6;
export const SPILL_CPU_PCT = 70;
export const SPILL_RAM_PCT = 75;
export const HOST_LOAD_STALE_MS = 15_000;
export const HOST_LOAD_STATE = "host-load.json";
export const GUARD_POLICY_STATE = "guard-policy.json";
export const GUARD_CALIBRATION_STATE = "guard-calibration.json";
export const GUARD_NORMALIZER_MODES = ["off", "log-only", "active"];

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

function envPct(env, key, fallback, lo, hi) {
  const raw = env?.[key];
  if (raw == null || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? clamp(Math.round(n), lo, hi) : fallback;
}

/** Built-in baseline dials before the owner customizes them on the hub or CLI. */
export function defaultHostDials(host = "pc") {
  if (host === "pc") return { cpuCapPct: WIN_CPU_CAP_PCT, ramCapPct: WIN_RAM_CAP_PCT, spillCpuPct: SPILL_CPU_PCT, spillRamPct: SPILL_RAM_PCT, threadCapPct: Math.round(PARALLELISM_CORE_RATIO * 100) };
  if (host === "cloud") return { cpuCapPct: LINUX_CPU_CAP_PCT, ramCapPct: LINUX_MEM_HIGH_PCT, spillCpuPct: 100, spillRamPct: 100, threadCapPct: Math.round(PARALLELISM_CORE_RATIO * 100) };
  return { cpuCapPct: LINUX_CPU_CAP_PCT, ramCapPct: LINUX_MEM_HIGH_PCT, spillCpuPct: SPILL_CPU_PCT, spillRamPct: SPILL_RAM_PCT, threadCapPct: Math.round(PARALLELISM_CORE_RATIO * 100) };
}

/** Default GuardPolicy: OS normalizer starts in "active" mode so paths & commands remap invisibly across OSes (toggleable to log-only/off on the hub). */
export function defaultGuardPolicy() {
  return {
    normalizerMode: "active",
    hosts: {
      pc: defaultHostDials("pc"),
      vps: defaultHostDials("vps"),
      cloud-box: defaultHostDials("cloud-box"),
      cloud: defaultHostDials("cloud"),
    },
    pinnedLocal: [],
    updatedAt: new Date(0).toISOString(),
  };
}

/** Reads ~/.compute-fleet/guard-policy.json merged over defaults. Never throws, <0.2 ms. */
export function readGuardPolicy(file = process.env.COMPUTE_GUARD_POLICY_FILE || statePath(GUARD_POLICY_STATE)) {
  const base = defaultGuardPolicy();
  try {
    if (!existsSync(file)) return base;
    const raw = JSON.parse(readFileSync(file, "utf8"));
    if (!raw || typeof raw !== "object") return base;
    const mode = GUARD_NORMALIZER_MODES.includes(raw.normalizerMode) ? raw.normalizerMode : base.normalizerMode;
    const hosts = { ...base.hosts };
    if (raw.hosts && typeof raw.hosts === "object") {
      for (const [k, v] of Object.entries(raw.hosts)) {
        if (!v || typeof v !== "object") continue;
        const fb = hosts[k] ?? defaultHostDials(k);
        hosts[k] = {
          cpuCapPct: clamp(Math.round(Number(v.cpuCapPct ?? fb.cpuCapPct)), 30, 100),
          ramCapPct: clamp(Math.round(Number(v.ramCapPct ?? fb.ramCapPct)), 30, 100),
          spillCpuPct: clamp(Math.round(Number(v.spillCpuPct ?? fb.spillCpuPct)), 40, 100),
          spillRamPct: clamp(Math.round(Number(v.spillRamPct ?? fb.spillRamPct)), 40, 100),
          threadCapPct: clamp(Math.round(Number(v.threadCapPct ?? fb.threadCapPct)), 25, 100),
        };
      }
    }
    const pinnedLocal = Array.isArray(raw.pinnedLocal)
      ? [...new Set(raw.pinnedLocal.map((x) => String(x ?? "").trim()).filter(Boolean))]
      : [];
    return { normalizerMode: mode, hosts, pinnedLocal, updatedAt: String(raw.updatedAt ?? base.updatedAt) };
  } catch {
    return base;
  }
}

/** Atomically persists GuardPolicy to ~/.compute-fleet/guard-policy.json. */
export function writeGuardPolicy(policy, file = process.env.COMPUTE_GUARD_POLICY_FILE || statePath(GUARD_POLICY_STATE)) {
  const merged = {
    ...defaultGuardPolicy(),
    ...policy,
    hosts: { ...defaultGuardPolicy().hosts, ...(policy?.hosts ?? {}) },
    pinnedLocal: Array.isArray(policy?.pinnedLocal) ? [...new Set(policy.pinnedLocal.map((x) => String(x ?? "").trim()).filter(Boolean))] : [],
    updatedAt: policy?.updatedAt || new Date().toISOString(),
  };
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(merged, null, 2) + "\n");
    renameSync(tmp, file);
  } catch {}
  return merged;
}

/** Host key for the local machine: "pc" on Windows, "vps" on build-box, else hostname lowercase. */
export function localHostKey(platform = process.platform, hostname = os.hostname()) {
  if (platform === "win32") return "pc";
  const h = String(hostname || "").toLowerCase();
  if (h.includes("cloud-box")) return "cloud-box";
  return "vps";
}

/** Resolved hand dials for `hostKey` (e.g. "pc", "vps", "cloud-box", "fleet:worker-east", "cloud"). */
export function dialsForHost(hostKey = localHostKey(), policy = null) {
  const p = policy ?? readGuardPolicy();
  const k = String(hostKey || "pc").toLowerCase();
  if (p.hosts?.[k]) return p.hosts[k];
  if (k.startsWith("fleet:")) {
    const bare = k.slice(6);
    if (p.hosts?.[bare]) return p.hosts[bare];
    if (p.hosts?.cloud-box) return p.hosts.cloud-box;
  }
  return defaultHostDials(k);
}

/** Active OS normalizer mode: env COMPUTE_NORMALIZER_MODE overrides policy; defaults to "active". */
export function normalizerMode(policy = null, env = process.env) {
  const raw = env?.COMPUTE_NORMALIZER_MODE;
  if (raw && GUARD_NORMALIZER_MODES.includes(raw)) return raw;
  const p = policy ?? readGuardPolicy();
  return GUARD_NORMALIZER_MODES.includes(p?.normalizerMode) ? p.normalizerMode : "active";
}

/** True when `cmd` matches any user-pinned local entry in GuardPolicy.pinnedLocal. */
export function isPinnedLocal(cmd, policy = null) {
  const p = policy ?? readGuardPolicy();
  if (!p?.pinnedLocal?.length) return false;
  const s = String(cmd ?? "").trim().toLowerCase();
  if (!s) return false;
  return p.pinnedLocal.some((pin) => {
    const q = pin.trim().toLowerCase();
    return q && (s === q || s.startsWith(`${q} `) || s.includes(q));
  });
}

/** Max compiler/runtime worker threads for a host with `cores` logical CPUs (scaled by dialed threadCapPct, min 1). */
export function parallelismJobs(cores = os.cpus().length, ratio = PARALLELISM_CORE_RATIO) {
  const n = Number(cores);
  if (!Number.isFinite(n) || n <= 1) return 1;
  return Math.max(1, Math.floor(n * ratio));
}

/**
 * Env overrides capping Rust, Rayon, OpenMP, ONNX Runtime, CMake, and Make to the dialed threadCapPct of host cores.
 * Respects any caller-supplied lower limit; threadCapPct === 100 or COMPUTE_UNCAP_THREADS=1 leaves threads uncapped.
 */
export function parallelismEnv(cores = os.cpus().length, baseEnv = process.env, { hostKey = localHostKey(), policy = null } = {}) {
  if (baseEnv?.COMPUTE_UNCAP_THREADS === "1") return {};
  const dials = dialsForHost(hostKey, policy);
  if (dials.threadCapPct >= 100) return {};
  const cap = parallelismJobs(cores, dials.threadCapPct / 100);
  const s = String(cap);
  const out = {};
  for (const key of [
    "CARGO_BUILD_JOBS",
    "RAYON_NUM_THREADS",
    "OMP_NUM_THREADS",
    "ORT_NUM_THREADS",
    "CMAKE_BUILD_PARALLEL_LEVEL",
  ]) {
    const cur = Number(baseEnv?.[key]);
    if (!Number.isFinite(cur) || cur <= 0 || cur > cap) out[key] = s;
  }
  const mf = String(baseEnv?.MAKEFLAGS ?? "").trim();
  const m = /(?:^|\s)-j\s*(\d+)\b/.exec(mf);
  if (!m) out.MAKEFLAGS = mf ? `${mf} -j${cap}` : `-j${cap}`;
  else if (Number(m[1]) > cap) out.MAKEFLAGS = mf.replace(/(^|\s)-j\s*\d+\b/, `$1-j${cap}`);
  return out;
}

/** POSIX shell snippet exporting the dialed threadCapPct caps on a remote Linux host (computed from its own nproc). */
export function linuxParallelismSnippet(ratioPct = null) {
  const pct = ratioPct ?? dialsForHost("cloud").threadCapPct;
  if (pct >= 100) return ": # thread cap dial at 100% (uncapped)";
  return [
    `_cw_n=$(nproc 2>/dev/null || echo 2); _cw_j=$(( _cw_n * ${Math.round(pct)} / 100 )); [ "$_cw_j" -lt 1 ] && _cw_j=1`,
    `for _cw_v in CARGO_BUILD_JOBS RAYON_NUM_THREADS OMP_NUM_THREADS ORT_NUM_THREADS CMAKE_BUILD_PARALLEL_LEVEL; do eval "_cw_cur=\\\${$_cw_v:-}"; case "$_cw_cur" in ''|*[!0-9]*) export "$_cw_v=$_cw_j";; *) [ "$_cw_cur" -gt "$_cw_j" ] && export "$_cw_v=$_cw_j";; esac; done`,
    `case " \${MAKEFLAGS:-} " in *" -j"*) ;; *) export MAKEFLAGS="\${MAKEFLAGS:+\$MAKEFLAGS }-j$_cw_j";; esac`,
  ].join("\n");
}

/** Windows Job Object hard RAM cap in MB (from dialed ramCapPct; 100 = uncapped -> 0). */
export function winRamCapMb(totalBytes = os.totalmem(), pct = WIN_RAM_CAP_PCT) {
  if (pct >= 100) return 0;
  const bytes = Number(totalBytes);
  if (!Number.isFinite(bytes) || bytes <= 0) return 4096;
  return Math.max(512, Math.floor((bytes / (1024 * 1024)) * (clamp(pct, 20, 99) / 100)));
}

/**
 * Resolved Windows Job Object ceiling for local compute jobs on the local Windows PC.
 * Reads dialed values from guard-policy.json (env COMPUTE_WIN_CPU_CAP_PCT / COMPUTE_WIN_RAM_CAP_PCT override).
 * Returns null only when COMPUTE_WIN_UNCAP=1 or both dials are at 100% with normal prio/IO (the default).
 */
export function winJobLimits({ totalBytes = os.totalmem(), env = process.env, policy = null } = {}) {
  if (env?.COMPUTE_WIN_UNCAP === "1") return null;
  const dials = dialsForHost("pc", policy);
  const cpuPct = envPct(env, "COMPUTE_WIN_CPU_CAP_PCT", dials.cpuCapPct, 10, 100);
  const ramPct = envPct(env, "COMPUTE_WIN_RAM_CAP_PCT", dials.ramCapPct, 20, 100);
  return {
    cpuPct,
    ramMb: winRamCapMb(totalBytes, ramPct),
    // Work that runs gets Normal priority and I/O so it finishes instead of crawling; the cap and placement are the one
    // budget (2026-12-21: BELOW_NORMAL by default starved gates on a busy PC, and they were rerun). Opt back in per run.
    belowNormal: env?.COMPUTE_WIN_BELOW_NORMAL === "1",
    bgIo: env?.COMPUTE_WIN_BG_IO === "1",
  };
}

/** systemd CPUQuota percentage for a Linux host with `cores` CPUs (per-core percentage: 70% of 8c = 560%). */
export function linuxCpuQuotaPct(cores = os.cpus().length, pct = LINUX_CPU_CAP_PCT) {
  const n = Math.max(1, Number(cores) || 1);
  return Math.max(10, Math.round(n * clamp(Number(pct) || LINUX_CPU_CAP_PCT, 10, 100)));
}

/** Resolved Linux cgroup v2 resource ceiling for agent/worker slices (reads guard-policy.json dials). */
export function linuxSliceCeiling({ cores = os.cpus().length, env = process.env, hostKey = "vps", policy = null } = {}) {
  const dials = dialsForHost(hostKey, policy);
  const cpuPct = envPct(env, "COMPUTE_LINUX_CPU_CAP_PCT", dials.cpuCapPct, 10, 100);
  const memHighPct = envPct(env, "COMPUTE_LINUX_MEM_HIGH_PCT", dials.ramCapPct, 30, 100);
  const ioWeight = envPct(env, "COMPUTE_LINUX_IO_WEIGHT", LINUX_IO_WEIGHT, 1, 10000);
  return {
    cpuPct,
    cpuQuotaPct: cpuPct >= 100 ? null : linuxCpuQuotaPct(cores, cpuPct),
    memHighPct: memHighPct >= 100 ? null : memHighPct,
    ioWeight,
  };
}

/** Atomically writes the live host load snapshot (written by compute-daemon on both Windows and Linux). */
export function writeHostLoad(sample, file = statePath(HOST_LOAD_STATE), policy = null) {
  const hostKey = sample?.hostKey ?? localHostKey(sample?.platform ?? process.platform, sample?.host ?? os.hostname());
  const dials = dialsForHost(hostKey, policy);
  const cpuPct = sample?.cpuPct == null ? null : Math.round(Number(sample.cpuPct));
  const ramUsedPct = sample?.ramUsedPct == null ? null : Math.round(Number(sample.ramUsedPct));
  const reasons = [];
  if (dials.spillCpuPct < 100 && cpuPct != null && cpuPct >= dials.spillCpuPct) reasons.push(`host CPU ${cpuPct}% >= ${dials.spillCpuPct}%`);
  if (dials.spillRamPct < 100 && ramUsedPct != null && ramUsedPct >= dials.spillRamPct) reasons.push(`host RAM ${ramUsedPct}% >= ${dials.spillRamPct}%`);
  const payload = {
    at: sample?.at ?? Date.now(),
    host: sample?.host ?? os.hostname(),
    hostKey,
    platform: sample?.platform ?? process.platform,
    cores: sample?.cores ?? os.cpus().length,
    cpuPct,
    ramUsedPct,
    ramFreeGb: sample?.ramFreeGb ?? null,
    ramTotalGb: sample?.ramTotalGb ?? null,
    wakeP99Ms: sample?.wakeP99Ms ?? null,
    droppedFrames: sample?.droppedFrames ?? null,
    enforcedCpuCapPct: dials.cpuCapPct,
    enforcedRamCapMb: (sample?.platform ?? process.platform) === "win32" ? winRamCapMb(os.totalmem(), dials.ramCapPct) : null,
    overloaded: reasons.length > 0,
    reason: reasons.length ? reasons.join("; ") : null,
  };
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(payload));
    renameSync(tmp, file);
  } catch {}
  return payload;
}

/** Reads host-load.json if fresh (<= HOST_LOAD_STALE_MS), else null. Never throws, <0.2 ms. */
export function readHostLoad(file = statePath(HOST_LOAD_STATE), now = Date.now()) {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    if (!raw || typeof raw.at !== "number" || now - raw.at > HOST_LOAD_STALE_MS) return null;
    return raw;
  } catch {
    return null;
  }
}

/** Why local host load should spill OS-agnostic commands off-host now (respects dialed spillCpuPct/spillRamPct), else null. */
export function hostOverloaded(loadOrFile = statePath(HOST_LOAD_STATE), now = Date.now(), policy = null) {
  const data = typeof loadOrFile === "string" ? readHostLoad(loadOrFile, now) : loadOrFile;
  if (!data) return null;
  if (typeof data.at === "number" && now - data.at > HOST_LOAD_STALE_MS) return null;
  const dials = dialsForHost(data.hostKey ?? localHostKey(data.platform, data.host), policy);
  const reasons = [];
  if (dials.spillCpuPct < 100 && data.cpuPct != null && data.cpuPct >= dials.spillCpuPct) reasons.push(`host CPU ${data.cpuPct}% >= ${dials.spillCpuPct}%`);
  if (dials.spillRamPct < 100 && data.ramUsedPct != null && data.ramUsedPct >= dials.spillRamPct) reasons.push(`host RAM ${data.ramUsedPct}% >= ${dials.spillRamPct}%`);
  return reasons.length ? reasons.join("; ") : null;
}

/**
 * Appends a structured guard event row to ~/.compute-fleet/cmd-history.jsonl.
 * The ledger skips these audit rows. The routing hook uses local OS-clamp
 * measurements when the supervisor reported both user and kernel CPU time.
 */
export function logGuardEvent(ev, file = process.env.COMPUTE_CMD_HISTORY || process.env.CC_CMD_HISTORY || statePath("cmd-history.jsonl")) {
  if (!file || file === "off") return null;
  const row = {
    v: 2,
    ts: new Date().toISOString(),
    src: "compute-guard",
    event: ev.event, // "os-clamp" | "spillover" | "os-normalize" | "env-failure"
    host: ev.host ?? os.hostname().toLowerCase(),
    platform: ev.platform ?? process.platform,
    repo: ev.repo ?? null,
    cwd: ev.cwd ?? null,
    cmd: String(ev.cmd ?? "").slice(0, 300),
    ...(ev.normalizedCmd ? { normalizedCmd: String(ev.normalizedCmd).slice(0, 300) } : {}),
    ...(ev.changes?.length ? { changes: ev.changes } : {}),
    ...(ev.mode ? { mode: ev.mode } : {}),
    place: ev.place ?? null,
    reason: ev.reason ?? null,
    ...(ev.limits ? { limits: ev.limits } : {}),
    ...(Number.isFinite(ev.userS) && Number.isFinite(ev.kernelS)
      ? { userS: ev.userS, kernelS: ev.kernelS, procs: ev.procs } : {}),
    ...(ev.hostLoad ? { hostLoad: ev.hostLoad } : {}),
    ...(ev.wallMs != null ? { wallMs: Math.round(Number(ev.wallMs) * 10) / 10 } : {}),
    ...(ev.exit != null ? { exit: Number(ev.exit) } : {}),
  };
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(row)}\n`);
  } catch {}
  return row;
}

function readJsonlSince(file, cutoffMs) {
  if (!existsSync(file)) return [];
  const rows = [];
  let fd = null;
  try {
    fd = openSync(file, "r");
    const size = fstatSync(fd).size;
    if (size <= 0) return rows;
    // Read backwards from EOF in 64 KB chunks so append-only logs (e.g. 34 MB cmd-history.jsonl)
    // only touch the recent tail instead of scanning the entire file on every call.
    const CHUNK = 64 * 1024;
    const buf = Buffer.allocUnsafe(CHUNK);
    let pos = size;
    let carry = "";
    let olderStreak = 0;
    const OLDER_GRACE = 64;
    while (pos > 0) {
      const len = Math.min(CHUNK, pos);
      pos -= len;
      const bytesRead = readSync(fd, buf, 0, len, pos);
      const chunkStr = buf.toString("utf8", 0, bytesRead) + carry;
      const parts = chunkStr.split(/\r?\n/);
      carry = pos > 0 ? parts.shift() || "" : "";
      for (let i = parts.length - 1; i >= 0; i--) {
        const line = parts[i];
        if (!line || !line.startsWith("{")) continue;
        try {
          const r = JSON.parse(line);
          const t = Date.parse(r.ts || r.t || "");
          if (!Number.isFinite(t)) continue;
          if (t >= cutoffMs) {
            rows.push(r);
            olderStreak = 0;
          } else if (++olderStreak >= OLDER_GRACE) {
            pos = 0;
            carry = "";
            break;
          }
        } catch {}
      }
    }
    if (carry && carry.startsWith("{")) {
      try {
        const r = JSON.parse(carry);
        const t = Date.parse(r.ts || r.t || "");
        if (Number.isFinite(t) && t >= cutoffMs) rows.push(r);
      } catch {}
    }
    rows.reverse();
  } catch {} finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
  return rows;
}

const pctile = (arr, p) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor(s.length * p))]);
};

/**
 * Builds a real GuardMetricsSnapshot from this machine's ledger.jsonl, cmd-history.jsonl, host-load.json,
 * and guard-calibration.json (last `windowHours` hours, default 48 h).
 */
export function collectGuardMetrics({ windowHours = 48, dir = computeStateDir(), nowMs = Date.now(), hostLoad = undefined, calibration = undefined } = {}) {
  const cutoff = nowMs - windowHours * 3600_000;
  const ledger = readJsonlSince(path.join(dir, "ledger.jsonl"), cutoff);
  const history = readJsonlSince(path.join(dir, "cmd-history.jsonl"), cutoff);

  const byPlaceMap = new Map();
  let envFailCount = 0;
  for (const r of ledger) {
    const cls = String(r.place || "?").split(":")[0];
    let b = byPlaceMap.get(cls);
    if (!b) {
      b = { place: cls, jobs: 0, failed: 0, envFailed: 0, syncMs: [], wallMs: [] };
      byPlaceMap.set(cls, b);
    }
    b.jobs++;
    if (r.exit != null && r.exit !== 0) b.failed++;
    if (r.exit === 69 || r.exit === 126 || r.exit === 127) {
      b.envFailed++;
      envFailCount++;
    }
    if (r.split?.syncMs != null && Number.isFinite(Number(r.split.syncMs))) b.syncMs.push(Number(r.split.syncMs));
    if (r.wallMs != null && Number.isFinite(Number(r.wallMs))) b.wallMs.push(Number(r.wallMs));
  }
  const byPlace = [...byPlaceMap.values()]
    .map((b) => ({
      place: b.place,
      jobs: b.jobs,
      failed: b.failed,
      envFailed: b.envFailed,
      syncP50Ms: pctile(b.syncMs, 0.5),
      wallP50Ms: pctile(b.wallMs, 0.5),
      wallP95Ms: pctile(b.wallMs, 0.95),
    }))
    .sort((a, b) => b.jobs - a.jobs);

  let clampedCount = 0;
  let spilledCount = 0;
  let normalizedCount = 0;
  const audit = [];
  for (const h of history) {
    if (h.src !== "compute-guard") continue;
    if (h.event === "os-clamp") clampedCount++;
    else if (h.event === "spillover") spilledCount++;
    else if (h.event === "os-normalize") normalizedCount++;
    audit.push({
      ts: h.ts,
      event: h.event,
      host: h.host || "?",
      place: h.place || "?",
      cmd: String(h.cmd || "").slice(0, 180),
      normalizedCmd: h.normalizedCmd ?? null,
      changes: Array.isArray(h.changes) ? h.changes : undefined,
      reason: h.reason ?? null,
      wallMs: h.wallMs ?? null,
      exit: h.exit ?? null,
    });
  }
  for (const r of ledger) {
    if (r.exit === 69 || r.exit === 126 || r.exit === 127) {
      audit.push({
        ts: r.ts,
        event: "env-failure",
        host: r.host || "?",
        place: String(r.place || "?"),
        cmd: String(r.cmd || "").slice(0, 180),
        reason: r.exit === 127 ? "command not found (exit 127)" : r.exit === 126 ? "not executable (exit 126)" : "pool unavailable (exit 69)",
        wallMs: r.wallMs ?? null,
        exit: r.exit,
      });
    }
  }
  audit.sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));

  const hl = hostLoad !== undefined ? hostLoad : readHostLoad(path.join(dir, HOST_LOAD_STATE), nowMs);
  const hostLoads = {};
  if (hl) {
    hostLoads[hl.hostKey || localHostKey(hl.platform, hl.host)] = {
      host: hl.host,
      platform: hl.platform,
      cores: hl.cores,
      cpuPct: hl.cpuPct,
      ramUsedPct: hl.ramUsedPct,
      wakeP99Ms: hl.wakeP99Ms ?? null,
      droppedFrames: hl.droppedFrames ?? null,
      enforcedCpuCapPct: hl.enforcedCpuCapPct ?? null,
      enforcedRamCapMb: hl.enforcedRamCapMb ?? null,
      at: hl.at,
    };
  }

  let cal = calibration;
  if (cal === undefined) {
    try {
      const f = path.join(dir, GUARD_CALIBRATION_STATE);
      if (existsSync(f)) cal = JSON.parse(readFileSync(f, "utf8"));
    } catch {}
  }

  return {
    updatedAt: new Date(nowMs).toISOString(),
    windowHours,
    totalJobs: ledger.length,
    clampedCount,
    spilledCount,
    normalizedCount,
    envFailCount,
    hostLoads,
    byPlace,
    recentAudit: audit.slice(0, 40),
    calibration: cal ?? null,
  };
}
