import { describe, expect, it } from "vitest";
import { HELD_COLOR, HOST_LOAD_COLOR, projectColor } from "../liveTypes";
import { job, place, proc } from "../testFixtures";
import { buildCpuGroups, legendFromGroups } from "./coreGroups";
import { buildGridLayout } from "./gridLayout";

const now = Date.parse("2026-12-10T06:00:00Z");
const shells = Array.from({ length: 20 }, (_, i) => proc(4000 + i, ["conhost.exe", "bash.exe", "cmd.exe"][i % 3], 2));

describe("buildCpuGroups", () => {
  it("never paints idle background shells (or reported processes) as core blocks", () => {
    const groups = buildCpuGroups({ place: place({ cpuCoresInUse: 3 }), jobs: [...shells, proc(9001, "t3.exe", 409)], nowMs: now });
    expect(groups.map((g) => g.id)).toEqual(["system"]);
    expect(groups[0].units).toBe(3);
    expect(groups[0].color).toBe(HOST_LOAD_COLOR);
    expect(groups.some((g) => /conhost|bash|4thwall/.test(g.label))).toBe(false);
  });

  it("gives each real job its project color and puts measured leftovers in host load", () => {
    const groups = buildCpuGroups({
      place: place({ cpuCoresInUse: 9, cpuCoresHeldForJon: 4 }),
      jobs: [job({ id: "a", repo: "ark-render", cores: 4 }), job({ id: "b", repo: "modding-accelerator", cores: 2 }), ...shells],
      nowMs: now,
      hostDetail: "T3 Sandbox Server",
    });
    expect(groups.map((g) => [g.id, g.units, g.color])).toEqual([
      ["held", 4, HELD_COLOR],
      ["job:a", 4, projectColor("ark-render")],
      ["job:b", 2, projectColor("modding-accelerator")],
      ["system", 3, HOST_LOAD_COLOR],
    ]);
    expect(groups[3].label).toContain("T3 Sandbox Server");
  });

  it("marks a just-started job as starting and returns nothing for an offline machine", () => {
    const fresh = buildCpuGroups({ place: place(), jobs: [job({ startedAt: new Date(now - 100).toISOString() })], nowMs: now });
    expect(fresh.find((g) => g.id === "job:job-1")?.kind).toBe("starting");
    expect(buildCpuGroups({ place: place({ online: false }), jobs: [job()], nowMs: now })).toEqual([]);
  });

  it("legend sums a project's jobs and the layout carries colors through", () => {
    const groups = buildCpuGroups({
      place: place({ cpuCoresInUse: 6 }),
      jobs: [job({ id: "a", repo: "ark-render", cores: 2 }), job({ id: "b", repo: "ark-render", cores: 2 })],
      nowMs: now,
    });
    const legend = legendFromGroups(groups);
    expect(legend[0]).toMatchObject({ label: "ark-render", cores: 4, color: projectColor("ark-render") });
    expect(legend[1]).toMatchObject({ label: "Host load", cores: 2 });
    const layout = buildGridLayout({ totalUnits: 24, groups });
    expect(layout.groups.find((g) => g.id === "job:a")?.color).toBe(projectColor("ark-render"));
    expect(layout.groups.find((g) => g.id === "job:a")?.project).toBe("ark-render");
  });
});
