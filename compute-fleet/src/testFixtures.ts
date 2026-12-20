// Test-only builders for places, nodes and jobs (imported by *.test.ts(x) files, never by the app bundle).
import type { FleetNode, PoolPlaceSummary, PoolRunningJob } from "../shared/types";

export interface PlaceHardwareFixtureExtras {
  cpuModel?: string | null;
  physicalCores?: number | null;
  ramModel?: string | null;
  diskModel?: string | null;
  coreUtilPct?: number[] | null;
}

export type FixturePlace = PoolPlaceSummary & PlaceHardwareFixtureExtras;

export function place(over: Partial<FixturePlace> = {}): FixturePlace {
  return {
    id: "pc",
    label: "Owner's PC (Sandbox)",
    kind: "pc",
    online: true,
    status: "ready",
    statusDetail: "Ready",
    platform: "Windows · x64",
    cpuCoresTotal: 24,
    cpuCoresInUse: 3,
    cpuCoresHeldForOwner: 0,
    ramTotalGb: 64,
    ramInUseGb: 11,
    ramHeldForOwnerGb: 0,
    ramFreeGb: 53,
    vramTotalGb: 8,
    vramInUseGb: 1.6,
    vramHeldForOwnerGb: 0,
    gpuName: "NVIDIA GeForce RTX 3070",
    diskFreeGb: 160,
    diskTotalGb: 1863,
    cpuPct: 12,
    cpuTempC: 52,
    gpuUtilPct: 8,
    gpuTempC: 46,
    capabilities: null,
    loadHistory: [10, 12],
    warmRepos: [],
    missingToolchains: [],
    billingSummary: "$0",
    fleetNodeId: "pc-sandbox",
    ownerEnabled: true,
    updatedAt: "2026-12-10T06:00:00.000Z",
    cpuModel: "AMD Ryzen 9 5900X",
    physicalCores: 12,
    ramModel: "DDR4-3600",
    diskModel: "Samsung 980 PRO NVMe",
    ...over,
  };
}

export function job(over: Partial<PoolRunningJob> = {}): PoolRunningJob {
  return {
    id: "job-1",
    source: "node",
    nodeId: "pc-sandbox",
    repo: "renderer",
    cmd: "cargo build --release",
    place: "pc",
    placeLabel: "Owner's PC (Sandbox)",
    reason: "",
    startedAt: "2026-12-10T05:50:00.000Z",
    predP50Ms: null,
    predP90Ms: null,
    cores: 4,
    ramGb: 4,
    costLabel: "$0",
    stoppable: true,
    ...over,
  };
}

/** A pc-sandbox process row the way the hub turns it into a running job. */
export function proc(pid: number, name: string, mb: number, over: Partial<PoolRunningJob> = {}): PoolRunningJob {
  return job({ id: `w-${pid}`, repo: "pool", cmd: `${name} (${mb} MB)`, ...over });
}

export function node(over: Partial<FleetNode> = {}): FleetNode {
  return {
    id: "pc-sandbox",
    label: "Owner's PC (Sandbox)",
    online: true,
    connectedAt: "2026-12-10T05:00:00.000Z",
    lastSeenAt: "2026-12-10T06:00:00.000Z",
    hardware: {
      hostname: "OWNER-PC",
      platform: "win32",
      arch: "x64",
      cores: 24,
      ramTotalGb: 64,
      diskTotalGb: 1863,
      gpuName: "NVIDIA GeForce RTX 3070",
      vramTotalGb: 8,
    },
    telemetry: null,
    limits: {
      enabled: true,
      maxCores: 12,
      maxRamGb: 25,
      maxDiskGb: 50,
      minFreeDiskGb: 30,
      gpuMode: "idle",
      maxVramGb: 6,
      maxGpuTempC: 75,
      maxCpuPct: 50,
    },
    ...over,
  };
}
