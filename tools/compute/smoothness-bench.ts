// smoothness-bench — measures how smooth the owner's desktop stays under agent load: frames a 60 fps app catches/drops, wake-up lateness p50/p95/p99, CPU/kernel %, CPU cycles, RAM/commit and process spawn rate, idle and under a <=5 s stress at Normal vs BELOW_NORMAL job priority.
// Usage: bun tools/compute/smoothness-bench.ts --baseline | --stress [--ms 4000] [--json] [--out <file>] [--procs 12 --threads 4 --spawn-per-s 20 --mem-mb 32]
// The measuring and the workload live in pc-probe.exe (`pc-probe bench`, tools/compute/smooth.cs; build with build.cmd). Stress refuses
// (exit 75) while a game we didn't start is running, never runs a phase longer than 5 s, and its kill-on-close job leaves nothing behind.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { nativeExe, staleness } from "../native.mjs";
import { exec, Failure, main, need, step, verify } from "../cli-kit/run.ts";

export const MAX_STRESS_MS = 5000;
const HERE = import.meta.dir;
/** pc-probe.exe, rebuilt first when any of its sources is newer (tools/native.mjs). */
export const PROBE = nativeExe("pc-probe");

export type Wake = { periodMs: number; n: number; p50: number; p95: number; p99: number; max: number; prio: number };
export type Frames = { ok: boolean; why?: string; hz?: number; workMs?: number; caught?: number; dropped?: number; fps?: number; worstMs?: number; prio?: number };
export type Workload = {
  procs: number; threads: number; memMb: number; spawnPerSecTarget: number; spawned: number; spawnFailed: number;
  totalProcesses: number; spawnPerS: number; userS: number; kernelS: number; peakJobMb: number; ioReadMb: number; ioWriteMb: number;
  cyclesG: number; iterationsM: number; workerClass: string; workerAbs: number; stillRunningAtEnd: number;
};
export type Phase = {
  mode: "sample" | "normal" | "below"; ms: number; selfClass: string; wake: Wake; frames: Frames;
  cpu: { totalPct: number; kernelPct: number };
  mem: { availMbBefore: number; availMbAfter: number; commitMbBefore: number; commitMbAfter: number; commitPeakMb: number };
  dwm: { live: boolean; refreshes: number; frames: number; dropped: number; missed: number; late: number } | null;
  idleCyclesG: number; pidsNew?: number; workload?: Workload;
};

export type Opts = {
  kind: "baseline" | "stress"; ms: number; json: boolean; out: string | null;
  procs: number; threads: number; spawnPerS: number; memMb: number; periodMs: number; frameWorkMs: number;
};

/** Parses the command line; throws a Failure (exit 2) for anything outside the safety caps. */
export function parseOpts(argv: string[]): Opts {
  const o: Opts = { kind: "baseline", ms: 4000, json: false, out: null, procs: 12, threads: 4, spawnPerS: 20, memMb: 32, periodMs: 10, frameWorkMs: 3 };
  const num = (i: number, name: string) => {
    const v = Number(argv[i + 1]);
    if (!Number.isFinite(v) || v < 0) throw new Failure(`${name} needs a number, got ${argv[i + 1] ?? "nothing"}`, 2);
    return v;
  };
  let picked = 0;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--baseline") (o.kind = "baseline"), picked++;
    else if (a === "--stress") (o.kind = "stress"), picked++;
    else if (a === "--json") o.json = true;
    else if (a === "--out") o.out = argv[++i] ?? null;
    else if (a === "--ms") (o.ms = num(i, a)), i++;
    else if (a === "--procs") (o.procs = num(i, a)), i++;
    else if (a === "--threads") (o.threads = num(i, a)), i++;
    else if (a === "--spawn-per-s") (o.spawnPerS = num(i, a)), i++;
    else if (a === "--mem-mb") (o.memMb = num(i, a)), i++;
    else if (a === "--period-ms") (o.periodMs = num(i, a)), i++;
    else if (a === "--frame-work-ms") (o.frameWorkMs = num(i, a)), i++;
    else throw new Failure(`unknown argument ${a}`, 2);
  }
  if (picked > 1) throw new Failure("pick one of --baseline or --stress", 2);
  if (o.ms < 500 || o.ms > MAX_STRESS_MS) throw new Failure(`--ms must be 500..${MAX_STRESS_MS}: a stress phase never runs longer than 5 s on the local PC`, 2);
  if (o.procs < 1 || o.procs > 64 || o.threads < 1 || o.threads > 16) throw new Failure("--procs 1..64 and --threads 1..16", 2);
  if (o.memMb > 512) throw new Failure("--mem-mb at most 512 per worker", 2);
  if (o.spawnPerS > 100) throw new Failure("--spawn-per-s at most 100", 2);
  if (o.periodMs < 1 || o.frameWorkMs > 12) throw new Failure("--period-ms at least 1, --frame-work-ms at most 12", 2);
  return o;
}

/** pc-probe arguments for one phase. */
export function probeArgs(mode: Phase["mode"], o: Opts): string[] {
  return [
    "bench", "--mode", mode, "--ms", String(o.ms), "--period-ms", String(o.periodMs), "--frame-work-ms", String(o.frameWorkMs),
    "--procs", String(o.procs), "--threads", String(o.threads), "--spawn-per-s", String(o.spawnPerS), "--mem-mb", String(o.memMb),
  ];
}

/** Visible games no agent started (pc-probe's "games"): stress must not run while the owner plays. */
export function gamesFrom(snapshotJson: string): string[] {
  try {
    const p = JSON.parse(snapshotJson);
    return Array.isArray(p.games) ? p.games.map((g: { name?: string }) => String(g.name ?? "?")) : [];
  } catch {
    return [];
  }
}

/** Why a phase's numbers can't be trusted, or null. */
export function phaseProblem(p: Phase, expect: Phase["mode"]): string | null {
  if (p.mode !== expect) return `expected mode ${expect}, got ${p.mode}`;
  if (!(p.wake?.n > 0)) return "the wake-up canary recorded no samples";
  if (p.wake.prio !== 8) return `the wake-up canary ran at priority ${p.wake.prio}, not 8 (a Normal app)`;
  if (!p.frames?.ok) return `could not wait for vertical blanks: ${p.frames?.why ?? "the probe gave no reason"}`;
  if (p.frames.prio !== 8) return `the frame canary ran at priority ${p.frames.prio}, not 8`;
  if (expect !== "sample") {
    const w = p.workload;
    if (!w) return "stress phase returned no workload accounting";
    if (w.totalProcesses < w.procs) return `only ${w.totalProcesses} of ${w.procs} workers started`;
    if (expect === "below" && w.workerClass !== "below_normal") return `workers ran as ${w.workerClass}, not below_normal: the job priority limit did not apply`;
    if (expect === "normal" && w.workerAbs !== 8) return `normal-phase workers at priority ${w.workerAbs}, not 8`;
  }
  return null;
}

const r1 = (v: number) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : v);
const r2 = (v: number) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : v);

export type Row = { what: string; baseline: string; normal?: string; below?: string };

/** One row per measure: idle, under Normal-priority stress, under the BELOW_NORMAL job. */
export function table(ph: { baseline: Phase; normal?: Phase; below?: Phase }): Row[] {
  const cols = (f: (p: Phase) => string) => ({
    baseline: f(ph.baseline),
    ...(ph.normal ? { normal: f(ph.normal) } : {}),
    ...(ph.below ? { below: f(ph.below) } : {}),
  });
  const wl = (f: (w: Workload) => string) => (p: Phase) => (p.workload ? f(p.workload) : "-");
  const rows: Row[] = [
    { what: "frames caught (fps)", ...cols((p) => String(r1(p.frames.fps ?? 0))) },
    { what: "frames dropped", ...cols((p) => String(p.frames.dropped ?? 0)) },
    { what: "worst frame (ms)", ...cols((p) => String(r1(p.frames.worstMs ?? 0))) },
    { what: "wake late p50 (ms)", ...cols((p) => String(r2(p.wake.p50))) },
    { what: "wake late p95 (ms)", ...cols((p) => String(r2(p.wake.p95))) },
    { what: "wake late p99 (ms)", ...cols((p) => String(r2(p.wake.p99))) },
    { what: "wake late max (ms)", ...cols((p) => String(r2(p.wake.max))) },
    { what: "CPU total %", ...cols((p) => String(r1(p.cpu.totalPct))) },
    { what: "CPU kernel %", ...cols((p) => String(r1(p.cpu.kernelPct))) },
    { what: "workload CPU cycles (G)", ...cols(wl((w) => String(r1(w.cyclesG)))) },
    { what: "workload CPU-s user+kernel", ...cols(wl((w) => `${r1(w.userS + w.kernelS)} (${r1(w.kernelS)} kernel)`)) },
    { what: "work done (M iterations)", ...cols(wl((w) => String(w.iterationsM))) },
    { what: "processes created (/s)", ...cols(wl((w) => `${w.totalProcesses} (${r1(w.spawnPerS)}/s)`)) },
    { what: "workload peak RAM (MB)", ...cols(wl((w) => String(w.peakJobMb))) },
    { what: "commit change (MB)", ...cols((p) => String(p.mem.commitMbAfter - p.mem.commitMbBefore)) },
    { what: "RAM available after (MB)", ...cols((p) => String(p.mem.availMbAfter)) },
    { what: "DWM counters (dropped/missed)", ...cols((p) => (p.dwm ? `${p.dwm.dropped}/${p.dwm.missed}${p.dwm.live ? "" : " frozen"}` : "n/a")) },
  ];
  return rows;
}

export function render(rows: Row[]): string {
  const heads = ["", "idle", ...(rows[0]?.normal !== undefined ? ["Normal stress"] : []), ...(rows[0]?.below !== undefined ? ["BELOW_NORMAL job"] : [])];
  const lines = rows.map((r) => [r.what, r.baseline, ...(r.normal !== undefined ? [r.normal] : []), ...(r.below !== undefined ? [r.below] : [])]);
  const w = heads.map((h, i) => Math.max(h.length, ...lines.map((l) => l[i].length)));
  const fmt = (l: string[]) => l.map((c, i) => (i === 0 ? c.padEnd(w[i]) : c.padStart(w[i]))).join("  ");
  return [fmt(heads), ...lines.map(fmt)].join("\n");
}

/** One plain sentence on what the agent contract bought, from the two stress phases. */
export function verdict(normal: Phase, below: Phase): string {
  const d = (p: Phase) => p.frames.dropped ?? 0;
  const work = normal.workload && below.workload && normal.workload.iterationsM > 0 ? below.workload.iterationsM / normal.workload.iterationsM : NaN;
  return (
    `Under the same load a Normal app dropped ${d(normal)} frames with agents at Normal priority and ${d(below)} with them in a BELOW_NORMAL job; ` +
    `its wake-up p99 went from ${r2(normal.wake.p99)} ms to ${r2(below.wake.p99)} ms` +
    (Number.isFinite(work) ? `, and the agents still did ${Math.round(work * 100)}% of the work.` : ".")
  );
}

async function runPhase(mode: Phase["mode"], o: Opts): Promise<Phase> {
  const r = await exec([PROBE, ...probeArgs(mode, o)], { quiet: true });
  const p = JSON.parse(r.out.trim().split(/\r?\n/).pop() ?? "{}") as Phase;
  const bad = phaseProblem(p, mode);
  if (bad) throw new Failure(`${mode} phase: ${bad}`);
  return p;
}

if (import.meta.main) {
  main(
    "smoothness-bench",
    async (argv) => {
      const o = parseOpts(argv);
      await need("on Windows", () => process.platform === "win32" || "the desktop bench needs Windows");
      await need("pc-probe.exe is built from the current source", () => {
        return staleness("pc-probe") ?? true; // nativeExe rebuilt it at import; this only fails when that could not happen
      });
      if (o.kind === "stress") {
        const snap = await exec([PROBE, "--smooth-ms", "0"], { quiet: true });
        const games = gamesFrom(snap.out);
        if (games.length) throw new Failure(`a game is active (${games.join(", ")}); the stress bench never runs during a game`, 75);
      }
      const baseline = await step(`idle ${o.ms} ms`, () => runPhase("sample", o));
      const normal = o.kind === "stress" ? await step(`stress at Normal priority ${o.ms} ms`, () => runPhase("normal", o)) : undefined;
      const below = o.kind === "stress" ? await step(`stress in a BELOW_NORMAL job ${o.ms} ms`, () => runPhase("below", o)) : undefined;
      const result = { at: new Date().toISOString(), opts: o, baseline, normal, below, verdict: normal && below ? verdict(normal, below) : null };
      if (o.out) {
        mkdirSync(path.dirname(path.resolve(o.out)), { recursive: true });
        writeFileSync(o.out, JSON.stringify(result, null, 2));
      }
      if (o.json) console.log(JSON.stringify(result));
      else {
        console.log(render(table({ baseline, normal, below })));
        if (result.verdict) console.log(`\n${result.verdict}`);
      }
      await verify("every phase measured at Normal app priority with a valid workload", () => true);
      if (o.out) await verify(`result written to ${o.out}`, () => existsSync(o.out!));
    },
  );
}
