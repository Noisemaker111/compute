// latency.ts — fast speed scorecard for the compute CLI: how long each read command takes to answer (ms over the `node -e 0` floor), how much overhead a pool job adds on top of the user's command, and how long a job keeps you waiting before its first pool line and after its last line.
import { copyFileSync, createWriteStream, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
// @ts-ignore plain .mjs module
import { issuesLedgerPath } from "../tools/compute-pool/issue-log.mjs";
// @ts-ignore plain .mjs module
import { computeStateDir } from "../tools/compute-pool/state-dir.mjs";
// @ts-ignore plain .mjs module
import { HELPERS } from "../tools/native.mjs";

export const BUDGET_MS = { read: 400, dryRun: 600, jobOverheadWarm: 1500, jobFirstLine: 500, jobExitTail: 150 } as const;

export type ReadKind = "read" | "dryRun";

export interface ReadCommand {
  name: string;
  args: string[];
  kind: ReadKind;
}

export const READ_COMMANDS: ReadCommand[] = [
  { name: "--help", args: ["--help"], kind: "read" },
  { name: "doctor", args: ["doctor"], kind: "read" },
  { name: "status --fast", args: ["status", "--fast"], kind: "read" },
  { name: "ps", args: ["ps"], kind: "read" },
  { name: "why last", args: ["why", "last"], kind: "read" },
  { name: "pick cpu", args: ["pick", "cpu"], kind: "read" },
  { name: "pick env", args: ["pick", "env"], kind: "read" },
  { name: "priority", args: ["priority"], kind: "read" },
  { name: "pc-sandbox status", args: ["pc-sandbox", "status"], kind: "read" },
  { name: "gpu status", args: ["gpu", "status"], kind: "read" },
  { name: "--dry-run -- echo hi", args: ["--dry-run", "--", "echo", "hi"], kind: "dryRun" },
  { name: "--dry-run --cloud -- cargo check", args: ["--dry-run", "--cloud", "--", "cargo", "check"], kind: "dryRun" },
];

export const JOB_ARGS = ["--cloud", "--no-paid", "--", "echo", "latency-probe"] as const;

/**
 * Every file a probe run appends rows to, by the env var that moves it. Job and dry-run probes used to land in the real
 * ledgers: 101 of 437 placements in one day were compute's own probes, and a probe's failure became an open issue that
 * made every later passing echo job start Bun to resolve it.
 */
export const PROBE_FILES = [
  ["COMPUTE_LEDGER_FILE", "ledger.jsonl"],
  ["COMPUTE_DECISIONS_FILE", "decisions.jsonl"],
  ["COMPUTE_USAGE_FILE", "usage.jsonl"],
  ["ISSUES_LEDGER", "issues.jsonl"],
] as const;

/** Where each probe file lives for real: its env override, else the state folder (issues: issue-log.mjs's rule). */
export function realProbeFiles(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const state = computeStateDir(env);
  return Object.fromEntries(PROBE_FILES.map(([key, name]) => [key, key === "ISSUES_LEDGER" ? issuesLedgerPath(env) : env[key] || path.join(state, name)]));
}

/**
 * A temp copy of every probe file and the env that points the CLI at it. The copies start identical, so a probe reads
 * the same history (same parse cost, same placement) as a real job; the rows it writes go to the copies and are
 * deleted with them. Tokens and config stay where they are: only these four files move.
 */
export function probeState(env: Record<string, string | undefined> = process.env, tmpRoot = os.tmpdir()): { env: Record<string, string>; dir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(tmpRoot, "compute-latency-state-"));
  const real = realProbeFiles(env);
  const moved: Record<string, string> = {};
  for (const [key, name] of PROBE_FILES) {
    moved[key] = path.join(dir, name);
    if (existsSync(real[key])) copyFileSync(real[key], moved[key]);
  }
  return { env: moved, dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * The native helpers the real Windows install runs on every status, pick and job. A checkout that lacks them skips
 * the PC probe (about 300 ms) and the Job Object supervisor, and used to score faster than the install it stands for.
 */
// The helper list is tools/native.mjs's (a copy here had already lost procs.cs and specs.cs).
const BUILD_CMD: Record<string, string> = { "pc-probe": "tools\\compute\\build.cmd", "win-supervise": "tools\\compute-pool\\build-supervise.cmd" };
const buildCmd = (name: string, dir?: string) => BUILD_CMD[name] ?? `\`blood build\` in ${dir}`;
export const NATIVE_HELPERS = Object.entries(HELPERS).map(([name, h]) => ({ exe: h.exe, sources: h.sources, build: buildCmd(name, (h as { dir?: string }).dir) }));

/** Why this checkout cannot stand for the real install (a native helper missing or older than its source), or []. */
export function nativeHelperProblems(root: string, platform: string = process.platform): string[] {
  if (platform !== "win32") return [];
  const problems: string[] = [];
  for (const h of NATIVE_HELPERS) {
    const exe = path.join(root, h.exe);
    if (!existsSync(exe)) {
      problems.push(`${h.exe} is missing; build it with ${h.build}`);
      continue;
    }
    const built = statSync(exe).mtimeMs;
    const newer = h.sources.find((s) => existsSync(path.join(root, s)) && statSync(path.join(root, s)).mtimeMs > built);
    if (newer) problems.push(`${h.exe} is older than ${newer}; rebuild it with ${h.build}`);
  }
  return problems;
}

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const RUNS = 5;
const JOB_RUNS = 3;

export interface Stats {
  min: number;
  median: number;
  count: number;
}

export function stats(samples: number[]): Stats {
  if (samples.length === 0) return { min: 0, median: 0, count: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return { min: sorted[0], median, count: sorted.length };
}

export function overFloorMs(ms: number, floorMs: number): number {
  return ms - floorMs;
}

export function budgetForKind(kind: ReadKind): number {
  return kind === "dryRun" ? BUDGET_MS.dryRun : BUDGET_MS.read;
}

export interface ReadVerdict {
  overMs: number;
  budgetMs: number;
  pass: boolean;
}

export function readVerdict(kind: ReadKind, minMs: number, floorMs: number): ReadVerdict {
  const overMs = overFloorMs(minMs, floorMs);
  const budgetMs = budgetForKind(kind);
  return { overMs, budgetMs, pass: overMs <= budgetMs };
}

export interface ParsedJob {
  place: string | null;
  exitCode: number | null;
  totalSeconds: number | null;
  dependenciesSeconds: number | null;
  commandSeconds: number | null;
  commandLabel: "command" | "worker" | null;
  reusedWarm: boolean;
  created: boolean;
}

const EXIT_RE =
  /exit\s+(-?\d+)\s+on\s+(.+?)\s+in\s+([\d.]+)\s*s(?:,\s*dependencies\s+([\d.]+)\s*s)?(?:,\s*(command|worker)\s+([\d.]+)\s*s)?/;

export function parseJobStderr(text: string): ParsedJob {
  const parsed: ParsedJob = {
    place: null,
    exitCode: null,
    totalSeconds: null,
    dependenciesSeconds: null,
    commandSeconds: null,
    commandLabel: null,
    reusedWarm: false,
    created: false,
  };
  for (const line of text.split(/\r?\n/)) {
    if (line.includes("reusing warm")) parsed.reusedWarm = true;
    if (line.includes("ready in")) parsed.created = true;
    const m = EXIT_RE.exec(line);
    if (m) {
      parsed.exitCode = Number(m[1]);
      parsed.place = m[2].trim();
      parsed.totalSeconds = Number(m[3]);
      parsed.dependenciesSeconds = m[4] !== undefined ? Number(m[4]) : null;
      if (m[5] !== undefined) {
        parsed.commandLabel = m[5] as "command" | "worker";
        parsed.commandSeconds = Number(m[6]);
      }
    }
  }
  return parsed;
}

export interface JobVerdict {
  overheadMs: number | null;
  warm: boolean;
  created: boolean;
  pass: boolean;
}

/** When a job's output arrived, from the spawn: its first `compute:` pool line and its last line of any kind. */
export interface JobEdges {
  firstLineMs: number | null;
  lastLineMs: number | null;
}

/**
 * Overhead verdict for one job. With `edges` (any job, warm or not) it also checks the two ends a person waits through:
 * ms before the first pool line (CLI start, imports, placement) and ms from the last line to process exit (the tail).
 */
export function jobVerdict(parsed: ParsedJob, wallMs: number, edges?: JobEdges): JobVerdict & { firstLineMs?: number | null; exitTailMs?: number | null } {
  const edge = edges
    ? { firstLineMs: edges.firstLineMs, exitTailMs: edges.lastLineMs === null ? null : wallMs - edges.lastLineMs }
    : null;
  const edgePass = !edge || (edge.firstLineMs !== null && edge.firstLineMs <= BUDGET_MS.jobFirstLine && edge.exitTailMs !== null && edge.exitTailMs <= BUDGET_MS.jobExitTail);
  if (parsed.commandSeconds === null) {
    return { overheadMs: null, warm: parsed.reusedWarm, created: parsed.created, pass: false, ...edge };
  }
  const overheadMs = wallMs - parsed.commandSeconds * 1000;
  const pass = (parsed.reusedWarm ? overheadMs <= BUDGET_MS.jobOverheadWarm : true) && edgePass;
  return { overheadMs, warm: parsed.reusedWarm, created: parsed.created, pass, ...edge };
}

export function lastLines(text: string, n: number): string[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== "");
  return lines.slice(-n);
}

/** Split a `--cli "<command prefix>"` value into argv tokens (quotes honoured, no shell). */
export function splitCommandPrefix(value: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let hasToken = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    // Only treat backslash as an escape before a quote or backslash,
    // so Windows paths like C:\Users\<name>\... survive intact.
    if (ch === "\\" && (inDouble || inSingle) && (value[i + 1] === '"' || value[i + 1] === "'" || value[i + 1] === "\\")) {
      cur += value[++i];
      hasToken = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      hasToken = true;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      hasToken = true;
      continue;
    }
    if (!inSingle && !inDouble && /\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = "";
        hasToken = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(cur);
  return tokens;
}

export interface LatencyOptions {
  jobs: boolean;
  noFail: boolean;
  json: boolean;
  cliPrefix: string[];
}

export function parseArgs(argv: string[]): LatencyOptions {
  const opts: LatencyOptions = {
    jobs: false,
    noFail: false,
    json: false,
    cliPrefix: ["node", path.join(REPO_ROOT, "tools", "compute.mjs")],
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--jobs") opts.jobs = true;
    else if (a === "--no-fail") opts.noFail = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--cli") {
      const v = argv[++i];
      if (v === undefined) throw new Error("--cli needs a command prefix, e.g. --cli \"node tools/compute.mjs\"");
      const tokens = splitCommandPrefix(v);
      if (tokens.length === 0) throw new Error("--cli needs a non-empty command prefix");
      opts.cliPrefix = tokens;
    } else if (a.startsWith("--cli=")) {
      const tokens = splitCommandPrefix(a.slice("--cli=".length));
      if (tokens.length === 0) throw new Error("--cli needs a non-empty command prefix");
      opts.cliPrefix = tokens;
    } else if (a === "--help" || a === "-h") {
      throw new Error(
        "usage: bun scripts/latency.ts [--jobs] [--no-fail] [--json] [--cli \"<command prefix>\"]\n" +
          "  measures the worktree CLI (default: node <repo>/tools/compute.mjs); --jobs also runs 3 real pool jobs",
      );
    } else {
      throw new Error(`unknown argument: ${a}\nusage: bun scripts/latency.ts [--jobs] [--no-fail] [--json] [--cli "<command prefix>"]`);
    }
  }
  return opts;
}

interface RunResult extends JobEdges {
  ms: number;
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Set by main(): the probe files' temp copies, so no run here writes a row into the real ledgers. */
let probeEnv: Record<string, string> = {};

async function runOnce(argv: string[], cwd: string, onChunk?: (chunk: Buffer, stream: "stdout" | "stderr") => void): Promise<RunResult> {
  const start = performance.now();
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(argv, { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, ...probeEnv, COMPUTE_VERBOSE: "1" } }); // the timed pool lines are what this measures
  } catch (err) {
    return { ms: performance.now() - start, exitCode: 1, stdout: "", stderr: String(err), firstLineMs: null, lastLineMs: null };
  }
  let firstLineMs: number | null = null;
  let lastLineMs: number | null = null;
  const decoder = new TextDecoder();
  let stdout = "";
  let stderr = "";
  async function drain(stream: ReadableStream<Uint8Array>, which: "stdout" | "stderr"): Promise<void> {
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      const at = performance.now() - start;
      if (text.trim()) lastLineMs = at;
      if (firstLineMs === null && which === "stderr" && text.includes("compute: ")) firstLineMs = at;
      if (which === "stdout") stdout += text;
      else stderr += text;
      onChunk?.(Buffer.from(value), which);
    }
  }
  const [exitCode] = await Promise.all([proc.exited, drain(proc.stdout as ReadableStream<Uint8Array>, "stdout"), drain(proc.stderr as ReadableStream<Uint8Array>, "stderr")]);
  return { ms: performance.now() - start, exitCode, stdout, stderr, firstLineMs, lastLineMs };
}

function fmt(n: number): string {
  return n.toFixed(1);
}

interface ReadRow {
  command: string;
  kind: ReadKind;
  runsMs: number[];
  minMs: number;
  medianMs: number;
  overFloorMs: number;
  budgetMs: number;
  pass: boolean;
  exitCode: number | null;
  exitCodes: number[];
  stderrTail: string[];
}

interface JobRow {
  run: number;
  place: string | null;
  exitCode: number | null;
  totalSeconds: number | null;
  dependenciesSeconds: number | null;
  commandSeconds: number | null;
  wallMs: number;
  overheadMs: number | null;
  firstLineMs: number | null;
  exitTailMs: number | null;
  reusedWarm: boolean;
  created: boolean;
  pass: boolean;
  logPath: string;
  stderrTail?: string[];
}

async function main(): Promise<number> {
  let opts: LatencyOptions;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 2;
  }
  const progress = (line: string) => {
    if (opts.json) console.error(line);
    else console.log(line);
  };
  // Even under --no-fail: a number measured without these is not the install's number.
  const missing = nativeHelperProblems(REPO_ROOT);
  if (missing.length) {
    for (const p of missing) console.error(`latency: ${p}`);
    console.error("latency: refusing to measure; this checkout would skip what the real install runs");
    return 2;
  }
  const probe = probeState();
  probeEnv = probe.env;
  try {
    return await measure(opts, progress);
  } finally {
    probe.cleanup();
  }
}

async function measure(opts: LatencyOptions, progress: (line: string) => void): Promise<number> {

  // Floor: node -e 0, 5 runs, min.
  const floorSamples: number[] = [];
  for (let i = 0; i < RUNS; i++) {
    const r = await runOnce(["node", "-e", "0"], REPO_ROOT);
    floorSamples.push(r.ms);
  }
  const floorMs = stats(floorSamples).min;
  progress(`floor: node -e 0 min ${fmt(floorMs)} ms over ${RUNS} runs`);

  const reads: ReadRow[] = [];
  for (const cmd of READ_COMMANDS) {
    const runsMs: number[] = [];
    const exitCodes: number[] = [];
    let stderrTail: string[] = [];
    for (let i = 0; i < RUNS; i++) {
      const r = await runOnce([...opts.cliPrefix, ...cmd.args], REPO_ROOT);
      runsMs.push(r.ms);
      exitCodes.push(r.exitCode);
      if (r.exitCode !== 0) stderrTail = lastLines(r.stderr || r.stdout, 3);
    }
    const s = stats(runsMs);
    const v = readVerdict(cmd.kind, s.min, floorMs);
    reads.push({
      command: cmd.name,
      kind: cmd.kind,
      runsMs,
      minMs: s.min,
      medianMs: s.median,
      overFloorMs: v.overMs,
      budgetMs: v.budgetMs,
      pass: v.pass,
      exitCode: exitCodes[exitCodes.length - 1] ?? null,
      exitCodes,
      stderrTail,
    });
    progress(
      `${cmd.name}: min ${fmt(s.min)} ms, median ${fmt(s.median)} ms, ${fmt(v.overMs)} ms over floor, exit ${exitCodes[exitCodes.length - 1]} — ${v.pass ? "PASS" : "FAIL"}`,
    );
    if (stderrTail.length > 0) {
      for (const l of stderrTail) console.error(`  stderr: ${l}`);
    }
  }

  const jobs: JobRow[] = [];
  if (opts.jobs) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    for (let i = 1; i <= JOB_RUNS; i++) {
      const logPath = path.join(os.tmpdir(), `compute-latency-${stamp}-job${i}.log`);
      const out = createWriteStream(logPath);
      const r = await runOnce([...opts.cliPrefix, ...JOB_ARGS], REPO_ROOT, (chunk) => out.write(chunk));
      out.end();
      await new Promise<void>((resolve) => out.on("finish", resolve));
      const parsed = parseJobStderr(r.stderr);
      const v = jobVerdict(parsed, r.ms, r);
      const row: JobRow = {
        run: i,
        place: parsed.place,
        exitCode: parsed.exitCode,
        totalSeconds: parsed.totalSeconds,
        dependenciesSeconds: parsed.dependenciesSeconds,
        commandSeconds: parsed.commandSeconds,
        wallMs: r.ms,
        overheadMs: v.overheadMs,
        firstLineMs: v.firstLineMs ?? null,
        exitTailMs: v.exitTailMs ?? null,
        reusedWarm: parsed.reusedWarm,
        created: parsed.created,
        pass: v.pass,
        logPath,
      };
      if (r.exitCode !== 0) row.stderrTail = lastLines(r.stderr || r.stdout, 3);
      jobs.push(row);
      const warmLabel = parsed.reusedWarm ? "reusing warm" : parsed.created ? "created (ready in)" : "unknown";
      progress(
        `job ${i}: on ${parsed.place ?? "?"} wall ${fmt(r.ms)} ms, command ${parsed.commandSeconds === null ? "?" : fmt(parsed.commandSeconds * 1000)} ms, overhead ${v.overheadMs === null ? "?" : fmt(v.overheadMs)} ms, first line ${v.firstLineMs == null ? "?" : fmt(v.firstLineMs)} ms, exit tail ${v.exitTailMs == null ? "?" : fmt(v.exitTailMs)} ms, ${warmLabel}, exit ${parsed.exitCode ?? r.exitCode} — ${v.pass ? "PASS" : "FAIL"} (log: ${logPath})`,
      );
      if (row.stderrTail) for (const l of row.stderrTail) console.error(`  stderr: ${l}`);
    }
  }

  const pass = reads.every((r) => r.pass) && jobs.every((j) => j.pass);

  if (opts.json) {
    console.log(JSON.stringify({ floorMs, reads, jobs, pass }));
  } else {
    console.log("");
    console.log(`node floor (node -e 0, min of ${RUNS}): ${fmt(floorMs)} ms`);
    console.log("");
    console.log("reads (min/median wall ms; over-floor = min - floor; budget on over-floor)");
    console.log("command".padEnd(36) + "min ms".padStart(9) + "median ms".padStart(11) + "over floor".padStart(12) + "budget".padStart(8) + "exit".padStart(6) + "  verdict");
    for (const r of reads) {
      console.log(
        r.command.padEnd(36) +
          fmt(r.minMs).padStart(9) +
          fmt(r.medianMs).padStart(11) +
          fmt(r.overFloorMs).padStart(12) +
          String(r.budgetMs).padStart(8) +
          String(r.exitCode).padStart(6) +
          `  ${r.pass ? "PASS" : "FAIL"}`,
      );
      if (r.exitCodes.some((c) => c !== r.exitCode)) console.log(`  exit codes: ${r.exitCodes.join(",")}`);
    }
    if (jobs.length > 0) {
      console.log("");
      console.log(`jobs (wall = script-measured; overhead = wall - command time, budget ${BUDGET_MS.jobOverheadWarm} on reused-warm jobs; first line = ms to the first pool line, budget ${BUDGET_MS.jobFirstLine}; tail = last line to exit, budget ${BUDGET_MS.jobExitTail})`);
      console.log("job".padEnd(5) + "place".padEnd(28) + "wall ms".padStart(10) + "command ms".padStart(12) + "overhead ms".padStart(13) + "first line".padStart(12) + "tail ms".padStart(9) + "  warm/created".padEnd(16) + "exit".padStart(6) + "  verdict  log");
      for (const j of jobs) {
        console.log(
          String(j.run).padEnd(5) +
            (j.place ?? "?").padEnd(28) +
            fmt(j.wallMs).padStart(10) +
            (j.commandSeconds === null ? "?".padStart(12) : fmt(j.commandSeconds * 1000).padStart(12)) +
            (j.overheadMs === null ? "?".padStart(13) : fmt(j.overheadMs).padStart(13)) +
            (j.firstLineMs === null ? "?".padStart(12) : fmt(j.firstLineMs).padStart(12)) +
            (j.exitTailMs === null ? "?".padStart(9) : fmt(j.exitTailMs).padStart(9)) +
            `  ${j.reusedWarm ? "reusing warm" : j.created ? "created" : "unknown"}`.padEnd(16) +
            String(j.exitCode ?? "?").padStart(6) +
            `  ${j.pass ? "PASS" : "FAIL"}  ${j.logPath}`,
        );
      }
    }
    console.log("");
    console.log(pass ? "PASS" : "FAIL");
  }

  if (opts.noFail) return 0;
  return pass ? 0 : 1;
}

if (import.meta.main) {
  process.exit(await main());
}
