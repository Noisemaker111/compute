import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { GcpLive } from "../../shared/types";
import { GcpInventory } from "./GcpInventory";

const base: GcpLive = {
  probedAt: "2026-12-09T02:47:00Z",
  project: "demo-project",
  creditUsd: 150.00,
  creditAsOf: "2026-12-08T03:54:52Z",
  floorUsd: 5,
  spentAtProbeUsd: 0.03,
  spentUsd: 0.05,
  remainingUsd: 153.0,
  burnUsdH: 0.1,
  vms: [],
  disks: [],
  addresses: [],
  buckets: [],
  snapshots: 0,
  images: 0,
};

// Pinned to the probe time, so the "deletes itself" vs "past its cap" wording never depends on the wall clock.
const text = (live: GcpLive) => renderToStaticMarkup(<GcpInventory live={live} now={Date.parse(live.probedAt)} />).replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");

describe("GCP card inventory", () => {
  it("lists every VM with machine, Spot/On-Demand, zone, uptime, $/h, $ so far and its cap; disks, idle IPs and buckets with their cost", () => {
    const t = text({
      ...base,
      vms: [
        { name: "render-1", zone: "us-central1-a", status: "RUNNING", running: true, machine: "g2-standard-8", spot: true, pool: false, projectTag: "ark", gpus: [{ tier: "L4", count: 1 }], diskGb: 150, lastStart: "2026-12-09T02:29:00Z", endsAt: "2026-12-09T04:29:00Z", usdH: 0.3123, accruedUsd: 0.094, uptimeS: 1080 },
        { name: "od-box", zone: "us-east4-c", status: "RUNNING", running: true, machine: "e2-standard-4", spot: false, pool: false, projectTag: null, gpus: [], diskGb: 50, lastStart: "2026-12-09T00:47:00Z", endsAt: null, usdH: 0.1425, accruedUsd: 0.283, uptimeS: 7200 },
        { name: "parked", zone: "us-central1-a", status: "TERMINATED", running: false, machine: "e2-medium", spot: false, pool: false, projectTag: null, gpus: [], diskGb: 10, lastStart: null, endsAt: null, usdH: 0, accruedUsd: 0 },
      ],
      disks: [
        { name: "render-1", zone: "us-central1-a", type: "pd-balanced", sizeGb: 150, attachedTo: "render-1", billedOn: "vm", usdMonth: 15 },
        { name: "scratch", zone: "us-central1-a", type: "pd-standard", sizeGb: 200, attachedTo: null, billedOn: "self", usdMonth: 8 },
      ],
      addresses: [{ name: "idle-ip", region: "us-central1", address: "203.0.113.9", inUse: false, usdH: 0.01, note: "idle static IP" }],
      buckets: [{ name: "art-bucket", location: "us-central1", sizeBytes: 5 * 2 ** 30, objects: 3, usdMonth: 0.1 }],
      snapshots: 1,
    });
    expect(t).toContain("VMs (3)");
    expect(t).toContain("render-1 g2-standard-8 · 1× L4 · Spot · us-central1-a");
    expect(t).toMatch(/up 18m · \$0\.094 so far · deletes itself \d{1,2}:\d{2} [AP]M \S+ \$0\.312\/h/);
    expect(t).toContain("od-box e2-standard-4 · On-Demand · us-east4-c");
    expect(t).toMatch(/up 2h · \$0\.283 so far \$0\.142\/h/);
    expect(t).toMatch(/parked .* terminated · not billing compute \$0\/h/);
    expect(t).toContain("Disks (2)");
    expect(t).toMatch(/render-1 pd-balanced 150 GB in render-1's \$\/h \$15\.00\/mo/);
    expect(t).toMatch(/scratch pd-standard 200 GB not attached, billing on its own \$8\.00\/mo/);
    expect(t).toMatch(/idle-ip 203\.0\.113\.9 · us-central1 idle static IP \$0\.010\/h/);
    expect(t).toMatch(/art-bucket 5\.0 GB · us-central1 \$0\.10\/mo/);
    expect(t).toContain("Plus 1 snapshot and 0 images");
  });

  it("a VM pushed without uptimeS (a frame the hub has not rolled yet) shows its real uptime from lastStart, capped at endsAt, never 0 ms", () => {
    const vm = { name: "ark-proto", project: "older-project", zone: "us-central1-a", status: "RUNNING", running: true, machine: "e2-standard-4", spot: true, pool: false, projectTag: "ark", gpus: [], diskGb: 50, lastStart: "2026-12-09T02:29:06Z", endsAt: "2026-12-09T04:29:06Z", usdH: 0.0898, accruedUsd: 0.063 };
    const live = { ...base, vms: [vm] };
    const at = (iso: string) => renderToStaticMarkup(<GcpInventory live={live} now={Date.parse(iso)} />).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    const t = at("2026-12-09T03:11:06Z");
    expect(t).not.toContain("0 ms");
    expect(t).toContain("up 42m · $0.063 so far");
    expect(at("2026-12-09T05:00:00Z")).toContain("up 2h ·");
    // a VM from a watched (older) project is tagged with that project
    expect(t).toContain("ark-proto e2-standard-4 · Spot · us-central1-a · older-project");
  });

  it("says plainly when nothing is rented", () => {
    expect(text(base)).toContain("Nothing rented in demo-project right now.");
  });
});
