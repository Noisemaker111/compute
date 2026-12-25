// Fit: does this job's expected weight fit what a machine has free right now? Pure: no I/O, no clock, no cache.
//
// Placement (place.mjs) keeps the owner's routing order, then moves every candidate the job does not fit behind every
// candidate it does (orderByFit). Nothing is refused or delayed: a place that does not fit stays in the list, last, and
// the cloud (a Boat, GCP or Colab VM sized for the job) always fits. So a box is never loaded past what it has free by
// jobs compute placed there, and heavy work goes where it runs at full speed.
//
// Job weight (jobWeight): expected cores = the command's measured parallelism (CPU-s / wall-s, ledger.mjs summarize) at
// this place class, else across places; expected RAM = its p90 peak (need.ramGb already folds that in, history.mjs
// needWithHistory). A first-seen compiler or test runner counts as every core of the machine it would land on (it
// starts one worker per core); any other first-seen command as one core. Both are measured after the first run.
//
// Machine room (roomFor): the cores and RAM left for pool jobs before any lease is counted.
// - vps with the daemon's cgroup split (`vps.hostSplit`, compute-daemon /box): cores minus live games, testmaps and
//   system services (reserved first), minus one core kept for their wakeups, minus every other non-pool program's use
//   (agent shells, MC test servers, builds the door moved). Pool jobs' own measured use (pool slice CPU and RAM) is
//   credited back, because each is counted through its lease instead: by this check, by the hub, and by the box lease,
//   which counts the box's own leases even on the one-hop path where the snapshot carries none.
// - vps without the split: cores minus busy cores (CPU%, else load) less the pool's own use.
// - the PC and fleet machines: cores minus measured busy cores (CPU%) minus what is reserved (PC: PC_CORES_KEPT for
//   the owner's foreground; fleet: the owner's cores slider). Running pool jobs are in that CPU% and in their leases, so these
//   count them twice: on the owner's PC, erring toward "does not fit" is the rule.
// RAM: MemAvailable (or the node's free RAM) minus the place's headroom; the vps credits back pool RAM in use.
//
// No double-booking: the leases already held there (expected cores and RAM each) are added to the job's weight, and a
// fitting shared candidate carries `capacityCores`/`capacityGb` equal to its room, so the hub (shared/lease.ts) and the
// box lease (box-lease.mjs) check the sum atomically: ten jobs launched together cannot all take one "free" box.

/** Compilers, build drivers and test runners: one worker per core unless told otherwise. */
export const ALL_CORES_RE = new RegExp(
  String.raw`(?:^|[\s;&|(/])(?:` + [
    String.raw`cargo(?:\s+\+\S+)?\s+(?:build|b|test|t|check|c|clippy|bench|nextest|doc|install|run|r)\b`,
    String.raw`rustc\b`, String.raw`make\b`, String.raw`gmake\b`, String.raw`ninja\b`, String.raw`cmake\s+--build\b`,
    String.raw`(?:gcc|g\+\+|clang|clang\+\+|cc|c\+\+)\b`, String.raw`go\s+(?:build|test|vet|install)\b`,
    String.raw`(?:mvn|gradle|gradlew|\.\/gradlew|bazel|bazelisk|buck2?)\b`, String.raw`(?:dotnet|msbuild)\b`,
    String.raw`(?:pytest|tox|nox)\b`, String.raw`(?:bun|deno)\s+test\b`, String.raw`(?:npm|pnpm|yarn)\s+(?:run\s+)?(?:test|build)\b`,
    String.raw`(?:vitest|jest|tsc)\b`, String.raw`node\s+--test\b`, String.raw`ctest\b`, String.raw`xcodebuild\b`,
  ].join("|") + ")",
);

const r1 = (x) => Math.round(x * 10) / 10;
const fmt = (x) => (Number.isInteger(r1(x)) ? String(r1(x)) : r1(x).toFixed(1));
const num = (x) => (x == null || x === "" || !Number.isFinite(Number(x)) ? null : Number(x));

/** Where a candidate's room comes from: "vps", "pc", "fleet", or "cloud" (a VM of its own: always fits). */
export function placeKind(c) {
  const cls = String(c?.place ?? "").split(":")[0];
  if (cls === "vps" || cls === "pc" || cls === "fleet") return cls;
  if (cls === "here") return "here";
  return "cloud";
}

/** The place class history is kept under (ledger.mjs placeClass): "vps", "pc", "boat", "fleet", ... */
const histClass = (c) => String(c?.place ?? "").split(":")[0];

export const LOAD_BALANCE_MARGIN = 0.15;

/**
 * The job's expected weight at a candidate whose machine has `machineCores` cores.
 * Returns { cores, ramGb, from } (cores capped at the machine: a job cannot use cores that are not there).
 */
export function jobWeight(need, hist, cmd, c, machineCores) {
  const cap = (x) => (machineCores > 0 ? Math.min(x, machineCores) : x);
  const at = hist?.byPlace?.[histClass(c)];
  const placeRam = num(at?.peakRamMbP90) != null ? at.peakRamMbP90 / 1024 : 0;
  const ramGb = r1(Math.max(Number(need?.ramGb) || 0, placeRam));
  if (num(at?.parallelism) != null && at.parallelism > 0) return { cores: r1(cap(Math.max(0.1, at.parallelism))), ramGb, from: `measured ${fmt(at.parallelism)} cores here` };
  const across = Object.values(hist?.byPlace ?? {}).map((s) => num(s?.parallelism)).filter((p) => p != null && p > 0);
  if (across.length) {
    const p = Math.max(...across);
    return { cores: r1(cap(p)), ramGb, from: `measured ${fmt(p)} cores elsewhere` };
  }
  if (num(need?.cores) != null && need.cores > 0) return { cores: r1(cap(need.cores)), ramGb, from: "asked" };
  // Runs without a CPU reading are as unknown as no runs: same default, said plainly.
  const unseen = hist?.n ? `${hist.n} run(s), CPU never measured` : "first run";
  if (ALL_CORES_RE.test(` ${cmd ?? ""}`)) {
    if (machineCores > 0) {
      // Dedicated fleet nodes (e.g. a rented build server) have no live game servers and run under host-guard's thread/CPU caps:
      // demanding 100% of physical cores caused even 1% daemon CPU to bounce every first-seen build past them to Boat.
      if (placeKind(c) === "fleet") {
        return { cores: Math.max(1, Math.ceil(machineCores * 0.5)), ramGb, from: `${unseen}; a compiler or test runner: half the machine` };
      }
      return { cores: machineCores, ramGb, from: `${unseen}; a compiler or test runner: every core` };
    }
    return { cores: 1, ramGb, from: unseen };
  }
  return { cores: 1, ramGb, from: unseen };
}

/** Cores and RAM the leases already held at `place` expect (a lease without cores counts 1, older ones read `cores=N` from their need). */
export function leasedAt(leases = [], place) {
  let cores = 0;
  let ramGb = 0;
  let n = 0;
  for (const l of leases ?? []) {
    if (l?.place !== place) continue;
    n++;
    const legacy = num(/(?:^|\s)cores=(\d+(?:\.\d+)?)(?=\s|$)/.exec(l.need ?? "")?.[1]);
    cores += num(l.cores) || legacy || 1;
    ramGb += num(l.ramGb) || 0;
  }
  return { cores: r1(cores), ramGb: r1(ramGb), n };
}

/**
 * What a machine leaves for pool jobs before leases: { cores, roomCores, roomGb, parts: ["ARK 1.9", ...], measured }.
 * `reserve`: { vpsHeadroomGb, vpsKeptCores, pcHeadroomGb, pcKeptCores } (place.mjs passes its constants).
 * Null when nothing was measured (no probe answer): the caller keeps such a place where routing put it.
 */
export function roomFor(c, snap, reserve, leased = { cores: 0, ramGb: 0 }) {
  const kind = placeKind(c);
  if (kind === "vps") {
    const v = snap?.vps;
    const cores = num(v?.cores);
    if (!v || !cores) return null;
    // Pool jobs' measured use is credited back: each is counted through its lease instead (here, by the hub, and by the
    // box lease, which counts the box's own leases even when this snapshot carries none: the one-hop path).
    const pool = num(v.poolCpuPct) != null ? (v.poolCpuPct / 100) * cores : 0;
    const roomGb = r1((num(v.ramAvailGb) ?? 0) - reserve.vpsHeadroomGb + (num(v.poolRamUsedGb) ?? 0));
    const s = v.hostSplit;
    if (s && num(s.gameCores) != null) {
      const others = Math.max(0, (num(s.idleCores) ?? 0) - pool);
      const nonPoolReserved = s.gameCores + (s.measureCores ?? 0) + (s.systemCores ?? 0) + reserve.vpsKeptCores;
      const used = s.gameCores + (s.measureCores ?? 0) + (s.systemCores ?? 0) + others;
      const parts = [`games ${fmt(s.gameCores)}`, `testmaps ${fmt(s.measureCores ?? 0)}`, `system ${fmt(s.systemCores ?? 0)}`, `other work ${fmt(others)}`, `${reserve.vpsKeptCores} kept`];
      return { cores, usableCores: r1(Math.max(0, cores - nonPoolReserved)), roomCores: r1(Math.max(0, cores - used - reserve.vpsKeptCores)), roomGb, parts, measured: `cgroups over ${s.windowS ?? "?"} s` };
    }
    const busy = num(v.cpuPct) != null ? (v.cpuPct / 100) * cores : num(v.load1) != null ? Math.min(cores, Number(v.load1)) : null;
    if (busy == null) return null;
    const other = Math.max(0, busy - pool);
    return { cores, usableCores: cores, roomCores: r1(Math.max(0, cores - other)), roomGb, parts: [`busy ${fmt(other)}`], measured: num(v.cpuPct) != null ? "CPU%" : "load" };
  }
  if (kind === "pc") {
    const pc = snap?.pc;
    const cores = num(pc?.cores);
    if (!pc || !cores || num(pc.cpuPct) == null) return null;
    const busy = (pc.cpuPct / 100) * cores;
    return {
      cores,
      usableCores: r1(Math.max(0, cores - reserve.pcKeptCores)),
      roomCores: r1(Math.max(0, cores - busy - reserve.pcKeptCores)),
      roomGb: r1((num(pc.ramFreeGb) ?? 0) - reserve.pcHeadroomGb),
      parts: [`busy ${fmt(busy)}`, `${reserve.pcKeptCores} kept for the desktop`],
      measured: "CPU%",
    };
  }
  if (kind === "fleet") {
    const n = (snap?.fleetNodes ?? []).find((x) => x.id === c.nodeId || `fleet:${x.id}` === c.place);
    const cores = num(n?.hardware?.cores ?? n?.telemetry?.cores);
    const pct = num(n?.telemetry?.cpuPct);
    if (!n || !cores || pct == null) return null;
    const busy = (pct / 100) * cores;
    const slider = num(n.limits?.maxCores);
    const free = cores - busy;
    const usableCores = slider != null && slider > 0 ? Math.min(cores, slider) : cores;
    const roomCores = slider != null && slider > 0 ? Math.min(slider, free) : free;
    const allow = num(c.capacityGb);
    const freeGb = num(n.telemetry?.ramFreeGb) ?? 0;
    return {
      cores,
      usableCores: r1(Math.max(0, usableCores)),
      roomCores: r1(Math.max(0, roomCores)),
      roomGb: r1(allow != null ? Math.min(allow, freeGb) : freeGb),
      parts: [`busy ${fmt(busy)}`, ...(slider != null ? [`slider ${fmt(slider)}`] : [])],
      measured: "CPU%",
    };
  }
  return null;
}

/**
 * Whether candidate `c` takes this job now. Returns { fits, why, weight, room, leased, util }; `fits` is null when the place
 * was not measured (it keeps its routing position). Cloud VMs always fit: each is sized for and given to the job.
 */
export function fitFor(c, need, snap, reserve) {
  const kind = placeKind(c);
  if (kind === "cloud" || kind === "here") {
    const weight = jobWeight(need, snap?.hist, snap?.cmd, c, 0);
    return { fits: true, why: `${c.place}: a machine of its own`, weight, room: null, leased: null, util: null };
  }
  const leased = leasedAt(snap?.leases, c.place);
  const room = roomFor(c, snap, reserve, leased);
  const weight = jobWeight(need, snap?.hist, snap?.cmd, c, room?.cores ?? 0);
  if (!room) return { fits: null, why: `${c.place}: no live measurement, kept in routing order`, weight, room: null, leased, util: null };
  const coreFree = r1(room.roomCores - leased.cores);
  const ramFree = r1(room.roomGb - leased.ramGb);
  const usable = room.usableCores ?? room.cores;
  const util = usable > 0 ? Math.max(0, Math.min(1, 1 - coreFree / usable)) : 1;
  const leasedTxt = leased.n ? `, leased ${fmt(leased.cores)} to ${leased.n} job(s)` : "";
  const parts = `${room.parts.join(", ")}${leasedTxt}`;
  if (weight.cores > coreFree + 1e-9) {
    return { fits: false, why: `${c.place}: needs ${fmt(weight.cores)} cores (${weight.from}), ${fmt(Math.max(0, coreFree))} free of ${room.cores} (${parts})`, weight, room, leased, util };
  }
  if (weight.ramGb > ramFree + 1e-9) {
    return { fits: false, why: `${c.place}: needs ${fmt(weight.ramGb)} GB RAM, ${fmt(Math.max(0, ramFree))} GB free (${leased.n ? `leased ${fmt(leased.ramGb)} GB to ${leased.n} job(s)` : "after headroom"})`, weight, room, leased, util };
  }
  return { fits: true, why: `${c.place}: needs ${fmt(weight.cores)} cores (${weight.from}), ${fmt(coreFree)} free of ${room.cores} (${parts})`, weight, room, leased, util };
}

/**
 * Reorder contiguous runs of fitting shared flat hosts (`vps` and `fleet:*`) coolest-first when their pool utilization
 * differs by more than `margin` (default LOAD_BALANCE_MARGIN = 20%), while preserving routing priority within the band.
 * This spreads load smoothly across a dedicated fleet node and the VPS instead of hammering one host to 90% while the other sits idle.
 */
export function balanceFittingFlatHosts(entries, margin = LOAD_BALANCE_MARGIN) {
  const isFlat = (e) => {
    const k = placeKind(e.cand);
    return (k === "vps" || k === "fleet") && e.util != null && Number.isFinite(e.util);
  };
  const out = [];
  for (let i = 0; i < entries.length; ) {
    if (!isFlat(entries[i])) {
      out.push(entries[i++]);
      continue;
    }
    let j = i + 1;
    while (j < entries.length && isFlat(entries[j])) j++;
    const slice = entries.slice(i, j);
    if (slice.length < 2) {
      out.push(slice[0]);
      i = j;
      continue;
    }
    const remaining = slice.map((e, idx) => ({ ...e, idx }));
    while (remaining.length) {
      const minUtil = Math.min(...remaining.map((e) => e.util));
      const pickAt = remaining.findIndex((e) => e.util <= minUtil + margin + 1e-9);
      const [picked] = remaining.splice(pickAt >= 0 ? pickAt : 0, 1);
      // If a lower-ranked host jumped ahead of an earlier hotter host, note why in its decision string.
      const jumped = pickAt > 0 ? remaining[0] : null;
      if (jumped) {
        const note = `balanced ahead of busier ${jumped.cand.place} (${Math.round(picked.util * 100)}% vs ${Math.round(jumped.util * 100)}% pool load)`;
        picked.cand = { ...picked.cand, why: `${picked.cand.why ?? ""}${picked.cand.why ? "; " : ""}${note}` };
      }
      out.push(picked);
    }
    i = j;
  }
  return out;
}

/**
 * The candidates with every place the job does not fit moved behind every place it fits, each group in its given
 * (routing) order, with contiguous fitting flat hosts (`vps` / `fleet:*`) load-balanced coolest-first past a 15% gap.
 * Unmeasured places stay with the fitting ones. Shared candidates carry the job's expected cores and RAM (what its
 * lease will record), and a fitting one its room as capacity, so the lease check is atomic.
 * Returns { candidates, notes, fit: [{ place, fits, why }] }.
 */
export function orderByFit(candidates, need, snap, reserve) {
  const fitting = [];
  const behind = [];
  const fit = [];
  for (const c of candidates) {
    const f = fitFor(c, need, snap, reserve);
    fit.push({ place: c.place, fits: f.fits, why: f.why });
    if (f.room == null) {
      (f.fits === false ? behind : fitting).push({ cand: c, util: null });
      continue;
    }
    const weighted = { ...c, cores: Math.max(1, Math.ceil(f.weight.cores)), ramGb: Math.max(Number(c.ramGb) || 0, Math.ceil(f.weight.ramGb)) };
    if (f.fits) {
      // Room before leases, as whole cores and GB: the hub and the box lease add the leases held and this job to it.
      const roomCores = Math.max(weighted.cores, Math.floor(f.room.roomCores + 1e-9));
      const roomGb = Math.max(weighted.ramGb, Math.floor(f.room.roomGb + 1e-9));
      weighted.capacityCores = c.capacityCores != null ? Math.min(c.capacityCores, roomCores) : roomCores;
      weighted.capacityGb = c.capacityGb != null ? Math.min(c.capacityGb, roomGb) : roomGb;
      fitting.push({ cand: { ...weighted, why: `${c.why ?? ""}${c.why ? "; " : ""}fits: ${f.why.slice(c.place.length + 2)}` }, util: f.util });
    } else {
      // A compiler or test runner sizes itself to the cores it gets (cargo, make -j, go test, ...). Kept last on a box
      // whose free cores are short of its estimate, it is admitted with the cores that are free rather than refused
      // by the box lease (2026-12-20: a first-seen Windows cargo build, which only vps could cross-build, asked 8 of
      // vps's 7 pool cores and was refused every time, then ran on the owner's PC).
      const coreFree = Math.floor(f.room.roomCores - f.leased.cores + 1e-9);
      const ramFree = f.room.roomGb - f.leased.ramGb;
      const elastic = ALL_CORES_RE.test(` ${snap?.cmd ?? ""}`) && coreFree >= 1 && weighted.cores > coreFree && weighted.ramGb <= ramFree + 1e-9;
      if (elastic) {
        weighted.cores = coreFree;
        weighted.capacityCores = c.capacityCores != null ? Math.min(c.capacityCores, Math.floor(f.room.roomCores + 1e-9)) : Math.floor(f.room.roomCores + 1e-9);
        weighted.capacityGb = Math.max(weighted.ramGb, Math.floor(f.room.roomGb + 1e-9));
      }
      const shrunk = elastic ? `; runs on the ${coreFree} free core(s) if tried` : "";
      behind.push({ cand: { ...weighted, fit: false, why: `${c.why ?? ""}${c.why ? "; " : ""}does not fit: ${f.why.slice(c.place.length + 2)}${shrunk}` }, util: f.util });
    }
  }
  const balancedFitting = balanceFittingFlatHosts(fitting).map((e) => e.cand);
  const behindCands = behind.map((e) => e.cand);
  const notes = [];
  const firstFit = balancedFitting[0]?.place;
  for (const f of fit) if (f.fits === false) notes.push(`${f.why}${firstFit ? ` -> ${firstFit} first` : "; nothing else can take it, kept last"}`);
  return { candidates: [...balancedFitting, ...behindCands], notes, fit };
}
