import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { choosePlace, type Candidate, type Lease, type Skip } from "./lease";

const EXCLUSIVE_PLACES = ["pc:gpu", "boat:warm-1"] as const;
const VPS_PLACE = "vps";
const VPS_CAPACITY_CORES = 6;
const VPS_CAPACITY_GB = 12;

type Act =
  | { op: "takeGpu"; worker: string }
  | { op: "takeShared"; worker: string; cores: number; ramGb: number }
  | { op: "release"; leaseId: string };

type Reply =
  | { op: "take"; lease: Lease | null; skipped: Skip[] }
  | { op: "release"; leaseId: string; released: boolean };

interface Snap {
  leases: Lease[];
}

class LeaseLedger {
  private readonly leases = new Map<string, Lease>();
  private nextId = 1;

  take(worker: string, need: "gpu" | "cpu", candidates: Candidate[]): Reply {
    const { chosen, skipped } = choosePlace(this.leases.values(), candidates);
    if (!chosen) {
      return { op: "take", lease: null, skipped };
    }
    const id = `lease-${this.nextId++}`;
    const lease: Lease = {
      id,
      place: chosen.place,
      exclusive: chosen.exclusive,
      ramGb: chosen.ramGb ?? 0,
      cores: chosen.cores ?? 0,
      need,
      thread: worker,
      host: "hub",
      pid: 100 + this.nextId,
      cmd: `${need}:${worker}`,
      startedAt: "2026-12-10T00:00:00Z",
    };
    this.leases.set(id, lease);
    return { op: "take", lease, skipped };
  }

  release(leaseId: string): Reply {
    const released = this.leases.delete(leaseId);
    return { op: "release", leaseId, released };
  }

  snapshot(): Snap {
    return {
      leases: Array.from(this.leases.values(), (l) => ({ ...l })),
    };
  }
}

const ledger = host<LeaseLedger, Act, Reply, Snap>({
  open: () => new LeaseLedger(),
  act: (app, a) => {
    if (a.op === "takeGpu") {
      return app.take(a.worker, "gpu", [
        { place: "pc:gpu", exclusive: true },
        { place: "boat:warm-1", exclusive: true },
      ]);
    }
    if (a.op === "takeShared") {
      return app.take(a.worker, "cpu", [
        {
          place: VPS_PLACE,
          exclusive: false,
          cores: a.cores,
          capacityCores: VPS_CAPACITY_CORES,
          ramGb: a.ramGb,
          capacityGb: VPS_CAPACITY_GB,
        },
      ]);
    }
    return app.release(a.leaseId);
  },
  observe: (app) => app.snapshot(),
});

export default test<Act, Record<string, never>, { ledger: typeof ledger }>({
  id: "pool-lease-ledger",
  maxSteps: 12,
  concurrency: 2,
  hosts: { ledger },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const items: Choice<Act>[] = [
      choice<Act>({ op: "takeGpu", worker: "w1" }, 2),
      choice<Act>({ op: "takeGpu", worker: "w2" }, 2),
      choice<Act>({ op: "takeShared", worker: "w1", cores: 2, ramGb: 4 }, 2),
      choice<Act>({ op: "takeShared", worker: "w2", cores: 4, ramGb: 6 }, 2),
      choice<Act>({ op: "takeShared", worker: "w3", cores: 3, ramGb: 8 }, 2),
    ];
    for (const lease of w.snapshots.ledger.leases) {
      items.push(choice<Act>({ op: "release", leaseId: lease.id }, 1));
    }
    return items;
  },
  act(w, a) {
    w.hosts.ledger.send(a);
  },
  reply(_w, sent, reply) {
    const r = reply as Reply;
    if (sent.action.op === "takeGpu" && r.op === "take") {
      if (r.lease) {
        assert(
          (EXCLUSIVE_PLACES as readonly string[]).includes(r.lease.place),
          "gpu-lease-on-exclusive-place",
          `unexpected GPU place ${r.lease.place}`,
        );
      } else {
        expect(r.skipped.length, "gpu-full-has-skips").toEqual(EXCLUSIVE_PLACES.length);
      }
    }
    if (sent.action.op === "takeShared" && r.op === "take") {
      if (r.lease) {
        expect(r.lease.place, "shared-lease-on-vps").toEqual(VPS_PLACE);
      } else {
        expect(r.skipped.length, "vps-full-has-skip").toEqual(1);
      }
    }
  },
  check(w) {
    const leases = w.snapshots.ledger.leases;

    // Zero double-claims on exclusive places (pc:gpu and boat:warm-1).
    for (const place of EXCLUSIVE_PLACES) {
      const holders = leases.filter((l) => l.place === place);
      assert(
        holders.length <= 1,
        "no-exclusive-double-claim",
        `${place} held by ${holders.length} leases (${holders.map((h) => h.id).join(", ")})`,
      );
    }

    // Zero CPU core or RAM oversubscription on shared VPS.
    const vpsLeases = leases.filter((l) => l.place === VPS_PLACE);
    const usedCores = vpsLeases.reduce((sum, l) => sum + (l.cores || 1), 0);
    const usedRamGb = vpsLeases.reduce((sum, l) => sum + (l.ramGb || 0), 0);

    assert(
      usedCores <= VPS_CAPACITY_CORES,
      "no-vps-core-oversubscription",
      `vps cores ${usedCores} > capacity ${VPS_CAPACITY_CORES}`,
    );
    assert(
      usedRamGb <= VPS_CAPACITY_GB,
      "no-vps-ram-oversubscription",
      `vps RAM ${usedRamGb} GB > capacity ${VPS_CAPACITY_GB} GB`,
    );
  },
});
