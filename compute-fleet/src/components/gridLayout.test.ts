import { describe, expect, it } from "vitest";
import { buildGridLayout, buildGroupContourPath, chooseGridCols } from "./gridLayout";

describe("gridLayout", () => {
  it("picks balanced column counts for common core counts", () => {
    expect(chooseGridCols(4)).toBe(4);
    expect(chooseGridCols(8)).toBe(5);
    expect(chooseGridCols(12)).toBe(6);
    expect(chooseGridCols(14)).toBe(7);
    expect(chooseGridCols(24)).toBe(8);
  });

  it("packs rectangular jobs and held blocks without overlap on a 24-core server", () => {
    const layout = buildGridLayout({
      totalUnits: 24,
      groups: [
        { id: "held", kind: "held", units: 6, label: "Reserved for owner" },
        { id: "job-1", kind: "running", units: 4, label: "cargo test" },
        { id: "job-2", kind: "starting", units: 2, label: "bun test" },
      ],
    });

    expect(layout.cols).toBe(8);
    expect(layout.rows).toBe(3);
    expect(layout.cells).toHaveLength(24);

    const occupied = layout.cells.filter((c) => c.groupId !== null);
    const free = layout.cells.filter((c) => c.kind === "free");
    expect(occupied).toHaveLength(12);
    expect(free).toHaveLength(12);

    // Every group gets a closed SVG path (ends with Z)
    expect(layout.groups).toHaveLength(3);
    for (const g of layout.groups) {
      expect(g.contourPath.startsWith("M ")).toBe(true);
      expect(g.contourPath.endsWith("Z")).toBe(true);
      expect(g.bbox.w).toBeGreaterThan(0);
      expect(g.bbox.h).toBeGreaterThan(0);
    }

    // Held block is packed on the right edge
    const held = layout.groups.find((g) => g.id === "held")!;
    expect(held.cells.every((c) => c.col >= 6)).toBe(true);
  });

  it("builds a continuous rounded contour even for non-rectangular prime counts", () => {
    const layout = buildGridLayout({
      totalUnits: 14,
      groups: [
        { id: "held", kind: "held", units: 5, label: "Held" },
        { id: "job", kind: "running", units: 5, label: "Run" },
      ],
    });
    expect(layout.groups).toHaveLength(2);
    for (const g of layout.groups) {
      expect(g.units).toBe(5);
      expect(g.contourPath).toContain("Q ");
      expect(g.contourPath.endsWith("Z")).toBe(true);
    }
  });

  it("handles full-machine held state cleanly", () => {
    const layout = buildGridLayout({
      totalUnits: 24,
      groups: [{ id: "held", kind: "held", units: 24, label: "Game running" }],
    });
    expect(layout.groups).toHaveLength(1);
    expect(layout.groups[0].units).toBe(24);
    expect(layout.cells.every((c) => c.kind === "held")).toBe(true);
  });

  it("returns empty path for zero cells", () => {
    const res = buildGroupContourPath([], { cellSize: 30, gap: 8, pad: 8 });
    expect(res.path).toBe("");
  });
});
