import { formatLocalTime } from "../format";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TopCommandChrome } from "../App";
import type { FleetNode, TelemetryPoint } from "../liveTypes";
import { node, place, proc } from "../testFixtures";
import { LiveMachinesSection, sparkSpanMin } from "./LiveMachinesSection";
import { buildTrendSeries, LiveTrendsPanel, machinesForTrends, type TrendMachine } from "./LiveTrendsPanel";

const now = Date.parse("2026-12-10T06:00:00Z");
const pt = (t: number, over: Partial<TelemetryPoint> = {}): TelemetryPoint => ({ t, cpuPct: 20, ramUsedGb: 12, cpuTempC: 55, gpuUtilPct: 10, gpuTempC: 48, vramUsedGb: 2, ...over });
const machine = (id: string, history: TelemetryPoint[], over: Partial<TrendMachine> = {}): TrendMachine => ({ id, label: id, color: "#2563EB", history, ramTotalGb: 64, vramTotalGb: 8, gpuTempCapC: 75, ...over });
const shells = Array.from({ length: 20 }, (_, i) => proc(4000 + i, ["conhost.exe", "bash.exe", "cmd.exe", "ssh.exe"][i % 4], 2));

describe("buildTrendSeries", () => {
  const hist = [pt(now - 6000), pt(now - 3000), pt(now)];
  it("draws one CPU and RAM line per machine", () => {
    const ms = [machine("pc", hist), machine("box", hist, { vramTotalGb: 0, gpuTempCapC: null })];
    expect(buildTrendSeries(ms, "cpu").series).toHaveLength(2);
    expect(buildTrendSeries(ms, "cpu").fixedMax).toBe(100);
    const ram = buildTrendSeries(ms, "ram");
    expect(ram.series[0].format(12)).toBe("12 of 64 GB");
  });
  it("GPU tab only for machines with a GPU, VRAM as % of the card", () => {
    const g = buildTrendSeries([machine("pc", hist), machine("box", hist, { vramTotalGb: 0 })], "gpu");
    expect(g.series.map((s) => s.key)).toEqual(["pc:gpu", "pc:vram"]);
    expect(g.series[1].points[0].v).toBe(25);
    expect(g.series[1].format(25)).toBe("2 of 8 GB");
  });
});

describe("LiveTrendsPanel", () => {
  it("one sample: a marker and the collecting note, never a NaN path", () => {
    const html = renderToStaticMarkup(<LiveTrendsPanel machines={[machine("pc", [pt(now)])]} nowMs={now} />);
    expect(html).toContain("Collecting live samples every 3 s");
    expect(html).toContain("<circle");
    expect(html).not.toContain("NaN");
  });
  it("many samples: real polylines with local times on the axis", () => {
    const hist = Array.from({ length: 40 }, (_, i) => pt(now - (39 - i) * 3000, { cpuPct: 10 + i }));
    const html = renderToStaticMarkup(<LiveTrendsPanel machines={[machine("pc", hist), machine("box", hist)]} nowMs={now} />);
    expect((html.match(/<polyline/g) ?? []).length).toBe(2);
    expect(html).not.toContain("Collecting");
    expect(html).toMatch(/\d{1,2}:\d{2} (AM|PM)/);
    expect(html).not.toContain("NaN");
  });
  it("machinesForTrends lists owned machines with their history", () => {
    const ms = machinesForTrends([place(), place({ id: "boat", kind: "boat" })], [node()], { pc: [pt(now)] });
    expect(ms.map((m) => m.id)).toEqual(["pc"]);
    expect(ms[0].gpuTempCapC).toBe(75);
  });
});

describe("LiveMachinesSection worker capabilities", () => {
  function renderMachine(fleetNode: FleetNode) {
    return renderToStaticMarkup(
      <LiveMachinesSection
        places={[place()]}
        fleetNodes={[fleetNode]}
        runningJobs={[]}
        historyByPlace={{}}
        nowMs={now}
        togglingNodeId={null}
        stoppingJobId={null}
        onToggleNode={() => {}}
        onPatchLimits={async () => {}}
        onStopAll={async () => {}}
        onRemoveNode={() => {}}
        onStopJob={() => {}}
      />,
    );
  }

  it("preserves the controls and GPU engraving for legacy and empty capability reports", () => {
    for (const over of [
      {},
      { capabilities: null, envVerify: null },
      { capabilities: { gpuApis: [], crossTargets: [] }, envVerify: { ok: false, passed: 2, total: 7 } },
    ]) {
      const html = renderMachine({ ...node(), ...over });
      expect(html).toContain(">Controls</button>");
      expect(html).toMatch(/data-testid="gpu-engraving"[^>]*>[^<]*RTX 3070[^<]*<\/span>/i);
      expect(html).not.toMatch(/>(?:LINUX|WIN|MAC|CROSS|VERIFIED)<\/span>|title="GPU APIs:/);
    }
  });
});

describe("routing helpers", () => {
  it("sparkline span reports the minutes it really covers", () => {
    expect(sparkSpanMin([pt(now - 10_000)], now)).toBe(1);
    expect(sparkSpanMin([pt(now - 7 * 60_000)], now)).toBe(7);
    expect(sparkSpanMin([pt(now - 60 * 60_000), pt(now - 20 * 60_000)], now)).toBe(15);
  });
});

describe("TopCommandChrome", () => {
  it("renders unified brand+nav+actions in Row 1 and balanced 6-cell telemetry ledger with interactive Queue cell in Row 2", () => {
    const html = renderToStaticMarkup(
      <TopCommandChrome
        tab="overview"
        onOpenTab={() => {}}
        streamStatus="open"
        hasToken={true}
        queueActiveCount={2}
        queueSummary={{ queued: 1, running: 1, cpu: 1, gpu: 1, disk: 0 }}
        runningCount={3}
        catalogCount={12}
        onOpenShare={() => {}}
        onRefresh={() => {}}
        onClearToken={() => {}}
        telemetry={{
          liveOnline: 2,
          liveTotal: 2,
          freeCores: 22,
          totalCores: 40,
          freeRamGb: 79,
          totalRamGb: 128,
          activeRuns: 3,
          burn: { usd: "$0.00/hr" },
          generatedAt: "2026-12-10T20:38:00.000Z",
        }}
      />,
    );

    expect(html).toContain('data-testid="top-chrome"');
    expect(html).toContain("Compute Pool");
    expect(html).toContain("Overview");
    expect(html).toContain("Queue");
    expect(html).toContain("Processes");
    expect(html).toContain("Graphs &amp; Trends");
    expect(html).toContain("Servers");
    expect(html).toContain("Share PC");
    expect(html).toContain("Refresh");
    expect(html).toContain("Clear token");

    // 6-cell telemetry ledger
    expect(html).toContain('data-testid="summary-bar"');
    expect(html).toContain("2/2");
    expect(html).toContain("22/40");
    expect(html).toContain("79/128 GB");
    expect(html).toContain('data-testid="summary-runs-cell"');
    expect(html).toContain('data-testid="summary-queue-cell"');
    expect(html).toContain("1 run · 1 queued");
    expect(html).toContain("1 CPU · 1 GPU");
    expect(html).toContain("$0.00/hr");
    expect(html).toContain(formatLocalTime("2026-12-10T20:38:00.000Z"));

    // Redundant Overview QueueSummaryBar is NOT rendered in top chrome
    expect(html).not.toContain('data-testid="overview-queue-bar"');
  });

});

