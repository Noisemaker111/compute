// The Routing priority panel's rows: the router's order (shared mergeRoutingOrder) and each place's status pill.
import { describe, expect, it } from "vitest";
import type { FleetNode, PoolPlaceSummary, RoutingPolicy } from "../../shared/types";
import { routingRows } from "./RoutingPrioritySection";

const node = (id: string, label: string, extra: Partial<FleetNode> = {}, limits: Partial<FleetNode["limits"]> = {}, tel: Partial<NonNullable<FleetNode["telemetry"]>> = {}): FleetNode => ({
  id,
  label,
  online: true,
  connectedAt: null,
  lastSeenAt: "2026-12-09T00:00:00Z",
  hardware: { hostname: id, platform: "win32", arch: "x64", cores: 16, ramTotalGb: 32, diskTotalGb: 500, gpuName: "RTX 4080", vramTotalGb: 16 },
  telemetry: { cpuPct: 3, ramFreeGb: 20, diskFreeGb: 200, workspaceUsedGb: 0, gpuUtilPct: 0, vramUsedGb: 0, gpuTempC: 40, activeGame: null, activeJobs: [], updatedAt: "2026-12-09T00:00:00Z", ...tel },
  limits: { enabled: true, maxCores: 8, maxRamGb: 16, maxDiskGb: 20, minFreeDiskGb: 10, gpuMode: "always", maxVramGb: 12, maxGpuTempC: 75, maxCpuPct: 90, maxGpuPct: 100, autoPauseOnGame: true, ...limits },
  ...extra,
});
const vps = node("worker-west", "game-host", { hardware: { hostname: "game-host", platform: "linux", arch: "x64", cores: 12, ramTotalGb: 47, diskTotalGb: 400, gpuName: null, vramTotalGb: 0 } });
const at = "2026-12-09T00:00:00Z";
const places = [
  { id: "vps", online: true, status: "ready", updatedAt: at },
  { id: "boat", online: true, status: "busy", updatedAt: at },
  { id: "colab", online: true, status: "ready", updatedAt: null }, // the pool's placeholder row, never reported
] as PoolPlaceSummary[];
const policy = (p: Partial<RoutingPolicy>): RoutingPolicy => ({ cpuOrder: [], gpuOrder: [], disabled: [], updatedAt: "2026-12-09T00:00:00Z", ...p });

describe("routing priority rows", () => {
  it("lists every routable place in the router's order; the VPS node is not a row of its own", () => {
    const rows = routingRows("cpu", undefined, [vps, node("f1", "Friend PC")], places);
    expect(rows.map((r) => r.key)).toEqual(["vps", "boat", "instabox", "fleet:f1", "colab", "pc", "gcp"]);
    expect(rows.map((r) => r.status)).toEqual(["Ready", "Busy", "No report yet", "Ready", "No report yet", "When idle", "No report yet"]);
    const gpu = routingRows("gpu", policy({ gpuOrder: ["fleet:f1"] }), [vps, node("f1", "Friend PC")], places);
    expect(gpu.map((r) => r.key)).toEqual(["fleet:f1", "colab", "gcp", "pc"]);
    expect(gpu[0].detail).toBe("16 cores · 32 GB RAM · RTX 4080 16 GB");
    expect(gpu[3].status).toBe("Only when asked");
  });

  it("never offers a stale pc-sandbox node or route key, and accepts InstaBox as a routing place", () => {
    const sandbox = node("pc-sandbox", "Owner's PC (Sandbox)", { caps: ["pc-sandbox"] });
    const oldSandbox = node("old-pc", "Old PC", { caps: ["t3-sandbox"] });
    const rows = routingRows("cpu", policy({ cpuOrder: ["fleet:pc-sandbox", "fleet:f1"], disabled: ["fleet:pc-sandbox", "instabox"] }), [vps, sandbox, oldSandbox, node("f1", "Friend PC")], places);
    expect(rows.map((r) => r.key)).toEqual(["fleet:f1", "vps", "boat", "instabox", "colab", "pc", "gcp"]);
    expect(rows.find((r) => r.key === "instabox")).toMatchObject({ enabled: false, status: "Switched off" });
    expect(rows.some((r) => /pc-sandbox|old-pc/.test(r.key))).toBe(false);
  });

  it("shows why a friend's machine is skipped right now: Gaming / Off, a game, GPU 0%, too hot, offline, switched off", () => {
    const status = (kind: "cpu" | "gpu", n: FleetNode, p = policy({})) => routingRows(kind, p, [n], []).find((r) => r.key === `fleet:${n.id}`)!.status;
    expect(status("cpu", node("f", "F", {}, { enabled: false, profile: "gaming" }))).toBe("Paused (Gaming / Off)");
    expect(status("cpu", node("f", "F", {}, {}, { activeGame: "Marathon" }))).toBe("Auto-paused: Marathon");
    expect(status("cpu", node("f", "F", {}, { maxCpuPct: 0 }))).toBe("CPU 0%");
    expect(status("gpu", node("f", "F", {}, { maxGpuPct: 0 }))).toBe("GPU 0%");
    expect(status("gpu", node("f", "F", {}, { maxGpuTempC: 70 }, { gpuTempC: 72 }))).toBe("GPU 72 °C");
    expect(status("gpu", node("f", "F", { online: false }))).toBe("Offline");
    expect(status("gpu", node("f", "F"), policy({ disabled: ["fleet:f"] }))).toBe("Switched off");
  });
});
