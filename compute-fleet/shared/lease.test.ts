import { describe, expect, it } from "vitest";
import { choosePlace, type Candidate, type Lease } from "./lease";

function makeLease(id: string, place: string, extra: Partial<Lease> = {}): Lease {
  return {
    id,
    place,
    exclusive: false,
    ramGb: 0,
    cores: 0,
    need: "cpu",
    thread: "t1",
    host: "owner-pc",
    pid: 100,
    cmd: `cmd ${id}`,
    startedAt: "2026-12-08T18:00:00Z",
    ...extra,
  };
}

describe("atomic CPU + RAM pool leases", () => {
  it("prevents overpacking CPU cores even when RAM still has plenty of room", () => {
    const held: Lease[] = [
      makeLease("j1", "vps", { cores: 4, ramGb: 2 }),
      makeLease("j2", "vps", { cores: 4, ramGb: 2 }),
    ];
    const candidates: Candidate[] = [
      { place: "vps", exclusive: false, cores: 4, capacityCores: 10, ramGb: 2, capacityGb: 24 },
      { place: "boat:new", exclusive: false, cores: 4, ramGb: 2 },
    ];

    const res = choosePlace(held, candidates);
    expect(res.chosen?.place).toBe("boat:new");
    expect(res.skipped).toHaveLength(1);
    expect(res.skipped[0].place).toBe("vps");
    expect(res.skipped[0].reason).toContain("8 cores leased + 4 cores > 10 cores");
  });

  it("prevents overpacking RAM even when CPU cores still have room", () => {
    const held: Lease[] = [makeLease("j1", "vps", { cores: 2, ramGb: 12 })];
    const candidates: Candidate[] = [
      { place: "vps", exclusive: false, cores: 2, capacityCores: 12, ramGb: 8, capacityGb: 18 },
      { place: "boat:new", exclusive: false, cores: 2, ramGb: 8 },
    ];

    const res = choosePlace(held, candidates);
    expect(res.chosen?.place).toBe("boat:new");
    expect(res.skipped[0].reason).toContain("12 GB leased + 8 GB > 18 GB");
  });

  it("packs concurrent submissions across places atomically on both cores and RAM", () => {
    const candidates: Candidate[] = [
      { place: "pc", exclusive: false, cores: 6, capacityCores: 18, ramGb: 4, capacityGb: 40 },
      { place: "vps", exclusive: false, cores: 6, capacityCores: 10, ramGb: 4, capacityGb: 18 },
      { place: "boat:new", exclusive: false, cores: 6, ramGb: 4 },
    ];

    const held: Lease[] = [];
    for (let i = 0; i < 6; i++) {
      const r = choosePlace(held, candidates);
      expect(r.chosen).not.toBeNull();
      held.push(makeLease(`j${i}`, r.chosen!.place, { cores: r.chosen!.cores, ramGb: r.chosen!.ramGb }));
    }

    // PC holds 3 jobs (18/18 cores), VPS holds 1 job (6/10 cores; 2nd would need 12 > 10), next 2 overflow to Boat
    expect(held.map((l) => l.place)).toEqual(["pc", "pc", "pc", "vps", "boat:new", "boat:new"]);
  });

  it("9 simultaneous 1-core jobs grant at most capacityCores (6) on the VPS and overflow the 7th-9th", () => {
    const candidates: Candidate[] = [
      { place: "vps", exclusive: false, cores: 1, capacityCores: 6, ramGb: 2, capacityGb: 38 },
      { place: "colab:new", exclusive: false },
      { place: "gcp:new", exclusive: false },
    ];
    const held: Lease[] = [];
    for (let i = 0; i < 9; i++) {
      const r = choosePlace(held, candidates);
      held.push(makeLease(`j${i}`, r.chosen!.place, { cores: r.chosen!.cores, ramGb: r.chosen!.ramGb ?? 0 }));
    }
    expect(held.filter((l) => l.place === "vps")).toHaveLength(6);
    expect(held.slice(6).map((l) => l.place)).toEqual(["colab:new", "colab:new", "colab:new"]);
  });

  it("a 3-core job plus 1-core jobs fill 6 cores; the 5th job overflows", () => {
    const vps = (cores: number): Candidate[] => [
      { place: "vps", exclusive: false, cores, capacityCores: 6 },
      { place: "boat:new", exclusive: false },
    ];
    const held: Lease[] = [];
    for (const [i, cores] of [3, 1, 1, 1, 1].entries()) {
      const r = choosePlace(held, vps(cores));
      held.push(makeLease(`j${i}`, r.chosen!.place, { cores }));
    }
    expect(held.map((l) => l.place)).toEqual(["vps", "vps", "vps", "vps", "boat:new"]);
  });

  it("a lease or candidate that never said its cores counts as 1 core, not 0", () => {
    // Leases from runners older than the core cap carry no cores at all.
    const legacy = Array.from({ length: 6 }, (_, i) => {
      const l = makeLease(`old${i}`, "vps");
      delete l.cores;
      return l;
    });
    const res = choosePlace(legacy, [
      { place: "vps", exclusive: false, capacityCores: 6 },
      { place: "boat:new", exclusive: false },
    ]);
    expect(res.chosen?.place).toBe("boat:new");
    expect(res.skipped[0].reason).toBe("full: 6 cores leased + 1 cores > 6 cores");
  });

  it("still enforces exclusive GPU leases alongside shared CPU leases", () => {
    const held: Lease[] = [makeLease("g1", "pc:gpu", { exclusive: true })];
    const res = choosePlace(held, [
      { place: "pc:gpu", exclusive: true },
      { place: "colab:new", exclusive: false },
    ]);
    expect(res.chosen?.place).toBe("colab:new");
    expect(res.skipped[0].reason).toBe("held");
    expect(res.skipped[0].holder?.id).toBe("g1");
  });
});
