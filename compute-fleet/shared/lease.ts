// Pool leases: the hub picks the first candidate place with room and takes it in the same step, so two runners can't both get one GPU
// or overpack a shared CPU box's cores or RAM.
//
// The caller orders the candidates (it knows live room: VPS free RAM/cores, Colab sessions, the PC's GPU); the hub only
// checks them against the leases it holds. An exclusive place (a GPU, a warm Colab session) takes one lease. A
// shared place (a CPU box) takes leases until their RAM or CPU cores add up to its capacity. A lease ends when its runner's
// socket closes, so there is no timer, sweep or TTL. Erasable TypeScript only: Node 24 imports this file directly
// in tools/compute.tests.mjs.

export interface Candidate {
  place: string;
  exclusive: boolean;
  ramGb?: number;
  capacityGb?: number;
  cores?: number;
  capacityCores?: number;
  why?: string;
}

export interface Lease {
  id: string;
  place: string;
  exclusive: boolean;
  ramGb: number;
  cores?: number;
  need: string;
  thread: string;
  host: string;
  pid: number;
  cmd: string;
  startedAt: string;
  detail?: string;
  repo?: string;
  why?: string;
  predP50Ms?: number | null;
  predP90Ms?: number | null;
  estCostUsd?: number;
  estCuPerHour?: number;
  estPlanHPerHour?: number;
}

export interface Skip {
  place: string;
  reason: string;
  holder?: Pick<Lease, "id" | "thread" | "cmd" | "startedAt">;
}

export function choosePlace(
  leases: Iterable<Lease>,
  candidates: Candidate[],
): { chosen: Candidate | null; skipped: Skip[] } {
  const byPlace = new Map<string, Lease[]>();
  for (const l of leases) {
    const arr = byPlace.get(l.place) ?? [];
    arr.push(l);
    byPlace.set(l.place, arr);
  }
  const skipped: Skip[] = [];
  for (const c of candidates) {
    const held = byPlace.get(c.place) ?? [];
    const exclusiveHolder = held.find((l) => l.exclusive) ?? (c.exclusive ? held[0] : undefined);
    if (exclusiveHolder) {
      const { id, thread, cmd, startedAt } = exclusiveHolder;
      skipped.push({ place: c.place, reason: "held", holder: { id, thread, cmd, startedAt } });
      continue;
    }
    if (typeof c.capacityGb === "number") {
      const used = held.reduce((s, l) => s + (l.ramGb || 0), 0);
      const want = c.ramGb ?? 0;
      if (used + want > c.capacityGb) {
        skipped.push({ place: c.place, reason: `full: ${used} GB leased + ${want} GB > ${c.capacityGb} GB` });
        continue;
      }
    }
    if (typeof c.capacityCores === "number") {
      // Every job uses at least one core: a lease or candidate that never said how many counts as 1.
      const usedCores = held.reduce((s, l) => s + (l.cores || 1), 0);
      const wantCores = c.cores || 1;
      if (usedCores + wantCores > c.capacityCores) {
        skipped.push({
          place: c.place,
          reason: `full: ${usedCores} cores leased + ${wantCores} cores > ${c.capacityCores} cores`,
        });
        continue;
      }
    }
    return { chosen: c, skipped };
  }
  return { chosen: null, skipped };
}
