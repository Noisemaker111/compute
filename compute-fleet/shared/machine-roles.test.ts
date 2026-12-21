// The hub knows the owner's machines by role: MACHINE_ROLES (deploy time, from the untracked machines.json) maps each role
// to a real name; without it a machine labelled by its role name is still known. Example names only.
import { describe, expect, it } from "vitest";
import { buildPoolSummary, emptyHistory } from "../worker/pool";
import { canonicalHostKey, GAME_HOST, mentionsRole, nodeRole, parseMachineRoles, POOL_BOX } from "./machine-roles";
import { defaultLimits, normalizeGuardPolicy, type FleetNode } from "./types";

const ROLES = parseMachineRoles(JSON.stringify({ "game-host": "example-games", "pool-box": "examplebox", "door-runner": "box-alias", junk: "x" }));
const hw = (hostname: string) => ({ hostname, platform: "linux", arch: "x64", cores: 8, ramTotalGb: 64, diskTotalGb: 400, gpuName: null, vramTotalGb: 0 });

describe("machine roles", () => {
  it("parses MACHINE_ROLES and ignores junk", () => {
    expect(ROLES).toEqual({ "game-host": "example-games", "pool-box": "examplebox", "door-runner": "box-alias" });
    expect(parseMachineRoles("not json")).toEqual({});
    expect(parseMachineRoles(undefined)).toEqual({});
  });

  it("tags a node by its real name, else by its role name", () => {
    expect(nodeRole({ id: "w-1", label: "games", hardware: { hostname: "Example-Games" } }, ROLES)).toBe(GAME_HOST);
    expect(nodeRole({ id: "w-2", label: "box-alias", hardware: { hostname: "vmi-examplebox" } }, ROLES)).toBe(POOL_BOX);
    expect(nodeRole({ id: "w-3", label: "game-host", hardware: { hostname: "x" } })).toBe(GAME_HOST);
    expect(nodeRole({ id: "w-4", label: "other", hardware: { hostname: "x" } }, ROLES)).toBeNull();
    expect(mentionsRole("example-games-1", GAME_HOST)).toBe(false);
  });

  it("guard-policy keys written with a real name become the role key", () => {
    expect(canonicalHostKey("ExampleBox", ROLES)).toBe(POOL_BOX);
    expect(canonicalHostKey("fleet:Worker-East", ROLES)).toBe("fleet:Worker-East");
    const r = normalizeGuardPolicy({ hosts: { examplebox: { cpuCapPct: 55 } } }, "2026-12-21T00:00:00Z", ROLES);
    expect("policy" in r && r.policy.hosts[POOL_BOX].cpuCapPct).toBe(55);
    expect("policy" in r && "examplebox" in r.policy.hosts).toBe(false);
  });

  it("the pool summary puts the node the hub tagged as the game host in the VPS row", () => {
    const node: FleetNode = {
      id: "w-1", label: "games", online: true, connectedAt: null, lastSeenAt: "2026-12-21T00:00:00Z",
      hardware: hw("example-games"), telemetry: null, limits: defaultLimits(hw("example-games")), caps: [],
      role: nodeRole({ id: "w-1", label: "games", hardware: hw("example-games") }, ROLES),
    };
    const summary = (n: FleetNode) => buildPoolSummary({ hubUrl: "h", joinToken: "j", fleetNodes: [n], leases: [], snapshot: null, history: emptyHistory() });
    expect(summary(node).places.find((p) => p.id === "vps")?.fleetNodeId).toBe("w-1");
    // Untagged (a hub deployed without machines.json), the same node is just another fleet machine.
    expect(summary({ ...node, role: null }).places.find((p) => p.id === "vps")?.fleetNodeId).toBeUndefined();
  });
});
