import { describe, expect, it } from "vitest";
import { HELD_COLOR, HOST_LOAD_COLOR, projectColor } from "../liveTypes";
import { job, place } from "../testFixtures";
import { buildCpuGroups, legendFromGroups } from "./coreGroups";
import { buildGridLayout } from "./gridLayout";

const now = Date.parse("2026-12-10T06:00:00Z");

describe("buildCpuGroups", () => {
  it("gives each real job its project color and puts measured leftovers in host load", () => {
    const groups = buildCpuGroups({
      place: place({ cpuCoresInUse: 9, cpuCoresHeldForOwner: 4 }),
      jobs: [job({ id: "a", repo: "renderer", cores: 4 }), job({ id: "b", repo: "build-tools", cores: 2 })],
      nowMs: now,
    });
    expect(groups.map((g) => [g.id, g.units, g.color])).toEqual([
      ["held", 4, HELD_COLOR],
      ["job:a", 4, projectColor("renderer")],
      ["job:b", 2, projectColor("build-tools")],
      ["system", 3, HOST_LOAD_COLOR],
    ]);
  });

  it("marks a just-started job as starting and returns nothing for an offline machine", () => {
    const fresh = buildCpuGroups({ place: place(), jobs: [job({ startedAt: new Date(now - 100).toISOString() })], nowMs: now });
    expect(fresh.find((g) => g.id === "job:job-1")?.kind).toBe("starting");
    expect(buildCpuGroups({ place: place({ online: false }), jobs: [job()], nowMs: now })).toEqual([]);
  });

  it("legend sums a project's jobs and the layout carries colors through", () => {
    const groups = buildCpuGroups({
      place: place({ cpuCoresInUse: 6 }),
      jobs: [job({ id: "a", repo: "renderer", cores: 2 }), job({ id: "b", repo: "renderer", cores: 2 })],
      nowMs: now,
    });
    const legend = legendFromGroups(groups);
    expect(legend[0]).toMatchObject({ label: "renderer", cores: 4, color: projectColor("renderer") });
    expect(legend[1]).toMatchObject({ label: "Host load", cores: 2 });
    const layout = buildGridLayout({ totalUnits: 24, groups });
    expect(layout.groups.find((g) => g.id === "job:a")?.color).toBe(projectColor("renderer"));
    expect(layout.groups.find((g) => g.id === "job:a")?.project).toBe("renderer");
  });
});
