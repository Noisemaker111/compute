// Tactile Voltage Industrial hardware units for live machines:
// - Exportable per-component units (CpuHardwareUnit, GpuHardwareUnit, RamHardwareUnit, DiskHardwareUnit)
//   so LiveMachinesSection can group RAM next to RAM, CPU next to CPU, GPU next to GPU, and NVMe next to NVMe.
// - Clean 1-line title directly above each engraved physical hardware silhouette.
// - Guaranteed equal full rows (zero missing trailing boxes) on CPU cores, VRAM, RAM, and 1:1 GB <canvas> Storage.
// - Plain-text inline temps (zero pill/border) and cross-resource entangled workload highlighting.

import { useId, useMemo, useState } from "react";
import type { FleetNode, PoolPlaceSummary, PoolRunningJob } from "../../shared/types";
import {
  CPU_TEMP_CEILING_C,
  diskHealthLevel,
  formatDetroitTime,
  formatDurationMs,
  formatNumber,
  thermalLevel,
  type ThermalLevel,
} from "../format";
import {
  commandIsAbbreviated,
  hardwareMetaOf,
  HELD_COLOR,
  jobDisplayCmd,
  projectsMatch,
  withAlpha,
  type GpuServiceLease,
  type TelemetryPoint,
} from "../liveTypes";
import { CpuPackageShell, GpuCardShell, GpuFanMark, NvmeStickShell, RamDimmShell } from "./HardwareShells";
import {
  buildCpuCoreModel,
  buildEntangledSummary,
  buildRamMatrix,
  buildVramMatrix,
  chooseCpuCoreGrid,
  cpuEngravingText,
  DISK_CRITICAL_COLOR,
  DISK_LOW_COLOR,
  DISK_OK_COLOR,
  diskEngravingText,
  formatCpuComponentName,
  formatDiskComponentName,
  formatGpuComponentName,
  formatRamComponentName,
  gpuEngravingText,
  ramEngravingText,
  VRAM_COLOR,
  type CapacityMatrix,
  type CpuCoreModel,
  type EntangledProjectSummary,
  type PhysicalCoreModel,
  type ThreadCellModel,
} from "./resourceBlocks";
import { Sparkline } from "./Sparkline";
import { StorageCanvasMatrix } from "./StorageCanvasMatrix";

interface ServerSquareGridProps {
  place: PoolPlaceSummary;
  jobs: PoolRunningJob[];
  nowMs: number;
  stoppingJobId: string | null;
  onStopJob: (job: PoolRunningJob) => void;
  hostDetail?: string;
  onOpenControls?: () => void;
  node?: FleetNode;
  history?: TelemetryPoint[];
  sparkSpanMinutes?: number;
  activeGpuLease?: GpuServiceLease | null;
  highlightedProject?: string | null;
  pinnedProject?: string | null;
  onHoverProject?: (project: string | null) => void;
  onTogglePinProject?: (project: string) => void;
}

const THERMAL_WORD: Record<ThermalLevel, string> = { cool: "Cool", warm: "Warm", hot: "Hot" };
const THERMAL_TEXT_CLASS: Record<ThermalLevel, string> = {
  cool: "text-[#15803d]",
  warm: "text-[#b45309]",
  hot: "text-[#c81e1e]",
};

/** Plain-text colored temperature inline beside metrics — zero background fill, zero border, zero pill box. */
export function InlineTemp({
  tempC,
  ceiling,
  showCap = false,
  testId,
}: {
  tempC: number | null | undefined;
  ceiling: number;
  showCap?: boolean;
  testId?: string;
}) {
  const lvl = thermalLevel(tempC, ceiling);
  if (lvl == null || tempC == null) {
    return (
      <span data-testid={testId} className="font-mono text-[11px] text-[#585e6c] tabular-nums shrink-0">
        no sensor
      </span>
    );
  }
  return (
    <span
      data-testid={testId}
      className={`font-mono text-[11px] font-semibold tabular-nums shrink-0 ${THERMAL_TEXT_CLASS[lvl]}`}
      title={`Safe up to ${ceiling}°C`}
    >
      {Math.round(tempC)}°C{showCap ? ` / ${ceiling}°C` : ""} {THERMAL_WORD[lvl]}
    </span>
  );
}

const HELD_HATCH_BG =
  "repeating-linear-gradient(135deg, rgba(217,119,6,0.14) 0px, rgba(217,119,6,0.14) 3px, rgba(217,119,6,0.38) 3px, rgba(217,119,6,0.38) 5px)";

function threadDominantProject(th: ThreadCellModel): string | null {
  if (th.bands.length === 0) return null;
  let best = th.bands[0];
  for (const b of th.bands) if (b.pct > best.pct) best = b;
  return best.project;
}

function coreDominantProject(core: PhysicalCoreModel): string | null {
  return core.projectBreakdown[0]?.project ?? null;
}

function coreMatchesProject(core: PhysicalCoreModel, project: string | null | undefined): boolean {
  if (!project) return false;
  return core.threads.some((th) => th.bands.some((b) => projectsMatch(b.project, project)));
}

function threadMatchesProject(th: ThreadCellModel, project: string | null | undefined): boolean {
  if (!project) return false;
  return th.bands.some((b) => projectsMatch(b.project, project));
}

function PhysicalCoreMatrix({
  cores,
  offline,
  inspectedCoreIndex,
  highlightedProject,
  onInspectCore,
  onHoverProject,
  onTogglePinProject,
}: {
  cores: PhysicalCoreModel[];
  offline: boolean;
  inspectedCoreIndex: number | null;
  highlightedProject: string | null;
  onInspectCore: (coreIndex: number | null) => void;
  onHoverProject: (project: string | null) => void;
  onTogglePinProject: (project: string) => void;
}) {
  const grid = useMemo(() => chooseCpuCoreGrid(cores.length), [cores.length]);
  const rows = useMemo(() => {
    const out: PhysicalCoreModel[][] = [];
    let cursor = 0;
    for (const rc of grid.rowCounts) {
      out.push(cores.slice(cursor, cursor + rc));
      cursor += rc;
    }
    return out;
  }, [cores, grid]);

  const tallCell = grid.rows <= 2;

  return (
    <div
      className="space-y-1 select-none"
      role="group"
      aria-label={`${cores.length} physical CPU cores`}
      data-testid="cpu-core-matrix"
      data-core-count={cores.length}
      data-row-count={grid.rows}
      data-cols={grid.cols}
      data-equal-rows="true"
      onMouseLeave={() => {
        onInspectCore(null);
        onHoverProject(null);
      }}
    >
      {rows.map((rowCores, rIdx) => (
        <div
          key={rIdx}
          data-core-row={rIdx}
          data-row-cols={rowCores.length}
          className="grid gap-1"
          style={{ gridTemplateColumns: `repeat(${rowCores.length}, minmax(0, 1fr))` }}
        >
          {rowCores.map((core) => {
            const isInspected = inspectedCoreIndex === core.coreIndex;
            const matchesHighlight = coreMatchesProject(core, highlightedProject);
            const dimmed = Boolean(highlightedProject && !matchesHighlight);
            const highlightBand = highlightedProject
              ? core.projectBreakdown.find((b) => projectsMatch(b.project, highlightedProject))
              : null;
            const dominantProj = coreDominantProject(core);
            const titleBreakdown =
              core.projectBreakdown.length > 0
                ? core.projectBreakdown.map((b) => `${b.project} ${b.pct}%`).join(" + ")
                : "Idle";

            return (
              <div
                key={core.coreIndex}
                data-testid={`cpu-core-${core.coreIndex}`}
                data-core-index={core.coreIndex}
                data-thread-count={core.threads.length}
                data-highlighted={matchesHighlight ? "true" : undefined}
                className={`min-w-0 rounded-none border p-[2px] transition-opacity ${
                  offline ? "bg-[#f6f7f9] border-[#e1e4eb]" : "bg-white"
                } ${dimmed ? "opacity-30" : "opacity-100"} ${
                  isInspected ? "border-[#14161a]" : matchesHighlight ? "" : "border-[#c8cdd8]"
                } ${dominantProj ? "cursor-pointer" : ""}`}
                style={
                  matchesHighlight && highlightBand
                    ? { borderColor: highlightBand.color, boxShadow: `0 0 0 1px ${withAlpha(highlightBand.color, 0.35)}` }
                    : undefined
                }
                title={`Core ${core.coreIndex} · ${core.avgUtilPct}% (${core.threads.map((t) => `T${t.threadIndex} ${t.utilPct}%`).join(" · ")}) · ${titleBreakdown}`}
                onMouseEnter={() => {
                  onInspectCore(core.coreIndex);
                  if (dominantProj) onHoverProject(dominantProj);
                }}
                onClick={() => {
                  onInspectCore(core.coreIndex);
                  if (dominantProj) onTogglePinProject(dominantProj);
                }}
              >
                <div className="flex items-baseline justify-between gap-0.5 mb-[2px] px-0.5">
                  <span className="font-mono text-[9px] font-medium text-[#585e6c] leading-none tabular-nums">
                    C{core.coreIndex}
                  </span>
                  <span
                    className={`font-mono text-[9px] font-semibold leading-none tabular-nums ${
                      offline || core.avgUtilPct < 5 ? "text-[#9aa0ad]" : "text-[#14161a]"
                    }`}
                  >
                    {offline ? "—" : `${core.avgUtilPct}%`}
                  </span>
                </div>

                <div className={`grid gap-[2px] ${core.threads.length > 1 ? "grid-cols-2" : "grid-cols-1"}`}>
                  {core.threads.map((th) => {
                    const thMatches = threadMatchesProject(th, highlightedProject);
                    const thDimmed = Boolean(highlightedProject && !thMatches);
                    const thProj = threadDominantProject(th);
                    const labelAtBottom = !offline && !th.held && th.utilPct >= 48 && !thDimmed;

                    return (
                      <div
                        key={th.threadIndex}
                        data-testid={`cpu-thread-${th.threadIndex}`}
                        data-thread-index={th.threadIndex}
                        data-util-pct={th.utilPct}
                        data-band-count={th.bands.length}
                        className={`relative ${tallCell ? "h-[30px]" : "h-[26px]"} rounded-none border overflow-hidden ${
                          offline
                            ? "bg-[#f6f7f9] border-[#e1e4eb]"
                            : th.held
                              ? "border-[#b45309]"
                              : thMatches
                                ? "border-[#14161a] bg-white"
                                : "border-[#d7dbe2] bg-white"
                        }`}
                        style={th.held && !offline ? { background: HELD_HATCH_BG } : undefined}
                        onMouseEnter={(e) => {
                          e.stopPropagation();
                          onInspectCore(core.coreIndex);
                          onHoverProject(thProj);
                        }}
                        onClick={(e) => {
                          e.stopPropagation();
                          onInspectCore(core.coreIndex);
                          if (thProj) onTogglePinProject(thProj);
                        }}
                      >
                        {!offline && !th.held && th.bands.length > 0 && (
                          <div className="absolute inset-0 flex flex-col-reverse justify-start pointer-events-none">
                            {th.bands.map((band, idx) => {
                              const bandMatch = projectsMatch(band.project, highlightedProject);
                              const alpha = highlightedProject
                                ? bandMatch
                                  ? 0.94
                                  : 0.16
                                : band.kind === "system"
                                  ? 0.72
                                  : 0.88;
                              return (
                                <div
                                  key={`${band.id}-${idx}`}
                                  data-band-project={band.project}
                                  data-band-pct={band.pct}
                                  style={{
                                    height: `${band.pct}%`,
                                    backgroundColor: withAlpha(band.color, alpha),
                                    borderTop: idx > 0 ? "1px solid rgba(255,255,255,0.75)" : undefined,
                                  }}
                                />
                              );
                            })}
                          </div>
                        )}

                        {!offline && !th.held && (
                          <span
                            className={`pointer-events-none absolute inset-x-0 text-center font-mono text-[9px] font-semibold tabular-nums leading-none ${
                              labelAtBottom
                                ? "bottom-0.5 text-white"
                                : th.utilPct > 0
                                  ? "top-0.5 text-[#14161a]"
                                  : "top-0.5 text-[#c8cdd8]"
                            }`}
                          >
                            {th.utilPct}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

/** Tactile 1:1 SVG matrix with guaranteed equal full rows (zero missing trailing boxes) and sharp 0px corners. */
export function LiquidBoxMatrixSvg({
  matrix,
  offline,
  ariaLabel,
  kind,
  highlightedProject,
  onHoverProject,
  onTogglePinProject,
}: {
  matrix: CapacityMatrix;
  offline: boolean;
  ariaLabel: string;
  kind: "ram" | "vram" | "disk";
  highlightedProject: string | null;
  onHoverProject?: (project: string | null) => void;
  onTogglePinProject?: (project: string) => void;
}) {
  const uid = useId().replace(/:/g, "");
  const hatchId = `hatch-${uid}`;
  const { cols, rows, rowCounts } = matrix.scale;

  const cellSize = cols <= 6 ? 28 : cols <= 8 ? 24 : cols <= 12 ? 19 : cols <= 16 ? 15 : cols <= 24 ? 12 : 11;
  const gap = cols <= 8 ? 2.5 : cols <= 16 ? 2 : 1.5;
  const rx = 0;
  const pad = 1;

  const innerW = cols * cellSize + Math.max(0, cols - 1) * gap;
  const width = pad * 2 + innerW;
  const height = pad * 2 + rows * cellSize + Math.max(0, rows - 1) * gap;

  // Map each box index to its exact (row, col, x, y, cellW) so every row fills 100% of innerW flush edge-to-edge.
  const positions = useMemo(() => {
    const out: Array<{ x: number; y: number; w: number; h: number }> = [];
    for (let r = 0; r < rowCounts.length; r++) {
      const rc = rowCounts[r];
      const cellW = rc === cols ? cellSize : (innerW - Math.max(0, rc - 1) * gap) / Math.max(1, rc);
      const y = pad + r * (cellSize + gap);
      for (let c = 0; c < rc; c++) {
        out.push({ x: pad + c * (cellW + gap), y, w: cellW, h: cellSize });
      }
    }
    return out;
  }, [rowCounts, cols, cellSize, innerW, gap]);

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      className="w-full h-auto block select-none"
      role="img"
      aria-label={ariaLabel}
      data-matrix-kind={kind}
      data-box-count={matrix.boxes.length}
      data-row-count={rows}
      data-cols={cols}
      data-equal-rows="true"
      onMouseLeave={() => onHoverProject?.(null)}
    >
      <defs>
        <pattern id={hatchId} width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <rect width="6" height="6" fill={withAlpha(HELD_COLOR, 0.16)} />
          <line x1="0" y1="0" x2="0" y2="6" stroke={withAlpha(HELD_COLOR, 0.55)} strokeWidth="2" />
        </pattern>
      </defs>

      {matrix.boxes.map((box) => {
        const pos = positions[box.index];
        if (!pos) return null;
        const { x, y, w: cellW, h: cellH } = pos;
        const clipId = `clip-${uid}-${box.index}`;
        const hasBands = !offline && box.bands.length > 0;
        const primary = hasBands ? box.bands[0] : null;
        const matchesHighlight =
          hasBands && Boolean(highlightedProject && box.bands.some((b) => projectsMatch(b.project, highlightedProject)));
        const interactive = Boolean(primary && primary.kind !== "disk" && onHoverProject);

        let yCursor = y + cellH;
        const bandRects = hasBands
          ? box.bands.map((band, bi) => {
              const h = Math.max(0.6, cellH * band.fraction);
              const rectY = yCursor - h;
              yCursor = rectY;
              const bandMatch = projectsMatch(band.project, highlightedProject);
              const alpha =
                highlightedProject && band.kind !== "disk"
                  ? bandMatch
                    ? 0.94
                    : 0.14
                  : band.kind === "system"
                    ? 0.66
                    : 0.86;
              return { band, bi, rectY, h, alpha };
            })
          : [];

        const strokeColor = offline
          ? "#e1e4eb"
          : !primary
            ? "#c8cdd8"
            : highlightedProject && primary.kind !== "disk" && !matchesHighlight
              ? "#c8cdd8"
              : primary.color;

        const tooltip = primary
          ? `${kind.toUpperCase()} #${box.index + 1} (${Math.round(box.fillFraction * 100)}%) · ${box.bands.map((b) => b.label).join(" + ")}`
          : `${kind.toUpperCase()} #${box.index + 1} · Free (${box.unitGb} GB)`;

        return (
          <g
            key={box.index}
            data-box-index={box.index}
            data-fill-pct={Math.round(box.fillFraction * 100)}
            data-box-project={primary?.project ?? undefined}
            className={interactive ? "cursor-pointer" : undefined}
            onMouseEnter={interactive ? () => onHoverProject?.(primary!.project) : undefined}
            onClick={interactive ? () => onTogglePinProject?.(primary!.project) : undefined}
          >
            <title>{tooltip}</title>
            {hasBands && (
              <clipPath id={clipId}>
                <rect x={x} y={y} width={cellW} height={cellH} rx={rx} />
              </clipPath>
            )}
            <rect
              x={x}
              y={y}
              width={cellW}
              height={cellH}
              rx={rx}
              fill={offline ? "#f6f7f9" : "#ffffff"}
            />
            {hasBands && (
              <g clipPath={`url(#${clipId})`}>
                {bandRects.map(({ band, bi, rectY, h, alpha }) => (
                  <rect
                    key={`${band.id}-${bi}`}
                    x={x}
                    y={rectY}
                    width={cellW}
                    height={h}
                    rx={0}
                    fill={band.kind === "held" ? `url(#${hatchId})` : withAlpha(band.color, alpha)}
                  />
                ))}
              </g>
            )}
            <rect
              x={x}
              y={y}
              width={cellW}
              height={cellH}
              rx={rx}
              fill="none"
              stroke={strokeColor}
              strokeWidth={matchesHighlight ? 1.5 : primary ? 1.0 : 0.85}
            />
          </g>
        );
      })}
    </svg>
  );
}

// ── Individual Hardware Units (Title directly above each physical component) ──

export function CpuHardwareUnit({
  place,
  node,
  cpuModel,
  cpuModelName,
  history = [],
  nowMs,
  sparkSpanMinutes,
  showMachinePrefix = false,
  highlightedProject,
  onHoverProject,
  onTogglePinProject,
}: {
  place: PoolPlaceSummary;
  node?: FleetNode;
  cpuModel: CpuCoreModel;
  cpuModelName: string | null;
  history?: TelemetryPoint[];
  nowMs: number;
  sparkSpanMinutes?: number;
  showMachinePrefix?: boolean;
  highlightedProject: string | null;
  onHoverProject: (project: string | null) => void;
  onTogglePinProject: (project: string) => void;
}) {
  const [inspectedCoreIndex, setInspectedCoreIndex] = useState<number | null>(null);
  const cpuPct = place.cpuPct ?? null;
  const cpuTemp = place.cpuTempC ?? node?.telemetry?.cpuTempC ?? null;
  const cpuName = formatCpuComponentName(cpuModelName);
  const titleText = showMachinePrefix ? `${place.label} · ${cpuName}` : cpuName;
  const topologyLabel =
    cpuModel.physicalCores < cpuModel.logicalThreads
      ? `${cpuModel.physicalCores}c/${cpuModel.logicalThreads}t`
      : `${cpuModel.logicalThreads}c`;
  const engraving = cpuEngravingText(cpuModelName, cpuModel.physicalCores, cpuModel.logicalThreads);

  const inspectedCore =
    inspectedCoreIndex != null ? (cpuModel.cores.find((c) => c.coreIndex === inspectedCoreIndex) ?? null) : null;

  const spanMin =
    sparkSpanMinutes ??
    (() => {
      const first = history.find((p) => p.t >= nowMs - 15 * 60_000);
      if (!first) return 15;
      return Math.max(1, Math.min(15, Math.ceil((nowMs - first.t) / 60_000)));
    })();

  return (
    <div className="min-w-0 flex flex-col" data-hardware-machine={place.id}>
      {/* Clean 1-line title directly above the CPU package */}
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 mb-1 px-0.5">
        <div className="flex flex-wrap items-baseline gap-x-1.5 min-w-0">
          <span
            data-testid="cpu-component-name"
            className="text-xs font-semibold text-[#14161a] truncate"
            title={titleText}
          >
            {titleText}
          </span>
          <span
            className="font-mono text-[11px] text-[#585e6c] tabular-nums shrink-0"
            title={cpuModel.inferredSmt ? "SMT 2 threads/core inferred" : undefined}
          >
            {topologyLabel}
          </span>
        </div>
        <span className="inline-flex items-baseline gap-1 shrink-0 whitespace-nowrap">
          <span className="font-mono text-xs font-semibold text-[#14161a] tabular-nums">
            {cpuPct != null ? `${Math.round(cpuPct)}%` : "—"}
          </span>
          <span className="text-[#c8cdd8] text-[11px]" aria-hidden="true">·</span>
          <InlineTemp testId="vital-cpu-temp" tempC={cpuTemp} ceiling={CPU_TEMP_CEILING_C} />
        </span>
      </div>

      <CpuPackageShell testId="vital-cpu" engraving={engraving} className="flex-1">
        <div>
          <PhysicalCoreMatrix
            cores={cpuModel.cores}
            offline={!place.online}
            inspectedCoreIndex={inspectedCoreIndex}
            highlightedProject={highlightedProject}
            onInspectCore={setInspectedCoreIndex}
            onHoverProject={onHoverProject}
            onTogglePinProject={onTogglePinProject}
          />

          {inspectedCore && place.online && (
            <div
              data-testid="cpu-core-inspector"
              className="mt-1.5 pt-1 border-t border-[#e1e4eb] font-mono text-[11px] text-[#353942] tabular-nums flex flex-wrap items-center gap-x-1.5 gap-y-0.5"
            >
              <span className="font-semibold text-[#14161a]">
                Core {inspectedCore.coreIndex} · {inspectedCore.avgUtilPct}%
              </span>
              <span className="text-[#585e6c]">
                ({inspectedCore.threads.map((t) => `T${t.threadIndex} ${t.utilPct}%`).join(" · ")})
              </span>
              {inspectedCore.projectBreakdown.length > 0 && (
                <>
                  <span className="text-[#c8cdd8]" aria-hidden="true">·</span>
                  <span>
                    {inspectedCore.projectBreakdown.map((b, i) => (
                      <span key={b.project}>
                        {i > 0 ? " + " : ""}
                        <span className="font-semibold" style={{ color: b.color }}>
                          {b.project}
                        </span>{" "}
                        {b.pct}%
                      </span>
                    ))}
                  </span>
                </>
              )}
              {cpuTemp != null && (
                <>
                  <span className="text-[#c8cdd8]" aria-hidden="true">·</span>
                  <InlineTemp tempC={cpuTemp} ceiling={CPU_TEMP_CEILING_C} />
                </>
              )}
            </div>
          )}

          {place.online && (
            <div
              className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] tabular-nums"
              aria-label="What is using the cores"
            >
              {cpuModel.legend.map((e) => {
                const isMatch = projectsMatch(highlightedProject, e.project);
                const isDim = Boolean(highlightedProject && !isMatch);
                return (
                  <button
                    key={e.key}
                    type="button"
                    data-testid={`cpu-legend-${e.project.toLowerCase().replace(/\s+/g, "-")}`}
                    onMouseEnter={() => onHoverProject(e.project)}
                    onMouseLeave={() => onHoverProject(null)}
                    onClick={() => onTogglePinProject(e.project)}
                    className={`inline-flex items-center gap-1 rounded-none px-0.5 cursor-pointer transition-opacity ${
                      isDim ? "opacity-35" : "opacity-100"
                    } ${isMatch ? "bg-[#fde9e0] text-[#14161a] ring-1 ring-[#d9480f]" : "hover:bg-[#f6f7f9]"}`}
                  >
                    <span
                      className="inline-block w-2 h-2 rounded-none shrink-0"
                      style={{ background: e.kind === "held" ? withAlpha(e.color, 0.45) : e.color }}
                    />
                    <span className="font-medium text-[#14161a] whitespace-nowrap">{e.label}</span>
                    <span className="font-mono text-[#585e6c] whitespace-nowrap">
                      {e.threads}t{e.avgUtilPct > 0 ? ` · ${e.avgUtilPct}%` : ""}
                    </span>
                  </button>
                );
              })}
              <span className="inline-flex items-center gap-1">
                <span className="inline-block w-2 h-2 rounded-none border border-[#c8cdd8] bg-white" />
                <span className="font-medium text-[#353942]">Free</span>
                <span className="font-mono text-[#585e6c]">{cpuModel.freeThreads}t</span>
              </span>
            </div>
          )}
        </div>

        <div className="mt-1.5 pt-1 border-t border-[#e1e4eb]">
          <div className="flex items-baseline justify-between text-[10px] text-[#585e6c] font-mono tabular-nums">
            <span>CPU, last {spanMin} min</span>
            <span>{place.updatedAt ? formatDetroitTime(place.updatedAt) : ""}</span>
          </div>
          <Sparkline
            history={history}
            loadHistory={place.loadHistory}
            nowMs={nowMs}
            color={cpuPct != null && cpuPct >= 85 ? "#c81e1e" : "#d9480f"}
            heightClass="h-[20px]"
            label={`${place.label} CPU over the last 15 minutes`}
          />
        </div>
      </CpuPackageShell>
    </div>
  );
}

export function GpuHardwareUnit({
  place,
  node,
  vramMatrix,
  activeGpuLease = null,
  showMachinePrefix = false,
  highlightedProject,
  onHoverProject,
  onTogglePinProject,
}: {
  place: PoolPlaceSummary;
  node?: FleetNode;
  vramMatrix: CapacityMatrix;
  activeGpuLease?: GpuServiceLease | null;
  showMachinePrefix?: boolean;
  highlightedProject: string | null;
  onHoverProject: (project: string | null) => void;
  onTogglePinProject: (project: string) => void;
}) {
  const gpuCap = node?.limits.maxGpuTempC ?? 75;
  const gpuTemp = place.gpuTempC ?? node?.telemetry?.gpuTempC ?? null;
  const gpuName = formatGpuComponentName(place.gpuName);
  const titleText = showMachinePrefix ? `${place.label} · ${gpuName}` : gpuName;
  const engraving = gpuEngravingText(place.gpuName, place.vramTotalGb);

  return (
    <div className="min-w-0 flex flex-col" data-hardware-machine={place.id}>
      {/* Clean 1-line title directly above the GPU card */}
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 mb-1 px-0.5">
        <span className="inline-flex items-center gap-1 min-w-0">
          <GpuFanMark />
          <span
            data-testid="gpu-component-name"
            className="text-xs font-semibold text-[#14161a] truncate"
            title={titleText}
          >
            {titleText}
          </span>
        </span>
        <span className="inline-flex items-baseline gap-1 shrink-0 whitespace-nowrap">
          <span className="font-mono text-xs font-semibold text-[#14161a] tabular-nums">
            {place.gpuUtilPct != null ? `${Math.round(place.gpuUtilPct)}%` : "—"}
          </span>
          <span className="text-[#c8cdd8] text-[11px]" aria-hidden="true">·</span>
          <InlineTemp testId="vital-gpu-temp" tempC={gpuTemp} ceiling={gpuCap} showCap />
        </span>
      </div>

      <GpuCardShell testId="vital-gpu" engraving={engraving} className="flex-1">
        <div>
          <LiquidBoxMatrixSvg
            matrix={vramMatrix}
            offline={!place.online}
            kind="vram"
            highlightedProject={highlightedProject}
            onHoverProject={onHoverProject}
            onTogglePinProject={onTogglePinProject}
            ariaLabel={`${place.label} GPU VRAM: ${formatNumber(place.vramInUseGb)} of ${formatNumber(place.vramTotalGb)} GB used (${vramMatrix.boxes.length} boxes)`}
          />
        </div>

        <div className="mt-1.5 space-y-0.5 text-[11px] tabular-nums">
          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
            <span className="inline-flex items-center gap-1.5 text-[#353942]">
              <span className="inline-flex items-center gap-1 font-mono font-semibold text-[#14161a]">
                <span className="inline-block w-2 h-2 rounded-none shrink-0" style={{ background: VRAM_COLOR }} />
                {formatNumber(vramMatrix.usedGb)}/{formatNumber(vramMatrix.totalGb)} GB
              </span>
              <span className="font-mono text-[#585e6c]">· {formatNumber(vramMatrix.freeGb)} free</span>
            </span>
            <span className="font-mono text-[10px] text-[#585e6c]">1 sq = {vramMatrix.scale.unitGb} GB</span>
          </div>
          {activeGpuLease && (
            <div className="flex items-center min-w-0">
              <button
                type="button"
                data-testid={`gpu-box-lease-${activeGpuLease.id}`}
                onMouseEnter={() => onHoverProject(activeGpuLease.lesseeHost)}
                onMouseLeave={() => onHoverProject(null)}
                onClick={() => onTogglePinProject(activeGpuLease.lesseeHost)}
                className={`inline-flex items-center gap-1.5 font-mono text-[11px] font-medium tabular-nums cursor-pointer ${
                  projectsMatch(highlightedProject, activeGpuLease.lesseeHost)
                    ? "text-[#d9480f] underline"
                    : "text-[#353942] hover:text-[#d9480f]"
                }`}
                title={`${activeGpuLease.lesseeHost} -> ${activeGpuLease.nodeLabel} (localhost:${activeGpuLease.localPort})`}
              >
                <span className="inline-block w-2 h-2 bg-[#d9480f] shrink-0" aria-hidden="true" />
                <span>
                  Leased {activeGpuLease.lesseeHost} :{activeGpuLease.localPort}
                </span>
              </button>
            </div>
          )}
        </div>
      </GpuCardShell>
    </div>
  );
}

export function RamHardwareUnit({
  place,
  ramMatrix,
  ramModelName,
  showMachinePrefix = false,
  highlightedProject,
  onHoverProject,
  onTogglePinProject,
}: {
  place: PoolPlaceSummary;
  ramMatrix: CapacityMatrix;
  ramModelName: string | null;
  showMachinePrefix?: boolean;
  highlightedProject: string | null;
  onHoverProject: (project: string | null) => void;
  onTogglePinProject: (project: string) => void;
}) {
  const ramName = formatRamComponentName(place.ramTotalGb, ramModelName);
  const titleText = showMachinePrefix ? `${place.label} · ${ramName}` : ramName;
  const engraving = ramEngravingText(place.ramTotalGb, ramModelName);

  return (
    <div className="min-w-0 flex flex-col" data-hardware-machine={place.id}>
      {/* Clean 1-line title directly above the RAM DIMM stick */}
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 mb-1 px-0.5">
        <div className="flex flex-wrap items-baseline gap-x-1.5 min-w-0">
          <span
            data-testid="ram-component-name"
            className="text-xs font-semibold text-[#14161a] truncate"
            title={titleText}
          >
            {titleText}
          </span>
          <span className="font-mono text-[11px] font-semibold text-[#353942] tabular-nums shrink-0">
            {formatNumber(ramMatrix.usedGb)}/{formatNumber(ramMatrix.totalGb, 0)} GB
          </span>
        </div>
        <span className="font-mono text-[11px] font-semibold text-[#15803d] tabular-nums shrink-0">
          {formatNumber(ramMatrix.freeGb, 0)} GB free
        </span>
      </div>

      <RamDimmShell testId="vital-ram" engraving={engraving} className="flex-1">
        <div>
          <LiquidBoxMatrixSvg
            matrix={ramMatrix}
            offline={!place.online}
            kind="ram"
            highlightedProject={highlightedProject}
            onHoverProject={onHoverProject}
            onTogglePinProject={onTogglePinProject}
            ariaLabel={`${place.label} RAM: ${formatNumber(ramMatrix.usedGb)} of ${formatNumber(ramMatrix.totalGb, 0)} GB used (${ramMatrix.boxes.length} boxes)`}
          />
        </div>

        <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[11px] tabular-nums">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 min-w-0">
            {ramMatrix.shares.map((s) => {
              const isMatch = projectsMatch(highlightedProject, s.project);
              const isDim = Boolean(highlightedProject && !isMatch);
              return (
                <button
                  key={s.key}
                  type="button"
                  onMouseEnter={() => onHoverProject(s.project)}
                  onMouseLeave={() => onHoverProject(null)}
                  onClick={() => onTogglePinProject(s.project)}
                  className={`inline-flex items-center gap-1 rounded-none px-0.5 cursor-pointer transition-opacity ${
                    isDim ? "opacity-35" : "opacity-100"
                  } ${isMatch ? "bg-[#fde9e0] ring-1 ring-[#d9480f]" : "hover:bg-[#f6f7f9]"}`}
                >
                  <span
                    className="inline-block w-2 h-2 rounded-none shrink-0"
                    style={{ background: s.kind === "held" ? withAlpha(s.color, 0.45) : s.color }}
                  />
                  <span className="text-[#14161a] font-medium whitespace-nowrap">
                    {s.project === "Host load" ? "Host" : s.project}
                  </span>
                  <span className="font-mono text-[#585e6c] whitespace-nowrap">{formatNumber(s.gb)}G</span>
                </button>
              );
            })}
            {ramMatrix.shares.length === 0 && <span className="font-mono text-[#585e6c]">0 GB used</span>}
          </div>
          <span className="font-mono text-[10px] text-[#585e6c] shrink-0">1 sq = {ramMatrix.scale.unitGb} GB</span>
        </div>
      </RamDimmShell>
    </div>
  );
}

export function DiskHardwareUnit({
  place,
  diskModelName,
  showMachinePrefix = false,
}: {
  place: PoolPlaceSummary;
  diskModelName: string | null;
  showMachinePrefix?: boolean;
}) {
  if (place.diskFreeGb == null) return null;

  const diskHealth = diskHealthLevel(place.diskFreeGb, place.diskTotalGb);
  const diskTotal = place.diskTotalGb && place.diskTotalGb > 0 ? place.diskTotalGb : Math.max(1, place.diskFreeGb);
  const diskUsedGb = Math.max(0, diskTotal - place.diskFreeGb);
  const diskUsedPct = Math.round((diskUsedGb / diskTotal) * 100);
  const diskRead = place.capabilities?.diskReadMBs;
  const diskWrite = place.capabilities?.diskWriteMBs;
  const hasDiskIo = (typeof diskRead === "number" && diskRead > 0) || (typeof diskWrite === "number" && diskWrite > 0);
  const diskSwatch = diskHealth === "critical" ? DISK_CRITICAL_COLOR : diskHealth === "low" ? DISK_LOW_COLOR : DISK_OK_COLOR;

  const diskName = formatDiskComponentName(diskModelName);
  const titleText = showMachinePrefix ? `${place.label} · ${diskName}` : diskName;
  const engraving = diskEngravingText(diskModelName, place.diskTotalGb, diskRead, diskWrite);
  const footerLeft = hasDiskIo
    ? `R ${formatNumber(Math.round(diskRead ?? 0), 0)} · W ${formatNumber(Math.round(diskWrite ?? 0), 0)} MB/s · Used ${diskUsedPct}%`
    : `Used ${diskUsedPct}% (${formatNumber(diskUsedGb, 0)} GB)`;

  return (
    <div className="min-w-0 flex flex-col" data-hardware-machine={place.id}>
      {/* Clean 1-line title directly above the M.2 2280 NVMe blade */}
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 mb-1 px-0.5">
        <span
          data-testid="disk-component-name"
          className="text-xs font-semibold text-[#14161a] truncate"
          title={titleText}
        >
          {titleText}
        </span>
        <span
          className={`font-mono text-[11px] font-semibold tabular-nums shrink-0 ${
            diskHealth === "critical" ? "text-[#c81e1e]" : diskHealth === "low" ? "text-[#b45309]" : "text-[#353942]"
          }`}
        >
          {formatNumber(place.diskFreeGb, 0)}
          {place.diskTotalGb ? `/${formatNumber(place.diskTotalGb, 0)}` : ""} GB free
        </span>
      </div>

      <NvmeStickShell testId="vital-disk" health={diskHealth} engraving={engraving} className="flex-1">
        <StorageCanvasMatrix
          totalGb={diskTotal}
          freeGb={place.diskFreeGb}
          offline={!place.online}
          health={diskHealth}
          swatchColor={diskSwatch}
          footerLeft={footerLeft}
          ariaLabel={`${place.label} Storage: ${formatNumber(place.diskFreeGb, 0)} of ${formatNumber(diskTotal, 0)} GB free (${Math.round(diskTotal)} 1-GB squares)`}
        />
      </NvmeStickShell>
    </div>
  );
}

export function EntangledSummaryBar({
  summary,
  machineLabels,
  nowMs,
  stoppingJobId,
  pinnedProject,
  onStopJob,
  onOpenControls,
  onClearPin,
}: {
  summary: EntangledProjectSummary;
  machineLabels?: string[];
  nowMs: number;
  stoppingJobId: string | null;
  pinnedProject: string | null;
  onStopJob: (job: PoolRunningJob) => void;
  onOpenControls?: () => void;
  onClearPin: (project: string) => void;
}) {
  const [showRaw, setShowRaw] = useState(false);
  const primaryJob = summary.matchingJobs[0] ?? null;

  return (
    <div
      data-testid="entangled-summary"
      className="pl-2.5 pr-2 py-1.5 rounded-none text-xs bg-[#f6f7f9] border-t border-b border-[#e1e4eb] border-l-2"
      style={{ borderLeftColor: summary.color }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 tabular-nums">
            <span className="font-semibold" style={{ color: summary.color }}>
              {summary.project}
            </span>
            {machineLabels && machineLabels.length > 0 && (
              <span className="font-mono text-[11px] text-[#585e6c]">
                on {machineLabels.join(" + ")}
              </span>
            )}
            {summary.threadsCount > 0 && (
              <span className="font-mono text-[11px] text-[#353942]">
                {summary.threadsCount} {summary.threadsCount === 1 ? "thread" : "threads"}
                {summary.avgThreadUtilPct > 0 ? ` (avg ${summary.avgThreadUtilPct}%)` : ""}
              </span>
            )}
            {summary.ramGb > 0 && (
              <>
                <span className="text-[#c8cdd8]" aria-hidden="true">·</span>
                <span className="font-mono text-[11px] text-[#353942]">{formatNumber(summary.ramGb)} GB RAM</span>
              </>
            )}
            {summary.vramGb > 0 && (
              <>
                <span className="text-[#c8cdd8]" aria-hidden="true">·</span>
                <span className="font-mono text-[11px] text-[#353942]">{formatNumber(summary.vramGb)} GB VRAM</span>
              </>
            )}
            {primaryJob && (
              <>
                <span className="text-[#c8cdd8]" aria-hidden="true">·</span>
                <span className="font-mono text-[11px] text-[#585e6c]">
                  {formatDurationMs(Math.max(0, nowMs - Date.parse(primaryJob.startedAt)))}
                </span>
              </>
            )}
          </div>

          {primaryJob && (
            <div className="mt-0.5 font-mono text-[11px] text-[#353942] break-words">
              {jobDisplayCmd(primaryJob)}
              {commandIsAbbreviated(primaryJob) && (
                <button
                  type="button"
                  onClick={() => setShowRaw((v) => !v)}
                  className="ml-2 font-sans text-[#14161a] underline cursor-pointer"
                >
                  {showRaw ? "Hide full command" : "Full command"}
                </button>
              )}
            </div>
          )}

          {showRaw && primaryJob && (
            <code className="mt-1 block font-mono text-[11px] text-[#353942] break-all max-h-24 overflow-auto">
              {primaryJob.cmd}
            </code>
          )}

          {summary.matchingLease && (
            <div className="mt-0.5 font-mono text-[11px] text-[#353942] tabular-nums">
              Tunnel localhost:{summary.matchingLease.localPort} → :{summary.matchingLease.remotePort}
            </div>
          )}
        </div>

        <div className="shrink-0 flex items-center gap-1.5">
          {primaryJob?.stoppable && (
            <button
              type="button"
              disabled={stoppingJobId === primaryJob.id}
              onClick={() => onStopJob(primaryJob)}
              className="px-2 py-0.5 text-[11px] font-medium text-[#c81e1e] bg-white border border-[#c81e1e] rounded-none hover:bg-[#fde8e8] disabled:opacity-50 cursor-pointer"
            >
              {stoppingJobId === primaryJob.id ? "Stopping…" : "Stop"}
            </button>
          )}
          {projectsMatch(summary.project, "Reserved for owner") && onOpenControls && (
            <button
              type="button"
              onClick={onOpenControls}
              className="text-xs font-medium text-[#d9480f] underline cursor-pointer"
            >
              Change limits
            </button>
          )}
          {pinnedProject && projectsMatch(pinnedProject, summary.project) && (
            <button
              type="button"
              onClick={() => onClearPin(pinnedProject)}
              className="px-2 py-0.5 text-[11px] font-medium text-[#353942] bg-white border border-[#c8cdd8] rounded-none hover:bg-[#edeff3] cursor-pointer"
            >
              Clear
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/** Single-machine composition of the 4 engraved hardware units (kept for direct single-machine views & tests). */
export function ServerSquareGrid({
  place,
  jobs,
  nowMs,
  stoppingJobId,
  onStopJob,
  hostDetail,
  onOpenControls,
  node,
  history = [],
  sparkSpanMinutes,
  activeGpuLease = null,
  highlightedProject = null,
  pinnedProject = null,
  onHoverProject,
  onTogglePinProject,
}: ServerSquareGridProps) {
  const [localHoverProject, setLocalHoverProject] = useState<string | null>(null);
  const [localPinProject, setLocalPinProject] = useState<string | null>(null);

  const effectiveHighlight = highlightedProject ?? localHoverProject ?? localPinProject;
  const effectivePinned = pinnedProject ?? localPinProject;

  const hoverProject = (proj: string | null) => {
    if (onHoverProject) onHoverProject(proj);
    else setLocalHoverProject(proj);
  };

  const togglePinProject = (proj: string) => {
    if (onTogglePinProject) onTogglePinProject(proj);
    else setLocalPinProject((cur) => (projectsMatch(cur, proj) ? null : proj));
  };

  const hw = useMemo(() => hardwareMetaOf(place, node), [place, node]);
  const cpuModel = useMemo(
    () => buildCpuCoreModel({ place, jobs, nowMs, hardwareMeta: hw, hostDetail }),
    [place, jobs, nowMs, hw, hostDetail],
  );
  const ramMatrix = useMemo(() => buildRamMatrix(place, jobs), [place, jobs]);
  const vramMatrix = useMemo(() => buildVramMatrix(place, jobs, activeGpuLease), [place, jobs, activeGpuLease]);
  const hasGpu = place.vramTotalGb > 0 && vramMatrix != null;

  const entangledSummary = useMemo(
    () =>
      buildEntangledSummary({
        highlightedProject: effectiveHighlight,
        jobs,
        cpuModel,
        ramMatrix,
        vramMatrix,
        activeGpuLease,
      }),
    [effectiveHighlight, jobs, cpuModel, ramMatrix, vramMatrix, activeGpuLease],
  );

  return (
    <div className="space-y-3 pt-1">
      <div
        className={
          hasGpu
            ? "grid grid-cols-1 sm:grid-cols-[minmax(0,1.12fr)_minmax(0,1fr)] gap-3 items-stretch"
            : "grid grid-cols-1"
        }
      >
        <CpuHardwareUnit
          place={place}
          node={node}
          cpuModel={cpuModel}
          cpuModelName={hw.cpuModel}
          history={history}
          nowMs={nowMs}
          sparkSpanMinutes={sparkSpanMinutes}
          highlightedProject={effectiveHighlight}
          onHoverProject={hoverProject}
          onTogglePinProject={togglePinProject}
        />

        {hasGpu && vramMatrix && (
          <GpuHardwareUnit
            place={place}
            node={node}
            vramMatrix={vramMatrix}
            activeGpuLease={activeGpuLease}
            highlightedProject={effectiveHighlight}
            onHoverProject={hoverProject}
            onTogglePinProject={togglePinProject}
          />
        )}
      </div>

      <RamHardwareUnit
        place={place}
        ramMatrix={ramMatrix}
        ramModelName={hw.ramModel}
        highlightedProject={effectiveHighlight}
        onHoverProject={hoverProject}
        onTogglePinProject={togglePinProject}
      />

      <DiskHardwareUnit place={place} diskModelName={hw.diskModel} />

      {entangledSummary && (
        <EntangledSummaryBar
          summary={entangledSummary}
          nowMs={nowMs}
          stoppingJobId={stoppingJobId}
          pinnedProject={effectivePinned}
          onStopJob={onStopJob}
          onOpenControls={onOpenControls}
          onClearPin={togglePinProject}
        />
      )}
    </div>
  );
}
