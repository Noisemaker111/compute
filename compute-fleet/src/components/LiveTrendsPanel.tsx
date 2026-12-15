// Live telemetry graphs: CPU %, RAM GB, temperatures (with safe-limit lines) and GPU/VRAM per machine over 15 min, 1 h
// or everything collected, with per-machine toggles and a hover crosshair showing every machine's value at that time.
// Zero-dependency SVG drawn at the container's real pixel width, so text and lines stay crisp at any size.

import { type PointerEvent as ReactPointerEvent, type RefObject, useEffect, useMemo, useRef, useState } from "react";
import type { FleetNode, PoolPlaceSummary } from "../../shared/types";
import {
  type ChartBox,
  computeDomain,
  type Domain,
  nearestIndex,
  polylineSegments,
  scaleX,
  scaleY,
  timeTicks,
  windowPoints,
  type XY,
  yTicks,
} from "../chartMath";
import { CPU_TEMP_CEILING_C, formatDetroitClock, formatNumber } from "../format";
import { MACHINE_LINE_COLORS, type TelemetryPoint } from "../liveTypes";

export type TrendMetric = "cpu" | "ram" | "temps" | "gpu";
export type TrendWindow = "15m" | "1h" | "all";

const WINDOW_MS: Record<TrendWindow, number | null> = { "15m": 15 * 60_000, "1h": 3_600_000, all: null };
const METRIC_LABEL: Record<TrendMetric, string> = { cpu: "CPU %", ram: "RAM GB", temps: "Temps °C", gpu: "GPU & VRAM" };

export interface TrendMachine {
  id: string;
  label: string;
  color: string;
  history: TelemetryPoint[];
  ramTotalGb: number;
  vramTotalGb: number;
  gpuTempCapC: number | null;
}

export interface TrendSeries {
  key: string;
  machineId: string;
  label: string;
  color: string;
  dashed: boolean;
  points: XY[];
  format: (v: number) => string;
}

export interface Threshold {
  value: number;
  label: string;
  color: string;
}

/** Series and safe-limit lines for one metric across the visible machines (pure, tested). */
export function buildTrendSeries(machines: TrendMachine[], metric: TrendMetric): { series: TrendSeries[]; thresholds: Threshold[]; unit: string; fixedMax?: number; minMax?: number } {
  const series: TrendSeries[] = [];
  const thresholds: Threshold[] = [];
  const pct = (v: number) => `${Math.round(v)}%`;
  const deg = (v: number) => `${Math.round(v)}°C`;
  for (const m of machines) {
    const h = m.history;
    if (metric === "cpu") {
      series.push({ key: `${m.id}:cpu`, machineId: m.id, label: m.label, color: m.color, dashed: false, points: h.map((p) => ({ t: p.t, v: p.cpuPct })), format: pct });
    } else if (metric === "ram") {
      series.push({
        key: `${m.id}:ram`,
        machineId: m.id,
        label: m.label,
        color: m.color,
        dashed: false,
        points: h.map((p) => ({ t: p.t, v: Number.isFinite(p.ramUsedGb) ? p.ramUsedGb : null })),
        format: (v) => `${formatNumber(v)} of ${formatNumber(m.ramTotalGb)} GB`,
      });
    } else if (metric === "temps") {
      if (h.some((p) => p.cpuTempC != null)) {
        series.push({ key: `${m.id}:cpuT`, machineId: m.id, label: `${m.label} CPU`, color: m.color, dashed: false, points: h.map((p) => ({ t: p.t, v: p.cpuTempC })), format: deg });
      }
      if (h.some((p) => p.gpuTempC != null)) {
        series.push({ key: `${m.id}:gpuT`, machineId: m.id, label: `${m.label} GPU`, color: m.color, dashed: true, points: h.map((p) => ({ t: p.t, v: p.gpuTempC })), format: deg });
      }
    } else if (m.vramTotalGb > 0) {
      series.push({ key: `${m.id}:gpu`, machineId: m.id, label: `${m.label} GPU`, color: m.color, dashed: false, points: h.map((p) => ({ t: p.t, v: p.gpuUtilPct })), format: pct });
      series.push({
        key: `${m.id}:vram`,
        machineId: m.id,
        label: `${m.label} VRAM`,
        color: m.color,
        dashed: true,
        points: h.map((p) => ({ t: p.t, v: p.vramUsedGb != null ? (p.vramUsedGb / m.vramTotalGb) * 100 : null })),
        format: (v) => `${formatNumber((v / 100) * m.vramTotalGb)} of ${formatNumber(m.vramTotalGb)} GB`,
      });
    }
  }
  if (metric === "temps") {
    thresholds.push({ value: CPU_TEMP_CEILING_C, label: `${CPU_TEMP_CEILING_C}°C CPU warn`, color: "#DC2626" });
    const caps = machines.map((m) => m.gpuTempCapC).filter((c): c is number => c != null);
    if (caps.length && machines.some((m) => m.history.some((p) => p.gpuTempC != null))) {
      thresholds.push({ value: Math.min(...caps), label: `${Math.min(...caps)}°C GPU cap`, color: "#D97706" });
    }
  }
  if (metric === "cpu") return { series, thresholds, unit: "%", fixedMax: 100 };
  if (metric === "gpu") return { series, thresholds, unit: "%", fixedMax: 100 };
  if (metric === "ram") return { series, thresholds, unit: "GB", minMax: Math.max(4, ...machines.map((m) => m.ramTotalGb)) };
  return { series, thresholds, unit: "°C", minMax: 90 };
}

function useWidth<T extends HTMLElement>(): [RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [w, setW] = useState(640);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const cw = Math.round(entries[0].contentRect.width);
      if (cw > 0) setW(cw);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

export function machinesForTrends(places: PoolPlaceSummary[], fleetNodes: FleetNode[], historyByPlace: Record<string, TelemetryPoint[]>): TrendMachine[] {
  const nodeById = new Map(fleetNodes.map((n) => [n.id, n]));
  return places
    .filter((p) => (historyByPlace[p.id]?.length ?? 0) > 0 || p.online)
    .filter((p) => p.kind === "pc" || p.kind === "vps" || p.kind === "fleet")
    .map((p, i) => {
      const node = p.fleetNodeId ? nodeById.get(p.fleetNodeId) : undefined;
      return {
        id: p.id,
        label: p.label,
        color: MACHINE_LINE_COLORS[i % MACHINE_LINE_COLORS.length],
        history: historyByPlace[p.id] ?? [],
        ramTotalGb: p.ramTotalGb,
        vramTotalGb: p.vramTotalGb,
        gpuTempCapC: p.vramTotalGb > 0 ? (node?.limits.maxGpuTempC ?? 75) : null,
      };
    });
}

export function LiveTrendsPanel({
  machines,
  nowMs,
  height = 240,
  initialMetric = "cpu",
  fixedMetric,
  title = "Live trends",
}: {
  machines: TrendMachine[];
  nowMs: number;
  height?: number;
  initialMetric?: TrendMetric;
  /** Locks the panel to one metric and hides the metric tabs (the full Graphs page shows one panel per metric). */
  fixedMetric?: TrendMetric;
  title?: string;
}) {
  const [chosenMetric, setMetric] = useState<TrendMetric>(initialMetric);
  const metric = fixedMetric ?? chosenMetric;
  const [win, setWin] = useState<TrendWindow>("15m");
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [hoverT, setHoverT] = useState<number | null>(null);
  const [wrapRef, width] = useWidth<HTMLDivElement>();

  const visible = machines.filter((m) => !hidden.has(m.id));
  const windowMs = WINDOW_MS[win];
  const windowed = visible.map((m) => ({ ...m, history: windowPoints(m.history, windowMs, nowMs) }));
  const { series, thresholds, unit, fixedMax, minMax } = buildTrendSeries(windowed, metric);
  const box: ChartBox = { width: Math.max(260, width), height, padLeft: 40, padRight: 12, padTop: 12, padBottom: 26 };
  const domain: Domain = computeDomain(
    series.map((s) => s.points),
    { fixedMax, minMax, extra: thresholds.map((t) => t.value + 3), nowMs, windowMs },
  );
  const maxSamples = Math.max(0, ...windowed.map((m) => m.history.length));
  const collecting = maxSamples < 3;

  const hover = useMemo(() => {
    if (hoverT == null) return null;
    const rows = series
      .map((s) => {
        const valid = s.points.filter((p) => p.v != null && Number.isFinite(p.v)) as Array<{ t: number; v: number }>;
        const i = nearestIndex(valid, hoverT);
        if (i < 0) return null;
        return { s, p: valid[i] };
      })
      .filter((r): r is { s: TrendSeries; p: { t: number; v: number } } => r != null);
    if (rows.length === 0) return null;
    const t = rows.reduce((best, r) => (Math.abs(r.p.t - hoverT) < Math.abs(best - hoverT) ? r.p.t : best), rows[0].p.t);
    return { t, rows };
  }, [hoverT, series]);

  const onMove = (e: ReactPointerEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / Math.max(1, rect.width)) * box.width;
    const frac = (x - box.padLeft) / Math.max(1, box.width - box.padLeft - box.padRight);
    setHoverT(domain.t0 + Math.min(1, Math.max(0, frac)) * (domain.t1 - domain.t0));
  };

  const hoverX = hover ? scaleX(hover.t, domain, box) : null;
  const tipLeft = hoverX != null ? Math.min(Math.max(0, hoverX + 12), Math.max(0, box.width - 230)) : 0;

  return (
    <section aria-label={title} data-testid="live-trends" className="voltage-section">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
        <h2 className="font-display text-sm font-bold text-[#14161a]">{title}</h2>
        <div className="flex flex-wrap items-center gap-2">
          <div className={`${fixedMetric ? "hidden" : "flex"} border border-[#c8cdd8] rounded-none overflow-hidden text-xs`} role="group" aria-label="Metric">
            {(Object.keys(METRIC_LABEL) as TrendMetric[]).map((m) => (
              <button
                key={m}
                type="button"
                aria-pressed={metric === m}
                onClick={() => setMetric(m)}
                className={`px-2 py-0.5 cursor-pointer border-l first:border-l-0 border-[#c8cdd8] whitespace-nowrap ${metric === m ? "bg-[#d9480f] text-white font-semibold" : "bg-white text-[#353942] hover:bg-[#f6f7f9]"}`}
              >
                {METRIC_LABEL[m]}
              </button>
            ))}
          </div>
          <div className="flex border border-[#c8cdd8] rounded-none overflow-hidden text-xs font-mono" role="group" aria-label="Time window">
            {(["15m", "1h", "all"] as TrendWindow[]).map((w) => (
              <button
                key={w}
                type="button"
                aria-pressed={win === w}
                onClick={() => setWin(w)}
                className={`px-2 py-0.5 cursor-pointer border-l first:border-l-0 border-[#c8cdd8] ${win === w ? "bg-[#14161a] text-white font-semibold" : "bg-white text-[#353942] hover:bg-[#f6f7f9]"}`}
              >
                {w === "all" ? "All" : w}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="flex flex-wrap gap-1.5 mb-1.5" role="group" aria-label="Machines shown">
        {machines.map((m) => {
          const on = !hidden.has(m.id);
          return (
            <button
              key={m.id}
              type="button"
              aria-pressed={on}
              onClick={() =>
                setHidden((prev) => {
                  const next = new Set(prev);
                  if (next.has(m.id)) next.delete(m.id);
                  else next.add(m.id);
                  return next;
                })
              }
              className={`inline-flex items-center gap-1.5 px-2 py-0.5 text-xs rounded-none border cursor-pointer ${on ? "border-[#c8cdd8] bg-white text-[#14161a]" : "border-[#e1e4eb] bg-[#f6f7f9] text-[#9aa0ad] line-through"}`}
            >
              <span className="inline-block w-3 h-[3px] rounded-none" style={{ background: on ? m.color : "#c8cdd8" }} />
              {m.label}
            </button>
          );
        })}
        {(metric === "temps" || metric === "gpu") && (
          <span className="inline-flex items-center gap-1.5 text-[11px] text-[#585e6c] ml-1">
            <svg width="18" height="4" aria-hidden="true">
              <line x1="0" y1="2" x2="18" y2="2" stroke="#585e6c" strokeWidth="2" />
            </svg>
            {metric === "temps" ? "CPU" : "GPU use"}
            <svg width="18" height="4" aria-hidden="true">
              <line x1="0" y1="2" x2="18" y2="2" stroke="#585e6c" strokeWidth="2" strokeDasharray="4 3" />
            </svg>
            {metric === "temps" ? "GPU" : "VRAM used"}
          </span>
        )}
      </div>

      <div ref={wrapRef} className="relative w-full min-w-0">
        <svg
          width={box.width}
          height={box.height}
          viewBox={`0 0 ${box.width} ${box.height}`}
          className="block max-w-full touch-none"
          role="img"
          aria-label={`${METRIC_LABEL[metric]} for ${visible.map((m) => m.label).join(", ") || "no machines"}`}
          onPointerMove={onMove}
          onPointerDown={onMove}
          onPointerLeave={() => setHoverT(null)}
          data-metric={metric}
        >
          {yTicks(domain).map((v) => (
            <g key={`y${v}`}>
              <line x1={box.padLeft} x2={box.width - box.padRight} y1={scaleY(v, domain, box)} y2={scaleY(v, domain, box)} stroke="#e1e4eb" />
              <text x={box.padLeft - 6} y={scaleY(v, domain, box) + 3.5} textAnchor="end" fontSize="10" fill="#585e6c">
                {formatNumber(v, 0)}
                {unit === "%" ? "%" : ""}
              </text>
            </g>
          ))}
          {timeTicks(domain, box.width < 420 ? 3 : 5).map((t) => (
            <text key={`x${t}`} x={scaleX(t, domain, box)} y={box.height - 8} textAnchor="middle" fontSize="10" fill="#585e6c">
              {formatDetroitClock(t, { seconds: domain.t1 - domain.t0 <= 3 * 60_000 })}
            </text>
          ))}
          {thresholds.map((th) => (
            <g key={th.label} data-threshold={th.value}>
              <line x1={box.padLeft} x2={box.width - box.padRight} y1={scaleY(th.value, domain, box)} y2={scaleY(th.value, domain, box)} stroke={th.color} strokeDasharray="6 4" strokeWidth="1.25" />
              <text x={box.width - box.padRight - 2} y={scaleY(th.value, domain, box) - 4} textAnchor="end" fontSize="10" fill={th.color} fontWeight="600">
                {th.label}
              </text>
            </g>
          ))}
          {series.map((s) =>
            polylineSegments(s.points, domain, box).map((seg, i) =>
              seg.includes(" ") ? (
                <polyline
                  key={`${s.key}-${i}`}
                  points={seg}
                  fill="none"
                  stroke={s.color}
                  strokeWidth="2"
                  strokeDasharray={s.dashed ? "5 4" : undefined}
                  strokeLinejoin="miter"
                  data-series={s.key}
                />
              ) : (
                <circle key={`${s.key}-${i}`} cx={seg.split(",")[0]} cy={seg.split(",")[1]} r="3.5" fill={s.color} data-series={s.key} />
              ),
            ),
          )}
          {hover && hoverX != null && (
            <g pointerEvents="none">
              <line x1={hoverX} x2={hoverX} y1={box.padTop} y2={box.height - box.padBottom} stroke="#14161a" strokeOpacity="0.4" />
              {hover.rows.map((r) => (
                <circle key={r.s.key} cx={scaleX(r.p.t, domain, box)} cy={scaleY(r.p.v, domain, box)} r="3.5" fill="#ffffff" stroke={r.s.color} strokeWidth="2" />
              ))}
            </g>
          )}
        </svg>

        {hover && (
          <div
            className="absolute top-2 z-10 w-[220px] px-2.5 py-1.5 text-xs bg-white border border-[#14161a] rounded-none pointer-events-none"
            style={{ left: tipLeft }}
            data-testid="trend-tooltip"
          >
            <div className="font-mono font-semibold text-[#14161a] tabular-nums mb-1">{formatDetroitClock(hover.t, { seconds: true, zone: true })}</div>
            {hover.rows.map((r) => (
              <div key={r.s.key} className="flex items-center justify-between gap-2 tabular-nums">
                <span className="inline-flex items-center gap-1.5 min-w-0 text-[#353942]">
                  <span className="inline-block w-2 h-2 rounded-none shrink-0" style={{ background: r.s.color }} />
                  <span className="truncate">{r.s.label}</span>
                </span>
                <span className="font-mono font-medium text-[#14161a] whitespace-nowrap">{r.s.format(r.p.v)}</span>
              </div>
            ))}
          </div>
        )}

        {series.length === 0 && (
          <p className="absolute inset-0 flex items-center justify-center text-sm text-[#585e6c] pointer-events-none">
            {metric === "gpu" ? "No machine with a GPU is shown." : metric === "temps" ? "No temperature sensors reporting." : "No machine selected."}
          </p>
        )}
      </div>
      {collecting && series.length > 0 && <p className="mt-1 text-xs text-[#585e6c]">Collecting live samples every 3 s…</p>}
    </section>
  );
}
