// Unified placement engine — the SINGLE source of truth for placing jobs, door runners, and T3 threads across the fleet.
//
// All placement decisions live here (compute) and read real live CPU/RAM/GPU/disk/game-host-headroom telemetry across
// the local PC, the Linux game host, and enrolled Linux fleet nodes. Other repos (door, hq, T3) delegate here instead
// of duplicating host-picking or runner-ranking logic.
//
// Targets:
//   - Linux servers (game host and fleet nodes): target <= 80% effective CPU utilization, hard-reject >= 92% CPU.
//   - Game host: always reserves live game headroom (from hostSplit or 2.5 cores fallback) + 1 core for wakeups.
//   - Local PC: Windows / GPU / local-port work stays here; Linux/headless work routes to the least-loaded eligible
//     Linux machine (never leaving a fleet server idle while the PC or game host runs hot).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { colabDoorFirst } from "./colab-runner.mjs";
import { hostShareVerdict } from "./host-share.mjs";
import { HARD_CPU_PCT, SPILL_CPU_PCT } from "./host-guard.mjs";
import { GAME_HOST, machineName } from "./machines.mjs";
import { nodeOs, parseNeed } from "./place.mjs";

export const TARGET_CPU_PCT = SPILL_CPU_PCT; // 80% target ceiling
export const MAX_CPU_PCT = HARD_CPU_PCT;     // 92% hard ceiling (never place onto a box >= 92%)
export const FLEET_LOAD_MAX_AGE_MS = 180_000;
export const DEFAULT_GAME_RESERVE_CORES = 2.5;

export const fleetLoadFile = () => path.join(process.env.COMPUTE_STATE_DIR || path.join(os.homedir(), ".compute-fleet"), "fleet-load.json");

// ---------- Door runner placement (single source of truth; door delegates here) ----------

/**
 * Free cores for one fleet-load.json runner row, or null if unreachable/unknown.
 * Uses free cores (cores * free fraction), never raw busy %, so a 4-core Boat box at 0% busy
 * (4 free cores) never outranks a 12-core runner at 50% busy (6 free cores).
 * Any runner at >= MAX_CPU_PCT (92%) returns 0 free cores so cooler runners always win.
 */
export function freeDoorCores(row) {
  if (!row || !["up", "idle", "stopped", "ready"].includes(row.state)) return null;
  const cores = Number(row.cores);
  if (!Number.isFinite(cores) || cores <= 0) return null;
  const busy = row.doorBusyPct ?? row.busyPct;
  if (typeof busy !== "number" || !Number.isFinite(busy)) return null;
  if (busy >= MAX_CPU_PCT) return 0;
  return Number((cores * (1 - Math.max(0, Math.min(100, busy)) / 100)).toFixed(4));
}

/**
 * Orders `runners` by free door cores (highest first) using a fresh fleet-load.json.
 * Falls back to config order when explicit (DOOR_RUNNER), missing, corrupt, or stale (> maxAgeMs).
 * Ties and unknown rows preserve config order; unreachable rows sort behind known reachable ones.
 * A ready Colab session goes before all of them: its 8 cores do nothing else (`colab` is its state, a test seam).
 */
export function rankDoorRunners(runners, { colab, ...opts } = {}) {
  const r = rankByLoad(runners, opts);
  return opts.explicit ? r : { ...r, ordered: colabDoorFirst(r.ordered, colab) };
}

function rankByLoad(runners, { file = fleetLoadFile(), now = Date.now(), maxAgeMs = FLEET_LOAD_MAX_AGE_MS, explicit = false } = {}) {
  const list = Array.isArray(runners) ? runners.map(String).filter(Boolean) : [];
  if (explicit || list.length < 2) {
    return { ordered: [...list], runners: list.map((name) => ({ name, freeCores: null, state: "explicit" })), fresh: false };
  }
  let data;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return { ordered: [...list], runners: list.map((name) => ({ name, freeCores: null, state: "no-telemetry" })), fresh: false };
  }
  const stamp = typeof data?.runnersAt === "number" ? data.runnersAt : typeof data?.at === "number" ? data.at : null;
  if (stamp == null || now - stamp > maxAgeMs || !Array.isArray(data.runners)) {
    return { ordered: [...list], runners: list.map((name) => ({ name, freeCores: null, state: "stale" })), fresh: false };
  }
  const byName = new Map(data.runners.filter((r) => r?.name).map((r) => [r.name, r]));
  const scored = list.map((spec, idx) => {
    const row = byName.get(spec);
    const rowFresh = Boolean(row && (typeof row.at !== "number" || now - row.at <= maxAgeMs));
    const free = rowFresh ? freeDoorCores(row) : null;
    const bad = Boolean(rowFresh && row && ["unreachable", "missing", "error"].includes(row.state));
    return {
      spec,
      idx,
      free,
      bad,
      busyPct: rowFresh ? (row?.doorBusyPct ?? row?.busyPct ?? null) : null,
      cores: rowFresh ? (row?.cores ?? null) : null,
      state: rowFresh ? (row?.state ?? "unknown") : "stale",
    };
  });
  scored.sort((a, b) => {
    if (a.free != null && b.free != null && a.free !== b.free) return b.free - a.free;
    if (a.free != null && b.free == null) return -1;
    if (a.free == null && b.free != null) return 1;
    if (a.bad !== b.bad) return a.bad ? 1 : -1;
    return a.idx - b.idx;
  });
  return {
    ordered: scored.map((x) => x.spec),
    runners: scored.map(({ spec, free, busyPct, cores, state }) => ({ name: spec, freeCores: free, busyPct, cores, state })),
    fresh: true,
  };
}

/** Read configured door runners from ~/.door/config.json. */
export function readDoorConfigRunners(file = path.join(os.homedir(), ".door", "config.json")) {
  try {
    const cfg = JSON.parse(readFileSync(file, "utf8"));
    const list = Array.isArray(cfg.runners) ? cfg.runners : cfg.runner ? [cfg.runner] : [];
    return list.map(String).filter(Boolean);
  } catch {
    return [];
  }
}

// ---------- T3 environment links (strictly read-only from ~/.t3/userdata) ----------

/**
 * Read local T3 environmentId and active peer links (label -> environmentId) strictly read-only.
 * Never writes to statev2.sqlite.
 */
export function readT3EnvironmentLinks({ userdataDir = path.join(os.homedir(), ".t3", "userdata") } = {}) {
  let localEnvId = null;
  try {
    const f = path.join(userdataDir, "environment-id");
    if (existsSync(f)) localEnvId = readFileSync(f, "utf8").trim() || null;
  } catch {}

  const links = [];
  const dbPath = path.join(userdataDir, "statev2.sqlite");
  if (existsSync(dbPath)) {
    try {
      const out = execFileSync(
        "sqlite3",
        ["-readonly", "-json", dbPath, "SELECT environment_id, label, last_error, expires_at FROM peer_environment_links;"],
        { encoding: "utf8", timeout: 3000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
      );
      const rows = JSON.parse(out || "[]");
      const now = Date.now();
      for (const r of rows) {
        if (!r?.environment_id || !r?.label) continue;
        if (r.expires_at && Date.parse(r.expires_at) < now) continue;
        links.push({
          environmentId: String(r.environment_id),
          label: String(r.label),
          reachable: !r.last_error,
          lastError: r.last_error ?? null,
        });
      }
    } catch {}
  }
  return { localEnvId, links };
}

function findEnvLink(links, names) {
  const clean = names.map((s) => String(s || "").trim().toLowerCase()).filter(Boolean);
  for (const name of clean) {
    const exact = links.find((l) => l.label.toLowerCase() === name);
    if (exact) return exact;
  }
  for (const name of clean) {
    const partial = links.find((l) => l.label.toLowerCase().includes(name) || name.includes(l.label.toLowerCase()));
    if (partial) return partial;
  }
  return null;
}

// ---------- Unified T3 thread / worker placement across PC, game host, and fleet servers ----------

const r1 = (n) => Math.round(n * 10) / 10;

/**
 * Evaluate all eligible machines (local PC, Linux game host, and enrolled Linux fleet nodes) from real live
 * telemetry and pick the single best machine for a T3 thread or worker.
 *
 * Rules:
 *   1. Windows / GPU / local-port needs (`os=windows`, `local`, `rtx3070`, or `gpu` without a Linux GPU) stay on PC.
 *   2. Linux / headless work (`os=linux` or unspecified/`os=any`) routes to Linux servers first, picking the
 *      least-loaded eligible machine (targeting <= 80% effective CPU, hard-rejecting >= 92% CPU, and always
 *      respecting the game host's live game headroom). PC is fallback for `os=any` ONLY if all Linux servers are
 *      down or >= 92%.
 */
export function placeThread(needInput = "cpu", snap = {}) {
  const need = typeof needInput === "string" ? parseNeed(needInput) : (needInput ?? parseNeed("cpu"));
  const links = snap.t3Links?.links ?? [];
  const localEnvId = snap.t3Links?.localEnvId ?? null;
  const needWindows = need.os === "windows";
  const needLinux = need.os === "linux";
  const needLocal = Boolean(need.local || need.card);
  const reqRamGb = Number(need.ramGb) || 2;
  const reqDiskGb = Number(need.diskGb) || 0;
  const machines = [];

  // 1. Linux game host (`vps`), shared with live game servers
  const vps = snap.vps;
  const vpsHostName = snap.vpsNode?.label || machineName(GAME_HOST);
  const vpsLink = findEnvLink(links, [vpsHostName, snap.vpsNode?.hardware?.hostname, "vps"]);
  const vpsTarget = vpsLink?.label || vpsHostName;
  const vpsEnvId = vpsLink?.environmentId ?? snap.t3?.vpsEnvironmentId ?? null;
  if (vps) {
    const cores = Number(vps.cores) || 8;
    const split = vps.hostSplit;
    const gameCores = split?.gameCores != null ? Number(split.gameCores) : DEFAULT_GAME_RESERVE_CORES;
    const sysCores = split?.systemCores != null ? Number(split.systemCores) : 0.1;
    const measCores = split?.measureCores != null ? Number(split.measureCores) : 0;
    const keptCores = 1;
    const usableCores = Math.max(1, r1(cores - gameCores - measCores - sysCores - keptCores));
    const share = split ? hostShareVerdict(split, 1) : null;
    const rawCpuPct = vps.cpuPct != null ? Number(vps.cpuPct) : (vps.load1 != null ? Math.min(100, Math.round((Number(vps.load1) / cores) * 100)) : null);
    const nonGameUsed = split?.idleCores != null ? Number(split.idleCores) : (rawCpuPct != null ? Math.max(0, (rawCpuPct / 100) * cores - gameCores) : 0);
    const effectiveUtilPct = Math.min(100, Math.max(0, Math.round((nonGameUsed / usableCores) * 100)));
    const freeCores = r1(Math.max(0, usableCores - nonGameUsed));
    const ramFreeGb = vps.ramAvailGb != null ? Number(vps.ramAvailGb) : null;
    const diskFreeGb = vps.diskFreeGb != null ? Number(vps.diskFreeGb) : null;

    let skipReason = null;
    if (!vps.reachable) skipReason = `unreachable${vps.error ? ` (${vps.error})` : ""}`;
    else if (needWindows) skipReason = "runs linux, needs windows";
    else if (needLocal) skipReason = "local/PC-only need";
    else if (need.gpu) skipReason = `no GPU on ${vpsTarget}`;
    else if (vps.t3Active === false) skipReason = `T3 server not active on ${vpsTarget}`;
    else if (vpsLink && !vpsLink.reachable && !snap.t3?.tunnelUp) skipReason = `T3 link unreachable (${vpsLink.lastError ?? "tunnel down"})`;
    else if (rawCpuPct != null && rawCpuPct >= MAX_CPU_PCT) skipReason = `CPU ${rawCpuPct}% >= ${MAX_CPU_PCT}% hard ceiling`;
    else if (effectiveUtilPct >= MAX_CPU_PCT) skipReason = `non-game CPU ${effectiveUtilPct}% >= ${MAX_CPU_PCT}% hard ceiling`;
    else if (share?.full) skipReason = `game host headroom full (${share.reason})`;
    else if (ramFreeGb != null && ramFreeGb < reqRamGb + 2) skipReason = `${ramFreeGb} GB RAM free < ${reqRamGb + 2} GB needed`;
    else if (reqDiskGb > 0 && diskFreeGb != null && diskFreeGb < reqDiskGb) skipReason = `${diskFreeGb} GB disk free < ${reqDiskGb} GB needed`;

    machines.push({
      target: vpsTarget,
      place: "vps",
      os: "linux",
      environmentId: vpsEnvId,
      cores,
      usableCores,
      gameCores: r1(gameCores),
      freeCores,
      cpuPct: rawCpuPct,
      effectiveUtilPct,
      ramFreeGb,
      diskFreeGb,
      overTarget: effectiveUtilPct >= TARGET_CPU_PCT || (rawCpuPct != null && rawCpuPct >= TARGET_CPU_PCT),
      eligible: !skipReason,
      skipReason,
      tier: "linux-server",
    });
  }

  // 2. Enrolled online fleet nodes (dedicated Linux worker servers, etc.)
  const fleetNodes = (snap.fleetNodes ?? []).filter(
    (n) => n && n.id !== snap.vpsNode?.id && n.id !== "pc-sandbox" && !n.caps?.includes("pc-sandbox") && !n.caps?.includes("t3-sandbox"),
  );
  for (const n of fleetNodes) {
    const osName = nodeOs(n) ?? "linux";
    const cores = Number(n.hardware?.cores ?? n.telemetry?.cores ?? 0) || 12;
    const sliderCores = Number(n.limits?.maxCores) > 0 ? Math.min(cores, Number(n.limits.maxCores)) : cores;
    const cpuPct = n.telemetry?.cpuPct != null ? Number(n.telemetry.cpuPct) : null;
    const busyCores = cpuPct != null ? (cpuPct / 100) * cores : 0;
    const freeCores = r1(Math.max(0, sliderCores - busyCores));
    const effectiveUtilPct = cpuPct != null ? Math.min(100, Math.max(0, Math.round((busyCores / sliderCores) * 100))) : 50;
    const ramFreeGb = n.telemetry?.ramFreeGb != null ? Number(n.telemetry.ramFreeGb) : null;
    const diskFreeGb = n.telemetry?.diskFreeGb != null ? Number(n.telemetry.diskFreeGb) : null;
    const label = String(n.label || n.id);
    const link = findEnvLink(links, [label, n.hardware?.hostname, n.id]);
    const targetName = link?.label ?? label;

    let skipReason = null;
    if (!n.online) skipReason = "offline";
    else if (n.limits?.enabled === false) skipReason = "paused by owner slider";
    else if (needWindows && osName !== "windows") skipReason = `runs ${osName}, needs windows`;
    else if (needLinux && osName !== "linux") skipReason = `runs ${osName}, needs linux`;
    else if (needLocal) skipReason = "local/PC-only need";
    else if (need.gpu && (!n.hardware?.gpuName || (n.hardware?.vramTotalGb ?? 0) < (need.vramGb || 1))) skipReason = "no matching GPU";
    else if (cpuPct != null && cpuPct >= MAX_CPU_PCT) skipReason = `CPU ${cpuPct}% >= ${MAX_CPU_PCT}% hard ceiling`;
    else if (effectiveUtilPct >= MAX_CPU_PCT) skipReason = `effective CPU ${effectiveUtilPct}% >= ${MAX_CPU_PCT}% hard ceiling`;
    else if (ramFreeGb != null && ramFreeGb < reqRamGb) skipReason = `${ramFreeGb} GB RAM free < ${reqRamGb} GB needed`;
    else if (reqDiskGb > 0 && diskFreeGb != null && diskFreeGb < reqDiskGb) skipReason = `${diskFreeGb} GB disk free < ${reqDiskGb} GB needed`;

    machines.push({
      target: targetName,
      place: `fleet:${n.id}`,
      os: osName,
      environmentId: link?.environmentId ?? null,
      cores,
      usableCores: sliderCores,
      gameCores: 0,
      freeCores,
      cpuPct,
      effectiveUtilPct,
      ramFreeGb,
      diskFreeGb,
      overTarget: effectiveUtilPct >= TARGET_CPU_PCT || (cpuPct != null && cpuPct >= TARGET_CPU_PCT),
      eligible: !skipReason,
      skipReason,
      tier: osName === "linux" ? "linux-server" : "pc",
    });
  }

  // 3. Local PC (`pc`) — Windows + local GPU
  const pc = snap.pc;
  if (pc) {
    const cores = Number(pc.cores) || 24;
    const keptCores = 4;
    const usableCores = Math.max(1, cores - keptCores);
    const cpuPct = pc.cpuPct != null ? Number(pc.cpuPct) : null;
    const busyCores = cpuPct != null ? (cpuPct / 100) * cores : 0;
    const freeCores = r1(Math.max(0, usableCores - busyCores));
    const effectiveUtilPct = cpuPct != null ? Math.min(100, Math.max(0, Math.round(cpuPct))) : 50;
    const ramFreeGb = pc.ramFreeGb != null ? Number(pc.ramFreeGb) : null;
    const diskFreeGb = pc.diskFreeGb != null ? Number(pc.diskFreeGb) : null;
    const gaming = Boolean(pc.activeGames?.length);

    let skipReason = null;
    if (needLinux) skipReason = "runs windows, needs linux";
    else if (need.gpu && gaming) skipReason = `game active (${pc.activeGames.map((g) => g.name).join(", ")})`;
    else if (need.gpu && !pc.gpu) skipReason = "no GPU detected on PC";
    else if (need.gpu && need.vramGb > 0 && pc.gpu && (pc.gpu.vramTotalMb / 1024) < need.vramGb) skipReason = `GPU VRAM ${(pc.gpu.vramTotalMb / 1024).toFixed(1)} GB < ${need.vramGb} GB`;
    else if (cpuPct != null && cpuPct >= MAX_CPU_PCT) skipReason = `CPU ${cpuPct}% >= ${MAX_CPU_PCT}% hard ceiling`;
    else if (ramFreeGb != null && ramFreeGb < reqRamGb + 8) skipReason = `${ramFreeGb} GB RAM free < ${reqRamGb + 8} GB (8 GB desktop reserve)`;
    else if (reqDiskGb > 0 && diskFreeGb != null && diskFreeGb < reqDiskGb) skipReason = `${diskFreeGb} GB disk free < ${reqDiskGb} GB needed`;

    machines.push({
      target: "pc",
      place: need.gpu ? "pc:gpu" : "pc",
      os: "windows",
      environmentId: localEnvId,
      cores,
      usableCores,
      gameCores: 0,
      freeCores,
      cpuPct,
      effectiveUtilPct,
      ramFreeGb,
      diskFreeGb,
      gpu: pc.gpu ? `${pc.gpu.name} (${pc.gpu.utilPct ?? 0}% util)` : null,
      overTarget: effectiveUtilPct >= 70, // PC target stays 70% to keep desktop smooth
      eligible: !skipReason,
      skipReason,
      tier: "pc",
    });
  }

  // Ranking:
  //   - For Windows/local/GPU-on-PC: eligible PC wins.
  //   - For Linux/headless (`os=linux` or default `os=any`): eligible Linux servers ALWAYS rank ahead of PC.
  //   - Within the same tier: under-target (<= 80%) ahead of over-target (80-91%), then lowest effectiveUtilPct,
  //     then most freeCores, then most ramFreeGb.
  const eligible = machines.filter((m) => m.eligible);
  const tierRank = (m) => (needWindows || needLocal ? (m.tier === "pc" ? 0 : 1) : (m.tier === "linux-server" ? 0 : 1));
  eligible.sort((a, b) => {
    const t = tierRank(a) - tierRank(b);
    if (t !== 0) return t;
    if (a.overTarget !== b.overTarget) return a.overTarget ? 1 : -1;
    if (a.effectiveUtilPct !== b.effectiveUtilPct) return a.effectiveUtilPct - b.effectiveUtilPct;
    if (a.freeCores !== b.freeCores) return b.freeCores - a.freeCores;
    return (b.ramFreeGb ?? 0) - (a.ramFreeGb ?? 0);
  });

  const best = eligible[0] ?? null;
  if (!best) {
    const reasons = machines.map((m) => `${m.target}: ${m.skipReason ?? "unavailable"}`).join("; ");
    return {
      kind: "thread",
      ready: false,
      target: null,
      place: null,
      environmentId: null,
      os: needWindows ? "windows" : "linux",
      reason: `no eligible machine has room (${reasons || "none probed"})`,
      how: "Wait for load to drop below 92% or check machine links with `compute status`.",
      machines,
    };
  }

  const gameNote = best.gameCores > 0 ? `, ${best.gameCores}c reserved for games` : "";
  const reason = `least-loaded eligible ${best.os} machine (CPU ${best.cpuPct ?? "?"}%, effective ${best.effectiveUtilPct}%, ${best.freeCores}/${best.usableCores} free cores${gameNote}, ${best.ramFreeGb ?? "?"} GB RAM free)`;
  const how = best.environmentId
    ? `t3_thread_launch / delegate_task with environmentId="${best.environmentId}" (${best.target})`
    : `Run on ${best.target} (${best.place})`;

  return {
    kind: "thread",
    ready: true,
    target: best.target,
    place: best.place,
    environmentId: best.environmentId,
    os: best.os,
    reason,
    how,
    machines,
  };
}

// ---------- CLI: `compute place [--kind job|thread|door] [--need ...] [--cmd ...] [--runners ...] [--json]` ----------

export async function placeCommand(argv, deps) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      kind: { type: "string", default: "job" },
      need: { type: "string" },
      cmd: { type: "string" },
      cwd: { type: "string" },
      runners: { type: "string" },
      explicit: { type: "boolean", default: false },
      "fleet-load": { type: "string" },
      now: { type: "string" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) {
    console.log([
      "compute place [--kind job|thread|door] [--need <need>] [--cmd <cmd>] [--cwd <dir>] [--runners a,b,c] [--json]",
      "  Single source of truth for job, T3 thread, and door runner placement from live CPU/RAM/GPU/disk/game-host load.",
      "  --kind job     (default) Pick the best machine for a shell/build job.",
      "  --kind thread  Pick the best T3 machine (local PC or linked Linux server) + environmentId.",
      "  --kind door    Rank door runners by live free core headroom (delegated by door).",
    ].join("\n"));
    return 0;
  }

  const kind = String(values.kind || "job").toLowerCase();
  if (!["job", "thread", "door"].includes(kind)) {
    console.error(`compute place: unknown --kind "${kind}" (expected job, thread, or door)`);
    return 2;
  }

  if (kind === "door") {
    const specs = values.runners
      ? values.runners.split(",").map((s) => s.trim()).filter(Boolean)
      : positionals.length ? positionals : readDoorConfigRunners();
    const res = rankDoorRunners(specs, {
      file: values["fleet-load"] || fleetLoadFile(),
      now: values.now ? Number(values.now) : Date.now(),
      explicit: Boolean(values.explicit),
    });
    const out = { kind: "door", target: res.ordered[0] ?? null, ordered: res.ordered, fresh: res.fresh, runners: res.runners };
    if (values.json) console.log(JSON.stringify(out, null, 2));
    else console.log(res.ordered.join("\n"));
    return res.ordered.length ? 0 : 2;
  }

  if (kind === "thread") {
    let needText = values.need;
    if (!needText && values.cwd && deps.loadRepoProfile && deps.profileNeedTokens) {
      const profile = deps.loadRepoProfile(values.cwd);
      needText = deps.profileNeedTokens(profile).join(",") || "cpu";
    }
    const need = parseNeed(needText || "cpu");
    const [pcRaw, vps, fleet] = await Promise.all([
      deps.probePc({ fast: true }),
      deps.probeVps(),
      deps.probeFleetHub(),
    ]);
    let pc = pcRaw;
    if (pc && pc.cpuPct == null) {
      try {
        const fl = JSON.parse(readFileSync(fleetLoadFile(), "utf8"));
        if (fl?.pc && typeof fl.pc.cpuPct === "number" && Date.now() - Number(fl.pc.at ?? 0) <= 30_000) {
          pc = { ...pc, cpuPct: fl.pc.cpuPct };
        }
      } catch {}
      if (pc.cpuPct == null) pc = await deps.probePc({ fast: false });
    }
    const t3Links = readT3EnvironmentLinks();
    const t3 = vps?.reachable && vps.t3Active ? await deps.probeT3Link(vps).catch(() => null) : null;
    const out = placeThread(need, {
      pc,
      vps,
      fleetNodes: fleet?.nodes ?? [],
      vpsNode: deps.findVpsNode(fleet?.nodes ?? []),
      routing: fleet?.routing ?? null,
      t3,
      t3Links,
    });
    if (values.json) console.log(JSON.stringify(out, null, 2));
    else {
      console.log(`${out.target ?? "none"} (${out.ready ? "ready" : "hold"})${out.environmentId ? `  env=${out.environmentId}` : ""}`);
      console.log(`  ${out.reason}`);
      for (const m of out.machines) {
        const st = m.eligible ? `ok (CPU ${m.cpuPct ?? "?"}%, eff ${m.effectiveUtilPct}%, ${m.freeCores}/${m.usableCores}c free, ${m.ramFreeGb ?? "?"}G RAM)` : `skip: ${m.skipReason}`;
        console.log(`  - ${m.target} [${m.os}]: ${st}`);
      }
    }
    return out.ready ? 0 : 2;
  }

  // kind === "job"
  const need = parseNeed(values.need || "cpu");
  const cmd = values.cmd || (positionals.length ? positionals.join(" ") : "");
  const snap = await deps.placementSnapshot(need, { tier: "full" });
  const built = deps.buildCandidates(need, { ...snap, cmd });
  const best = built.candidates[0] ?? null;
  const out = {
    kind: "job",
    ready: Boolean(best),
    target: best?.place ?? null,
    place: best?.place ?? null,
    reason: best?.why ?? (built.notes.join("; ") || "no eligible place"),
    candidates: built.candidates.map((c) => ({ place: c.place, kind: c.kind, why: c.why, cores: c.cores ?? null, capacityCores: c.capacityCores ?? null })),
    notes: built.notes,
  };
  if (values.json) console.log(JSON.stringify(out, null, 2));
  else {
    console.log(`${out.target ?? "none"} (${out.ready ? "ready" : "hold"})`);
    console.log(`  ${out.reason}`);
    for (const c of out.candidates.slice(1)) console.log(`  next: ${c.place} — ${c.why}`);
    for (const n of out.notes) console.log(`  skip: ${n}`);
  }
  return out.ready ? 0 : 2;
}
