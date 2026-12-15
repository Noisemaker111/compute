// Pure time-series chart math for the live trend graphs and machine sparklines: windowing, domains, nice ticks,
// SVG polyline segments (gaps on missing values, never NaN), and nearest-sample lookup for the hover crosshair.

export interface XY {
  t: number;
  v: number | null;
}

export interface ChartBox {
  width: number;
  height: number;
  padLeft: number;
  padRight: number;
  padTop: number;
  padBottom: number;
}

export interface Domain {
  t0: number;
  t1: number;
  y0: number;
  y1: number;
}

/** Narrowest time axis drawn, so two samples 3 s apart don't stretch across the whole chart. */
export const MIN_SPAN_MS = 60_000;

/** Points inside [nowMs - windowMs, nowMs]; a null window keeps all. */
export function windowPoints<T extends { t: number }>(points: T[], windowMs: number | null, nowMs: number): T[] {
  if (windowMs == null) return points;
  const from = nowMs - windowMs;
  return points.filter((p) => p.t >= from && p.t <= nowMs + 5_000);
}

/** Smallest "nice" number (1, 2, 2.5, 5 x 10^n) at or above v. */
export function niceCeil(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return 1;
  const exp = Math.floor(Math.log10(v));
  const base = 10 ** exp;
  for (const m of [1, 2, 2.5, 5, 10]) {
    if (m * base >= v - 1e-9) return m * base;
  }
  return 10 * base;
}

/**
 * Time and value domain across every series. `fixedMax` pins the top (100 for %), `minMax` keeps a floor so a flat 3%
 * line is not stretched across the whole height, `extra` adds thresholds that must stay visible.
 */
export function computeDomain(series: XY[][], opts: { fixedMax?: number; minMax?: number; extra?: number[]; nowMs: number; windowMs: number | null }): Domain {
  let t0 = Infinity;
  let t1 = -Infinity;
  let vMax = -Infinity;
  for (const s of series) {
    for (const p of s) {
      if (!Number.isFinite(p.t)) continue;
      if (p.t < t0) t0 = p.t;
      if (p.t > t1) t1 = p.t;
      if (p.v != null && Number.isFinite(p.v) && p.v > vMax) vMax = p.v;
    }
  }
  for (const e of opts.extra ?? []) if (Number.isFinite(e) && e > vMax) vMax = e;
  if (!Number.isFinite(t1)) {
    t1 = opts.nowMs;
    t0 = opts.nowMs - (opts.windowMs ?? 15 * 60_000);
  }
  if (opts.windowMs != null) {
    t1 = Math.max(t1, opts.nowMs);
    // Fit the data actually collected inside the window, so a fresh page is not a sliver at the right edge.
    t0 = Math.max(t1 - opts.windowMs, t0);
  }
  if (t1 - t0 < MIN_SPAN_MS) t0 = t1 - MIN_SPAN_MS;
  const y1 = opts.fixedMax ?? niceCeil(Math.max(opts.minMax ?? 1, Number.isFinite(vMax) ? vMax * 1.08 : 1));
  return { t0, t1, y0: 0, y1 };
}

export function scaleX(t: number, d: Domain, box: ChartBox): number {
  const w = box.width - box.padLeft - box.padRight;
  const span = Math.max(1, d.t1 - d.t0);
  return box.padLeft + ((t - d.t0) / span) * w;
}

export function scaleY(v: number, d: Domain, box: ChartBox): number {
  const h = box.height - box.padTop - box.padBottom;
  const span = Math.max(1e-9, d.y1 - d.y0);
  const clamped = Math.min(d.y1, Math.max(d.y0, v));
  return box.padTop + h - ((clamped - d.y0) / span) * h;
}

/** SVG `points` strings, one per unbroken run of valid values (null / NaN breaks the line instead of drawing NaN). */
export function polylineSegments(points: XY[], d: Domain, box: ChartBox): string[] {
  const out: string[] = [];
  let cur: string[] = [];
  for (const p of points) {
    if (p.v == null || !Number.isFinite(p.v) || !Number.isFinite(p.t) || p.t < d.t0 - 1 || p.t > d.t1 + 10_000) {
      if (cur.length) out.push(cur.join(" "));
      cur = [];
      continue;
    }
    cur.push(`${scaleX(p.t, d, box).toFixed(1)},${scaleY(p.v, d, box).toFixed(1)}`);
  }
  if (cur.length) out.push(cur.join(" "));
  return out;
}

/** Closed area path under one polyline segment (for a subtle fill). */
export function areaPath(segment: string, box: ChartBox): string {
  const pts = segment.split(" ").filter(Boolean);
  if (pts.length < 2) return "";
  const base = (box.height - box.padBottom).toFixed(1);
  const firstX = pts[0].split(",")[0];
  const lastX = pts[pts.length - 1].split(",")[0];
  return `M ${firstX},${base} L ${pts.join(" L ")} L ${lastX},${base} Z`;
}

/** Index of the sample nearest in time to t, or -1. Points must be sorted by t. */
export function nearestIndex(points: Array<{ t: number }>, t: number): number {
  if (points.length === 0) return -1;
  let lo = 0;
  let hi = points.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].t < t) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(points[lo - 1].t - t) <= Math.abs(points[lo].t - t)) return lo - 1;
  return lo;
}

/** Evenly spaced y ticks from y0 to y1 (inclusive), count+1 values. */
export function yTicks(d: Domain, count = 4): number[] {
  const out: number[] = [];
  for (let i = 0; i <= count; i++) out.push(d.y0 + ((d.y1 - d.y0) * i) / count);
  return out;
}

/** Time ticks at round minute steps across the domain. */
export function timeTicks(d: Domain, maxTicks = 5): number[] {
  const span = d.t1 - d.t0;
  const steps = [15_000, 30_000, 60_000, 2 * 60_000, 5 * 60_000, 10 * 60_000, 15 * 60_000, 30 * 60_000, 3_600_000, 2 * 3_600_000, 6 * 3_600_000];
  const step = steps.find((s) => span / s <= maxTicks) ?? 12 * 3_600_000;
  const out: number[] = [];
  for (let t = Math.ceil(d.t0 / step) * step; t <= d.t1; t += step) out.push(t);
  return out;
}

/** Sparkline geometry for a bare series of values (no timestamps), e.g. loadHistory. */
export function sparklinePoints(values: number[], width: number, height: number, maxV = 100): string {
  const vals = values.filter((v) => Number.isFinite(v));
  if (vals.length === 0) return "";
  if (vals.length === 1) {
    const y = height - (Math.min(maxV, Math.max(0, vals[0])) / maxV) * (height - 2) - 1;
    return `0,${y.toFixed(1)} ${width},${y.toFixed(1)}`;
  }
  const step = width / (vals.length - 1);
  return vals
    .map((v, i) => `${(i * step).toFixed(1)},${(height - (Math.min(maxV, Math.max(0, v)) / maxV) * (height - 2) - 1).toFixed(1)}`)
    .join(" ");
}
