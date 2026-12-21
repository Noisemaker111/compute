// Every recurring job the compute daemon runs on Jon's PC, in one table the daemon schedules from and
// tools/compute-pool/recurring.mjs checks. A job that runs more often than every 10 minutes carries the reason no event
// can replace it and its measured cost (CPU ms an hour, disk MB a day); the check fails without them or past budget.

/** @type {{name: string, everyS: number, reason?: string, cpuMsPerHour?: number, diskMbPerDay?: number, measured?: string}[]} */
export const WIN_TIMERS = [
  {
    // Was 1 s. No OS event carries CPU load: placement reads host-load.json (stale after 15 s, host-guard.mjs) and
    // pc-top's minute buckets name the process families behind lag, so the meter samples; 5 s is the longest interval
    // that keeps host-load fresh for placement.
    name: "pc meter",
    everyS: 5,
    reason: "CPU load has no event; placement needs host-load.json under 15 s old",
    cpuMsPerHour: 18_800, // daemon + pc-probe: 313 ms CPU a minute at 5 s (was ~101 s an hour at 1 s)
    diskMbPerDay: 5, // host-load.json, ~280 bytes every 5 s (atomic rename)
    measured: "2026-12-21 06:50Z on Jon's PC, side daemon from this table, 60 s window",
  },
  {
    // Was every 60 s. The hub keeps no freshness rule for guard metrics; dial edits arrive over the hub websocket.
    name: "guard metrics push",
    everyS: 600,
  },
  {
    // Runner load for fleet-load.json (Ops' worker cap, the night log): one ssh per ssh runner and one `boat list` (plus a
    // `boat ssh` only while the Boat box runs). Async, off the tick. Was every 600 s: Ops' 10-minute sweep then read a
    // runner sample up to 10 minutes old (runnersAt 583 s behind pc.at at 12:02Z) and sized the night's workers on it.
    name: "runner load",
    everyS: 60,
    reason: "a runner's load has no event the PC can hear; Ops' sweep needs it under a minute old",
    cpuMsPerHour: 10_000, // ssh 0-125 ms + boat list 16-31 ms CPU a sample (3 samples), ~170 ms a minute at worst
    diskMbPerDay: 0, // rides fleet-load.json's existing 5 s rewrite
    measured: "2026-12-21 12:05Z on Jon's PC, Start-Process TotalProcessorTime, 3 samples against the door runner",
  },
  {
    // The GCP door runner (gcp-door.mjs) is Spot: Google stops it on preemption and only a start brings it back. The PC
    // hears no event for that, and every door waits on Boat (or fails) until it runs again, so 2 minutes bounds the gap.
    name: "door vm",
    everyS: 120,
    reason: "a Spot preemption sends the PC no event; doors fall back to Boat until the VM is started again",
    cpuMsPerHour: 3_000, // 30 REST GETs 281 ms (fetch, no spawn) + ~1.3 `gcloud auth print-access-token` spawns at ~2 s each
    diskMbPerDay: 0,
    measured: "2026-12-21 16:10Z on Jon's PC, process.cpuUsage around 30 ticks against the live door VM",
  },
];

export const timer = (name) => WIN_TIMERS.find((t) => t.name === name);
