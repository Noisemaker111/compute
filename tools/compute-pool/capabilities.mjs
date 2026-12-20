// Capabilities: what one machine can do, measured on it in about a second, so the router can predict how long a
// command from the ledger takes there instead of guessing from core counts.
//   node tools/compute-pool/capabilities.mjs [--json] [--quick]
// Axes: single-core and all-core speed (the same fixed integer loop on 1 and on N worker threads, in M iter/s),
// disk write MB/s with fsync, read MB/s and fsyncs/s in the temp folder, CPU steal (Linux, /proc/stat sampled
// twice) with load average and core count, and toolchain versions (null when missing).
// Each bench is time-boxed (~200 ms single, ~300 ms all-core, ~32 MB disk), so it is safe to run on the local PC;
// --quick halves the boxes. predictWall() is the L5 speed model of the 2026-12-08 compute router red-team doc.
// Test: tools/compute-pool/v2-foundation.test.mjs.
import { execFile } from "node:child_process";
import { closeSync, fsyncSync, mkdtempSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

// The loop every speed number runs: integer mixing the JIT can't fold away, checked in chunks against the clock.
const LOOP = `
function spin(ms) {
  let x = 0x9e3779b9 | 0, n = 0;
  const end = performance.now() + ms;
  while (performance.now() < end) {
    for (let i = 0; i < 100000; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; }
    n += 100000;
  }
  return { n, x };
}`;
// eslint-disable-next-line no-new-func
const spin = new Function(`${LOOP}; return spin;`)();

/** Million loop iterations per second on one core. */
export function singleCore(ms = 200) {
  spin(Math.min(30, ms / 4)); // warm the JIT
  const t = performance.now();
  const { n } = spin(ms);
  return Math.round(n / (performance.now() - t) / 1000);
}

/** Million loop iterations per second on `threads` worker threads together (default: every core). */
export async function allCore(ms = 300, threads = os.availableParallelism?.() ?? os.cpus().length) {
  const src = `${LOOP}\nconst { parentPort, workerData } = require("node:worker_threads");\nspin(30);\nconst t = performance.now();\nconst r = spin(workerData);\nparentPort.postMessage({ n: r.n, ms: performance.now() - t });`;
  const runs = await Promise.all(Array.from({ length: threads }, () => new Promise((res, rej) => {
    const w = new Worker(src, { eval: true, workerData: ms });
    w.once("message", res);
    w.once("error", rej);
  })));
  return Math.round(runs.reduce((a, r) => a + r.n / r.ms, 0) / 1000);
}

/** Write MB/s (fsync'd), read MB/s and fsyncs/s in `dir`, using `mb` MB of data; the file is removed after. */
export function disk({ mb = 32, dir = os.tmpdir(), syncs = 20 } = {}) {
  const root = mkdtempSync(path.join(dir, "cap-"));
  const file = path.join(root, "probe.bin");
  const chunk = Buffer.alloc(1 << 20, 7);
  try {
    let fd = openSync(file, "w");
    let t = performance.now();
    for (let i = 0; i < mb; i++) writeSync(fd, chunk);
    fsyncSync(fd);
    const writeMBs = mb / ((performance.now() - t) / 1000);
    closeSync(fd);

    t = performance.now();
    const back = readFileSync(file);
    const readMBs = back.length / 1048576 / ((performance.now() - t) / 1000);

    fd = openSync(path.join(root, "sync.bin"), "w");
    const small = Buffer.alloc(4096, 1);
    t = performance.now();
    for (let i = 0; i < syncs; i++) { writeSync(fd, small); fsyncSync(fd); }
    const fsyncPerS = syncs / ((performance.now() - t) / 1000);
    closeSync(fd);
    // A read straight after a write mostly hits the page cache: readMBs is an upper bound, not the cold disk.
    return { writeMBs: Math.round(writeMBs), readMBs: Math.round(readMBs), fsyncPerS: Math.round(fsyncPerS), dir };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** /proc/stat "cpu" line as numbers; null off Linux. */
export function parseProcStat(text) {
  const line = String(text).split("\n").find((l) => l.startsWith("cpu "));
  if (!line) return null;
  const f = line.trim().split(/\s+/).slice(1).map(Number);
  const [user, nice, system, idle, iowait = 0, irq = 0, softirq = 0, steal = 0] = f;
  return { total: f.slice(0, 8).reduce((a, b) => a + b, 0), idle: idle + iowait, steal, busy: user + nice + system + irq + softirq };
}

/** Percent of CPU time the hypervisor gave to other guests between two /proc/stat samples. */
export function stealPct(a, b) {
  if (!a || !b || b.total <= a.total) return null;
  return Math.round(((b.steal - a.steal) / (b.total - a.total)) * 1000) / 10;
}

export async function load(sampleMs = 250) {
  const cores = os.availableParallelism?.() ?? os.cpus().length;
  const out = { cores, load1: null, stealPct: null, freeRamMb: Math.round(os.freemem() / 1048576), totalRamMb: Math.round(os.totalmem() / 1048576) };
  if (process.platform !== "linux") return out;
  out.load1 = os.loadavg()[0];
  const a = parseProcStat(readFileSync("/proc/stat", "utf8"));
  await new Promise((r) => setTimeout(r, sampleMs));
  out.stealPct = stealPct(a, parseProcStat(readFileSync("/proc/stat", "utf8")));
  return out;
}

/** Java's major version from `java -version` (stderr): "1.8.0_392" -> 8, "21.0.2" -> 21, "25" -> 25. */
export function javaMajor(text) {
  const m = /version "(\d+)(?:\.(\d+))?/.exec(String(text)) ?? /(?:openjdk|java) (\d+)(?:\.(\d+))?/i.exec(String(text));
  if (!m) return null;
  return m[1] === "1" && m[2] ? Number(m[2]) : Number(m[1]);
}

const firstVersion = (text) => /\d+\.\d+(?:\.\d+)?/.exec(String(text))?.[0] ?? null;

// Every name is probed as itself, never through an alias: a Linux box with only python3 reports python: null, so the
// router never sends `python x.py` there to die with exit 127 (toolchains.ts bakes the python -> python3 link instead).
// A tool that answers without a version number (watch-run) reports "present".
export const TOOLCHAINS = {
  bun: { args: ["--version"] },
  node: { args: ["--version"] },
  cargo: { args: ["--version"] },
  // The Linux cross toolchain for Windows msvc targets (cargo-target.mjs); with rustTargets it decides who may take a
  // Windows caller's `cargo build`.
  "cargo-xwin": { args: ["--version"] },
  pnpm: { args: ["--version"] },
  "pkg-config": { args: ["--version"] },
  "x86_64-w64-mingw32-gcc": { args: ["--version"] },
  "clang-cl": { args: ["--version"] },
  "lld-link": { args: ["--version"] },
  rustc: { args: ["--version"] },
  kache: { args: ["--version"] },
  java: { args: ["-version"], parse: javaMajor },
  go: { args: ["version"] },
  python: { args: ["--version"] },
  python3: { args: ["--version"] },
  git: { args: ["--version"] },
  rg: { args: ["--version"] },
  jq: { args: ["--version"] },
  "watch-run": { args: ["--version"], parse: (t) => firstVersion(t) ?? "present" },
  zstd: { args: ["--version"] },
  rsync: { args: ["--version"] },
  "nvidia-smi": { args: ["--query-gpu=name,memory.total,driver_version", "--format=csv,noheader"], parse: (t) => String(t).trim().split(/\r?\n/)[0] || null },
};

function run(cmd, args, timeout = 4000) {
  return new Promise((res) => {
    execFile(cmd, args, { timeout, windowsHide: true }, (err, stdout, stderr) => res(err && !stdout && !stderr ? null : `${stdout}${stderr}`));
  });
}

/** Every toolchain's version in parallel; null when it isn't installed or doesn't answer. */
export async function toolchains(names = Object.keys(TOOLCHAINS)) {
  const out = {};
  await Promise.all(names.map(async (name) => {
    const t = TOOLCHAINS[name] ?? { args: ["--version"] };
    const text = await run(name, t.args);
    // Windows'python.exe stub in WindowsApps prints a Store hint instead of a version.
    out[name] = text === null || /Microsoft Store/i.test(text) ? null : (t.parse ?? firstVersion)(text);
  }));
  return out;
}

/** Rust targets whose standard library rustup has installed here ([] without rustup). */
export async function rustTargets() {
  const text = await run("rustup", ["target", "list", "--installed"]);
  return text ? text.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^[a-z0-9_]+(?:-[a-z0-9_.]+){2,3}$/.test(l)) : [];
}

/** Everything above for this machine. */
export async function probe({ quick = false, dir } = {}) {
  const k = quick ? 0.5 : 1;
  const [tools, targets, loadNow] = await Promise.all([toolchains(), rustTargets(), load(250 * k)]);
  const single = singleCore(200 * k);
  const multi = await allCore(300 * k);
  return {
    host: os.hostname().toLowerCase(),
    platform: `${process.platform}-${process.arch}`,
    at: new Date().toISOString(),
    cpu: { model: os.cpus()[0]?.model?.trim() ?? null, singleMips: single, allMips: multi, scaling: Math.round((multi / single) * 10) / 10 },
    disk: disk({ mb: Math.round(32 * k), dir }),
    load: loadNow,
    tools,
    rustTargets: targets,
  };
}

/**
 * L5 speed model: predicted wall seconds of a job on place p, from its run on the PC.
 *   W_p = (C/P) * (single_pc / single_p) + C * (1 - 1/P) / (min(P, freeCores_p) * multi_p) + io_s * (io_pc / io_p)
 * C is the job's CPU-seconds and P its parallelism (CPU-s / wall-s) from the ledger; single/multi are per-core
 * speeds (multi = allMips / cores, in PC-core units), io_s the seconds it spent on disk on the PC.
 */
export function predictWall({ cpuS, parallelism, ioS = 0 }, pc, p) {
  const P = Math.max(1, parallelism || 1);
  const perCore = (c) => c.cpu.allMips / Math.max(1, c.load.cores);
  const freeCores = Math.max(1, p.load.cores - (p.load.load1 ?? 0)) * (1 - (p.load.stealPct ?? 0) / 100);
  const serial = (cpuS / P) * (pc.cpu.singleMips / p.cpu.singleMips);
  const parallel = (cpuS * (1 - 1 / P)) / (Math.min(P, freeCores) * (perCore(p) / perCore(pc)));
  const io = ioS * (pc.disk.writeMBs / Math.max(1, p.disk.writeMBs));
  return Math.round((serial + parallel + io) * 100) / 100;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const t = performance.now();
  const caps = await probe({ quick: process.argv.includes("--quick") });
  caps.probeMs = Math.round(performance.now() - t);
  if (process.argv.includes("--json")) console.log(JSON.stringify(caps));
  else {
    const c = caps.cpu, d = caps.disk, l = caps.load;
    console.log(`${caps.host} (${caps.platform}) ${c.model}`);
    console.log(`  cpu   single ${c.singleMips} M/s, all ${l.cores} cores ${c.allMips} M/s (x${c.scaling})`);
    console.log(`  disk  write ${d.writeMBs} MB/s, read ${d.readMBs} MB/s, ${d.fsyncPerS} fsync/s`);
    console.log(`  load  ${l.load1 ?? "-"} load1, ${l.stealPct ?? "-"}% steal, ${l.freeRamMb}/${l.totalRamMb} MB free`);
    console.log(`  tools ${Object.entries(caps.tools).map(([k, v]) => `${k} ${v ?? "-"}`).join(", ")}`);
    console.log(`  took ${caps.probeMs} ms`);
  }
}
