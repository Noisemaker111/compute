// Which warm entries (a kept GCP VM, a kept Colab session) a reaper lets go. Shared by gcp.mjs and colab.mjs.
//
// A job on a warm entry marks it busy (busyBy, busyAtMs). A busy entry never goes, not even over the cap: the cap
// (GCP_MAX_WARM, COLAB_MAX_WARM) counts idle entries, the ones kept for the next job, so stopping one a job runs on
// would cost that job and never free an idle slot. A mark older than busyMaxMs is a job that died without clearing it.

/** Busy marks older than this are left by a job that died: its entry counts as idle again. */
export const WARM_BUSY_MAX_MS = 2 * 3600_000;

export const warmBusy = (e, now, busyMaxMs = WARM_BUSY_MAX_MS) => Boolean(e?.busyBy && e.busyAtMs && now - e.busyAtMs < busyMaxMs);

/**
 * The entries to let go: idle past idleS (idleS 0: never for idleness) or older than maxAgeS, then the oldest idle ones
 * past maxWarm. `keep` (the entry a job just kept) never goes; busy ones never go.
 */
export function warmDrops(entries, { key, keep = null, maxWarm, idleS, maxAgeS = null, now, busyMaxMs = WARM_BUSY_MAX_MS }) {
  const drop = [];
  const idle = [];
  for (const e of entries) {
    if (e[key] === keep) {
      idle.push(e);
      continue;
    }
    if (warmBusy(e, now, busyMaxMs)) continue;
    const idleOver = idleS > 0 && e.lastUsedMs && now - e.lastUsedMs > idleS * 1000;
    const ageOver = maxAgeS != null && e.createdMs && now - e.createdMs > maxAgeS * 1000;
    if (idleOver || ageOver) drop.push(e);
    else idle.push(e);
  }
  // Newest first, the kept one ahead of all: the oldest idle ones go first.
  idle.sort((a, b) => (a[key] === keep ? -1 : b[key] === keep ? 1 : (b.lastUsedMs ?? 0) - (a.lastUsedMs ?? 0)));
  while (idle.length > Math.max(0, maxWarm) && idle.at(-1)[key] !== keep) drop.push(idle.pop());
  return drop;
}
