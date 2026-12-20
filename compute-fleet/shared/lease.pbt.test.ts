import { expect } from "vitest";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/vitest";
import { choosePlace, type Candidate, type Lease } from "./lease";

const PLACES = ["pc:gpu", "boat:warm-1", "vps", "pc"] as const;
const EXCLUSIVE_PLACES = new Set<string>(["pc:gpu", "boat:warm-1"]);

const placeGen = gen.constantFrom(...PLACES);

const leaseGen = gen
  .record({
    place: placeGen,
    exclusiveOverride: gen.option(gen.bool(), { nil: undefined }),
    ramGb: gen.int({ min: 0, max: 16 }),
    cores: gen.option(gen.int({ min: 0, max: 8 }), { nil: undefined }),
  })
  .map(
    (r): Omit<Lease, "id"> => ({
      place: r.place,
      exclusive: r.exclusiveOverride ?? EXCLUSIVE_PLACES.has(r.place),
      ramGb: r.ramGb,
      ...(r.cores !== undefined ? { cores: r.cores } : {}),
      need: EXCLUSIVE_PLACES.has(r.place) ? "gpu" : "cpu",
      thread: "t1",
      host: "owner-pc",
      pid: 100,
      cmd: "job",
      startedAt: "2026-12-10T00:00:00Z",
    }),
  );

const candidateGen = gen
  .record({
    place: placeGen,
    exclusiveOverride: gen.option(gen.bool(), { nil: undefined }),
    ramGb: gen.option(gen.int({ min: 0, max: 16 }), { nil: undefined }),
    capacityGb: gen.option(gen.int({ min: 0, max: 16 }), { nil: undefined }),
    cores: gen.option(gen.int({ min: 0, max: 8 }), { nil: undefined }),
    capacityCores: gen.option(gen.int({ min: 0, max: 8 }), { nil: undefined }),
  })
  .map((r): Candidate => {
    const exclusive = r.exclusiveOverride ?? EXCLUSIVE_PLACES.has(r.place);
    return {
      place: r.place,
      exclusive,
      ...(r.ramGb !== undefined ? { ramGb: r.ramGb } : {}),
      ...(r.capacityGb !== undefined ? { capacityGb: r.capacityGb } : {}),
      ...(r.cores !== undefined ? { cores: r.cores } : {}),
      ...(r.capacityCores !== undefined ? { capacityCores: r.capacityCores } : {}),
    };
  });

const leasesGen = gen.array(leaseGen, { minLength: 0, maxLength: 6 }).map((items): Lease[] =>
  items.map((item, idx) => ({
    ...item,
    id: `l${idx}`,
    cmd: `cmd-${idx}`,
  })),
);

const candidatesGen = gen.array(candidateGen, { minLength: 0, maxLength: 5 });

function evaluateCandidate(held: Lease[], c: Candidate): "ok" | "held" | "ram" | "cores" {
  const exclusiveHolder = held.find((l) => l.exclusive) ?? (c.exclusive ? held[0] : undefined);
  if (exclusiveHolder) return "held";
  if (typeof c.capacityGb === "number") {
    const usedRam = held.reduce((sum, l) => sum + (l.ramGb || 0), 0);
    const wantRam = c.ramGb ?? 0;
    if (usedRam + wantRam > c.capacityGb) return "ram";
  }
  if (typeof c.capacityCores === "number") {
    const usedCores = held.reduce((sum, l) => sum + (l.cores || 1), 0);
    const wantCores = c.cores || 1;
    if (usedCores + wantCores > c.capacityCores) return "cores";
  }
  return "ok";
}

propTest(
  "choosePlace picks the first feasible candidate, never oversubscribes or double-claims, and explains every skip",
  property(leasesGen, candidatesGen, (leases, candidates, cx) => {
    const res = choosePlace(leases, candidates);

    const byPlace = new Map<string, Lease[]>();
    for (const l of leases) {
      const list = byPlace.get(l.place) ?? [];
      list.push(l);
      byPlace.set(l.place, list);
    }

    if (candidates.length === 0) {
      cx.collect("empty-candidates");
    } else if (res.chosen === null) {
      cx.collect("all-skipped");
    } else if (res.chosen.exclusive) {
      cx.collect("chosen-exclusive");
    } else {
      cx.collect("chosen-shared");
    }

    // Every skipped entry must correspond to a prefix candidate with a valid infeasibility reason.
    expect(res.skipped.length).toBeLessThanOrEqual(candidates.length);
    for (let i = 0; i < res.skipped.length; i++) {
      const skip = res.skipped[i];
      const cand = candidates[i];
      const held = byPlace.get(cand.place) ?? [];
      const verdict = evaluateCandidate(held, cand);

      expect(skip.place).toBe(cand.place);
      expect(verdict).not.toBe("ok");

      if (verdict === "held") {
        expect(skip.reason).toBe("held");
        expect(skip.holder).toBeDefined();
        const matchingHolder = held.find((l) => l.id === skip.holder!.id);
        expect(matchingHolder).toBeDefined();
        if (held.some((l) => l.exclusive)) {
          expect(matchingHolder!.exclusive).toBe(true);
        }
      } else if (verdict === "ram") {
        expect(skip.reason).toMatch(/^full: \d+ GB leased \+ \d+ GB > \d+ GB$/);
        expect(skip.holder).toBeUndefined();
      } else {
        expect(skip.reason).toMatch(/^full: \d+ cores leased \+ \d+ cores > \d+ cores$/);
        expect(skip.holder).toBeUndefined();
      }
    }

    const firstFeasibleIdx = candidates.findIndex(
      (c) => evaluateCandidate(byPlace.get(c.place) ?? [], c) === "ok",
    );

    if (firstFeasibleIdx === -1) {
      expect(res.chosen).toBeNull();
      expect(res.skipped).toHaveLength(candidates.length);
      return;
    }

    // When a feasible candidate exists, choosePlace must pick the very first one.
    expect(res.chosen).toBe(candidates[firstFeasibleIdx]);
    expect(res.skipped).toHaveLength(firstFeasibleIdx);

    // Explicitly verify the chosen candidate satisfies exclusivity, RAM, and core invariants.
    const chosen = res.chosen!;
    const chosenHeld = byPlace.get(chosen.place) ?? [];
    if (chosen.exclusive) {
      expect(chosenHeld).toHaveLength(0);
    }
    expect(chosenHeld.some((l) => l.exclusive)).toBe(false);

    if (typeof chosen.capacityGb === "number") {
      const usedRam = chosenHeld.reduce((sum, l) => sum + (l.ramGb || 0), 0);
      expect(usedRam + (chosen.ramGb ?? 0)).toBeLessThanOrEqual(chosen.capacityGb);
    }
    if (typeof chosen.capacityCores === "number") {
      const usedCores = chosenHeld.reduce((sum, l) => sum + (l.cores || 1), 0);
      expect(usedCores + (chosen.cores || 1)).toBeLessThanOrEqual(chosen.capacityCores);
    }
  }),
);
