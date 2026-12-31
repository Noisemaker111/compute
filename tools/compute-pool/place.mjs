// Placement for `compute run --need`: turns what a job needs into an ordered list of places with room, each with the reason it was picked or passed over.
//
// CPU order: off the owner's PC first, always: the VPS (skipped once its game host share is full, host-share.mjs; a
// busy local VPS can fall back to its idle-weight slice last), a Boat.dev VM from prepaid plan hours (boat.mjs), other
// fleet nodes, Colab CPU, the owner's PC when it has measured room (whole-PC CPU under ~70% with any open game counted
// at >= 35% floor, smooth frames, 8 GB RAM to spare; up to one job per 6 cores), and only then a GCP Spot VM from free
// credit and any extra provider adapter (snap.extraProviders). `--here`, `--need local` and Windows-only commands
// (history.mjs missingTool drops every Linux place) still run on the PC when measured room holds — even while a game is
// open, without waiting for the PC to go idle. GPU jobs still yield whenever a game is active, and a running PC CPU job
// yields (job.mjs yieldReason) if a game pushes the PC over target or drops frames.
// GPU order: a warm pool Colab session, a new one, a fleet machine whose owner's Give-app sliders allow a GPU job right
// now, then GCP (gcp.mjs); the local GPU only when the job asks for it (`local`, `rtx3070`).
// With a capacity ledger (snap.costOrder, cost-order.mjs) that built-in order is computed instead: capacity forecast to
// lapse first (Boat plan hours at the current pace), flat machines, Colab, GCP's scarce credit, the PC last for CPU;
// for GPU, Colab, then the RTX 3070 while its broker shows no game, then GCP. Each candidate's reason names why.
// The owner's routing priority (snap.routing, the hub's /api/routing, set in the dashboard or `compute priority`) reorders
// those places per kind and switches places off; --here and `local` needs ignore it. It is machine order only, never
// OS process priority. Fit (fit.mjs) then moves every place where the job's measured cores and RAM do not fit what the
// machine has free right now behind every place they fit, keeping the order within each group; nothing is dropped,
// and a cloud VM always fits. The hub takes the first candidate whose capacity no other lease holds
// (compute-fleet/shared/lease.ts), so parallel jobs spread over every place instead of waiting in a line.
//
// "Idle" is what the desktop feels, not CPU% alone (pcPressure): pc-probe's timer wake-up lateness, dropped frames and
// compositor drops in a 270 ms sample, with CPU% as the fallback. With history (history.mjs) a job also asks for the
// RAM and cores it used before, skips places that lack its toolchain or never managed to start it, and every
// candidate carries a predicted time. snap.cloud never offers the owner's PC; snap.here offers only the machine it runs on;
// snap.exclude drops places a first try already failed on (the retry in compute.mjs).

import { rankKeys } from "./cost-order.mjs";
import { BOAT_TYPES, boatGuard, boatWarmGuard, isWarmSandboxNearExpiry, isWarmSandboxReady, parseWarmName, typeFor } from "./boat.mjs";
import { INSTABOX_DEFAULT_SNAPSHOT, instaboxGuard, instaboxSpecFor } from "./instabox.mjs";
import { colabBackoff, isColabWarmBusy } from "./colab.mjs";
import { FALLBACK_PRICES, GCP_EXECUTION_DISABLED, GCP_EXECUTION_DISABLED_REASON, hourlyUsd, machineFor } from "./gcp.mjs";
import { orderByFit } from "./fit.mjs";
import { crossMissing, missingTool, neverStarts, predictSeconds } from "./history.mjs";
import { applyNeedToken, hasDeclaredNeeds, needsMissing } from "./needs.mjs";
import { needsProvision } from "./provision.mjs";
import { GPU_APIS } from "./profile.mjs";
import { hostShareVerdict } from "./host-share.mjs";
import { pcOverTarget } from "./pc-budget.mjs";
import { dialsForHost, HARD_CPU_PCT, LINUX_CPU_CAP_PCT, LINUX_MEM_HIGH_PCT, SPILL_CPU_PCT, SPILL_RAM_PCT } from "./host-guard.mjs";
import { classifyOsCapability } from "./os-abstraction.mjs";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { hostsLiveGames, liveHostOverloaded, readClosedPlaces } from "./game-host.mjs";
import { readColabDoor, RUNNERS, stateFile } from "./colab-runner.mjs";
import { POOL_IO_WEIGHT, POOL_SLICE } from "./vps-guard.mjs";

// Colab accelerators, cheapest first, with the VRAM each one has.
export const COLAB_GPUS = [
  { tier: "L4", vramGb: 22 },
  { tier: "T4", vramGb: 15 },
  { tier: "A100", vramGb: 40 },
  { tier: "H100", vramGb: 80 },
  { tier: "G4", vramGb: 96 },
];

export const DEFAULT_CPU_RAM_GB = 2;
export const DEFAULT_DISK_GB = 10;
// The local PC takes CPU jobs only with this much RAM to spare beyond the job, its CPU under this busy, and one
// job per PC_CORES_PER_JOB cores at once; more parallel jobs overflow to the next places.
export const PC_HEADROOM_GB = 8;
export const PC_CORES_PER_JOB = 6;
export const VPS_HEADROOM_GB = 2;
/** The ssh host a vps candidate runs over (and the box hop's mux connection, compute.mjs startBoxHop). */
import { configuredVpsLogin } from "./config.mjs";
export const VPS_SSH = configuredVpsLogin();
const VPS_BUSY_CPU_PCT = SPILL_CPU_PCT;
const VPS_BUSY_RAM_PCT = SPILL_RAM_PCT;
const FLEET_BUSY_CPU_PCT = SPILL_CPU_PCT;
const FLEET_BUSY_RAM_PCT = SPILL_RAM_PCT;
const VPS_PSI_MAX = { cpu10: 15, mem10: 5, io10: 20 };

/** Whole cores a job reserves in the hub's lease: its measured cores rounded up, at least 1. */
export function jobCores(need) {
  return Math.max(1, Math.ceil(Number(need?.cores) || 1));
}

/** Cores pool leases may hold, up to the hardware or an explicit owner cap. */
export function vpsCapacityCores(vps, slider) {
  const cores = Number(vps?.cores) || 1;
  return slider?.explicitCores && slider.maxCores ? Math.min(cores, Math.floor(slider.maxCores)) : cores;
}

export function vpsLimits(vps, slider, guardPolicy = null) {
  const dials = dialsForHost("vps", guardPolicy);
  const totalCores = Number(vps?.cores) || 0;
  const capPct = dials.cpuCapPct ?? LINUX_CPU_CAP_PCT;
  const maxByCeiling = totalCores > 0 && capPct < 100 ? Math.max(1, Number(((totalCores * capPct) / 100).toFixed(2))) : null;
  const explicitCores = slider?.explicitCores && slider.maxCores ? vpsCapacityCores(vps, slider) : null;
  return {
    cores: explicitCores != null ? (maxByCeiling != null ? Math.min(explicitCores, maxByCeiling) : explicitCores) : null,
    ramGb: slider?.explicitRamGb && slider.maxRamGb ? Math.floor(slider.maxRamGb) : null,
    ...(dials.ramCapPct < 100 ? { memHighPct: dials.ramCapPct } : {}),
    slice: POOL_SLICE,
    ioWeight: POOL_IO_WEIGHT,
  };
}
// What the owner feels (smooth.cs sample): a 2 ms timer waking 4 ms late at p99, 2+ dropped 60 Hz frames, or a compositor
// drop while he's looking at the screen. CPU% is judged by the whole-PC target (pc-budget.mjs), with or without it.
export const PC_WAKE_P99_MS = 4;
export const PC_FRAMES_DROPPED = 2;
// Cores always left idle for the owner when a job's measured cores are reserved on the PC.
export const PC_CORES_KEPT = 4;

/** Why another job on the local PC would be felt right now, or null. `pc.smooth` is pc-probe's sample; without it, CPU% decides. */
export function pcPressure(pc, guardPolicy = null, cores = 1) {
  const s = pc?.smooth;
  if (s?.wake?.p99 != null && s.wake.p99 >= PC_WAKE_P99_MS) return `timers wake ${s.wake.p99} ms late at p99 (>= ${PC_WAKE_P99_MS} ms), desktop would feel it`;
  if (s?.frames?.ok && s.frames.dropped >= PC_FRAMES_DROPPED) return `${s.frames.dropped} frames dropped in a ${s.ms ?? "?"} ms sample`;
  if (s?.dwm?.live && s.dwm.dropped > 0) return `the desktop dropped ${s.dwm.dropped} frames`;
  const dials = dialsForHost("pc", guardPolicy);
  // The one CPU rule for the PC (pc-budget.mjs): the job must fit under the ~70% whole-PC target, a game counted at its
  // floor. While a game is open, an unknown CPU reading fails closed so the game stays protected; otherwise a missing
  // reading is not judged busy here.
  if (pc?.cpuPct != null || pc?.activeGames?.length || pc?.game) {
    const over = pcOverTarget(pc, cores);
    if (over) return over;
  }
  if (dials.spillRamPct < 100 && pc?.ramTotalGb > 0 && pc?.ramFreeGb != null) {
    const usedPct = Math.round(((pc.ramTotalGb - pc.ramFreeGb) / pc.ramTotalGb) * 100);
    if (usedPct >= dials.spillRamPct) return `RAM ${usedPct}% used (>= ${dials.spillRamPct}%), PC is in use`;
  }
  return null;
}

// Local GPU VRAM past this share full (a resident model plus the desktop) is worth saying when the PC takes a job.
export const PC_VRAM_FULL_PCT = 80;

/** "VRAM 87% full" when the PC's card is nearly full, else null; a CPU job still runs, but the user can see why it may stutter. */
export function vramNote(pc) {
  const g = pc?.gpu;
  if (!g?.vramTotalMb) return null;
  const pct = Math.round((100 * g.vramUsedMb) / g.vramTotalMb);
  return pct > PC_VRAM_FULL_PCT ? `VRAM ${pct}% full (> ${PC_VRAM_FULL_PCT}%)` : null;
}

/** Cores pool leases already hold on the PC (`cores=N` in their need; older leases count PC_CORES_PER_JOB). */
export function leasedPcCores(leases = []) {
  return leases.filter((l) => l.place === "pc").reduce((a, l) => a + Number(/cores=(\d+)/.exec(l.need ?? "")?.[1] ?? PC_CORES_PER_JOB), 0);
}

/** VPS leases carry whole cores; older leases have a need string or reserve one core. */
export function leasedVpsCores(leases = []) {
  return leases.filter((l) => l.place === "vps").reduce((sum, l) => {
    const legacy = /(?:^|\s)cores=(\d+(?:\.\d+)?)(?=\s|$)/.exec(l.need ?? "")?.[1];
    return sum + jobCores({ cores: l.cores || legacy });
  }, 0);
}

// The Give app's GPU temperature stop when a machine never set one (shared/types.ts GPU_TEMP_RANGE.default).
export const FLEET_GPU_TEMP_C = 75;

/** The RAM a fleet job may use on a machine: its RAM slider, capped by the RAM % slider (shared/types.ts effectiveRamGb). */
export function fleetRamGb(limits, ramTotalGb) {
  const gb = Number(limits?.maxRamGb ?? 0);
  const pct = limits?.maxRamPct;
  if (typeof pct !== "number" || !Number.isFinite(pct) || !ramTotalGb) return gb;
  return Math.min(gb, Math.floor((Math.max(0, ramTotalGb) * pct) / 100));
}

/** The VRAM a fleet GPU job may use: the VRAM slider (or the whole card), capped by the GPU % slider. */
export function fleetVramGb(limits, vramTotalGb) {
  const total = Number(vramTotalGb ?? 0);
  const slider = Number(limits?.maxVramGb) || total;
  const pct = limits?.maxGpuPct ?? 100;
  return Math.min(slider, total, (total * pct) / 100);
}

// The Give app's names for its profiles (apps/compute-give-blood profiles.blood), so a skip note reads like the switch the owner flipped.
const GIVE_PROFILE_NAMES = { gaming: "Gaming / Off", work: "Light Work", away: "Away / Max" };

/** Why a fleet machine takes no pool job of any kind right now (owner paused it, or a game is up), or null. */
function fleetPaused(n) {
  if (!n.online) return "offline";
  if (n.limits?.enabled === false) return `paused (${GIVE_PROFILE_NAMES[n.limits?.profile] ?? "by its owner"})`;
  const game = n.telemetry?.activeGame;
  if (n.limits?.autoPauseOnGame !== false && game) return `auto-paused (${game})`;
  return null;
}

/** Legacy pc-sandbox/T3-sandbox nodes were removed; stale hub records must never be routed or offered as places. */
export function isRetiredSandboxNode(node) {
  const id = String(node?.id ?? "");
  const caps = Array.isArray(node?.caps) ? node.caps : [];
  return id === "pc-sandbox" || caps.includes("pc-sandbox") || caps.includes("t3-sandbox");
}

/** Fleet machines that are other people's (or the owner's other) PCs: not the VPS's own node or a removed pc-sandbox. */
function fleetMachines(snap) {
  return (snap.fleetNodes || []).filter((n) => n && n !== snap.vpsNode && n.id !== snap.vpsNode?.id && !isRetiredSandboxNode(n));
}

/** A candidate's routing key: "vps", "fleet:<id>", "boat", "colab", "gcp", "pc", or an extra provider's id. */
export function routingKeyOf(place) {
  const cls = String(place).split(":")[0];
  return cls === "fleet" ? place : cls;
}

/**
 * Same rule as compute-fleet/shared/types.ts mergeRoutingOrder: owner's ranked keys first in order, then every unranked
 * place in built-in order; when the local PC is left last, newly joined machines still go before it.
 */
export function mergeRoutingOrder(defaults, order = []) {
  const known = new Set(defaults);
  const ranked = [];
  for (const k of order) if (known.has(k) && !ranked.includes(k)) ranked.push(k);
  const rest = defaults.filter((k) => !ranked.includes(k));
  return ranked.at(-1) === "pc" ? [...ranked.slice(0, -1), ...rest, "pc"] : [...ranked, ...rest];
}

/**
 * The ordered, enabled place keys for a need from hub data alone (`routing`, `fleetNodes`, `vpsNode`).
 * This is the single implementation of the built-in order + mergeRoutingOrder + disabled filter that
 * applyRouting also uses, so placementSnapshot can decide the first CPU place before probing Boat/PC.
 * `candidateKeys` (routing keys already known, e.g. from candidates) are spliced in exactly as applyRouting
 * has always done for keys the built-in list does not name.
 */
export function orderedPlaceKeys(need, snap = {}, candidateKeys = []) {
  const r = snap.routing ?? {};
  const off = new Set(r.disabled || []);
  const fleetKeys = [...fleetMachines(snap)]
    .sort((a, b) => {
      const ca = a.telemetry?.cpuPct ?? 50;
      const cb = b.telemetry?.cpuPct ?? 50;
      if (ca !== cb) return ca - cb;
      return (b.telemetry?.ramFreeGb ?? 0) - (a.telemetry?.ramFreeGb ?? 0);
    })
    .map((n) => `fleet:${n.id}`);
  // CPU: the always-on Linux host first (22 ms away, one persistent connection, build caches that outlive a job;
  // measured 2026-12-12: 1.8 s of overhead a job against 3.9 s on a warm Boat VM, and 3x faster cargo runs), Boat as the
  // elastic overflow, the idle PC before a GCP VM (minutes to boot, real credit). GPU: the PC only when asked, so last.
  let defaults = need?.gpu
    ? ["colab", ...fleetKeys, ...(GCP_EXECUTION_DISABLED ? [] : ["gcp"])]
    : ["vps", "boat", "instabox", ...fleetKeys, "colab", "pc", ...(GCP_EXECUTION_DISABLED ? [] : ["gcp"])];
  for (const p of snap.extraProviders || []) defaults.push(p.id);
  if (need?.gpu) defaults.push("pc");
  for (const key of candidateKeys) {
    if (GCP_EXECUTION_DISABLED && key === "gcp") continue;
    if (!defaults.includes(key)) defaults.splice(need?.gpu ? defaults.length - 1 : defaults.length, 0, key);
  }
  // With a capacity ledger (snap.costOrder, cost-order.mjs), the built-in order is the cost order: lapsing capacity
  // first, scarce credit late, the PC last for CPU. The owner's own order below still wins.
  const facts = snap.costOrder?.[need?.gpu ? "gpu" : "cpu"];
  if (facts) defaults = rankKeys(defaults, facts).keys;
  const order = mergeRoutingOrder(defaults, need?.gpu ? r.gpuOrder : r.cpuOrder);
  // A host closed to pool work (game-host.mjs, hosts.json poolWork: false) is never first, so nothing defers to it.
  return order.filter((k) => !(GCP_EXECUTION_DISABLED && k === "gcp") && !off.has(k) && !snap.closedPlaces?.[k]);
}

/** Ordered, enabled CPU place keys from hub data alone (`routing`, `fleetNodes`, `vpsNode`). */
export function cpuRoutingOrder(snap = {}) {
  return orderedPlaceKeys({ gpu: false }, snap);
}
export const cpuPlaceOrder = cpuRoutingOrder;
export const orderedCpuPlaces = cpuRoutingOrder;

/** Drops places the owner switched off and sorts the rest by his CPU or GPU order (stable: same-key candidates keep their order). */
export function applyRouting(need, snap, candidates, notes) {
  // No policy from the hub (never set, or the hub is down) is the built-in order, not whatever order buildRaw wrote.
  const r = snap.routing ?? {};
  const off = new Set(r.disabled || []);
  const kept = [];
  for (const c of candidates) {
    const key = routingKeyOf(c.place);
    if (GCP_EXECUTION_DISABLED && key === "gcp") notes.push(`${c.place}: ${GCP_EXECUTION_DISABLED_REASON}`);
    else if (off.has(key)) notes.push(`${c.place}: disabled in Compute routing priority`);
    else kept.push(c);
  }
  const order = orderedPlaceKeys(need, snap, kept.map((c) => routingKeyOf(c.place)));
  // The decision line says why a place sits where it does: the owner ranked it, or the ledger's cost reason.
  const facts = snap.costOrder?.[need?.gpu ? "gpu" : "cpu"];
  const owned = new Set(need?.gpu ? r.gpuOrder || [] : r.cpuOrder || []);
  const why = facts ? rankKeys(order, facts).why : {};
  return kept
    .map((c, i) => ({ c, i, rank: order.indexOf(routingKeyOf(c.place)) }))
    .sort((a, b) => a.rank - b.rank || a.i - b.i)
    .map(({ c }) => {
      const key = routingKeyOf(c.place);
      if (!facts) return c;
      if (owned.has(key)) return { ...c, why: `${c.why}; cost order: ranked by the owner's routing priority` };
      return why[key] ? { ...c, why: `${c.why}; cost order: ${why[key]}` } : c;
    });
}

/** Why a fleet machine lacks free disk for `need.diskGb` (respecting `minFreeDiskGb` and `maxDiskGb`), or null. */
function fleetDiskNote(n, need) {
  if (!(need?.diskGb > 0)) return null;
  const free = n.telemetry?.diskFreeGb;
  const minFloor = Math.max(0, Number(n.limits?.minFreeDiskGb ?? 0));
  if (free == null || !Number.isFinite(Number(free))) {
    return `only 0 GB disk free, need ${need.diskGb} GB`;
  }
  const usable = Math.max(0, Number(free) - minFloor);
  if (usable < need.diskGb) {
    return minFloor > 0
      ? `only ${usable} GB disk free (${free} GB free minus ${minFloor} GB floor), need ${need.diskGb} GB`
      : `only ${usable} GB disk free, need ${need.diskGb} GB`;
  }
  const maxDisk = Number(n.limits?.maxDiskGb);
  if (Number.isFinite(maxDisk) && maxDisk > 0 && maxDisk < need.diskGb) {
    return `disk slider allows ${maxDisk} GB, need ${need.diskGb} GB`;
  }
  return null;
}

/**
 * Parse a comma-separated need, including os=, gpu=, env-verified and cross= capability requirements, `quiet` (a
 * machine to itself: QUIET_KINDS), and the declared needs of needs.mjs (java=, systemd=user, tool=, data=).
 * Returns { text, gpu, vramGb, card, ramGb, disk, diskGb, local } or throws on an unknown word.
 */
export function parseNeed(text = "cpu") {
  const need = { text: text || "cpu", gpu: false, vramGb: 0, card: null, ramGb: DEFAULT_CPU_RAM_GB, disk: false, diskGb: 0, local: false };
  for (const token of String(text || "cpu").split(",").map((s) => s.trim()).filter(Boolean)) {
    const raw = token.toLowerCase();
    let m;
    if (raw === "cpu") continue;
    if (raw === "local") need.local = true;
    else if (raw === "gpu") need.gpu = true;
    else if ((m = /^os=(linux|windows|darwin|any)$/.exec(raw))) need.os = m[1];
    else if (raw.startsWith("gpu=") && GPU_APIS.includes(raw.slice(4))) Object.assign(need, { gpu: true, gpuApi: raw.slice(4) });
    else if (raw === "env-verified") need.envVerified = true;
    else if (raw === "quiet") need.quiet = true;
    else if (/^cross=[^\s\0]+$/.test(raw)) need.crossTarget = token.slice(6);
    else if (raw === "disk") Object.assign(need, { disk: true, diskGb: Math.max(need.diskGb, DEFAULT_DISK_GB) });
    else if (raw === "rtx3070") Object.assign(need, { gpu: true, local: true, card: "RTX 3070" });
    else if ((m = /^(?:cpu:|ram=)(\d+(?:\.\d+)?)g?$/.exec(raw))) need.ramGb = Number(m[1]);
    else if ((m = /^(?:gpu:|vram=)(\d+(?:\.\d+)?(?:e[+-]?\d+)?)g?$/.exec(raw))) Object.assign(need, { gpu: true, vramGb: Number(m[1]) });
    else if ((m = /^(?:disk:|disk=)(\d+(?:\.\d+)?)g?$/.exec(raw))) {
      const gb = Number(m[1]);
      if (!(gb > 0)) throw new Error(`disk need must be > 0 GB (got "${raw}")`);
      Object.assign(need, { disk: true, diskGb: gb });
    }
    else if ((m = /^gpu:([a-z0-9]+)$/.exec(raw)) && COLAB_GPUS.some((g) => g.tier.toLowerCase() === m[1]))
      Object.assign(need, { gpu: true, card: m[1].toUpperCase() });
    else if (applyNeedToken(need, token, raw)) continue;
    else throw new Error(`unknown need "${raw}" (see compute --help for resource and capability needs)`);
  }
  return need;
}

/** Colab tiers that meet the need, cheapest first. */
export function gpuCascade(need) {
  const pinned = need.card && COLAB_GPUS.some((g) => g.tier === need.card);
  return COLAB_GPUS.filter((g) => (!pinned || g.tier === need.card) && g.vramGb >= (need.vramGb || 0)).map((g) => g.tier);
}

function tierOf(hardware) {
  const hw = String(hardware || "").toUpperCase();
  return COLAB_GPUS.find((g) => hw.includes(g.tier))?.tier ?? null;
}

export function nodeOs(node) {
  const platform = node?.hardware?.platform ?? node?.platform ?? node?.capabilities?.os;
  const raw = typeof platform === "string" ? platform.trim().toLowerCase() : platform;
  if (raw === "win32" || raw === "windows") return "windows";
  if (raw === "darwin" || raw === "macos") return "darwin";
  return raw;
}

function advertises(capabilities, list, entry, value) {
  return capabilities?.[entry] === value || (Array.isArray(capabilities?.[list]) && capabilities[list].includes(value));
}

/** Check only advertised capabilities, before any transient capacity checks. */
export function capabilitySkip(need, node, os = nodeOs(node)) {
  const cross = need.crossTarget && (advertises(node?.capabilities, "crossTargets", "crossTarget", need.crossTarget) ||
    advertises(node, "crossTargets", "crossTarget", need.crossTarget));
  if (need.os && need.os !== "any" && os !== need.os && !cross) return `runs ${os ?? "an unknown OS"}, needs ${need.os}${need.crossTarget ? ` or cross=${need.crossTarget}` : ""}`;
  if (need.crossTarget && !cross) return `does not advertise cross=${need.crossTarget}`;
  if (need.gpuApi && !advertises(node?.capabilities, "gpuApis", "gpuApi", need.gpuApi)) return `does not advertise gpu=${need.gpuApi}`;
  if (need.envVerified && node?.envVerify?.ok !== true) return "environment verification has not passed";
  return null;
}

const WINDOWS_CROSS = "x86_64-pc-windows-msvc";
/** A box that links Windows programs (it keeps the SDK its own Windows builds use). */
const crossCapable = (node) => node && { ...node, capabilities: { ...node.capabilities, crossTargets: [...(node.capabilities?.crossTargets ?? []), WINDOWS_CROSS] } };

function pcCapabilities(pc) {
  return { ...pc, capabilities: { gpuApis: pc?.gpu?.name?.match(/NVIDIA|RTX|GTX/i) ? ["cuda"] : [], ...pc?.capabilities } };
}

function queueNode(n, need, snap) {
  const key = `fleet:${n.id}`;
  const host = n.hardware?.hostname ?? n.host;
  const sameHost = !n.pairedFriend && Boolean(host && host.toLowerCase() === snap.thisHost?.toLowerCase());
  const cls = n.id === snap.vpsNode?.id ? "vps" : sameHost && snap.pc?.local ? "pc" : key;
  if (!n.online || n.limits?.enabled === false || snap.routing?.disabled?.some((k) => k === key || k === cls)) return null;
  if (snap.closedPlaces?.[key] || snap.closedPlaces?.[cls]) return null;
  if ((snap.queueExclude ?? snap.exclude)?.some((k) => k === key || k === cls || (cls === "pc" && k === "pc:gpu"))) return null;
  if (snap.cloud && (sameHost || (snap.onVps && cls === "vps"))) return null;
  if (need.local && cls !== "pc") return null;
  if (capabilitySkip(need, n)) return null;
  const nodeFacts = cls === "fleet:" + n.id ? (n.facts ?? n.capabilities?.facts ?? null) : (snap.facts?.[cls] ?? null);
  if (hasDeclaredNeeds(need) && needsMissing(need, nodeFacts).length) return null;
  const prov = hasDeclaredNeeds(need) ? needsProvision(need, nodeFacts, { cls, history: snap.provisionHistory }) : null;
  const commands = snap.routingCommands ?? (snap.cmd ? [snap.cmd] : []);
  if (commands.some((cmd) => missingTool(cmd, cls, snap.caps, undefined, { ignoreFamilies: prov?.families?.size ? prov.families : null })) || neverStarts(snap.hist, cls)) return null;
  if (snap.cross?.length && nodeOs(n) !== "windows" && crossMissing(snap.cross, cls, snap.caps ?? undefined)) return null;
  const hw = n.hardware ?? {};
  if (hw.cores < jobCores(need) || hw.ramTotalGb < need.ramGb || hw.diskTotalGb < need.diskGb) return null;
  if (need.gpu && (!hw.gpuName || !(hw.vramTotalGb >= (need.vramGb || 1)) || (need.card && !hw.gpuName.toUpperCase().includes(need.card)))) return null;
  return { nodeId: n.id, sameHost, os: nodeOs(n), place: cls };
}

/**
 * Ordered candidates for the hub, plus notes on every place passed over.
 * snap: { vps, vpsNode, fleetNodes, boat: { available, error?, billing? }, colab: { available, sessions }, gcp: { available, error?, prices? }, extraProviders, pc, sync, noPaid, onVps }
 * extraProviders: [{ id, candidates(need, snap) -> { candidates, notes } }], tried after GCP and before the PC.
 * Each candidate: { place, exclusive, ramGb?, capacityGb?, why, kind, predict?, ...driver fields }.
 * v2 fields (all optional): cloud, here, exclude [place or class], cmd, hist (history.mjs historyFor), caps, leases, thisHost,
 * cross (cargo-target.mjs needs: a non-Windows place must have them),
 * routing ({ cpuOrder, gpuOrder, disabled } from the hub's /api/routing; absent = built-in order).
 */
export function buildCandidates(need, snap) {
  // --here is the user's own pin: it runs where it is asked, closed host or not.
  if (snap.here) {
    // But not beside live games that already fill the box: then it waits.
    const why = liveHostOverloaded(snap.vps);
    return why ? { candidates: [], waiting: [{ place: "vps", why }], notes: [`vps: ${why}`], queueTargets: [], fit: [] } : hereCandidate(need, snap);
  }
  // Hosts closed to pool work (game-host.mjs: hosts.json poolWork: false, e.g. the box running live game servers) are no
  // place for any routed job, `--need os=linux` included. `--node` passes closedPlaces: {} (its pin is explicit).
  let s = { ...snap, closedPlaces: snap.closedPlaces ?? readClosedPlaces() };
  const pre = [];
  if (snap.cloud) {
    const me = String(snap.thisHost ?? "").toLowerCase();
    const isMe = (n) => me && [n.label, n.host, n.hardware?.hostname, n.telemetry?.host].some((h) => String(h ?? "").toLowerCase() === me);
    s = { ...s, pc: null, vps: snap.onVps ? null : snap.vps, fleetNodes: (snap.fleetNodes || []).filter((n) => !isMe(n)) };
    pre.push("pc: --cloud never uses the local PC");
  }
  // The Linux-hosted cross build of a Windows program: the landing session and the box both hold the Windows SDK.
  const overloaded = liveHostOverloaded(s.vps);
  const raw = buildRaw(need, s);
  const notes = raw.notes;
  // A place the owner disabled is never a candidate, however many tries ran out first (the PC is his first).
  let candidates = need.local ? raw.candidates : applyRouting(need, s, raw.candidates, notes);
  // A cross build goes to the prepaid Colab runner first.
  if (need.crossTarget) candidates = [...candidates.filter((c) => c.kind === "door"), ...candidates.filter((c) => c.kind !== "door")];
  // A machine already mostly busy comes after a Colab runner with room.
  if (candidates.some((c) => c.kind === "door" && !c.busy)) {
    const hot = (c) => c.kind === "fleet" && (s.fleetNodes ?? []).find((n) => n.id === c.nodeId)?.telemetry?.cpuPct > HOT_CPU_PCT;
    candidates = [...candidates.filter((c) => !hot(c)), ...candidates.filter(hot)];
  }
  // A box serving live games is the last choice for any job, and no choice at all while it is overloaded.
  if (!need.local && hostsLiveGames(s.vps)) {
    const box = candidates.filter((c) => c.place === "vps");
    candidates = [...candidates.filter((c) => c.place !== "vps"), ...box.map((c) => (overloaded || c.pressureFallback ? { ...c, busy: c.busy ?? overloaded ?? c.pressureFallback } : c))];
  }
  const commands = snap.routingCommands ?? (snap.cmd ? [snap.cmd] : []);
  const out = [];
  const waiting = []; // the places that could take the job, were they not busy
  for (const c of [...candidates.filter((c) => !c.pressureFallback), ...candidates.filter((c) => c.pressureFallback)]) {
    const cls = c.place.split(":")[0];
    const closed = s.closedPlaces[routingKeyOf(c.place)];
    if (closed) {
      notes.push(`${c.place}: ${closed}`);
      continue;
    }
    if (need.quiet && !QUIET_KINDS.has(c.kind)) {
      notes.push(`${c.place}: shared with other work (need quiet takes a machine to itself: a Boat VM, a Colab session or a GCP VM)`);
      continue;
    }
    // A rented machine starts empty; only a runner that says it holds a folder (colab-runner.mjs) has a file the job needs there (data=/srv/...).
    const hostFiles = c.kind === "door" || QUIET_KINDS.has(c.kind) ? (need.data ?? []).filter((p) => p.startsWith("/") && !c.data?.some((d) => p === d || p.startsWith(`${d}/`))) : [];
    if (hostFiles.length) {
      notes.push(`${c.place}: lacks data ${hostFiles.join(", ")} (a rented machine starts without the owner's files)`);
      continue;
    }
    if (snap.exclude?.some((x) => x === c.place || x === cls)) {
      notes.push(`${c.place}: an earlier try failed there`);
      continue;
    }
    // Declared needs (needs.mjs) against the place's probed facts (facts.mjs): non-installable constraints refuse;
    // allowed installable tools/JDKs (provision.mjs) fit with a small provision time cost instead of refusing.
    const hasFacts = Boolean(snap.facts || cls === "fleet");
    const facts = hasFacts ? placeFactsOf(c, s) : undefined;
    const lacks = needsMissing(need, hasFacts ? (facts ?? null) : null);
    if (lacks.length) {
      notes.push(`${c.place}: lacks ${lacks.join("; ")}`);
      continue;
    }
    const prov = hasDeclaredNeeds(need) ? needsProvision(need, facts ?? null, { cls, history: snap.provisionHistory }) : { items: [], totalSeconds: 0, families: new Set() };
    const candOs = candidateOs(c, s);
    // A job that says it cross-builds names Windows as its target, not as its host.
    const winOnly = candOs !== "windows" && !need.crossTarget ? commands.map((cmd) => classifyOsCapability(cmd)).find((x) => x.scope === "windows-only") : null;
    if (winOnly) {
      notes.push(`${c.place}: ${winOnly.reason} (Windows-only)`);
      continue;
    }
    const linuxOnly = candOs !== "linux" ? commands.map((cmd) => classifyOsCapability(cmd)).find((x) => x.scope === "linux-only") : null;
    if (linuxOnly) {
      notes.push(`${c.place}: ${linuxOnly.reason} (Linux-only)`);
      continue;
    }
    // The landing runner is prepared with this repo's tools; what a bare Colab session lacked says nothing about it.
    const miss = c.kind !== "door" && commands.map((cmd) => missingTool(cmd, cls, snap.caps, facts, { ignoreFamilies: prov.families.size ? prov.families : null })).find(Boolean);
    if (miss) {
      notes.push(`${c.place}: ${miss}`);
      continue;
    }
    // A Windows caller's cargo build on a non-Windows place needs the cross toolchain for its target (cargo-target.mjs).
    // A fleet box's probe is kept under its own place name ("fleet:<id>", `compute caps`), not the shared "fleet" class.
    const cross = snap.cross?.length && candidateOs(c, s) !== "windows" ? crossMissing(snap.cross, cls === "fleet" ? c.place : cls, snap.caps ?? undefined) : null;
    if (cross) {
      notes.push(`${c.place}: ${cross}`);
      continue;
    }
    const never = neverStarts(snap.hist, cls);
    if (never) {
      notes.push(`${c.place}: ${never}`);
      continue;
    }
    if (c.busy) {
      notes.push(`${c.label ?? c.place}: ${c.busy}`);
      waiting.push({ place: c.place, why: c.busy });
      continue;
    }
    let predict = snap.hist ? predictSeconds(snap.hist, cls, snap.caps) : null;
    if (prov.totalSeconds > 0) {
      predict = predict
        ? { s: Math.round((predict.s + prov.totalSeconds) * 10) / 10, from: `${predict.from} + ~${prov.totalSeconds} s provision` }
        : { s: prov.totalSeconds, from: `provision ${prov.items.map((i) => i.label).join(", ")}` };
    }
    const provWhy = prov.items.length ? `; will provision ${prov.items.map((i) => i.label).join(", ")} (~${prov.totalSeconds} s)` : "";
    out.push({
      ...c,
      ...(provWhy ? { why: `${c.why}${provWhy}`, provision: prov.items, provisionS: prov.totalSeconds } : {}),
      ...(predict ? { predict } : {}),
    });
  }
  // Fit (fit.mjs): routing order stays, but every place the job's measured weight does not fit right now goes behind
  // every place it fits; nothing is dropped. A local need has one place, so there is nothing to order.
  const fitted = need.local ? { candidates: out, notes: [] }
    : orderByFit(out, need, { ...s, hist: snap.hist, cmd: commands.join("\n"), leases: snap.leases }, FIT_RESERVE);
  notes.push(...fitted.notes);
  // Room on a box with live games never puts it ahead of a fuller machine.
  if (!need.local && hostsLiveGames(s.vps)) fitted.candidates = [...fitted.candidates.filter((c) => c.place !== "vps"), ...fitted.candidates.filter((c) => c.place === "vps")];
  // The FleetHub queue only reaches shared machines, so a quiet job never waits there.
  const queueNodes = need.quiet ? new Set() : new Set([...fleetMachines(s), s.vpsNode].filter(Boolean));
  const queueTargets = [...queueNodes].map((n) => queueNode(n, need, s)).filter(Boolean);
  return { candidates: fitted.candidates, waiting, notes: [...pre, ...notes], queueTargets, fit: fitted.fit ?? [] };
}

/** What fit.mjs keeps back on each machine before a pool job's weight is compared with its room. */
export const FIT_RESERVE = { vpsHeadroomGb: VPS_HEADROOM_GB, vpsKeptCores: 1, pcHeadroomGb: PC_HEADROOM_GB, pcKeptCores: PC_CORES_KEPT };

/** A shared machine above this has no core free for long. */
const HOT_CPU_PCT = 60;
/** How much busier its own runner may be before a checkout goes to another. */
const RUNNER_STAY_LOAD = 4;
/**
 * The Colab runners in the order a checkout should try them. Each checkout keeps to one, where its builds and whatever its
 * tests keep between runs are warm, until that one is clearly the busier: idlest-first sent every other run to a cold one.
 */
export function runnersFor(runners, cwd) {
  if (!cwd || runners.length < 2) return runners;
  let root = path.resolve(cwd);
  while (!existsSync(path.join(root, ".git")) && path.dirname(root) !== root) root = path.dirname(root);
  const names = runners.map((r) => r.name).sort();
  const own = names[createHash("sha256").update(root).digest().readUInt32BE(0) % names.length];
  const cost = (r) => r.load + (r.name === own ? 0 : RUNNER_STAY_LOAD);
  return [...runners].sort((a, b) => cost(a) - cost(b));
}

/**
 * Places where a job runs alone (`--need quiet`: a timed benchmark): a Boat VM, a Colab session or a GCP VM, each
 * taken by one job at a time. The VPS, the PC and fleet machines are shared with other work, so a quiet job is never
 * put there, however idle they look: from a box with no route to a VM it fails and names what is missing.
 */
export const QUIET_KINDS = new Set(["boat", "instabox", "colab", "gcp"]);

/** One line for a job no place could take: with `quiet`, which route to a machine of its own is missing here. */
export function quietMissing(need, notes) {
  if (!need?.quiet) return "";
  const missing = notes.filter((n) => /^(boat|instabox|colab|gcp)\b/.test(n));
  const detail = missing.length ? ` (${missing.join("; ")})` : "";
  return `; no route from here to a machine of its own${detail} — quiet is for exclusive timed benchmarks (skips shared fleet servers and the VPS); drop quiet to share Boat and fleet servers`;
}

/** A candidate's machine facts: snap.facts by place class (facts.mjs placeFacts), a fleet machine's own `facts`. */
function placeFactsOf(c, snap) {
  const cls = c.place.split(":")[0];
  if (cls === "fleet") {
    const node = (snap.fleetNodes || []).find((n) => n.id === c.nodeId);
    return node?.facts ?? node?.capabilities?.facts ?? null;
  }
  return snap.facts?.[cls] ?? null;
}

/** The OS a candidate runs: the PC is Windows, pool remotes Linux, fleet machines what they report. */
function candidateOs(c, snap) {
  const cls = c.place.split(":")[0];
  if (cls === "pc") return "windows";
  if (cls === "here") return nodeOs({ platform: process.platform });
  if (cls === "fleet") return nodeOs((snap.fleetNodes || []).find((n) => n.id === c.nodeId)) ?? null;
  return c.os ?? "linux";
}

/** --here: only the machine this runs on. GPU jobs yield to active games; CPU jobs run whenever measured room holds. */
function hereCandidate(need, snap) {
  const pc = snap.pc;
  if (pc?.local) {
    const incompatible = capabilitySkip(need.os === "linux" ? { ...need, os: "any" } : need, pcCapabilities(pc), nodeOs(pc) ?? "windows");
    if (incompatible) return { candidates: [], notes: [`pc: ${incompatible}`] };
    if (pc.activeGames?.length) {
      if (need.gpu) {
        return { candidates: [], notes: [`pc: a game is active (${pc.activeGames.map((g) => g.name).join(", ")}); GPU jobs yield to the game, drop --here to run it elsewhere now`] };
      }
      const pressure = pcPressure(pc, null, need.cores || 1);
      if (pressure) {
        return { candidates: [], waiting: [{ place: "pc", why: pressure }], notes: [`pc: ${pressure}; drop --here to run it elsewhere now`] };
      }
    }
    return { candidates: [{ place: need.gpu ? "pc:gpu" : "pc", exclusive: Boolean(need.gpu), ramGb: need.ramGb, kind: "local", why: "--here" }], notes: [] };
  }
  const incompatible = capabilitySkip(need, snap.vpsNode, snap.onVps ? "linux" : process.platform);
  if (incompatible) return { candidates: [], notes: [`here: ${incompatible}`] };
  if (snap.onVps) {
    const limits = vpsLimits(snap.vps, snap.vpsNode?.limits);
    return { candidates: [{ place: "vps", exclusive: false, ramGb: need.ramGb, cores: jobCores(need), limits, kind: "local", why: "--here" }], notes: [] };
  }
  return { candidates: [{ place: `here:${String(snap.thisHost ?? "this-machine").toLowerCase()}`, exclusive: false, ramGb: need.ramGb, kind: "local", why: "--here" }], notes: [] };
}

function buildRaw(need, snap) {
  const out = [];
  const notes = [];
  const pc = snap.pc;
  const gaming = Boolean(pc?.activeGames?.length);
  const pcSkip = capabilitySkip(need, pcCapabilities(pc), nodeOs(pc) ?? "windows");

  const pcDeferred = Boolean(snap.pc?.deferred || snap.deferredPlaces?.includes("pc"));
  if (need.local) {
    if (!pc?.local) { if (!pcDeferred) notes.push("pc: this command is not running on the local PC"); }
    else if (pcSkip) notes.push(`pc: ${pcSkip}`);
    else if (need.gpu && gaming) notes.push(`pc: a game is active (${pc.activeGames.map((g) => g.name).join(", ")})`);
    else if (!need.gpu && gaming && pcPressure(pc, null, need.cores || 1)) notes.push(`pc: ${pcPressure(pc, null, need.cores || 1)}`);
    else if (need.diskGb > 0 && (pc.diskFreeGb ?? 0) < need.diskGb) notes.push(`pc: only ${pc.diskFreeGb ?? 0} GB disk free, need ${need.diskGb} GB`);
    else if (need.gpu) {
      const r = pcGpuCheck(pc, need);
      if (r.candidate) out.push(r.candidate);
      else notes.push(`pc: ${r.note}`);
    } else {
      const gameNote = gaming ? `playing ${pc.activeGames.map((g) => g.name).join(", ")} with measured room` : "no game";
      out.push({ place: "pc", exclusive: false, ramGb: need.ramGb, capacityGb: Math.max(0, Math.floor(pc.ramFreeGb ?? 0)), kind: "local", why: `PC asked for, ${pc.ramFreeGb} GB RAM free, ${gameNote}` });
    }
    return { candidates: out, notes };
  }

  let pcLast = null;
  if (!need.gpu) {
    if (pc?.local && !pcDeferred) {
      const ramFree = Number(pc.ramFreeGb ?? 0);
      const pressure = pcPressure(pc, null, need.cores || 1);
      // Cores the job used before, against cores idle now minus what other pool jobs here already hold.
      const idleCores = pc.cores != null ? pc.cores * (1 - (pc.cpuPct ?? 0) / 100) - leasedPcCores(snap.leases) - PC_CORES_KEPT : null;
      if (pcSkip) notes.push(`pc: ${pcSkip}`);
      else if (pressure) notes.push(`pc: ${pressure}`);
      else if (need.diskGb > 0 && (pc.diskFreeGb ?? 0) < need.diskGb) notes.push(`pc: only ${pc.diskFreeGb ?? 0} GB disk free, need ${need.diskGb} GB`);
      else if (ramFree < need.ramGb + PC_HEADROOM_GB) notes.push(`pc: ${ramFree} GB RAM free < ${need.ramGb} GB + ${PC_HEADROOM_GB} GB reserved for desktop`);
      else if (need.cores && idleCores != null && need.cores > idleCores)
        notes.push(`pc: the job uses ~${need.cores} cores and only ${Math.max(0, idleCores).toFixed(0)} are free after pool jobs here and ${PC_CORES_KEPT} reserved for desktop`);
      else {
        const slots = Math.max(1, Math.floor((pc.cores ?? PC_CORES_PER_JOB) / PC_CORES_PER_JOB));
        const capacityGb = Math.min(Math.floor(ramFree - PC_HEADROOM_GB), slots * need.ramGb);
        const vram = vramNote(pc);
        const gameNote = gaming ? `playing ${pc.activeGames.map((g) => g.name).join(", ")} within 70% target` : "no game";
        pcLast = {
          place: "pc",
          exclusive: false,
          ramGb: need.ramGb,
          capacityGb,
          // How many pool jobs the PC takes at once, counted on the PC itself too (job.mjs PC_SLOT_LOCK): a job the
          // hub never saw (hub down) is otherwise counted by nothing.
          pcSlots: slots,
          kind: "local",
          why: `every free remote place is full or down; local PC has room (${gameNote}${pc.cpuPct != null ? `, CPU ${pc.cpuPct}%` : ""}, ${ramFree} GB RAM free${vram ? `, ${vram}` : ""}); up to ${slots} jobs at once; yields if over target`,
        };
      }
    }
    // Boat.dev first: prepaid plan hours go before the VPS's cores and anything that spends CU or credit.
    // Already-running warm VMs come before boat:new (0 starts, instant ssh) and stay usable even when free start limits
    // block new starts. Owner's routing priority can still reorder.
    const boat = snap.boat;
    const boatSkip = capabilitySkip(need, boat, "linux");
    if (boat?.deferred) { /* not probed (tiered placement): skip Boat silently, it is not broken */ }
    else if (boatSkip) notes.push(`boat: ${boatSkip}`);
    else if (!boat?.available) notes.push(`boat: ${boat?.error || "CLI not available on this machine"}`);
    else {
      const now = snap.now ?? Date.now();
      const warmReqCores = jobCores(need);
      const warmReqRam = need?.ramGb ?? DEFAULT_CPU_RAM_GB;
      const warmOk = boatWarmGuard(boat.billing, { now });
      if (warmOk.ok) {
        const leasedPlaces = new Set((snap.leases || []).map((l) => l.place));
        for (const s of boat.sandboxes || []) {
          const parsed = parseWarmName(s.name);
          if (!parsed || !isWarmSandboxReady(s, boat.billing)) continue;
          if (need.quiet && leasedPlaces.has(`boat:${s.id}`)) continue;
          if (isWarmSandboxNearExpiry(s, { now })) {
            notes.push(`boat:${s.id}: near TTL expiry, skipping warm reuse`);
            continue;
          }
          const type = s.type || parsed.type;
          const warmSpec = BOAT_TYPES.find((t) => t.type === type);
          if (!warmSpec || warmSpec.ramGb - 1 < warmReqRam) continue;
          if (!need.quiet && warmReqCores > warmSpec.vcpu) continue;
          out.push({
            place: `boat:${s.id}`,
            exclusive: Boolean(need.quiet),
            ramGb: warmReqRam,
            capacityGb: warmSpec.ramGb - 1,
            cores: Math.min(warmSpec.vcpu, warmReqCores),
            capacityCores: warmSpec.vcpu,
            kind: "boat",
            warm: true,
            sandboxId: s.id,
            sandboxName: s.name,
            spec: warmSpec,
            why: `warm Boat ${warmSpec.type} VM ${s.id} (${need.quiet ? "exclusive" : `${warmSpec.vcpu}c/${warmSpec.ramGb - 1}G shared`}, 0 starts, $0 extra)`,
          });
        }
      }
      const spec = typeFor({ ...need, cores: warmReqCores, ramGb: warmReqRam }, boat.billing);
      const g = boat.billing ? boatGuard(boat.billing, { spec, now }) : { ok: true };
      if (!g.ok) notes.push(`boat: ${g.reason}`);
      else
        out.push({
          place: "boat:new",
          exclusive: false,
          kind: "boat",
          why: spec
            ? `new Boat ${spec.type} VM (${spec.vcpu} vCPU, ${spec.ramGb} GB) from paid plan hours (${boat.billing.planHoursLeft.toFixed(0)} h left), $0 extra`
            : "new Boat VM from paid plan hours, $0 extra",
        });
    }

    // InstaBox: per-job Linux sandbox booted from warm golden snapshot (default t3os-base), auto-paused to $0/h idle.
    const instabox = snap.instabox;
    const instaboxSkip = capabilitySkip(need, instabox, "linux");
    if (instabox?.deferred || instabox === undefined) { /* not probed or not configured: skip silently */ }
    else if (instaboxSkip) notes.push(`instabox: ${instaboxSkip}`);
    else if (!instabox?.available) notes.push(`instabox: ${instabox?.error || "CLI not available on this machine"}`);
    else {
      const ibReqCores = jobCores(need);
      const ibReqRam = need?.ramGb ?? DEFAULT_CPU_RAM_GB;
      const ibSpec = instaboxSpecFor({ ...need, cores: ibReqCores, ramGb: ibReqRam }, instabox.usage);
      const ibGuard = instabox.usage ? instaboxGuard(instabox.usage, { spec: ibSpec }) : { ok: true };
      if (!ibGuard.ok) notes.push(`instabox: ${ibGuard.reason}`);
      else
        out.push({
          place: "instabox:new",
          exclusive: Boolean(need.quiet),
          kind: "instabox",
          spec: ibSpec,
          why: ibSpec
            ? `new InstaBox ${ibSpec.vcpus} vCPU/${ibSpec.ramGb} GB sandbox (snapshot:${instabox.snapshot || INSTABOX_DEFAULT_SNAPSHOT}, auto-pause $0/h idle)`
            : `new InstaBox sandbox (snapshot:${instabox.snapshot || INSTABOX_DEFAULT_SNAPSHOT}, auto-pause $0/h idle)`,
        });
    }

    const vps = snap.vps;
    const reqCores = jobCores(need);
    // The Colab runners (colab-runner.mjs), already paid for, the one this checkout keeps to first (runnersFor): ahead of any box that is over its core count,
    // and passed over like one when over their own.
    const runnerSkip = capabilitySkip(need, crossCapable({}), "linux");
    for (const r of runnerSkip || need.quiet || need.ramGb > 40 ? [] : runnersFor(snap.colabRunners ?? [], snap.cwd)) {
      out.push({
        place: `colab:${r.name}`,
        data: r.data ?? [],
        ...(r.load > r.cores ? { busy: `busy (load ${r.load.toFixed(1)} > ${r.cores} cores)` } : {}),
        exclusive: false,
        ramGb: need.ramGb,
        capacityGb: 40,
        cores: reqCores,
        capacityCores: r.cores,
        kind: "door",
        sshArgs: [...r.ssh, r.host],
        why: `Colab runner (${r.cores} cores, 50 GB, load ${r.load.toFixed(1)}), prepaid`,
      });
    }
    const vpsSkip = capabilitySkip(need, crossCapable(snap.vpsNode ?? vps), "linux");
    if (vpsSkip) notes.push(`vps: ${vpsSkip}`);
    else if (snap.closedPlaces?.vps) notes.push(`vps: ${snap.closedPlaces.vps}`);
    else if (vps?.reachable) {
      const slider = snap.vpsNode?.limits;
      const freeGb = Number(vps.ramAvailGb ?? 0) - VPS_HEADROOM_GB;
      const limits = vpsLimits(vps, slider);
      const capacityCores = vpsCapacityCores(vps, slider);
      // The hub compares this budget against all leases, including jobs already using RAM.
      const poolUsedGb = vps.poolRamUsedGb ?? 0;
      const capacityGb = Math.floor(Math.min(freeGb + poolUsedGb, limits.ramGb ?? Infinity));
      // The game host share (host-share.mjs): with the daemon's cgroup split, CPU room is what games, testmaps and system
      // services leave, never load average or the system.slice's own CPU pressure (idle-weight work raises both without
      // taking anything from a game). Without the split (older daemon), the load/CPU checks below still apply.
      const share = hostShareVerdict(vps.hostSplit, reqCores);
      const stalled = (share ? ["mem10", "io10"] : ["mem10", "io10", "cpu10"]).find((key) => vps.psi?.[key] >= VPS_PSI_MAX[key]);
      const load = vps.load1 == null ? null : Number(vps.load1);
      const leased = leasedVpsCores(snap.leases);
      const freeCores = share ? share.share : Math.max(0, vps.cores - (load ?? 0));
      const vpsDials = dialsForHost("vps", snap.guardPolicy ?? null);
      const vpsCpuLimit = vpsDials.spillCpuPct < 100 ? vpsDials.spillCpuPct : VPS_BUSY_CPU_PCT;
      const vpsRamLimit = vpsDials.spillRamPct < 100 ? vpsDials.spillRamPct : VPS_BUSY_RAM_PCT;
      const ramUsedPct = vps.ramTotalGb > 0 && vps.ramAvailGb != null
        ? Math.round(((vps.ramTotalGb - vps.ramAvailGb) / vps.ramTotalGb) * 100)
        : null;
      const cpuBusy = vps.cpuPct != null && vps.cpuPct >= HARD_CPU_PCT ? `busy (CPU ${vps.cpuPct}% >= ${HARD_CPU_PCT}% hard ceiling)`
        : share ? (share.full ? share.reason : null)
        : vpsDials.spillCpuPct < 100 && vps.cpuPct >= vpsCpuLimit ? `busy (CPU ${vps.cpuPct}% >= ${vpsCpuLimit}%)`
        : load != null && load >= capacityCores ? `busy (load ${load.toFixed(1)} >= ${capacityCores} pool cores)`
        : load != null && load + reqCores > capacityCores + 0.5 ? `busy (load ${load.toFixed(1)} + ${reqCores} requested > ${capacityCores + 0.5})`
        : null;
      const ramBusy = vpsDials.spillRamPct < 100 && ramUsedPct != null && ramUsedPct >= vpsRamLimit ? `busy (RAM ${ramUsedPct}% >= ${vpsRamLimit}%)` : null;
      const pressure = stalled ? `busy (PSI ${stalled.slice(0, -2)} ${vps.psi[stalled]}% >= ${VPS_PSI_MAX[stalled]}%)`
        : ramBusy ?? cpuBusy ?? (leased + reqCores > capacityCores ? `${leased} cores leased + ${reqCores} requested > ${capacityCores} pool cores` : null);
      const lowDisk = (vps.diskFreeGb ?? 0) < 20 ? `only ${vps.diskFreeGb} GB disk free` : null;
      const pressureFallback = Boolean(snap.onVps && (pressure || lowDisk) && stalled !== "mem10" && stalled !== "io10");
      if (slider?.enabled === false) notes.push("vps: paused by its owner slider");
      else if (freeGb < need.ramGb) notes.push(`vps: ${vps.ramAvailGb} GB free < ${need.ramGb} GB needed + ${VPS_HEADROOM_GB} GB kept for other programs`);
      else if (limits.ramGb != null && poolUsedGb + need.ramGb > limits.ramGb) notes.push(`vps: ${poolUsedGb} GB pool RAM used + ${need.ramGb} GB needed > ${limits.ramGb} GB slider cap`);
      else if (need.diskGb > 0 && (vps.diskFreeGb ?? 0) < need.diskGb) notes.push(`vps: only ${vps.diskFreeGb ?? 0} GB disk free, need ${need.diskGb} GB`);
      else if (lowDisk && !pressureFallback) notes.push(`vps: ${lowDisk}`);
      else if (pressure && !pressureFallback) out.push({ place: "vps", kind: snap.onVps ? "local" : "ssh", busy: pressure });
      else {
        // On the box itself a full host is still the last fallback, but every other place is tried first and the note
        // says why (`compute status` lists jobs moved off by it).
        if (pressureFallback) notes.push(`vps: ${pressure ?? lowDisk}`);
        out.push({
          place: "vps",
          exclusive: false,
          ramGb: need.ramGb,
          capacityGb,
          cores: reqCores,
          ...(pressureFallback ? { pressureFallback: pressure ?? lowDisk } : { capacityCores }),
          kind: snap.onVps ? "local" : "ssh",
          ssh: VPS_SSH,
          limits,
          why: pressureFallback ? `local fallback in ${limits.slice} (CPUWeight=${limits.cpuWeight}); ${pressure ?? lowDisk}` : `${vps.ramAvailGb} GB RAM free, ~${freeCores.toFixed(1)} of ${vps.cores} cores ${share ? "left by games" : "idle"}, pool has room for ${capacityCores} leased cores`, // self-throttle: ok (reason text naming the slice's weight; sets nothing)
        });
      }
    } else notes.push(`vps: unreachable${vps?.error ? ` (${vps.error})` : ""}`);

    // Fluid 70% spillover: order fleet nodes coolest-first (lowest CPU%, then most free RAM) and spill off any node >= 70% CPU or >= 75% RAM.
    const sortedFleet = [...fleetMachines(snap)].sort((a, b) => {
      const ca = a.telemetry?.cpuPct ?? 50;
      const cb = b.telemetry?.cpuPct ?? 50;
      if (ca !== cb) return ca - cb;
      return (b.telemetry?.ramFreeGb ?? 0) - (a.telemetry?.ramFreeGb ?? 0);
    });
    for (const n of sortedFleet) {
      const isDoorRunner = Boolean(n.caps?.includes("door-runner") || n.role === "door-runner" || snap.doorRunnerNodeIds?.includes(n.id));
      if (isDoorRunner && (snap.doorRunnerBlock === true || n.limits?.doorOnly === true)) {
        notes.push(`fleet ${n.label}: serving doors (doors only; pool jobs stay off the active door runner)`);
        continue;
      }
      const paused = capabilitySkip(need, n) ?? fleetPaused(n);
      if (paused) {
        notes.push(`fleet ${n.label}: ${paused}`);
        continue;
      }
      if (n.limits?.maxCpuPct === 0) {
        notes.push(`fleet ${n.label}: CPU slider at 0%`);
        continue;
      }
      const nodeDials = dialsForHost(`fleet:${n.id}`, snap.guardPolicy ?? null);
      const nodeCpuPct = n.telemetry?.cpuPct;
      if (nodeCpuPct != null && nodeCpuPct >= HARD_CPU_PCT) {
        out.push({ place: `fleet:${n.id}`, kind: "fleet", nodeId: n.id, label: `fleet ${n.label}`, busy: `busy (CPU ${nodeCpuPct}% >= ${HARD_CPU_PCT}% hard ceiling, spilling to next coolest node)` });
        continue;
      }
      if (nodeDials.spillCpuPct < 100 && nodeCpuPct != null && nodeCpuPct >= nodeDials.spillCpuPct) {
        out.push({ place: `fleet:${n.id}`, kind: "fleet", nodeId: n.id, label: `fleet ${n.label}`, busy: `busy (CPU ${nodeCpuPct}% >= ${nodeDials.spillCpuPct}%, spilling to next coolest node)` });
        continue;
      }
      const nodeRamTotal = n.hardware?.ramTotalGb ?? n.telemetry?.ramTotalGb;
      const nodeRamFree = n.telemetry?.ramFreeGb;
      if (nodeDials.spillRamPct < 100 && nodeRamTotal > 0 && nodeRamFree != null) {
        const nodeRamUsedPct = Math.round(((nodeRamTotal - nodeRamFree) / nodeRamTotal) * 100);
        if (nodeRamUsedPct >= nodeDials.spillRamPct) {
          out.push({ place: `fleet:${n.id}`, kind: "fleet", nodeId: n.id, label: `fleet ${n.label}`, busy: `busy (RAM ${nodeRamUsedPct}% >= ${nodeDials.spillRamPct}%, spilling to next coolest node)` });
          continue;
        }
      }
      const directSsh = nodeOs(n) === "linux" ? (snap.hostSshByNode?.[n.id] ?? null) : null;
      if (snap.sync && !directSsh && !n.caps?.includes("workspace")) {
        notes.push(`fleet ${n.label}: runs a worker without workspace sync; rerun its join command (\`compute fleet\`) to update it`);
        continue;
      }
      const allowGb = fleetRamGb(n.limits, nodeRamTotal);
      const freeGb = nodeRamFree ?? 0;
      if (freeGb < need.ramGb || allowGb < need.ramGb) {
        notes.push(`fleet ${n.label}: ${allowGb < need.ramGb ? `RAM slider allows ${allowGb} GB` : `${n.telemetry?.ramFreeGb ?? "?"} GB free`} < ${need.ramGb} GB`);
        continue;
      }
      const diskSkip = fleetDiskNote(n, need);
      if (diskSkip) {
        notes.push(`fleet ${n.label}: ${diskSkip}`);
        continue;
      }
      const cpuCap = n.limits?.maxCpuPct != null ? `, CPU capped at ${n.limits.maxCpuPct}%` : "";
      const fleetCores = Math.floor(Number(n.limits?.maxCores ?? n.hardware?.cores ?? 0));
      const afterCores = isDoorRunner ? Math.max(1, Math.floor(fleetCores / 4)) : 0;
      const doorSeatReserve = isDoorRunner ? Math.max(1, Math.floor(Math.max(1, fleetCores - afterCores) / 3)) : 0;
      const poolCores = isDoorRunner && fleetCores > 0 ? Math.max(1, fleetCores - afterCores - doorSeatReserve) : fleetCores;
      out.push({
        place: `fleet:${n.id}`,
        exclusive: false,
        ramGb: need.ramGb,
        capacityGb: allowGb,
        ...(poolCores > 0 ? { cores: reqCores, capacityCores: poolCores } : {}),
        kind: "fleet",
        nodeId: n.id,
        ...(directSsh ? { ssh: directSsh } : {}),
        why: `fleet node ${n.label} (${allowGb} GB RAM allowed${cpuCap}${isDoorRunner ? ", door-runner shared; 1 seat kept for doors" : ""}${directSsh ? `, direct ssh-mux ${directSsh}` : ""})`,
      });
    }
  }

  const colab = snap.colab;
  const colabSkip = capabilitySkip(need, { ...colab, capabilities: { gpuApi: "cuda", ...colab?.capabilities } }, "linux");
  if (colabSkip) notes.push(`colab: ${colabSkip}`);
  else if (colab?.available) {
    const COLAB_CPU_STD_RAM_GB = 10;
    const COLAB_CPU_HIGH_RAM_GB = 50;
    const tiers = need.gpu ? gpuCascade(need) : [];
    const needHighMem = !need.gpu && need.ramGb > COLAB_CPU_STD_RAM_GB;
    const now = snap.now ?? Date.now();
    if (!need.gpu && need.ramGb > COLAB_CPU_HIGH_RAM_GB) {
      notes.push(`colab: high-RAM CPU sessions have ~51 GB RAM, need ${need.ramGb} GB`);
    } else {
      for (const s of colab.sessions || []) {
        if (!/^pool-/.test(s.name)) continue; // other tools' sessions are theirs
        const t = tierOf(s.hardware);
        if (need.gpu ? !(t && tiers.includes(t)) : t !== null) continue;
        if (needHighMem && !s.highMem) {
          notes.push(`colab:${s.name}: standard-RAM session (~12 GB), needs ${need.ramGb} GB`);
          continue;
        }
        if (isColabWarmBusy(s.name, { leases: snap.leases, now })) {
          notes.push(`colab:${s.name}: busy with another SSH job (avoiding HTTP 429)`);
          continue;
        }
        out.push({ place: `colab:${s.name}`, exclusive: true, kind: "colab", session: s.name, warm: true, highMem: Boolean(s.highMem), why: `warm Colab ${s.hardware}${s.highMem ? " (high-RAM)" : ""} session ${s.name}` });
      }
      if (need.gpu && !tiers.length) notes.push(`colab: no GPU has ${need.vramGb} GB VRAM`);
      else {
        // Where the runners are kept, both of the account's sessions are theirs, also while one of them is starting again.
        const full = RUNNERS.every((r) => readColabDoor(stateFile(r)).at);
        const reqTiers = need.gpu ? tiers : full && !need.quiet ? [] : ["CPU"];
        const readyTiers = [];
        const cooled = [];
        for (const t of reqTiers) {
          const bo = colabBackoff(t, { now });
          if (bo) cooled.push(`${t} (${bo.remainingS}s left)`);
          else readyTiers.push(t);
        }
        if (!readyTiers.length) {
          notes.push(cooled.length ? `colab:new: in capacity backoff for ${cooled.join(", ")}` : "colab:new: the account's two sessions are the runners");
        } else {
          out.push({
            place: "colab:new",
            exclusive: false,
            kind: "colab",
            tiers: readyTiers,
            highMem: !need.gpu,
            why: need.gpu ? `new Colab session, tries ${readyTiers.join(" > ")}` : "new Colab high-RAM CPU session",
          });
        }
      }
    }
  } else notes.push(`colab: ${colab?.error || "CLI not available on this machine"}`);

  if (need.gpu) {
    const wantGb = need.vramGb || 1;
    for (const n of fleetMachines(snap)) {
      const lim = n.limits ?? {};
      const t = n.telemetry ?? {};
      const hw = n.hardware ?? {};
      const paused = capabilitySkip(need, n) ?? fleetPaused(n);
      const vramGb = fleetVramGb(lim, hw.vramTotalGb);
      const maxTemp = lim.maxGpuTempC ?? FLEET_GPU_TEMP_C;
      let why = null;
      if (paused) why = paused;
      else if (!hw.gpuName || !(hw.vramTotalGb > 0)) why = "no GPU";
      else if ((lim.maxGpuPct ?? 100) <= 0 || lim.gpuMode === "off") why = "GPU slider at 0%";
      else if (need.card && !String(hw.gpuName).toUpperCase().includes(need.card)) why = `has ${hw.gpuName}, not ${need.card}`;
      else if (t.gpuTempC != null && t.gpuTempC >= maxTemp) why = `GPU at ${t.gpuTempC} °C, at or over its ${maxTemp} °C limit`;
      else if (lim.gpuMode === "idle" && (t.gpuUtilPct ?? 0) >= 35) why = `GPU busy (${t.gpuUtilPct}%) and set to Idle only`;
      else if (vramGb < wantGb) why = `GPU slider allows ${vramGb.toFixed(1)} GB VRAM < ${wantGb} GB`;
      else if (fleetDiskNote(n, need)) why = fleetDiskNote(n, need);
      else if (snap.sync && !n.caps?.includes("workspace")) why = "runs a worker without workspace sync; rerun its join command (`compute fleet`) to update it";
      if (why) {
        notes.push(`fleet ${n.label}: ${why}`);
        continue;
      }
      out.push({
        place: `fleet:${n.id}`,
        exclusive: true,
        kind: "fleet",
        gpu: true,
        nodeId: n.id,
        why: `fleet node ${n.label}: ${hw.gpuName}, ${vramGb.toFixed(1)} GB VRAM allowed${t.gpuTempC != null ? `, ${t.gpuTempC} °C` : ""}`,
      });
    }
  }

  // The idle PC before GCP: a Spot VM takes minutes to boot and spends credit, idle cores here start now.
  if (pcLast) out.push(pcLast);

  const gcp = snap.gcp;
  const gcpSkip = capabilitySkip(need, { ...gcp, capabilities: { gpuApi: "cuda", ...gcp?.capabilities } }, "linux");
  if (GCP_EXECUTION_DISABLED) notes.push(`gcp: ${GCP_EXECUTION_DISABLED_REASON}`);
  else if (gcpSkip) notes.push(`gcp: ${gcpSkip}`);
  else if (snap.noPaid) notes.push("gcp: skipped (--no-paid)");
  else if (gcp?.available) {
    const leasedPlaces = new Set((snap.leases || []).map((l) => l.place));
    if (!need.gpu) {
      for (const w of gcp.warmVms || []) {
        if (!w?.name || !w.ip || leasedPlaces.has(`gcp:${w.name}`)) continue;
        if ((w.ramGb ?? 8) - 1 < (need?.ramGb ?? DEFAULT_CPU_RAM_GB)) continue;
        out.push({
          place: `gcp:${w.name}`,
          exclusive: true,
          kind: "gcp",
          warm: true,
          vm: w,
          machine: w.machine,
          tier: null,
          usdH: w.usdH ?? 0.045,
          why: `warm GCP Spot ${w.machine ?? "CPU"} VM ${w.name} (0s boot, warm cache)`,
        });
      }
    }
    const spec = machineFor(need);
    if (!spec) notes.push(`gcp: no machine we have quota for fits need "${need.text}"`);
    else {
      const usdH = hourlyUsd(spec, gcp.prices ?? FALLBACK_PRICES, spec.tier ? 150 : 20);
      out.push({
        place: "gcp:new",
        exclusive: false,
        kind: "gcp",
        machine: spec.machine,
        tier: spec.tier ?? null,
        usdH,
        why: `new GCP Spot ${spec.machine}${spec.tier ? ` + ${spec.tier}` : ""}, ~$${usdH.toFixed(usdH < 0.1 ? 3 : 2)}/h from free credit`,
      });
    }
  } else notes.push(`gcp: ${gcp?.error || "gcloud not installed on this machine"}`);

  for (const p of snap.extraProviders || []) {
    try {
      const r = p.candidates(need, snap);
      for (const c of r.candidates) {
        const skip = capabilitySkip(need, c, c.os ?? nodeOs(c));
        if (skip) notes.push(`${c.place}: ${skip}`);
        else out.push(c);
      }
      notes.push(...r.notes);
    } catch (e) {
      notes.push(`${p.id}: ${e.message}`);
    }
  }

  // The cost order puts the RTX 3070 before GCP's scarce credit (cost-order.mjs), only while the GPU broker answers
  // and shows no game: the broker is what yields the card the moment one starts.
  if (need.gpu && snap.costOrder?.gpu?.pc && pc?.local) {
    const b = pc.gpuBroker;
    const skip = pcSkip ?? (gaming ? `a game is active (${pc.activeGames.map((g) => g.name).join(", ")})` : !b ? "the GPU broker did not answer, so it cannot yield the card to a game" : pcPressure(pc));
    const r = skip ? { note: skip } : pcGpuCheck(pc, need);
    if (r.candidate) out.push({ ...r.candidate, why: `${r.candidate.why} (broker shows no game)` });
    else notes.push(`pc: ${r.note}`);
  } else if (need.gpu) notes.push("pc: the RTX 3070 only takes jobs that ask for it (--need rtx3070 or gpu,local)");
  return { candidates: out, notes };
}

/** The RTX 3070 for a GPU job: { candidate } when the broker shows no game or holder and the card has room, else { note }. */
function pcGpuCheck(pc, need) {
  const g = pc.gpu;
  const b = pc.gpuBroker ?? null;
  const rawFreeGb = g ? (g.vramTotalMb - g.vramUsedMb) / 1024 : 0;
  const yieldGb = !b?.holder && !b?.ownerGame && Number(b?.yieldableVramGb) > 0 ? Number(b.yieldableVramGb) : 0;
  const totalGb = g ? g.vramTotalMb / 1024 : 0;
  const freeGb = Math.min(totalGb, rawFreeGb + yieldGb);
  const wantGb = need.vramGb || 1;
  // NVIDIA reports utilization.gpu relative to the current clock state: Chrome/Discord video at 210 MHz / ~20 W
  // reads 30-40% util while the card is actually idle. Only treat 30-69% util as busy when power draw confirms real work.
  const utilBusy = g && (g.utilPct >= 70 || (g.utilPct >= 30 && (g.powerW == null || g.powerW >= 60)));
  if (!g) return { note: "no NVIDIA GPU found" };
  if (need.card && !String(g.name).toUpperCase().includes(need.card.replace(/^RTX /, ""))) return { note: `has ${g.name}, not ${need.card}` };
  if (b?.ownerGame) return { note: `a game is active (${b.ownerGame.name ?? "game"})` };
  if (b?.holder) return { note: `${g.name} is held by ${b.holder.label ?? b.holder.id} (pid ${b.holder.pid})` };
  if (freeGb < wantGb || (utilBusy && !yieldGb)) {
    const holders = [
      ...(pc.gpuApps || []).map((a) => `${a.name} (pid ${a.pid}, ${(a.usedMb / 1024).toFixed(1)} GB VRAM)`),
      ...(pc.gpuApps?.length ? [] : (pc.heavyLocal || []).map((h) => `${h.name} (${h.ramGb} GB RAM)`)),
    ].join(", ");
    const why = [
      utilBusy ? `${g.utilPct}% util${g.powerW != null ? ` at ${Math.round(g.powerW)} W` : " >= 30%"}` : "",
      freeGb < wantGb ? `${rawFreeGb.toFixed(1)} GB VRAM free < ${wantGb} GB` : "",
    ].filter(Boolean).join(", ");
    return { note: `${g.name} is busy (${why})${holders ? ` held by ${holders}` : ""}` };
  }
  const yieldNote = yieldGb > 0 && rawFreeGb < wantGb
    ? `${rawFreeGb.toFixed(1)} GB free + ${yieldGb.toFixed(1)} GB yieldable (${(b.yieldableTenants || []).join(", ")})`
    : `${rawFreeGb.toFixed(1)} GB VRAM free`;
  return { candidate: { place: "pc:gpu", exclusive: true, kind: "local", why: `${g.name} ready, ${yieldNote}, no game` } };
}
