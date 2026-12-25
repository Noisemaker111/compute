import { describe, expect, it } from "vitest";
import type { GpuServiceLease } from "../liveTypes";
import { job, place } from "../testFixtures";
import { buildCpuCoreModel, buildDiskMatrix, buildEntangledSummary, buildRamMatrix, buildVramMatrix, chooseExactRectGrid, DISK_CRITICAL_COLOR, DISK_LOW_COLOR, DISK_OK_COLOR } from "./resourceBlocks";

const now = Date.parse("2026-12-10T20:30:00Z");

describe("chooseExactRectGrid & 1:1 equal-row hardware geometry", () => {

  it("guarantees exact box count and zero ragged trailing slots across composite & prime counts", () => {
    const cases: Array<{ count: number; minCols: number; maxCols: number; targetCols: number; expectExact: boolean }> = [
      { count: 8, minCols: 2, maxCols: 8, targetCols: 4, expectExact: true },
      { count: 12, minCols: 2, maxCols: 8, targetCols: 4, expectExact: true },
      { count: 16, minCols: 4, maxCols: 8, targetCols: 4, expectExact: true },
      { count: 24, minCols: 4, maxCols: 16, targetCols: 8, expectExact: true },
      { count: 32, minCols: 8, maxCols: 32, targetCols: 16, expectExact: true },
      { count: 47, minCols: 8, maxCols: 32, targetCols: 16, expectExact: false }, // prime
      { count: 64, minCols: 8, maxCols: 32, targetCols: 32, expectExact: true },
      { count: 96, minCols: 8, maxCols: 32, targetCols: 32, expectExact: true },
      { count: 128, minCols: 8, maxCols: 32, targetCols: 32, expectExact: true },
      { count: 256, minCols: 16, maxCols: 64, targetCols: 32, expectExact: true },
      { count: 512, minCols: 16, maxCols: 96, targetCols: 48, expectExact: true },
      { count: 953, minCols: 32, maxCols: 96, targetCols: 64, expectExact: false }, // prime
      { count: 960, minCols: 32, maxCols: 96, targetCols: 64, expectExact: true },
      { count: 1000, minCols: 32, maxCols: 96, targetCols: 64, expectExact: true },
      { count: 1863, minCols: 40, maxCols: 120, targetCols: 90, expectExact: true },
      { count: 2000, minCols: 40, maxCols: 120, targetCols: 94, expectExact: true },
    ];

    for (const c of cases) {
      const g = chooseExactRectGrid(c.count, { minCols: c.minCols, maxCols: c.maxCols, targetCols: c.targetCols });
      expect(g.total).toBe(c.count);
      expect(g.rowCounts.length).toBe(g.rows);
      expect(g.rowCounts.reduce((a, b) => a + b, 0)).toBe(c.count);
      expect(Math.max(...g.rowCounts) - Math.min(...g.rowCounts)).toBeLessThanOrEqual(1);
      expect(g.exact).toBe(c.expectExact);
      if (g.exact) {
        expect(g.rows * g.cols).toBe(c.count);
        expect(g.rowCounts.every((n) => n === g.cols)).toBe(true);
      }
    }
  });

  it("fills 64 GB RAM with 64 boxes and bottom-up fractional liquid fill (22.4 GB = 22 full + 40% box #23)", () => {
    const m = buildRamMatrix(
      place({ ramTotalGb: 64, ramInUseGb: 22.4 }),
      [job({ repo: "compute", ramGb: 12 })],
    );
    expect(m.boxes).toHaveLength(64);
    expect(m.boxes[0].fillFraction).toBeCloseTo(1, 3);
    expect(m.boxes[0].bands[0].project).toBe("compute");
    expect(m.boxes[11].bands[0].project).toBe("compute");
    expect(m.boxes[12].bands[0].project).toBe("Host load");
    expect(m.boxes[21].fillFraction).toBeCloseTo(1, 3);
    expect(m.boxes[22].fillFraction).toBeCloseTo(0.4, 2);
    expect(m.boxes[23].fillFraction).toBe(0);
    expect(m.boxes[63].fillFraction).toBe(0);
  });

  it("fills 12 GB VRAM with 12 boxes and fractional liquid fill (6.2 GB = 6 full + 20% box #7) + hatched held tail", () => {
    const m = buildVramMatrix(
      place({ vramTotalGb: 12, vramInUseGb: 6.2, vramHeldForOwnerGb: 2 }),
      [],
      null,
    );
    expect(m).not.toBeNull();
    expect(m!.boxes).toHaveLength(12);
    expect(m!.boxes[5].fillFraction).toBeCloseTo(1, 3);
    expect(m!.boxes[6].fillFraction).toBeCloseTo(0.2, 2);
    expect(m!.boxes[7].fillFraction).toBe(0);
    expect(m!.boxes[10].bands[0].kind).toBe("held");
    expect(m!.boxes[11].bands[0].kind).toBe("held");
  });

  it("builds 1:1 GB Disk matrices with health-aware colors", () => {
    const okDisk = buildDiskMatrix(place({ diskTotalGb: 512, diskFreeGb: 310 }));
    expect(okDisk!.boxes).toHaveLength(512);
    expect(okDisk!.shares[0].color).toBe(DISK_OK_COLOR);
    expect(okDisk!.boxes[201].fillFraction).toBeCloseTo(1, 3);
    expect(okDisk!.boxes[202].fillFraction).toBe(0);

    const lowDisk = buildDiskMatrix(place({ diskTotalGb: 512, diskFreeGb: 40 }));
    expect(lowDisk!.shares[0].color).toBe(DISK_LOW_COLOR);

    const critDisk = buildDiskMatrix(place({ diskTotalGb: 512, diskFreeGb: 15 }));
    expect(critDisk!.shares[0].color).toBe(DISK_CRITICAL_COLOR);
  });
});

describe("Physical cores sectioned into hardware threads + multi-workload stacked bands", () => {
  it("sections 12c/24t into 12 physical cores each with 2 hardware thread cells and stacks shared workloads", () => {
    const coreUtilPct = [
      84, 72, 78, 66, 90, 81, 62, 54, 48, 42, 34, 28,
      20, 14, 12, 8, 6, 4, 2, 0, 0, 0, 0, 0,
    ];
    const model = buildCpuCoreModel({
      place: place({ cpuCoresTotal: 24, cpuCoresInUse: 10, cpuPct: 38, coreUtilPct }),
      jobs: [job({ id: "j1", repo: "compute", cores: 6, ramGb: 12 })],
      nowMs: now,
      hardwareMeta: { physicalCores: 12, coreUtilPct },
      hostDetail: "T3 Sandbox Server",
    });

    expect(model.physicalCores).toBe(12);
    expect(model.logicalThreads).toBe(24);
    expect(model.cores).toHaveLength(12);
    expect(model.cores.every((c) => c.threads.length === 2)).toBe(true);
    expect(model.cores[0].threads[0].utilPct).toBe(84);
    expect(model.cores[0].threads[1].utilPct).toBe(72);
    expect(model.cores[0].avgUtilPct).toBe(78);

    const t0Bands = model.cores[0].threads[0].bands;
    expect(t0Bands.length).toBeGreaterThanOrEqual(2);
    expect(t0Bands.map((b) => b.project)).toContain("compute");
    expect(t0Bands.map((b) => b.project)).toContain("Host load");
    expect(t0Bands.reduce((acc, b) => acc + b.pct, 0)).toBe(84);
  });

  it("stacks two overlapping pool projects inside the same thread cell when cores oversubscribe", () => {
    const model = buildCpuCoreModel({
      place: place({ cpuCoresTotal: 8, cpuCoresInUse: 8, cpuPct: 80 }),
      jobs: [
        job({ id: "j1", repo: "compute", cores: 6 }),
        job({ id: "j2", repo: "renderer", cores: 6 }),
      ],
      nowMs: now,
      hardwareMeta: { physicalCores: 4, coreUtilPct: [90, 86, 82, 78, 76, 72, 68, 64] },
    });
    const sharedThread = model.cores.flatMap((c) => c.threads).find((t) => t.bands.length >= 2);
    expect(sharedThread).toBeDefined();
    const projects = sharedThread!.bands.map((b) => b.project);
    expect(projects).toContain("compute");
    expect(projects).toContain("renderer");
  });
});

describe("Grouped-by-component hardware layout & engraved physical shells", () => {
  const lease: GpuServiceLease = {
    id: "lease-1",
    nodeId: "pc-sandbox",
    nodeLabel: "Gaming PC",
    gpuName: "NVIDIA GeForce RTX 4070",
    lesseeHost: "remote-host-1",
    serviceCmd: "llama-server --port 8081",
    localPort: 8081,
    remotePort: 18081,
    vramGb: 6,
    status: "active",
    createdAt: "2026-12-10T20:10:00Z",
    startedAt: "2026-12-10T20:10:04Z",
  };

  it("computes cross-resource entanglement attribution across CPU, RAM, and VRAM", () => {
    const p = place({
      cpuCoresTotal: 16,
      cpuCoresInUse: 8,
      cpuPct: 45,
      ramTotalGb: 64,
      ramInUseGb: 24,
      vramTotalGb: 12,
      vramInUseGb: 6.2,
    });
    const jobs = [job({ repo: "compute", cores: 6, ramGb: 12 })];
    const cpuModel = buildCpuCoreModel({ place: p, jobs, nowMs: now, hardwareMeta: { physicalCores: 8 } });
    const ramMatrix = buildRamMatrix(p, jobs);
    const vramMatrix = buildVramMatrix(p, jobs, lease);

    const computeSummary = buildEntangledSummary({
      highlightedProject: "compute",
      jobs,
      cpuModel,
      ramMatrix,
      vramMatrix,
      activeGpuLease: lease,
    });
    expect(computeSummary).not.toBeNull();
    expect(computeSummary!.threadsCount).toBe(6);
    expect(computeSummary!.ramGb).toBe(12);
    expect(computeSummary!.matchingJobs).toHaveLength(1);

    const leaseSummary = buildEntangledSummary({
      highlightedProject: "remote-host-1",
      jobs,
      cpuModel,
      ramMatrix,
      vramMatrix,
      activeGpuLease: lease,
    });
    expect(leaseSummary).not.toBeNull();
    expect(leaseSummary!.vramGb).toBe(6);
    expect(leaseSummary!.matchingLease?.id).toBe("lease-1");
  });

});
