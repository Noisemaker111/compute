import { describe, expect, it } from "vitest";
import {
  areaPath,
  type ChartBox,
  computeDomain,
  MIN_SPAN_MS,
  nearestIndex,
  niceCeil,
  polylineSegments,
  scaleX,
  scaleY,
  sparklinePoints,
  timeTicks,
  windowPoints,
} from "./chartMath";

const box: ChartBox = { width: 400, height: 200, padLeft: 40, padRight: 10, padTop: 10, padBottom: 20 };
const now = 1_800_000_000_000;

describe("chartMath", () => {
  it("niceCeil rounds up to 1/2/2.5/5 steps", () => {
    expect(niceCeil(7)).toBe(10);
    expect(niceCeil(64)).toBe(100);
    expect(niceCeil(22)).toBe(25);
    expect(niceCeil(0)).toBe(1);
  });

  it("windows points to the last N ms", () => {
    const pts = [{ t: now - 20 * 60_000 }, { t: now - 10 * 60_000 }, { t: now }];
    expect(windowPoints(pts, 15 * 60_000, now)).toHaveLength(2);
    expect(windowPoints(pts, null, now)).toHaveLength(3);
  });

  it("fits a fresh page's few samples instead of a sliver at the right edge", () => {
    const pts = [{ t: now - 9_000, v: 10 }, { t: now - 6_000, v: 12 }, { t: now - 3_000, v: 11 }];
    const d = computeDomain([pts], { fixedMax: 100, nowMs: now, windowMs: 15 * 60_000 });
    expect(d.t1).toBe(now);
    expect(d.t1 - d.t0).toBe(MIN_SPAN_MS);
    expect(d.y1).toBe(100);
    const long = [{ t: now - 40 * 60_000, v: 1 }, { t: now, v: 2 }];
    const d2 = computeDomain([long], { nowMs: now, windowMs: 15 * 60_000, minMax: 64 });
    expect(d2.t1 - d2.t0).toBe(15 * 60_000);
    expect(d2.y1).toBe(100);
  });

  it("keeps thresholds visible in the value domain", () => {
    const d = computeDomain([[{ t: now, v: 40 }]], { nowMs: now, windowMs: null, minMax: 60, extra: [88] });
    expect(d.y1).toBeGreaterThanOrEqual(88);
  });

  it("maps values into the box and clamps out-of-range", () => {
    const d = { t0: now - 60_000, t1: now, y0: 0, y1: 100 };
    expect(scaleX(now - 60_000, d, box)).toBe(40);
    expect(scaleX(now, d, box)).toBe(390);
    expect(scaleY(100, d, box)).toBe(10);
    expect(scaleY(0, d, box)).toBe(180);
    expect(scaleY(500, d, box)).toBe(10);
  });

  it("breaks lines at null/NaN instead of emitting NaN", () => {
    const d = { t0: now - 60_000, t1: now, y0: 0, y1: 100 };
    const segs = polylineSegments(
      [
        { t: now - 50_000, v: 10 },
        { t: now - 40_000, v: 20 },
        { t: now - 30_000, v: null },
        { t: now - 20_000, v: Number.NaN },
        { t: now - 10_000, v: 50 },
      ],
      d,
      box,
    );
    expect(segs).toHaveLength(2);
    expect(segs.join(" ")).not.toContain("NaN");
    expect(segs[1].split(" ")).toHaveLength(1);
    expect(areaPath(segs[0], box)).toMatch(/^M .* Z$/);
    expect(areaPath(segs[1], box)).toBe("");
  });

  it("finds the nearest sample for the crosshair", () => {
    const pts = [{ t: 0 }, { t: 3000 }, { t: 6000 }];
    expect(nearestIndex(pts, 4400)).toBe(1);
    expect(nearestIndex(pts, 4600)).toBe(2);
    expect(nearestIndex(pts, -5)).toBe(0);
    expect(nearestIndex([], 1)).toBe(-1);
  });

  it("time ticks land on round minutes (or round 15 s on a fresh 1-minute axis)", () => {
    const ticks = timeTicks({ t0: now - 15 * 60_000, t1: now, y0: 0, y1: 1 });
    expect(ticks.length).toBeGreaterThan(1);
    expect(ticks.length).toBeLessThanOrEqual(5);
    for (const t of ticks) expect(t % 60_000).toBe(0);
    const fresh = timeTicks({ t0: now - 60_000, t1: now, y0: 0, y1: 1 });
    expect(fresh.length).toBeGreaterThanOrEqual(2);
    for (const t of fresh) expect(t % 15_000).toBe(0);
  });

  it("sparkline handles 0, 1 and many samples without NaN", () => {
    expect(sparklinePoints([], 100, 40)).toBe("");
    expect(sparklinePoints([50], 100, 40).split(" ")).toHaveLength(2);
    const many = sparklinePoints([0, 50, 100, 120], 90, 40);
    expect(many.split(" ")).toHaveLength(4);
    expect(many).not.toContain("NaN");
  });
});
