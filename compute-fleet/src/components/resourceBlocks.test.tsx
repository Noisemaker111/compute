import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { GpuServiceLease } from "../liveTypes";
import { job, node, place } from "../testFixtures";
import { GpuLeasesSection } from "./GpuLeasesSection";
import { LiveMachinesSection } from "./LiveMachinesSection";
import { OnDemandSection } from "./OnDemandSection";
import {
  buildCpuCoreModel,
  buildDiskMatrix,
  buildEntangledSummary,
  buildRamMatrix,
  buildVramMatrix,
  chooseCapacityScale,
  chooseCpuCoreGrid,
  chooseExactRectGrid,
  chooseStorageGrid,
  cpuEngravingText,
  DISK_CRITICAL_COLOR,
  DISK_LOW_COLOR,
  DISK_OK_COLOR,
  diskEngravingText,
  gpuEngravingText,
  ramEngravingText,
  shortGpuName,
} from "./resourceBlocks";
import { ServerSquareGrid } from "./ServerSquareGrid";
import { StorageCanvasMatrix } from "./StorageCanvasMatrix";

const now = Date.parse("2026-12-10T20:30:00Z");

describe("chooseExactRectGrid & 1:1 equal-row hardware geometry", () => {
  it("shortens verbose GPU vendor prefixes cleanly", () => {
    expect(shortGpuName("NVIDIA GeForce RTX 4070")).toBe("RTX 4070");
    expect(shortGpuName("AMD Radeon RX 7900 XTX")).toBe("RX 7900 XTX");
    expect(shortGpuName("RTX 3070")).toBe("RTX 3070");
    expect(shortGpuName(null)).toBe("GPU");
  });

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

  it("picks exact divisor grids for real storage drives and flush rows for prime drive capacities", () => {
    for (const gb of [512, 960, 1000, 1863, 2000]) {
      const g = chooseStorageGrid(gb);
      expect(g.exact).toBe(true);
      expect(g.rows * g.cols).toBe(gb);
      expect(g.rowCounts.reduce((a, b) => a + b, 0)).toBe(gb);
    }
    expect(chooseStorageGrid(512)).toMatchObject({ cols: 64, rows: 8, exact: true });
    expect(chooseStorageGrid(960)).toMatchObject({ cols: 64, rows: 15, exact: true });
    expect(chooseStorageGrid(1000)).toMatchObject({ cols: 50, rows: 20, exact: true });
    expect(chooseStorageGrid(1863)).toMatchObject({ cols: 81, rows: 23, exact: true });
    expect(chooseStorageGrid(2000)).toMatchObject({ cols: 80, rows: 25, exact: true });

    const prime953 = chooseStorageGrid(953);
    expect(prime953.rowCounts.reduce((a, b) => a + b, 0)).toBe(953);
    expect(Math.max(...prime953.rowCounts) - Math.min(...prime953.rowCounts)).toBeLessThanOrEqual(1);
  });

  it("produces exact 1:1 GB capacity scales with equal rows for VRAM, RAM, and Disk", () => {
    expect(chooseCapacityScale(8, "vram")).toMatchObject({ unitGb: 1, squares: 8, cols: 4, rows: 2, exact: true });
    expect(chooseCapacityScale(12, "vram")).toMatchObject({ unitGb: 1, squares: 12, cols: 6, rows: 2, exact: true });
    expect(chooseCapacityScale(24, "vram")).toMatchObject({ unitGb: 1, squares: 24, cols: 8, rows: 3, exact: true });

    expect(chooseCapacityScale(16, "ram")).toMatchObject({ unitGb: 1, squares: 16, cols: 16, rows: 1, exact: true });
    expect(chooseCapacityScale(32, "ram")).toMatchObject({ unitGb: 1, squares: 32, cols: 16, rows: 2, exact: true });
    expect(chooseCapacityScale(64, "ram")).toMatchObject({ unitGb: 1, squares: 64, cols: 32, rows: 2, exact: true });
    expect(chooseCapacityScale(128, "ram")).toMatchObject({ unitGb: 1, squares: 128, cols: 32, rows: 4, exact: true });

    expect(chooseCapacityScale(960, "disk")).toMatchObject({ unitGb: 1, squares: 960, cols: 64, rows: 15, exact: true });
    expect(chooseCapacityScale(1863, "disk")).toMatchObject({ unitGb: 1, squares: 1863, cols: 81, rows: 23, exact: true });

    expect(chooseCpuCoreGrid(8)).toMatchObject({ cols: 4, rows: 2, exact: true });
    expect(chooseCpuCoreGrid(12)).toMatchObject({ cols: 4, rows: 3, exact: true });
    expect(chooseCpuCoreGrid(16)).toMatchObject({ cols: 4, rows: 4, exact: true });
  });

  it("generates authentic laser-etched engraving text for CPU, GPU, RAM, and NVMe", () => {
    expect(cpuEngravingText("Intel Core i7-13700K", 12, 24)).toBe("INTEL CORE i7-13700K · LGA1700 · 12C / 24T");
    expect(cpuEngravingText("AMD EPYC 7313P", 8, 16)).toBe("AMD EPYC 7313P · SP3 · 8C / 16T");
    expect(gpuEngravingText("NVIDIA GeForce RTX 4070", 12)).toBe("GEFORCE RTX 4070 · 12 GB GDDR6X · PCIe 4.0 x16");
    expect(ramEngravingText(64, "DDR5-5600")).toBe("DDR5 · 5600 MT/s · 64 GB · 288-PIN DIMM");
    expect(ramEngravingText(64, "DDR4-3200 ECC")).toBe("DDR4 ECC · 3200 MT/s · 64 GB · RDIMM");
    expect(diskEngravingText("Samsung 990 PRO 2TB", 1863, 2140, 1280)).toBe(
      "M.2 2280 · NVMe PCIe 4.0 x4 · 1,863 GB · R 2,140 / W 1,280 MB/s",
    );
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
      place({ vramTotalGb: 12, vramInUseGb: 6.2, vramHeldForJonGb: 2 }),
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
        job({ id: "j2", repo: "ark-render", cores: 6 }),
      ],
      nowMs: now,
      hardwareMeta: { physicalCores: 4, coreUtilPct: [90, 86, 82, 78, 76, 72, 68, 64] },
    });
    const sharedThread = model.cores.flatMap((c) => c.threads).find((t) => t.bands.length >= 2);
    expect(sharedThread).toBeDefined();
    const projects = sharedThread!.bands.map((b) => b.project);
    expect(projects).toContain("compute");
    expect(projects).toContain("ark-render");
  });
});

describe("StorageCanvasMatrix 1:1 GB single-canvas rendering", () => {
  it("renders exactly 1 <canvas> node with exact 1:1 GB data attributes for 1,863 GB and 960 GB drives", () => {
    const html1863 = renderToStaticMarkup(
      <StorageCanvasMatrix
        totalGb={1863}
        freeGb={420}
        offline={false}
        health="ok"
        swatchColor={DISK_OK_COLOR}
        footerLeft="Used 77%"
        ariaLabel="Samsung 990 PRO 2TB"
      />,
    );
    expect((html1863.match(/<canvas\b/g) ?? []).length).toBe(1);
    expect(html1863).toContain('data-testid="storage-canvas"');
    expect(html1863).toContain('data-gb-count="1863"');
    expect(html1863).toContain('data-row-count="23"');
    expect(html1863).toContain('data-cols="81"');
    expect(html1863).toContain('data-equal-rows="true"');
    expect(html1863).toContain("1 sq = 1 GB");

    const html960 = renderToStaticMarkup(
      <StorageCanvasMatrix
        totalGb={960}
        freeGb={310}
        offline={false}
        health="ok"
        swatchColor={DISK_OK_COLOR}
        footerLeft="Used 68%"
        ariaLabel="Micron 7450 PRO 960GB NVMe"
      />,
    );
    expect((html960.match(/<canvas\b/g) ?? []).length).toBe(1);
    expect(html960).toContain('data-gb-count="960"');
    expect(html960).toContain('data-row-count="15"');
    expect(html960).toContain('data-cols="64"');
    expect(html960).toContain('data-equal-rows="true"');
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

  it("groups CPUs next to CPUs, GPUs in Graphics, RAM next to RAM, and NVMe next to NVMe with engraved specs", () => {
    const pc = place({
      id: "pc",
      label: "Gaming PC",
      kind: "pc",
      fleetNodeId: "pc-sandbox",
      cpuPct: 38,
      cpuTempC: 54,
      cpuModel: "Intel Core i7-13700K",
      physicalCores: 12,
      cpuCoresTotal: 24,
      gpuName: "NVIDIA GeForce RTX 4070",
      gpuUtilPct: 64,
      gpuTempC: 61,
      ramTotalGb: 64,
      ramInUseGb: 18.4,
      ramFreeGb: 45.6,
      ramModel: "DDR5-5600",
      vramTotalGb: 12,
      vramInUseGb: 6.2,
      diskTotalGb: 1863,
      diskFreeGb: 420,
      diskModel: "Samsung 990 PRO 2TB",
    });
    const vps = place({
      id: "vps",
      label: "build-box",
      kind: "vps",
      fleetNodeId: "vps-1",
      cpuPct: 48,
      cpuTempC: 52,
      cpuModel: "AMD EPYC 7313P",
      physicalCores: 8,
      cpuCoresTotal: 16,
      gpuName: null,
      vramTotalGb: 0,
      vramInUseGb: 0,
      ramTotalGb: 64,
      ramInUseGb: 22.4,
      ramFreeGb: 41.6,
      ramModel: "DDR4-3200 ECC",
      diskTotalGb: 960,
      diskFreeGb: 310,
      diskModel: "Micron 7450 PRO 960GB NVMe",
      billingSummary: "$45/mo flat",
    });

    const html = renderToStaticMarkup(
      <LiveMachinesSection
        places={[pc, vps]}
        fleetNodes={[node({ id: "pc-sandbox", label: "Gaming PC" }), node({ id: "vps-1", label: "build-box" })]}
        runningJobs={[
          job({ id: "j1", nodeId: "vps-1", place: "vps", repo: "compute", cores: 6, ramGb: 12 }),
          job({ id: "j2", nodeId: "pc-sandbox", place: "pc", repo: "compute", cores: 4, ramGb: 6 }),
        ]}
        gpuLeases={[lease]}
        historyByPlace={{}}
        nowMs={now}
        togglingNodeId={null}
        stoppingJobId={null}
        onToggleNode={() => {}}
        onPatchLimits={async () => {}}
        onStopAll={async () => {}}
        onRemoveNode={() => {}}
        onStopJob={() => {}}
        highlightedProject="compute"
      />,
    );

    // Compact control strip + all 4 component groups present
    for (const id of [
      "machine-control-strip",
      "machine-pc",
      "machine-vps",
      "hardware-group-cpu",
      "hardware-group-gpu",
      "hardware-group-ram",
      "hardware-group-disk",
      "entangled-summary",
    ]) {
      expect(html).toContain(`data-testid="${id}"`);
    }

    // RAM sits next to RAM inside hardware-group-ram
    const ramIdx = html.indexOf('data-testid="hardware-group-ram"');
    const diskIdx = html.indexOf('data-testid="hardware-group-disk"');
    const ramSection = html.slice(ramIdx, diskIdx);
    expect(ramSection).toContain("Gaming PC · 64 GB DDR5-5600");
    expect(ramSection).toContain("build-box · 64 GB DDR4-3200 ECC");
    expect(ramSection).toContain("DDR5 · 5600 MT/s · 64 GB · 288-PIN DIMM");
    expect(ramSection).toContain("DDR4 ECC · 3200 MT/s · 64 GB · RDIMM");

    // NVMe sits next to NVMe inside hardware-group-disk with 1:1 GB <canvas>
    const diskSection = html.slice(diskIdx);
    expect(diskSection).toContain("Gaming PC · Samsung 990 PRO 2TB");
    expect(diskSection).toContain("build-box · Micron 7450 PRO 960GB NVMe");
    expect(diskSection).toContain('data-gb-count="1863"');
    expect(diskSection).toContain('data-gb-count="960"');
    expect(diskSection).toContain("M.2 2280 · NVMe PCIe 4.0 x4 · 1,863 GB");
    expect(diskSection).toContain("M.2 2280 · NVMe PCIe 4.0 x4 · 960 GB");

    // Engraved CPU & GPU silkscreen markings
    expect(html).toContain("INTEL CORE i7-13700K · LGA1700 · 12C / 24T");
    expect(html).toContain("AMD EPYC 7313P · SP3 · 8C / 16T");
    expect(html).toContain("GEFORCE RTX 4070 · 12 GB GDDR6X · PCIe 4.0 x16");

    // Fleet-wide entangled summary aggregates across both machines (6 + 4 = 10 threads, 12 + 6 = 18 GB RAM)
    expect(html).toContain("10 threads");
    expect(html).toContain("18 GB RAM");
    expect(html).toContain("on Gaming PC + build-box");
  });

  it("renders standalone ServerSquareGrid with 64 RAM boxes, 12 VRAM boxes, 1:1 GB canvas storage, engraved shells, and plain-text temps", () => {
    const p = place({
      cpuPct: 38,
      cpuTempC: 54,
      gpuName: "NVIDIA GeForce RTX 4070",
      gpuUtilPct: 64,
      gpuTempC: 61,
      ramTotalGb: 64,
      ramInUseGb: 22.4,
      vramTotalGb: 12,
      vramInUseGb: 6.2,
      diskTotalGb: 1863,
      diskFreeGb: 420,
      cpuModel: "AMD Ryzen 9 5900X",
      physicalCores: 12,
      ramModel: "DDR4-3600",
      diskModel: "Samsung 980 PRO NVMe",
    });

    const html = renderToStaticMarkup(
      <ServerSquareGrid
        place={p}
        jobs={[job({ repo: "compute", cores: 6, ramGb: 12, startedAt: "2026-12-10T20:19:46Z" })]}
        node={node()}
        nowMs={now}
        stoppingJobId={null}
        onStopJob={() => {}}
        activeGpuLease={lease}
        highlightedProject="compute"
      />,
    );

    for (const id of [
      "vital-cpu",
      "vital-cpu-temp",
      "vital-gpu",
      "vital-ram",
      "vital-disk",
      "storage-canvas",
      "cpu-engraving",
      "gpu-engraving",
      "ram-engraving",
      "disk-engraving",
      "gpu-box-lease-lease-1",
      "entangled-summary",
    ]) {
      expect(html).toContain(`data-testid="${id}"`);
    }

    for (const shape of ["cpu", "gpu", "ram", "disk"]) {
      expect(html).toContain(`data-component-shape="${shape}"`);
    }
    for (const feature of [
      "cpu-notches",
      "cpu-pin1",
      "gpu-bracket",
      "gpu-fans",
      "gpu-pcie-pins",
      "ram-notches",
      "ram-key-notch",
      "nvme-screw-notch",
      "nvme-mkey-pins",
    ]) {
      expect(html).toContain(`data-shape-feature="${feature}"`);
    }

    expect(html).toContain('data-matrix-kind="ram" data-box-count="64"');
    expect(html).toContain('data-matrix-kind="vram" data-box-count="12"');
    expect(html).toContain('data-gb-count="1863"');
    expect((html.match(/data-testid="cpu-core-\d+"/g) ?? []).length).toBe(12);
    expect((html.match(/data-testid="cpu-thread-\d+"/g) ?? []).length).toBe(24);

    // Plain-text inline temperatures with ZERO background pill or border classes
    const cpuTempMatch = /<span data-testid="vital-cpu-temp"[^>]*>([^<]+)<\/span>/.exec(html);
    expect(cpuTempMatch).not.toBeNull();
    expect(cpuTempMatch![1]).toContain("54°C Cool");
    expect(cpuTempMatch![0]).not.toMatch(/\b(bg-|border-|rounded|px-)/);

    const gpuTempMatch = /<span data-testid="vital-gpu-temp"[^>]*>([^<]+)<\/span>/.exec(html);
    expect(gpuTempMatch).not.toBeNull();
    expect(gpuTempMatch![1]).toContain("61°C / 75°C Warm");
    expect(gpuTempMatch![0]).not.toMatch(/\b(bg-|border-|rounded|px-)/);

    expect(html).toContain("6 threads");
    expect(html).toContain("12 GB RAM");
    expect(html).toContain("Leased remote-host-1 :8081");

    const leaseBtnMatch = /<button[^>]*data-testid="gpu-box-lease-lease-1"[^>]*>/.exec(html);
    expect(leaseBtnMatch).not.toBeNull();
    expect(leaseBtnMatch![0]).not.toMatch(/\b(bg-cyan|border-|rounded)/);

    // Every hardware matrix SVG rect uses sharp 0px non-rounded corners (rx="0")
    expect(html).not.toMatch(/\brx="[1-9]/);
    expect(html).toContain('rx="0"');
  });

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

  it("renders matching capacity block strips on Boat, Colab, and GCP cards", () => {
    const html = renderToStaticMarkup(
      <OnDemandSection places={[place({ id: "vps", kind: "vps" })]} expiring={[]} runningJobs={[job({ place: "boat" })]} />,
    );
    expect(html).toContain('data-testid="ondemand-blocks-boat"');
    expect(html).toContain('data-testid="ondemand-blocks-colab"');
    expect(html).toContain('data-testid="ondemand-blocks-gcp"');
    expect(html).toContain("1/8 active");
  });

  it("renders exact 1:1 VRAM boxes and plain-text live GPU temp/util inside active GPU lease rows", () => {
    const html = renderToStaticMarkup(
      <GpuLeasesSection
        leases={[lease]}
        places={[place({ gpuTempC: 61, gpuUtilPct: 64, vramTotalGb: 12 })]}
        fleetNodes={[node()]}
        isAdmin={true}
        onYield={() => {}}
        onStop={() => {}}
        highlightedProject="remote-host-1"
      />,
    );
    expect(html).toContain('data-testid="gpu-lease-live-lease-1"');
    expect(html).toContain('data-component-shape="gpu-mini"');
    expect(html).toContain('data-vram-box-count="12"');
    expect(html).toContain('data-highlighted="true"');
    expect(html).toContain("64% GPU");
    expect(html).toContain("61°C Warm");
    expect(html).toContain("6/12 GB");
    const liveSpan = /<span data-testid="gpu-lease-live-lease-1"[^>]*>/.exec(html);
    expect(liveSpan).not.toBeNull();
    expect(liveSpan![0]).not.toMatch(/\b(bg-|border-|rounded)/);
  });
});
