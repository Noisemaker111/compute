// A dedicated server (compute node add --dedicated) gets the whole machine: dedicatedLimits for Cloud-box's hardware is what
// the owner set by hand on Dec 14 (12 of 12 cores, 42 of 47 GB, 100% CPU), and PATCH /api/nodes/<id>/limits { dedicated: true }
// applies it for the admin only; a machine's own owner token cannot use it.
import { describe, expect, it } from "vitest";
import { dedicatedLimits, defaultLimits, type NodeHardware } from "../shared/types";
import { FleetHub, type Env } from "./index";

const cloud-box: NodeHardware = { hostname: "cloud-box", platform: "linux", arch: "x64", cores: 12, ramTotalGb: 47, diskTotalGb: 386, gpuName: null, vramTotalGb: 0 };

function hubWith(node: object) {
  const store = new Map<string, unknown>([["node:n1", node]]);
  const storage = {
    get: async (k: string) => structuredClone(store.get(k)),
    put: async (k: string, v: unknown) => void store.set(k, structuredClone(v)),
    delete: async (k: string) => store.delete(k),
    list: async (o?: { prefix?: string }) => new Map([...store].filter(([k]) => !o?.prefix || k.startsWith(o.prefix))),
  };
  const env = {
    ASSETS: { fetch: async () => new Response("asset") },
    FLEET_HUB: { idFromName: () => "global", get: () => ({ fetch: async () => new Response("{}") }) },
    ADMIN_TOKEN: "admin-secret",
    JOIN_TOKEN: "join-secret",
    CF_ACCESS_AUD: "aud",
    CF_ACCESS_TEAM_DOMAIN: "https://team.example.cloudflareaccess.com",
  } as unknown as Env;
  return new FleetHub({ storage } as unknown as DurableObjectState, env);
}

const patch = (hub: FleetHub, token: string, body: unknown) =>
  hub.fetch(new Request("https://compute.example.com/api/nodes/n1/limits", { method: "PATCH", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) }));

describe("dedicated limits", () => {
  it("are the whole machine less the OS's RAM share", () => {
    const l = dedicatedLimits(cloud-box);
    expect([l.maxCores, l.maxRamGb, l.maxCpuPct, l.maxDiskGb, l.explicitCores, l.explicitRamGb]).toEqual([12, 42, 100, 193, true, true]);
    const d = defaultLimits(cloud-box);
    expect([d.maxCores, d.maxRamGb]).toEqual([6, 18]);
  });

  it("PATCH { dedicated: true } applies them for the admin; a slider sent beside it wins; an owner token cannot", async () => {
    const node = { id: "n1", label: "old-server", ownerToken: "owner-token-0123456789", connectedAt: 1, lastSeenAt: 1, hardware: cloud-box, telemetry: null, limits: defaultLimits(cloud-box), caps: [] };
    const asOwner = (await (await patch(hubWith(node), "owner-token-0123456789", { dedicated: true })).json()) as any;
    expect(asOwner.node.limits.maxCores).toBe(6);
    const hub = hubWith(node);
    const r = (await (await patch(hub, "admin-secret", { dedicated: true })).json()) as any;
    expect([r.node.limits.maxCores, r.node.limits.maxRamGb, r.node.limits.maxCpuPct]).toEqual([12, 42, 100]);
    const again = (await (await patch(hub, "admin-secret", { dedicated: true, maxCpuPct: 90 })).json()) as any;
    expect([again.node.limits.maxCores, again.node.limits.maxCpuPct]).toEqual([12, 90]);
  });
});
