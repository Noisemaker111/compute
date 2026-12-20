// Pure 1:1 capacity box models, physical-core/thread liquid utilization models, component name helpers,
// and cross-resource workload entanglement summaries for live machines.

import type { PoolPlaceSummary, PoolRunningJob } from "../../shared/types";
import { diskHealthLevel, estimatedStartMs, formatNumber } from "../format";
import {
  HELD_COLOR,
  HELD_PROJECT,
  HOST_LOAD_COLOR,
  HOST_LOAD_PROJECT,
  isPoolJob,
  jobDisplayCmd,
  jobGridCores,
  jobProject,
  projectColor,
  projectsMatch,
  type GpuServiceLease,
  type HardwareMeta,
} from "../liveTypes";
import type { GridGroupInput } from "./gridLayout";

export const VRAM_COLOR = "#0891B2";
export const RAM_COLOR = "#059669";
export const DISK_OK_COLOR = "#EA580C";
export const DISK_LOW_COLOR = "#D97706";
export const DISK_CRITICAL_COLOR = "#DC2626";

export interface ExactRectGrid {
  total: number;
  rows: number;
  /** Maximum columns in any row (= exact column count when `exact` is true). */
  cols: number;
  /** Exact number of squares per row; sum(rowCounts) === total and every row fills 100% width with 0 missing boxes. */
  rowCounts: number[];
  /** True when `cols` divides `total` evenly so every row has the exact same square count. */
  exact: boolean;
}

export interface CapacityScale {
  unitGb: number;
  squares: number;
  cols: number;
  rows: number;
  rowCounts: number[];
  exact: boolean;
}

/**
 * Picks a zero-ragged rectangle layout for `count` hardware units (cores, RAM/VRAM/Storage GB):
 * 1. First searches for an exact divisor `cols` in `[minCols, maxCols]` closest to `targetCols` so `rows * cols === count`.
 * 2. For rare primes or counts with no divisor in range, distributes `count` evenly across `rows` rows where each row has
 *    `floor(count/rows)` or `ceil(count/rows)` squares stretched flush across 100% width (zero missing trailing boxes).
 */
export function chooseExactRectGrid(
  count: number,
  opts: { minCols: number; maxCols: number; targetCols: number },
): ExactRectGrid {
  const total = Math.max(1, Math.round(Number.isFinite(count) ? count : 1));
  const minC = Math.max(1, Math.min(total, Math.round(opts.minCols)));
  const maxC = Math.max(minC, Math.min(total, Math.round(opts.maxCols)));
  const target = Math.max(minC, Math.min(maxC, Math.round(opts.targetCols)));

  let bestDiv: number | null = null;
  let bestDist = Infinity;
  for (let c = minC; c <= maxC; c++) {
    if (total % c !== 0) continue;
    const dist = Math.abs(c - target);
    // On tie, prefer slightly more columns so horizontal hardware sticks stay compact vertically.
    if (dist < bestDist || (dist === bestDist && (bestDiv === null || c > bestDiv))) {
      bestDist = dist;
      bestDiv = c;
    }
  }

  if (bestDiv !== null) {
    const rows = total / bestDiv;
    return {
      total,
      rows,
      cols: bestDiv,
      rowCounts: Array.from({ length: rows }, () => bestDiv!),
      exact: true,
    };
  }

  let rows = Math.max(1, Math.round(total / target));
  while (Math.ceil(total / rows) > maxC) rows += 1;
  while (rows > 1 && Math.floor(total / rows) < minC) rows -= 1;

  const base = Math.floor(total / rows);
  const rem = total - base * rows;
  const rowCounts: number[] = [];
  for (let r = 0; r < rows; r++) {
    rowCounts.push(r < rem ? base + 1 : base);
  }
  return {
    total,
    rows,
    cols: rowCounts[0] ?? total,
    rowCounts,
    exact: rem === 0,
  };
}

/** Adaptive target columns for 1:1 GB NVMe storage matrices (exact divisors for 512/960/1000/1863/2000 GB). */
export function chooseStorageGrid(totalGb: number): ExactRectGrid {
  const total = Math.max(1, Math.round(Number.isFinite(totalGb) ? totalGb : 1));
  if (total <= 16) return chooseExactRectGrid(total, { minCols: Math.min(total, 4), maxCols: 16, targetCols: total });
  if (total <= 64) return chooseExactRectGrid(total, { minCols: 8, maxCols: 32, targetCols: 16 });
  const targetCols = Math.max(24, Math.round(Math.sqrt(total * 4.5)));
  const minCols = Math.min(total, Math.max(16, Math.round(targetCols * 0.5)));
  const maxCols = Math.min(total, total <= 2048 ? 96 : Math.max(96, Math.round(targetCols * 1.45)));
  return chooseExactRectGrid(total, { minCols, maxCols, targetCols });
}

/** Equal-row grid helper for physical CPU cores so every core row is 100% full on mobile & desktop. */
export function chooseCpuCoreGrid(physicalCores: number): ExactRectGrid {
  const total = Math.max(1, Math.round(Number.isFinite(physicalCores) ? physicalCores : 1));
  if (total <= 4) return chooseExactRectGrid(total, { minCols: 2, maxCols: 4, targetCols: total });
  if (total <= 16) return chooseExactRectGrid(total, { minCols: 2, maxCols: 6, targetCols: 4 });
  if (total <= 32) return chooseExactRectGrid(total, { minCols: 4, maxCols: 8, targetCols: 8 });
  return chooseExactRectGrid(total, { minCols: 4, maxCols: 12, targetCols: 8 });
}

/** Derives authentic laser-etched CPU IHS silkscreen engraving from model & topology. */
export function cpuEngravingText(
  cpuModel: string | null | undefined,
  physicalCores: number,
  logicalThreads: number,
): string {
  const raw = (cpuModel || "").trim();
  const upper = raw.toUpperCase();
  let socket = "LGA";
  if (/\bEPYC\s+9\d{3}/i.test(raw)) socket = "SP5";
  else if (/\bEPYC\s+7\d{3}/i.test(raw) || /\bEPYC\b/i.test(raw)) socket = "SP3";
  else if (/\bRYZEN\b.*\b[789]\d{3}/i.test(raw)) socket = "AM5";
  else if (/\bRYZEN\b/i.test(raw)) socket = "AM4";
  else if (/\bCORE\s+ULTRA\b/i.test(raw)) socket = "LGA1851";
  else if (/\bi[3579]-1[234]\d{3}/i.test(raw)) socket = "LGA1700";
  else if (/\bXEON\s+E-2[23]\d{2}/i.test(raw)) socket = "LGA1200";
  else if (/\bXEON\b/i.test(raw)) socket = "LGA";
  else if (/\bAPPLE\s+M\d/i.test(raw)) socket = "SILICON";

  const label = raw ? upper.replace(/\s+/g, " ").replace(/\bI([3579])-(\d)/g, "i$1-$2") : "PROCESSOR";
  const topo = physicalCores < logicalThreads ? `${physicalCores}C / ${logicalThreads}T` : `${logicalThreads}C`;
  return `${label} · ${socket} · ${topo}`;
}

/** Derives authentic GPU backplate / shroud laser-etched spec engraving. */
export function gpuEngravingText(gpuName: string | null | undefined, vramTotalGb: number): string {
  const clean = (gpuName || "").trim();
  const brand = clean
    ? clean.replace(/^NVIDIA\s+/i, "").replace(/^AMD\s+/i, "").toUpperCase()
    : "DISCRETE GPU";
  let memType = "GDDR6";
  let pcie = "PCIe 4.0 x16";
  if (/\bRTX\s*50\d{2}/i.test(clean)) {
    memType = "GDDR7";
    pcie = "PCIe 5.0 x16";
  } else if (/\bRTX\s*(4070|4080|4090|3080|3090|3070\s*Ti)/i.test(clean)) {
    memType = "GDDR6X";
  } else if (/\b(H100|H200|B200|B100)\b/i.test(clean)) {
    memType = "HBM3";
    pcie = "PCIe 5.0 x16";
  } else if (/\bA100\b/i.test(clean)) {
    memType = "HBM2e";
  }
  const vram = `${formatNumber(vramTotalGb, 0)} GB ${memType}`;
  return `${brand} · ${vram} · ${pcie}`;
}

/** Derives authentic DDR DIMM heatspreader silkscreen spec engraving (e.g. `DDR5 · 5600 MT/s · 64 GB · 288-PIN DIMM`). */
export function ramEngravingText(ramTotalGb: number, ramModel: string | null | undefined): string {
  const clean = (ramModel || "").trim();
  const ddrMatch = /\b((?:LP)?DDR[345]X?)\b/i.exec(clean);
  const ddrGen = ddrMatch ? ddrMatch[1].toUpperCase() : "DDR";
  const isEcc = /\bECC\b/i.test(clean);
  const speedMatch = /(?:DDR[345]X?[- ]*|@\s*|\b)(\d{4})(?:\s*(?:MT\/s|MHz))?\b/i.exec(clean);
  const speed = speedMatch ? `${speedMatch[1]} MT/s` : null;
  const form = isEcc ? "RDIMM" : /\bSO-?DIMM\b/i.test(clean) ? "SO-DIMM" : "288-PIN DIMM";
  const genLabel = isEcc ? `${ddrGen} ECC` : ddrGen;
  const parts = [genLabel, speed, `${formatNumber(ramTotalGb, 0)} GB`, form].filter(Boolean);
  return parts.join(" · ");
}

/** Derives authentic M.2 2280 NVMe thermal label engraving with capacity and optional probed R/W speed. */
export function diskEngravingText(
  diskModel: string | null | undefined,
  diskTotalGb: number | null | undefined,
  readMBs?: number | null,
  writeMBs?: number | null,
): string {
  const clean = (diskModel || "").trim();
  let pcie = "NVMe PCIe 4.0 x4";
  if (/\b(Gen\s*5|PCIe\s*5|T70[05]|9100\s*PRO)\b/i.test(clean)) pcie = "NVMe PCIe 5.0 x4";
  else if (/\b(970\s*EVO|970\s*PRO|SN550|PCIe\s*3|Gen\s*3)\b/i.test(clean)) pcie = "NVMe PCIe 3.0 x4";
  else if (/\bSATA\b/i.test(clean) && !/\bNVMe\b/i.test(clean)) pcie = "SATA III";

  const cap = diskTotalGb && diskTotalGb > 0 ? `${formatNumber(Math.round(diskTotalGb), 0)} GB` : null;
  const hasIo = (typeof readMBs === "number" && readMBs > 0) || (typeof writeMBs === "number" && writeMBs > 0);
  const io = hasIo
    ? `R ${formatNumber(Math.round(readMBs ?? 0), 0)} / W ${formatNumber(Math.round(writeMBs ?? 0), 0)} MB/s`
    : null;
  return ["M.2 2280", pcie, cap, io].filter(Boolean).join(" · ");
}

/** Shortens verbose GPU vendor prefixes for compact labels while keeping model names intact. */
export function shortGpuName(name: string | null | undefined): string {
  const clean = (name || "").trim();
  if (!clean) return "GPU";
  return clean
    .replace(/^NVIDIA\s+GeForce\s+/i, "")
    .replace(/^NVIDIA\s+/i, "")
    .replace(/^AMD\s+Radeon\s+/i, "")
    .replace(/^Intel\s+Arc\s+/i, "Arc ");
}

export function formatCpuComponentName(cpuModel: string | null | undefined): string {
  const clean = (cpuModel || "").trim();
  return clean || "CPU";
}

export function formatGpuComponentName(gpuName: string | null | undefined): string {
  const clean = (gpuName || "").trim();
  return clean || "GPU";
}

export function formatRamComponentName(ramTotalGb: number, ramModel: string | null | undefined): string {
  const size = `${formatNumber(ramTotalGb, 0)} GB`;
  const clean = (ramModel || "").trim();
  if (!clean) return `RAM · ${size}`;
  if (/\b\d+\s*GB\b/i.test(clean)) return clean;
  return `${size} ${clean}`;
}

export function formatDiskComponentName(diskModel: string | null | undefined): string {
  const clean = (diskModel || "").trim();
  return clean || "Disk";
}

/**
 * True 1:1 hardware capacity scaling with guaranteed equal full rows (zero missing trailing boxes):
 * - VRAM (PCIe GPU card): 1 box = 1 GB (`8 -> 4x2`, `12 -> 6x2`, `24 -> 8x3`).
 * - RAM (horizontal DDR DIMM stick): 1 box = 1 GB (`16 -> 16x1`, `32 -> 16x2`, `64 -> 32x2`, `128 -> 32x4`).
 * - Disk (horizontal M.2 2280 NVMe blade): 1 box = 1 GB (`512 -> 64x8`, `960 -> 64x15`, `1000 -> 50x20`, `1863 -> 81x23`).
 */
export function chooseCapacityScale(totalGb: number, kind: "vram" | "ram" | "disk"): CapacityScale {
  const safe = Math.max(1, Number.isFinite(totalGb) ? totalGb : 1);
  const squares = Math.max(1, Math.round(safe));
  if (kind === "vram") {
    const targetCols = squares <= 8 ? 4 : squares <= 12 ? 6 : squares <= 32 ? 8 : squares <= 48 ? 12 : 16;
    const grid = chooseExactRectGrid(squares, {
      minCols: Math.min(squares, 4),
      maxCols: Math.min(squares, 16),
      targetCols,
    });
    return { unitGb: 1, squares, cols: grid.cols, rows: grid.rows, rowCounts: grid.rowCounts, exact: grid.exact };
  }
  if (kind === "ram") {
    const targetCols = squares <= 16 ? squares : squares <= 48 ? 16 : 32;
    const grid = chooseExactRectGrid(squares, {
      minCols: Math.min(squares, 8),
      maxCols: Math.min(squares, 32),
      targetCols,
    });
    return { unitGb: 1, squares, cols: grid.cols, rows: grid.rows, rowCounts: grid.rowCounts, exact: grid.exact };
  }
  const grid = chooseStorageGrid(squares);
  return { unitGb: 1, squares, cols: grid.cols, rows: grid.rows, rowCounts: grid.rowCounts, exact: grid.exact };
}

// ── Liquid 1:1 Capacity Matrices (RAM, VRAM, Disk) ──────────────────────────

export type LiquidBandKind = "running" | "starting" | "system" | "held" | "lease" | "disk";

export interface LiquidBand {
  id: string;
  project: string;
  label: string;
  color: string;
  /** Fraction of this box filled by this band (0..1), stacked bottom-up. */
  fraction: number;
  kind: LiquidBandKind;
  jobId?: string;
  leaseId?: string;
}

export interface LiquidBox {
  index: number;
  bands: LiquidBand[];
  /** Total filled fraction 0..1 inside this box. */
  fillFraction: number;
  unitGb: number;
}

export interface CapacityShare {
  key: string;
  project: string;
  label: string;
  color: string;
  gb: number;
  kind: LiquidBandKind;
  jobId?: string;
  leaseId?: string;
}

export interface CapacityMatrix {
  scale: CapacityScale;
  boxes: LiquidBox[];
  shares: CapacityShare[];
  totalGb: number;
  usedGb: number;
  heldGb: number;
  freeGb: number;
}

const EPS = 0.0005;

/** Packs sequential GB shares into exact unit boxes with bottom-up fractional liquid fills; held sits at the tail. */
export function packLiquidBoxes(
  scale: CapacityScale,
  activeShares: readonly CapacityShare[],
  heldShare: CapacityShare | null,
): LiquidBox[] {
  const boxes: LiquidBox[] = Array.from({ length: scale.squares }, (_, index) => ({
    index,
    bands: [],
    fillFraction: 0,
    unitGb: scale.unitGb,
  }));

  if (heldShare && heldShare.gb > EPS) {
    let rem = Math.min(scale.squares, heldShare.gb / scale.unitGb);
    for (let idx = scale.squares - 1; idx >= 0 && rem > EPS; idx--) {
      const take = Math.min(1, rem);
      boxes[idx].bands.push({
        id: heldShare.key,
        project: heldShare.project,
        label: heldShare.label,
        color: heldShare.color,
        fraction: take,
        kind: "held",
      });
      boxes[idx].fillFraction = Math.min(1, boxes[idx].fillFraction + take);
      rem -= take;
    }
  }

  let idx = 0;
  for (const share of activeShares) {
    if (share.gb <= EPS) continue;
    let rem = share.gb / scale.unitGb;
    while (rem > EPS && idx < scale.squares) {
      const avail = Math.max(0, 1 - boxes[idx].fillFraction);
      if (avail <= EPS) {
        idx += 1;
        continue;
      }
      const take = Math.min(avail, rem);
      boxes[idx].bands.push({
        id: share.key,
        project: share.project,
        label: share.label,
        color: share.color,
        fraction: take,
        kind: share.kind,
        jobId: share.jobId,
        leaseId: share.leaseId,
      });
      boxes[idx].fillFraction = Math.min(1, boxes[idx].fillFraction + take);
      rem -= take;
      if (1 - boxes[idx].fillFraction <= EPS) idx += 1;
    }
  }

  return boxes;
}

export function buildRamMatrix(place: PoolPlaceSummary, jobs: readonly PoolRunningJob[]): CapacityMatrix {
  const totalGb = Math.max(1, place.ramTotalGb);
  const scale = chooseCapacityScale(totalGb, "ram");
  if (!place.online || place.ramTotalGb <= 0) {
    return {
      scale,
      boxes: packLiquidBoxes(scale, [], null),
      shares: [],
      totalGb,
      usedGb: 0,
      heldGb: 0,
      freeGb: totalGb,
    };
  }

  const heldGb = Math.min(totalGb, Math.max(0, place.ramHeldForOwnerGb));
  const maxActiveGb = Math.max(0, totalGb - heldGb);
  const usedGb = Math.min(maxActiveGb, Math.max(0, place.ramInUseGb));

  // Aggregate active pool jobs' RAM by project so each project gets its own color across RAM boxes.
  const poolJobs = jobs.filter((j) => isPoolJob(j) && j.ramGb > 0);
  const byProject = new Map<string, { project: string; gb: number; color: string; jobId: string }>();
  let rawJobGb = 0;
  for (const j of poolJobs) {
    const proj = jobProject(j);
    const key = proj.toLowerCase();
    rawJobGb += j.ramGb;
    const cur = byProject.get(key);
    if (cur) cur.gb += j.ramGb;
    else byProject.set(key, { project: proj, gb: j.ramGb, color: projectColor(proj), jobId: j.id });
  }

  const activeShares: CapacityShare[] = [];
  const jobScale = rawJobGb > usedGb && rawJobGb > 0 ? usedGb / rawJobGb : 1;
  let assignedJobGb = 0;
  for (const [k, entry] of byProject.entries()) {
    const gb = Math.round(entry.gb * jobScale * 100) / 100;
    if (gb <= EPS) continue;
    assignedJobGb += gb;
    activeShares.push({
      key: `ram-proj-${k}`,
      project: entry.project,
      label: `${entry.project} · ${formatNumber(gb)} GB RAM`,
      color: entry.color,
      gb,
      kind: "running",
      jobId: entry.jobId,
    });
  }

  const hostRamGb = Math.max(0, Math.round((usedGb - assignedJobGb) * 100) / 100);
  if (hostRamGb > EPS) {
    activeShares.push({
      key: "ram-host",
      project: HOST_LOAD_PROJECT,
      label: `Host RAM · ${formatNumber(hostRamGb)} GB`,
      color: HOST_LOAD_COLOR,
      gb: hostRamGb,
      kind: "system",
    });
  }

  const heldShare: CapacityShare | null =
    heldGb > EPS
      ? {
          key: "ram-held",
          project: HELD_PROJECT,
          label: `RAM reserved for owner · ${formatNumber(heldGb)} GB`,
          color: HELD_COLOR,
          gb: heldGb,
          kind: "held",
        }
      : null;

  const boxes = packLiquidBoxes(scale, activeShares, heldShare);
  const shares = heldShare ? [...activeShares, heldShare] : activeShares;
  const freeGb = Math.max(0, totalGb - usedGb - heldGb);
  return { scale, boxes, shares, totalGb, usedGb, heldGb, freeGb };
}

export function buildVramMatrix(
  place: PoolPlaceSummary,
  jobs: readonly PoolRunningJob[],
  activeGpuLease?: GpuServiceLease | null,
): CapacityMatrix | null {
  if (place.vramTotalGb <= 0) return null;
  const totalGb = place.vramTotalGb;
  const scale = chooseCapacityScale(totalGb, "vram");
  if (!place.online) {
    return {
      scale,
      boxes: packLiquidBoxes(scale, [], null),
      shares: [],
      totalGb,
      usedGb: 0,
      heldGb: 0,
      freeGb: totalGb,
    };
  }

  const heldGb = Math.min(totalGb, Math.max(0, place.vramHeldForOwnerGb));
  const maxActiveGb = Math.max(0, totalGb - heldGb);
  const usedGb = Math.min(maxActiveGb, Math.max(0, place.vramInUseGb));
  const activeShares: CapacityShare[] = [];
  let remaining = usedGb;

  if (activeGpuLease && activeGpuLease.vramGb > 0 && remaining > EPS) {
    const leaseGb = Math.min(remaining, activeGpuLease.vramGb);
    remaining = Math.max(0, Math.round((remaining - leaseGb) * 100) / 100);
    activeShares.push({
      key: `vram-lease-${activeGpuLease.id}`,
      project: activeGpuLease.lesseeHost,
      label: `${activeGpuLease.lesseeHost} lease · ${formatNumber(leaseGb)} GB VRAM`,
      color: VRAM_COLOR,
      gb: leaseGb,
      kind: "lease",
      leaseId: activeGpuLease.id,
    });
  }

  // Attribute any GPU-focused pool job or residual VRAM.
  const poolJobs = jobs.filter(isPoolJob);
  if (remaining > EPS && !activeGpuLease && poolJobs.length > 0) {
    const gpuJob = poolJobs.find((j) => /gpu|cuda|llama|vllm|torch|render|train/i.test(`${j.repo} ${j.cmd}`));
    if (gpuJob) {
      const proj = jobProject(gpuJob);
      activeShares.push({
        key: `vram-job-${gpuJob.id}`,
        project: proj,
        label: `${proj} · ${formatNumber(remaining)} GB VRAM`,
        color: projectColor(proj),
        gb: remaining,
        kind: "running",
        jobId: gpuJob.id,
      });
      remaining = 0;
    }
  }

  if (remaining > EPS) {
    const hasLease = activeShares.length > 0;
    activeShares.push({
      key: hasLease ? "vram-host" : "vram-used",
      project: HOST_LOAD_PROJECT,
      label: hasLease
        ? `Host VRAM · ${formatNumber(remaining)} GB`
        : `VRAM in use · ${formatNumber(remaining)} of ${formatNumber(totalGb)} GB`,
      color: hasLease ? HOST_LOAD_COLOR : VRAM_COLOR,
      gb: remaining,
      kind: hasLease ? "system" : "running",
    });
  }

  const heldShare: CapacityShare | null =
    heldGb > EPS
      ? {
          key: "vram-held",
          project: HELD_PROJECT,
          label: `VRAM reserved for owner · ${formatNumber(heldGb)} GB`,
          color: HELD_COLOR,
          gb: heldGb,
          kind: "held",
        }
      : null;

  const boxes = packLiquidBoxes(scale, activeShares, heldShare);
  const shares = heldShare ? [...activeShares, heldShare] : activeShares;
  const freeGb = Math.max(0, totalGb - usedGb - heldGb);
  return { scale, boxes, shares, totalGb, usedGb, heldGb, freeGb };
}

export function buildDiskMatrix(place: PoolPlaceSummary): CapacityMatrix | null {
  if (place.diskFreeGb == null || !place.diskTotalGb || place.diskTotalGb <= 0) return null;
  const totalGb = place.diskTotalGb;
  const scale = chooseCapacityScale(totalGb, "disk");
  if (!place.online) {
    return {
      scale,
      boxes: packLiquidBoxes(scale, [], null),
      shares: [],
      totalGb,
      usedGb: 0,
      heldGb: 0,
      freeGb: totalGb,
    };
  }
  const freeGb = Math.min(totalGb, Math.max(0, place.diskFreeGb));
  const usedGb = Math.max(0, totalGb - freeGb);
  const health = diskHealthLevel(freeGb, totalGb);
  const color = health === "critical" ? DISK_CRITICAL_COLOR : health === "low" ? DISK_LOW_COLOR : DISK_OK_COLOR;
  const activeShares: CapacityShare[] =
    usedGb > EPS
      ? [
          {
            key: "disk-used",
            project: "Disk",
            label: `Disk used · ${formatNumber(usedGb, 0)} of ${formatNumber(totalGb, 0)} GB (${formatNumber(freeGb, 0)} GB free)`,
            color,
            gb: usedGb,
            kind: "disk",
          },
        ]
      : [];
  const boxes = packLiquidBoxes(scale, activeShares, null);
  return { scale, boxes, shares: activeShares, totalGb, usedGb, heldGb: 0, freeGb };
}

// ── Physical Cores Sectioned into Hardware Threads + Multi-Workload Bands ───

export interface ThreadWorkloadBand {
  id: string;
  project: string;
  label: string;
  color: string;
  /** Utilization % contributed by this workload on this thread (0..100). */
  pct: number;
  kind: "running" | "starting" | "system" | "held";
  jobId?: string;
}

export interface ThreadCellModel {
  threadIndex: number;
  slotIndex: number;
  utilPct: number;
  held: boolean;
  bands: ThreadWorkloadBand[];
}

export interface PhysicalCoreModel {
  coreIndex: number;
  threads: ThreadCellModel[];
  avgUtilPct: number;
  allHeld: boolean;
  projectBreakdown: Array<{
    project: string;
    color: string;
    pct: number;
    kind: ThreadWorkloadBand["kind"];
    jobId?: string;
  }>;
}

export interface CpuLegendEntry {
  key: string;
  project: string;
  label: string;
  color: string;
  threads: number;
  avgUtilPct: number;
  kind: ThreadWorkloadBand["kind"];
  jobId?: string;
}

export interface CpuCoreModel {
  physicalCores: number;
  logicalThreads: number;
  inferredSmt: boolean;
  hasRealPerCoreUtil: boolean;
  cores: PhysicalCoreModel[];
  legend: CpuLegendEntry[];
  freeThreads: number;
  busyThreads: number;
}

function clampPct(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n)));
}

/** Deterministic per-thread ripple (0.86..1.14) so fallback utilization looks natural and never flickers. */
function threadRipple(idx: number): number {
  const table = [1.12, 0.92, 1.06, 0.88, 1.14, 0.95, 1.02, 0.86];
  return table[idx % table.length];
}

export function buildCpuCoreModel(args: {
  place: PoolPlaceSummary;
  jobs: readonly PoolRunningJob[];
  nowMs: number;
  hardwareMeta?: Partial<HardwareMeta>;
  hostDetail?: string;
}): CpuCoreModel {
  const { place, jobs, nowMs, hardwareMeta, hostDetail } = args;
  const logicalThreads = Math.max(1, Math.round(place.cpuCoresTotal));

  let physicalCores: number;
  let inferredSmt = false;
  const providedPhys = hardwareMeta?.physicalCores;
  if (typeof providedPhys === "number" && Number.isFinite(providedPhys) && providedPhys > 0 && providedPhys <= logicalThreads) {
    physicalCores = Math.round(providedPhys);
  } else if (logicalThreads >= 8 && logicalThreads % 2 === 0) {
    physicalCores = logicalThreads / 2;
    inferredSmt = true;
  } else {
    physicalCores = logicalThreads;
  }

  const heldCount = place.online ? Math.min(logicalThreads, Math.max(0, Math.round(place.cpuCoresHeldForOwner))) : 0;
  const availThreads = Math.max(0, logicalThreads - heldCount);
  const heldReason =
    place.status === "paused"
      ? "Paused"
      : place.status === "held-for-owner"
        ? place.statusDetail || HELD_PROJECT
        : HELD_PROJECT;

  interface JobRef {
    id: string;
    jobId: string;
    project: string;
    label: string;
    color: string;
    kind: "running" | "starting";
    cores: number;
  }

  const poolJobs = place.online ? jobs.filter(isPoolJob) : [];
  const jobRefs: JobRef[] = [];
  const threadJobRefs: JobRef[][] = Array.from({ length: logicalThreads }, () => []);
  let cursor = 0;

  for (const j of poolJobs) {
    const want = Math.min(availThreads, jobGridCores(j));
    if (want <= 0 || availThreads <= 0) continue;
    const proj = jobProject(j);
    const elapsedMs = Math.max(0, nowMs - Date.parse(j.startedAt));
    const ref: JobRef = {
      id: `job:${j.id}`,
      jobId: j.id,
      project: proj,
      label: `${proj}: ${jobDisplayCmd(j, 80)}`,
      color: projectColor(proj),
      kind: elapsedMs < estimatedStartMs(j.place) ? "starting" : "running",
      cores: want,
    };
    jobRefs.push(ref);
    for (let k = 0; k < want; k++) {
      const ti = (cursor + k) % availThreads;
      if (!threadJobRefs[ti].some((existing) => existing.jobId === ref.jobId)) {
        threadJobRefs[ti].push(ref);
      }
    }
    cursor = (cursor + want) % availThreads;
  }

  const uniqueJobThreads = threadJobRefs.filter((list) => list.length > 0).length;
  const hostCoresHint = Math.max(0, Math.round(place.cpuCoresInUse) - uniqueJobThreads);

  // Per-thread utilization: prefer real Track-1 coreUtilPct when provided, else deterministic distribution matching cpuPct.
  const realUtil = place.online && Array.isArray(hardwareMeta?.coreUtilPct) && hardwareMeta!.coreUtilPct!.length > 0
    ? hardwareMeta!.coreUtilPct!
    : null;
  const hasRealPerCoreUtil = Boolean(realUtil);

  const threadUtils: number[] = Array.from({ length: logicalThreads }, () => 0);

  if (place.online) {
    if (realUtil) {
      for (let t = 0; t < logicalThreads; t++) {
        threadUtils[t] = t >= availThreads ? 0 : clampPct(realUtil[t] ?? 0);
      }
    } else {
      const fallbackAvg =
        place.cpuPct != null
          ? clampPct(place.cpuPct)
          : clampPct((Math.max(0, place.cpuCoresInUse) / logicalThreads) * 100);
      const budget = fallbackAvg * logicalThreads;
      const weights: number[] = Array.from({ length: logicalThreads }, () => 0);
      let hostLeft = hostCoresHint;
      for (let t = 0; t < availThreads; t++) {
        const jCount = threadJobRefs[t].length;
        if (jCount > 0) {
          weights[t] = (1.0 + 0.25 * (jCount - 1)) * threadRipple(t);
        } else if (hostLeft > 0) {
          weights[t] = 0.68 * threadRipple(t);
          hostLeft -= 1;
        } else if (fallbackAvg > 0) {
          weights[t] = 0.08 * threadRipple(t);
        }
      }
      const wSum = weights.reduce((a, b) => a + b, 0);
      if (wSum > 0 && budget > 0) {
        // Two-pass capped proportional scaling so mean matches place.cpuPct without clipping high cores unfairly.
        let remBudget = budget;
        const locked = new Set<number>();
        for (let pass = 0; pass < 3; pass++) {
          let freeW = 0;
          for (let t = 0; t < availThreads; t++) if (!locked.has(t)) freeW += weights[t];
          if (freeW <= 0 || remBudget <= 0) break;
          let cappedAny = false;
          for (let t = 0; t < availThreads; t++) {
            if (locked.has(t)) continue;
            const raw = (weights[t] / freeW) * remBudget;
            if (raw >= 98) {
              threadUtils[t] = 98;
              remBudget -= 98;
              locked.add(t);
              cappedAny = true;
            } else {
              threadUtils[t] = clampPct(raw);
            }
          }
          if (!cappedAny) break;
        }
      }
    }
  }

  // Determine whether host OS activity coexists with pool jobs on this machine.
  const otherThreadsActive = threadUtils.some((u, t) => t < availThreads && threadJobRefs[t].length === 0 && u >= 8);
  const hostPresent = Boolean(hostDetail) || hostCoresHint > 0 || otherThreadsActive;
  const hostLabel = `Host load · ${Math.round(place.cpuPct ?? 0)}% CPU${hostDetail ? ` · ${hostDetail}` : ""}`;

  // Build ThreadCellModels with bottom-up multi-workload stacked bands.
  const threads: ThreadCellModel[] = [];
  for (let t = 0; t < logicalThreads; t++) {
    const isHeld = place.online && t >= availThreads;
    if (isHeld) {
      threads.push({
        threadIndex: t,
        slotIndex: 0,
        utilPct: 0,
        held: true,
        bands: [
          {
            id: "held",
            project: HELD_PROJECT,
            label: heldReason,
            color: HELD_COLOR,
            pct: 100,
            kind: "held",
          },
        ],
      });
      continue;
    }

    const util = place.online ? threadUtils[t] : 0;
    const refs = threadJobRefs[t];
    const bands: ThreadWorkloadBand[] = [];

    if (util > 0) {
      if (refs.length === 0) {
        bands.push({
          id: "system",
          project: HOST_LOAD_PROJECT,
          label: hostLabel,
          color: HOST_LOAD_COLOR,
          pct: util,
          kind: "system",
        });
      } else {
        // Reserve a crisp host share on busy shared threads when host load coexists with jobs.
        const shareHost = hostPresent && util >= 24 && (hostCoresHint > 0 || Boolean(hostDetail) || t % 2 === 0);
        const hostPct = shareHost ? Math.min(Math.max(8, Math.round(util * 0.24)), util - 12, 26) : 0;
        const jobBudget = Math.max(1, util - hostPct);

        // Split jobBudget across all jobs assigned to this thread.
        const perJobBase = Math.floor(jobBudget / refs.length);
        let remainder = jobBudget - perJobBase * refs.length;
        for (const ref of refs) {
          const pct = perJobBase + (remainder > 0 ? 1 : 0);
          if (remainder > 0) remainder -= 1;
          if (pct <= 0) continue;
          bands.push({
            id: ref.id,
            project: ref.project,
            label: ref.label,
            color: ref.color,
            pct,
            kind: ref.kind,
            jobId: ref.jobId,
          });
        }
        if (hostPct > 0) {
          bands.push({
            id: "system",
            project: HOST_LOAD_PROJECT,
            label: hostLabel,
            color: HOST_LOAD_COLOR,
            pct: hostPct,
            kind: "system",
          });
        }
      }
    }

    threads.push({
      threadIndex: t,
      slotIndex: 0,
      utilPct: util,
      held: false,
      bands,
    });
  }

  // Group logical threads into physical core boxes (supporting uniform SMT, non-SMT, and hybrid P+E CPUs).
  const extraThreads = Math.max(0, logicalThreads - physicalCores);
  const cores: PhysicalCoreModel[] = [];
  let tCursor = 0;

  for (let c = 0; c < physicalCores; c++) {
    const count = c < extraThreads ? 2 : 1;
    const coreThreads: ThreadCellModel[] = [];
    for (let s = 0; s < count && tCursor < threads.length; s++) {
      const cell = threads[tCursor++];
      cell.slotIndex = s;
      coreThreads.push(cell);
    }

    const allHeld = coreThreads.length > 0 && coreThreads.every((th) => th.held);
    const activeThreads = coreThreads.filter((th) => !th.held);
    const avgUtilPct =
      activeThreads.length > 0
        ? Math.round(activeThreads.reduce((acc, th) => acc + th.utilPct, 0) / activeThreads.length)
        : 0;

    // Aggregate per-project % across this physical core's threads.
    const projMap = new Map<
      string,
      { project: string; color: string; sumPct: number; kind: ThreadWorkloadBand["kind"]; jobId?: string }
    >();
    for (const th of coreThreads) {
      for (const b of th.bands) {
        const k = b.kind === "held" ? "held" : b.kind === "system" ? "system" : `p:${b.project.toLowerCase()}`;
        const cur = projMap.get(k);
        if (cur) cur.sumPct += b.pct;
        else projMap.set(k, { project: b.project, color: b.color, sumPct: b.pct, kind: b.kind, jobId: b.jobId });
      }
    }
    const denom = Math.max(1, coreThreads.length);
    const projectBreakdown = Array.from(projMap.values())
      .map((e) => ({
        project: e.project,
        color: e.color,
        pct: Math.round(e.sumPct / denom),
        kind: e.kind,
        jobId: e.jobId,
      }))
      .sort((a, b) => b.pct - a.pct);

    cores.push({ coreIndex: c, threads: coreThreads, avgUtilPct, allHeld, projectBreakdown });
  }

  // Build CPU legend aggregating threads & average util per project.
  const legendMap = new Map<
    string,
    {
      key: string;
      project: string;
      label: string;
      color: string;
      threads: Set<number>;
      pctSum: number;
      kind: ThreadWorkloadBand["kind"];
      jobId?: string;
    }
  >();

  for (const th of threads) {
    for (const b of th.bands) {
      const key = b.kind === "held" ? "held" : b.kind === "system" ? "system" : `p:${b.project.toLowerCase()}`;
      const label = b.kind === "held" ? heldReason : b.kind === "system" ? HOST_LOAD_PROJECT : b.project;
      const cur = legendMap.get(key);
      if (cur) {
        cur.threads.add(th.threadIndex);
        cur.pctSum += b.pct;
      } else {
        legendMap.set(key, {
          key,
          project: b.project,
          label,
          color: b.color,
          threads: new Set([th.threadIndex]),
          pctSum: b.pct,
          kind: b.kind,
          jobId: b.jobId,
        });
      }
    }
  }

  const order = (k: ThreadWorkloadBand["kind"]) => (k === "held" ? 2 : k === "system" ? 1 : 0);
  const legend: CpuLegendEntry[] = Array.from(legendMap.values())
    .map((e) => ({
      key: e.key,
      project: e.project,
      label: e.label,
      color: e.color,
      threads: e.threads.size,
      avgUtilPct: e.kind === "held" ? 0 : Math.round(e.pctSum / Math.max(1, e.threads.size)),
      kind: e.kind,
      jobId: e.jobId,
    }))
    .sort((a, b) => order(a.kind) - order(b.kind) || b.threads - a.threads);

  const busyThreads = threads.filter((th) => !th.held && th.utilPct >= 10).length;
  const freeThreads = Math.max(0, logicalThreads - heldCount - busyThreads);

  return {
    physicalCores,
    logicalThreads,
    inferredSmt,
    hasRealPerCoreUtil,
    cores,
    legend,
    freeThreads,
    busyThreads,
  };
}

// ── Cross-Resource Workload Entanglement Summary ────────────────────────────

export interface EntangledProjectSummary {
  project: string;
  color: string;
  threadsCount: number;
  avgThreadUtilPct: number;
  ramGb: number;
  vramGb: number;
  matchingJobs: PoolRunningJob[];
  matchingLease: GpuServiceLease | null;
}

export function buildEntangledSummary(args: {
  highlightedProject: string | null | undefined;
  jobs: readonly PoolRunningJob[];
  cpuModel: CpuCoreModel;
  ramMatrix: CapacityMatrix;
  vramMatrix: CapacityMatrix | null;
  activeGpuLease?: GpuServiceLease | null;
}): EntangledProjectSummary | null {
  const { highlightedProject, jobs, cpuModel, ramMatrix, vramMatrix, activeGpuLease } = args;
  if (!highlightedProject) return null;

  const matchingThreads: number[] = [];
  let displayProject = highlightedProject;
  let color =
    projectsMatch(highlightedProject, HOST_LOAD_PROJECT)
      ? HOST_LOAD_COLOR
      : projectsMatch(highlightedProject, HELD_PROJECT)
        ? HELD_COLOR
        : projectColor(highlightedProject);

  for (const core of cpuModel.cores) {
    for (const th of core.threads) {
      const band = th.bands.find((b) => projectsMatch(b.project, highlightedProject));
      if (band) {
        matchingThreads.push(band.kind === "held" ? 0 : band.pct);
        displayProject = band.project;
        color = band.color;
      }
    }
  }

  let ramGb = 0;
  for (const s of ramMatrix.shares) {
    if (projectsMatch(s.project, highlightedProject)) {
      ramGb += s.gb;
      displayProject = s.project;
      color = s.color;
    }
  }

  let vramGb = 0;
  if (vramMatrix) {
    for (const s of vramMatrix.shares) {
      if (projectsMatch(s.project, highlightedProject)) {
        vramGb += s.gb;
        displayProject = s.project;
        if (s.kind !== "lease") color = s.color;
        else if (matchingThreads.length === 0 && ramGb === 0) color = s.color;
      }
    }
  }

  const matchingJobs = jobs.filter((j) => isPoolJob(j) && projectsMatch(jobProject(j), highlightedProject));
  const matchingLease =
    activeGpuLease && projectsMatch(activeGpuLease.lesseeHost, highlightedProject) ? activeGpuLease : null;

  if (
    matchingThreads.length === 0 &&
    ramGb <= EPS &&
    vramGb <= EPS &&
    matchingJobs.length === 0 &&
    !matchingLease
  ) {
    return null;
  }

  const avgThreadUtilPct =
    matchingThreads.length > 0
      ? Math.round(matchingThreads.reduce((a, b) => a + b, 0) / matchingThreads.length)
      : 0;

  return {
    project: displayProject,
    color,
    threadsCount: matchingThreads.length,
    avgThreadUtilPct,
    ramGb: Math.round(ramGb * 10) / 10,
    vramGb: Math.round(vramGb * 10) / 10,
    matchingJobs,
    matchingLease,
  };
}

// ── Backwards-compatible GridGroupInput builders ────────────────────────────

export function buildVramGroups(place: PoolPlaceSummary, scale: CapacityScale): GridGroupInput[] {
  if (!place.online || place.vramTotalGb <= 0) return [];
  const groups: GridGroupInput[] = [];
  const heldUnits = Math.min(scale.squares, Math.max(0, Math.round(place.vramHeldForOwnerGb / scale.unitGb)));
  const rawUsed = place.vramInUseGb > 0 ? Math.max(1, Math.round(place.vramInUseGb / scale.unitGb)) : 0;
  const usedUnits = Math.min(scale.squares - heldUnits, rawUsed);
  if (heldUnits > 0) {
    groups.push({
      id: "vram-held",
      kind: "held",
      units: heldUnits,
      label: `VRAM reserved for owner · ${formatNumber(place.vramHeldForOwnerGb)} GB`,
      color: HELD_COLOR,
      project: HELD_PROJECT,
    });
  }
  if (usedUnits > 0) {
    groups.push({
      id: "vram-used",
      kind: "running",
      units: usedUnits,
      label: `VRAM in use · ${formatNumber(place.vramInUseGb)} of ${formatNumber(place.vramTotalGb)} GB`,
      color: VRAM_COLOR,
      project: HOST_LOAD_PROJECT,
    });
  }
  return groups;
}

export function buildRamGroups(place: PoolPlaceSummary, scale: CapacityScale): GridGroupInput[] {
  if (!place.online || place.ramTotalGb <= 0) return [];
  const groups: GridGroupInput[] = [];
  const heldGb = Math.max(0, place.ramHeldForOwnerGb);
  const usedGb = Math.min(place.ramTotalGb, Math.max(0, place.ramInUseGb));
  const heldUnits = Math.min(scale.squares, Math.max(0, Math.round(heldGb / scale.unitGb)));
  const rawUsed = usedGb > 0 ? Math.max(1, Math.round(usedGb / scale.unitGb)) : 0;
  const usedUnits = Math.min(scale.squares - heldUnits, rawUsed);
  if (heldUnits > 0) {
    groups.push({
      id: "ram-held",
      kind: "held",
      units: heldUnits,
      label: `RAM reserved for owner · ${formatNumber(heldGb)} GB`,
      color: HELD_COLOR,
      project: HELD_PROJECT,
    });
  }
  if (usedUnits > 0) {
    groups.push({
      id: "ram-used",
      kind: "running",
      units: usedUnits,
      label: `RAM in use · ${formatNumber(usedGb)} of ${formatNumber(place.ramTotalGb)} GB`,
      color: RAM_COLOR,
      project: HOST_LOAD_PROJECT,
    });
  }
  return groups;
}

export function buildDiskGroups(place: PoolPlaceSummary, scale: CapacityScale): GridGroupInput[] {
  if (!place.online || place.diskFreeGb == null || !place.diskTotalGb || place.diskTotalGb <= 0) return [];
  const usedGb = Math.max(0, place.diskTotalGb - place.diskFreeGb);
  const health = diskHealthLevel(place.diskFreeGb, place.diskTotalGb);
  const color = health === "critical" ? DISK_CRITICAL_COLOR : health === "low" ? DISK_LOW_COLOR : DISK_OK_COLOR;
  const rawUsed = usedGb > 0 ? Math.max(1, Math.round(usedGb / scale.unitGb)) : 0;
  const usedUnits = Math.min(scale.squares, rawUsed);
  if (usedUnits <= 0) return [];
  return [
    {
      id: "disk-used",
      kind: "running",
      units: usedUnits,
      label: `Disk used · ${formatNumber(usedGb, 0)} of ${formatNumber(place.diskTotalGb, 0)} GB (${formatNumber(place.diskFreeGb, 0)} GB free)`,
      color,
    },
  ];
}
