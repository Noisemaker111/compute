import { describe, expect, it } from "vitest";
import { formatMb, groupProcesses, hostLoadDetail, matchesProcessQuery } from "./processGroups";
import { job, proc } from "./testFixtures";

const shells = ["conhost.exe", "bash.exe", "cmd.exe", "conhost.exe", "ssh.exe", "conhost.exe"].map((n, i) => proc(100 + i, n, 2));
const workloads = [proc(9001, "t3.exe", 409), proc(9101, "claude.exe", 14), proc(9102, "claude.exe", 12), proc(9103, "claude.exe", 10), proc(9201, "kache.exe", 11)];

describe("groupProcesses", () => {
  it("names workloads, sums sessions and folds shells into one bucket", () => {
    const g = groupProcesses([...shells, ...workloads]);
    expect(g.primary.map((x) => [x.label, x.count, x.memoryMb])).toEqual([
      ["T3 Sandbox Server", 1, 409],
      ["Claude Code", 3, 36],
      ["Kache Build Cache", 1, 11],
    ]);
    expect(g.primary[1].category).toBe("agent");
    expect(g.background.count).toBe(6);
    expect(g.background.memoryMb).toBe(12);
    expect(g.background.byName[0]).toEqual({ name: "conhost", count: 3 });
  });

  it("keeps the oldest start per workload", () => {
    const g = groupProcesses([
      proc(1, "claude.exe", 1, { startedAt: "2026-12-10T05:00:00Z" }),
      proc(2, "claude.exe", 1, { startedAt: "2026-12-10T04:00:00Z" }),
    ]);
    expect(g.primary[0].oldestStartedAt).toBe("2026-12-10T04:00:00Z");
  });

  it("describes host load by its top workloads", () => {
    expect(hostLoadDetail([...shells, ...workloads])).toBe("T3 Sandbox Server, Claude Code ×3, Kache Build Cache");
    expect(hostLoadDetail(shells)).toBeUndefined();
  });
});

describe("matchesProcessQuery", () => {
  it("matches role, exe and machine, all words required", () => {
    const c = proc(9101, "claude.exe", 14);
    expect(matchesProcessQuery(c, "claude")).toBe(true);
    expect(matchesProcessQuery(c, "code owner")).toBe(true);
    expect(matchesProcessQuery(c, "kache")).toBe(false);
    expect(matchesProcessQuery(job(), "")).toBe(true);
  });
  it("formats memory", () => {
    expect(formatMb(409)).toBe("409 MB");
    expect(formatMb(2048)).toBe("2.0 GB");
  });
});
