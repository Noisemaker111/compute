// Small time-based CPU sparkline (line + soft area) for a machine card: last 15 minutes of telemetryHistory, or the
// bare loadHistory samples when no timestamps exist yet. One sample draws a flat line with a dot, never a NaN path.

import { areaPath, computeDomain, polylineSegments, sparklinePoints, windowPoints, type ChartBox } from "../chartMath";
import type { TelemetryPoint } from "../liveTypes";
import { withAlpha } from "../liveTypes";

const BOX: ChartBox = { width: 240, height: 40, padLeft: 0, padRight: 3, padTop: 3, padBottom: 2 };

export function Sparkline({
  history,
  loadHistory,
  nowMs,
  color = "#d9480f",
  windowMs = 15 * 60_000,
  label,
  heightClass = "h-10",
}: {
  history: TelemetryPoint[];
  loadHistory?: number[];
  nowMs: number;
  color?: string;
  windowMs?: number;
  label: string;
  heightClass?: string;
}) {
  const pts = windowPoints(history, windowMs, nowMs).map((p) => ({ t: p.t, v: p.cpuPct }));
  let line = "";
  let area = "";
  let last: { x: number; y: number } | null = null;
  if (pts.length >= 1) {
    const d = computeDomain([pts], { fixedMax: 100, nowMs, windowMs });
    const segs = polylineSegments(pts, d, BOX);
    line = segs[segs.length - 1] ?? "";
    if (pts.length === 1 && line) {
      const [x, y] = line.split(",").map(Number);
      line = `${BOX.padLeft},${y} ${x},${y}`;
    }
    area = segs.length ? areaPath(line, BOX) : "";
    const lp = line.split(" ").pop();
    if (lp) {
      const [x, y] = lp.split(",").map(Number);
      last = { x, y };
    }
  } else if (loadHistory && loadHistory.length > 0) {
    line = sparklinePoints(loadHistory, BOX.width - BOX.padRight, BOX.height);
    area = areaPath(line, BOX);
    const lp = line.split(" ").pop();
    if (lp) {
      const [x, y] = lp.split(",").map(Number);
      last = { x, y };
    }
  }

  return (
    <svg viewBox={`0 0 ${BOX.width} ${BOX.height}`} preserveAspectRatio="none" className={`w-full ${heightClass} block`} role="img" aria-label={label}>
      <line x1="0" x2={BOX.width} y1={BOX.height - BOX.padBottom} y2={BOX.height - BOX.padBottom} stroke="#e1e4eb" strokeWidth="1" vectorEffect="non-scaling-stroke" />
      {area && <path d={area} fill={withAlpha(color, 0.1)} />}
      {line && <polyline points={line} fill="none" stroke={color} strokeWidth="1.5" strokeLinejoin="miter" vectorEffect="non-scaling-stroke" data-spark="cpu" />}
      {last && <line x1={last.x} x2={last.x} y1={BOX.padTop} y2={BOX.height - BOX.padBottom} stroke={withAlpha(color, 0.4)} strokeWidth="1" vectorEffect="non-scaling-stroke" />}
    </svg>
  );
}
