import { describe, expect, it } from "vitest";
import { areaPath, type ChartBox, computeDomain, MIN_SPAN_MS, polylineSegments, scaleX, scaleY } from "./chartMath";

const box: ChartBox = { width: 400, height: 200, padLeft: 40, padRight: 10, padTop: 10, padBottom: 20 };
const now = 1_800_000_000_000;

describe("chartMath", () => {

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

});
