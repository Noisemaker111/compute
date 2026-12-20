// sandbox-bench — measures what real agent workloads cost the owner's desktop (Windows: bun test, cargo check/test, javac+java, each <=15 s in a kill-on-close job, with frame drops, wake-up jitter, CPU, RAM, GPU temp/VRAM and a 0-ghost proof) and what local copy-on-write sandboxes cost on the Linux VPS (overlayfs vs loopback XFS reflink, cgroup v2 kill).
// Usage: bun tools/compute/sandbox-bench.ts windows [--only bun-test,cargo-check] [--json] [--out <file>]
//        sudo bun tools/compute/sandbox-bench.ts cow [--sandboxes 5] [--files 2000] [--json] [--out <file>]   (Linux, root, everything under one mktemp dir in /tmp, removed at exit)
// Windows measuring lives in pc-probe.exe (`pc-probe bench --mode cmd`, tools/compute/smooth.cs; build with build.cmd). Refuses (exit 75)
// while a game we didn't start is running, re-checks before every workload, and fails if any job leaves a process behind.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { nativeExe, staleness } from "../native.mjs";
import { exec, Failure, main, need, onCleanup, step, verify } from "../cli-kit/run.ts";

const HERE = import.meta.dir;
/** pc-probe.exe, rebuilt first when any of its sources is newer (tools/native.mjs). */
export const PROBE = nativeExe("pc-probe");
export const MAX_CMD_MS = 15000;

// ---------------------------------------------------------------- options

export type Opts = { kind: "windows" | "cow"; only: string[] | null; json: boolean; out: string | null; sandboxes: number; files: number };

export function parseOpts(argv: string[]): Opts {
  const o: Opts = { kind: process.platform === "win32" ? "windows" : "cow", only: null, json: false, out: null, sandboxes: 5, files: 2000 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const num = (lo: number, hi: number) => {
      const v = Number(argv[++i]);
      if (!Number.isInteger(v) || v < lo || v > hi) throw new Failure(`${a} must be an integer ${lo}..${hi}, got ${argv[i] ?? "nothing"}`, 2);
      return v;
    };
    if (a === "windows" || a === "cow") o.kind = a;
    else if (a === "--json") o.json = true;
    else if (a === "--out") o.out = argv[++i] ?? null;
    else if (a === "--only") o.only = (argv[++i] ?? "").split(",").filter(Boolean);
    else if (a === "--sandboxes") o.sandboxes = num(1, 20);
    else if (a === "--files") o.files = num(10, 20000);
    else throw new Failure(`unknown argument ${a}`, 2);
  }
  if (o.only) for (const n of o.only) if (!WORKLOADS.some((w) => w.name === n)) throw new Failure(`unknown workload ${n} (have: ${WORKLOADS.map((w) => w.name).join(", ")})`, 2);
  return o;
}

// ---------------------------------------------------------------- Windows workloads

export type Tool = "bun" | "cargo" | "javac" | "go";
export type Fixture = "bun" | "rust" | "java" | "go";
export type Workload = { name: string; fixture: Fixture; needs: Tool[]; what: string; argv: (dir: string) => string[]; env?: (dir: string) => Record<string, string> };

/** Fresh target dir and no rustc wrapper: the owner's ~/.cargo/config.toml routes rustc through kache, which would turn every run after
 *  the first into a cache hit (and its daemon would be born inside, and die with, the job). Cold numbers are the worst case. */
const cold = (d: string, t: string) => ({ CARGO_TARGET_DIR: path.join(d, t), RUSTC_WRAPPER: "", CARGO_BUILD_RUSTC_WRAPPER: "" });

/** Real tools on generated fixtures: no other Lead's checkout is touched and every run starts cold (fresh target dir). */
export const WORKLOADS: Workload[] = [
  { name: "bun-test", fixture: "bun", needs: ["bun"], what: "bun test, 60 files x 40 tests", argv: () => ["bun", "test", "--timeout", "15000"], },
  {
    name: "cargo-check", fixture: "rust", needs: ["cargo"], what: "cargo check, 12-crate workspace, all cores, cold",
    argv: () => ["cargo", "check", "--workspace", "--offline", "--quiet"], env: (d) => cold(d, "target-check"),
  },
  {
    name: "cargo-check-j4", fixture: "rust", needs: ["cargo"], what: "same check limited to 4 rustc jobs",
    argv: () => ["cargo", "check", "--workspace", "--offline", "--quiet", "-j", "4"], env: (d) => cold(d, "target-j4"),
  },
  {
    name: "cargo-test", fixture: "rust", needs: ["cargo"], what: "cargo test (debug build + run), cold",
    argv: () => ["cargo", "test", "--workspace", "--offline", "--quiet"], env: (d) => cold(d, "target-test"),
  },
  {
    name: "cargo-test-j8", fixture: "rust", needs: ["cargo"], what: "same test limited to 8 rustc jobs",
    argv: () => ["cargo", "test", "--workspace", "--offline", "--quiet", "-j", "8"], env: (d) => cold(d, "target-test-j8"),
  },
  { name: "java", fixture: "java", needs: ["javac"], what: "javac 300 classes + run main", argv: () => ["cmd.exe", "/d", "/c", "javac -d out src\\*.java && java -cp out Main"] },
  { name: "go-test", fixture: "go", needs: ["go"], what: "go test ./... (if Go is installed)", argv: () => ["go", "test", "./..."] },
];

/** Windows command line from argv with MSVC quoting rules (what CreateProcess children parse). */
export function quoteArg(a: string): string {
  if (a !== "" && !/[\s"]/.test(a)) return a;
  let out = '"';
  let bs = 0;
  for (const ch of a) {
    if (ch === "\\") bs++;
    else if (ch === '"') (out += "\\".repeat(bs * 2 + 1) + '"'), (bs = 0);
    else (out += "\\".repeat(bs) + ch), (bs = 0);
  }
  return out + "\\".repeat(bs * 2) + '"';
}

/** cmd.exe line that runs argv in the fixture and sends all output to a log, so the job's exit code is the tool's. */
export function cmdLine(argv: string[], log: string): string {
  const inner = argv[0] === "cmd.exe" ? argv[argv.length - 1] : argv.map(quoteArg).join(" ");
  return `cmd.exe /d /s /c "${inner} > ${quoteArg(log)} 2>&1"`;
}

export function probeArgs(cwd: string, line: string, ms = MAX_CMD_MS): string[] {
  return ["bench", "--mode", "cmd", "--ms", String(ms), "--cwd", cwd, "--cmd", line];
}

/** Files for every workload; returns the directory each one runs in. Pure file writes (tests check the shapes). */
export function writeFixtures(root: string): Record<Fixture, string> {
  const w = (f: string, s: string) => {
    mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(f, s);
  };
  // bun: 60 test files that do real CPU work (sorting, hashing, JSON) like a unit suite.
  const bunDir = path.join(root, "bun");
  w(path.join(bunDir, "package.json"), '{"name":"sbx-bun","private":true}\n');
  for (let f = 0; f < 60; f++) {
    const tests = Array.from({ length: 40 }, (_, t) =>
      `test("case ${t}", () => { const a = Array.from({ length: 4000 }, (_, i) => (i * ${t + 7} + ${f}) % 997); a.sort((x, y) => x - y);` +
      ` const h = new Bun.CryptoHasher("sha256").update(JSON.stringify(a)).digest("hex"); expect(h.length).toBe(64); expect(a[0]).toBe(0); });`,
    ).join("\n");
    w(path.join(bunDir, `t${f}.test.ts`), `import { expect, test } from "bun:test";\n${tests}\n`);
  }
  // cargo: 12 independent crates, generic- and macro-heavy enough that check takes seconds, plus tests; no registry deps.
  const rsDir = path.join(root, "rust");
  const crates = Array.from({ length: 12 }, (_, i) => `c${i}`);
  w(path.join(rsDir, "Cargo.toml"), `[workspace]\nresolver = "2"\nmembers = [${crates.map((c) => `"${c}"`).join(", ")}]\n`);
  for (const c of crates) {
    w(path.join(rsDir, c, "Cargo.toml"), `[package]\nname = "${c}"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\n`);
    const mods = Array.from({ length: 8 }, (_, m) => `pub mod m${m};`).join("\n");
    w(path.join(rsDir, c, "src", "lib.rs"), `${mods}\n#[cfg(test)]\nmod tests { #[test] fn sums() { assert_eq!(crate::m0::run(100), crate::m0::run(100)); } }\n`);
    for (let m = 0; m < 8; m++) {
      const items = Array.from({ length: 30 }, (_, k) =>
        `#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Default)]\npub struct S${k}<T: Clone + Default> { pub a: Vec<T>, pub b: std::collections::BTreeMap<u32, T>, pub c: Option<Box<T>> }\n` +
        `impl<T: Clone + Default + std::fmt::Debug + Ord> S${k}<T> { pub fn go(&self, x: T) -> usize { let mut v = self.a.clone(); v.push(x); v.sort(); format!("{:?}", v).len() + self.b.len() } }\n` +
        `mk!(f${k}, ${k});`,
      ).join("\n");
      w(path.join(rsDir, c, "src", `m${m}.rs`),
        `macro_rules! mk { ($n:ident, $k:expr) => { pub fn $n(x: u64) -> u64 { (0..x).map(|i| i.wrapping_mul($k + 1) ^ (i >> 3)).fold(0u64, |a, b| a.wrapping_add(b)) } }; }\n${items}\n` +
        `pub fn run(n: u64) -> u64 { let s: S0<u64> = S0::default(); s.go(n) as u64 + f0(n) + f29(n) }\n` +
        `#[cfg(test)] mod t { #[test] fn ok() { assert!(super::run(1000) > 0); } }\n`);
    }
  }
  // java: 300 classes and a main that touches them all.
  const jDir = path.join(root, "java");
  for (let i = 0; i < 300; i++)
    w(path.join(jDir, "src", `C${i}.java`),
      `import java.util.*;\npublic class C${i} { public static long run(int n) { List<Integer> l = new ArrayList<>(); for (int i = 0; i < n; i++) l.add((i * ${i + 3}) % 1009);` +
      ` Collections.sort(l); Map<Integer, Integer> m = new HashMap<>(); for (int v : l) m.merge(v, 1, Integer::sum); return m.size() + l.get(l.size() / 2); } }\n`);
  w(path.join(jDir, "src", "Main.java"),
    `public class Main { public static void main(String[] a) { long t = 0; for (int r = 0; r < 20; r++) {\n${Array.from({ length: 300 }, (_, i) => `t += C${i}.run(2000);`).join("\n")}\n} System.out.println(t); } }\n`);
  // go: one package with tests (only run when Go is installed).
  const goDir = path.join(root, "go");
  w(path.join(goDir, "go.mod"), "module sbx\n\ngo 1.21\n");
  w(path.join(goDir, "x_test.go"), `package sbx\nimport ("sort"; "testing")\nfunc TestSort(t *testing.T) { a := make([]int, 200000); for i := range a { a[i] = (i * 7919) % 1009 }; sort.Ints(a); if a[0] != 0 { t.Fatal(a[0]) } }\n`);
  return { bun: bunDir, rust: rsDir, java: jDir, go: goDir };
}

// ---------------------------------------------------------------- probe results

export type Wake = { periodMs: number; n: number; p50: number; p95: number; p99: number; max: number; prio: number };
export type Frames = { ok: boolean; why?: string; hz?: number; caught?: number; dropped?: number; fps?: number; worstMs?: number; prio?: number };
export type Gpu = { tempStartC: number; tempMaxC: number; tempEndC: number; utilAvgPct: number; utilMaxPct: number; vramStartMb: number; vramMaxMb: number; vramTotalMb: number } | null;
export type CmdResult = {
  exitCode: number | null; timedOut: boolean; wallMs: number; totalProcesses: number; userS: number; kernelS: number; peakJobMb: number;
  ioReadMb: number; ioWriteMb: number; survivors: { pid: number; name: string }[]; activeAfterKill: number; teardownMs: number;
};
export type Phase = {
  mode: "cmd" | "sample"; ms: number; wake: Wake; frames: Frames; cpu: { totalPct: number; kernelPct: number };
  mem: { availMbBefore: number; availMbAfter: number; commitMbBefore: number; commitMbAfter: number };
  dwm: { live: boolean; dropped: number; missed: number } | null; idleCyclesG: number;
  gpu?: Gpu; cpuTempC?: { before: number | null; after: number | null }; cmd?: CmdResult;
};
export type Ran = { name: string; what: string; phase: Phase } | { name: string; what: string; skipped: string };

/** Visible games no agent started (pc-probe's snapshot "games"). */
export function gamesFrom(snapshotJson: string): string[] {
  try {
    const p = JSON.parse(snapshotJson);
    return Array.isArray(p.games) ? p.games.map((g: { name?: string }) => String(g.name ?? "?")) : [];
  } catch {
    return [];
  }
}

/** Why a measured phase can't be trusted, or null. */
export function phaseProblem(p: Phase): string | null {
  if (!(p.wake?.n > 0)) return "the wake-up canary recorded no samples";
  if (p.wake.prio !== 8) return `the wake-up canary ran at priority ${p.wake.prio}, not 8`;
  if (!p.frames?.ok) return `could not wait for vertical blanks: ${p.frames?.why ?? "the probe gave no reason"}`;
  if (p.mode === "cmd") {
    if (!p.cmd) return "no job accounting";
    if (p.cmd.activeAfterKill !== 0) return `${p.cmd.activeAfterKill} process(es) still alive after the job was killed`;
  }
  return null;
}

const r1 = (v: number) => (Number.isFinite(v) ? String(Math.round(v * 10) / 10) : "-");
const r2 = (v: number) => (Number.isFinite(v) ? String(Math.round(v * 100) / 100) : "-");

/** Rows = measures, columns = workloads (idle first). */
export function table(ran: Ran[]): { heads: string[]; rows: string[][] } {
  const ok = ran.filter((r): r is Extract<Ran, { phase: Phase }> => "phase" in r);
  const c = (f: (p: Phase) => string) => ok.map((r) => f(r.phase));
  const cmd = (f: (x: CmdResult) => string) => (p: Phase) => (p.cmd ? f(p.cmd) : "-");
  const gpu = (f: (g: NonNullable<Gpu>) => string) => (p: Phase) => (p.gpu ? f(p.gpu) : "-");
  const rows: [string, string[]][] = [
    ["wall s (exit)", c((p) => (p.cmd ? `${r1(p.cmd.wallMs / 1000)} (${p.cmd.timedOut ? "cap" : p.cmd.exitCode})` : r1(p.ms / 1000)))],
    ["frames fps", c((p) => r1(p.frames.fps ?? NaN))],
    ["frames dropped", c((p) => String(p.frames.dropped ?? 0))],
    ["worst frame ms", c((p) => r1(p.frames.worstMs ?? NaN))],
    ["wake p50 ms", c((p) => r2(p.wake.p50))],
    ["wake p95 ms", c((p) => r2(p.wake.p95))],
    ["wake p99 ms", c((p) => r2(p.wake.p99))],
    ["wake max ms", c((p) => r2(p.wake.max))],
    ["CPU total %", c((p) => r1(p.cpu.totalPct))],
    ["CPU kernel %", c((p) => r1(p.cpu.kernelPct))],
    ["idle CPU cycles G", c((p) => r1(p.idleCyclesG))],
    ["job CPU-s", c(cmd((x) => r1(x.userS + x.kernelS)))],
    ["job processes", c(cmd((x) => String(x.totalProcesses)))],
    ["job peak RAM MB", c(cmd((x) => String(x.peakJobMb)))],
    ["job I/O MB r/w", c(cmd((x) => `${r1(x.ioReadMb)}/${r1(x.ioWriteMb)}`))],
    ["RAM avail MB after", c((p) => String(p.mem.availMbAfter))],
    ["GPU temp C start/max", c(gpu((g) => `${g.tempStartC}/${g.tempMaxC}`))],
    ["GPU util % avg/max", c(gpu((g) => `${r1(g.utilAvgPct)}/${g.utilMaxPct}`))],
    ["VRAM MB max/total", c(gpu((g) => `${g.vramMaxMb}/${g.vramTotalMb}`))],
    ["CPU temp C", c((p) => (p.cpuTempC?.after != null ? r1(p.cpuTempC.after) : "n/a"))],
    ["DWM dropped/missed", c((p) => (p.dwm ? `${p.dwm.dropped}/${p.dwm.missed}${p.dwm.live ? "" : "*"}` : "n/a"))],
    ["left alive -> after kill", c(cmd((x) => `${x.survivors.length}->${x.activeAfterKill}`))],
    ["teardown ms", c(cmd((x) => r2(x.teardownMs)))],
  ];
  return { heads: ["", ...ok.map((r) => r.name)], rows: rows.map(([k, v]) => [k, ...v]) };
}

export function render(t: { heads: string[]; rows: string[][] }): string {
  const all = [t.heads, ...t.rows];
  const w = t.heads.map((_, i) => Math.max(...all.map((l) => (l[i] ?? "").length)));
  return all.map((l) => l.map((c, i) => (i === 0 ? c.padEnd(w[i]) : c.padStart(w[i]))).join("  ")).join("\n");
}

// ---------------------------------------------------------------- Windows driver

function toolVersion(argv: string[]): string | null {
  const r = spawnSync(argv[0], argv.slice(1), { encoding: "utf8", shell: false, windowsHide: true });
  if (r.error || r.status !== 0) return null;
  return `${r.stdout}${r.stderr}`.trim().split(/\r?\n/)[0];
}

export function toolchains(): Record<string, string | null> {
  return {
    bun: toolVersion(["bun", "--version"]),
    node: toolVersion(["node", "--version"]),
    cargo: toolVersion(["cargo", "--version"]),
    rustc: toolVersion(["rustc", "--version"]),
    javac: toolVersion(["javac", "-version"]),
    java: toolVersion(["java", "-version"]),
    go: toolVersion(["go", "version"]),
    vitest: null, // not installed globally; bun test is the JS runner the owner's repos use
  };
}

const pidAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function gameCheck(): Promise<void> {
  const snap = await exec([PROBE, "--smooth-ms", "0"], { quiet: true });
  const games = gamesFrom(snap.out);
  if (games.length) throw new Failure(`a game is active (${games.join(", ")}); the bench never loads the PC during a game`, 75);
}

async function probe(args: string[], env?: Record<string, string>): Promise<Phase> {
  const r = await exec([PROBE, ...args], { quiet: true, env });
  return JSON.parse(r.out.trim().split(/\r?\n/).pop() ?? "{}") as Phase;
}

async function runWindows(o: Opts) {
  await need("on Windows", () => process.platform === "win32" || "the desktop bench needs Windows");
  await need("pc-probe.exe is built from the current source", () => {
    return staleness("pc-probe") ?? true; // nativeExe rebuilt it at import; this only fails when that could not happen
  });
  await step("no game running", gameCheck);
  const tools = await step("toolchains", toolchains);
  const root = mkdtempSync(path.join(os.tmpdir(), "sandbox-bench-"));
  onCleanup(() => rmSync(root, { recursive: true, force: true }));
  const dirs = await step("fixtures", () => writeFixtures(root));
  const has = (t: Tool) => (t === "javac" ? tools.javac : tools[t]) != null;

  const ran: Ran[] = [];
  ran.push({ name: "idle", what: "nothing running (4 s)", phase: await step("idle 4 s", () => probe(["bench", "--mode", "sample", "--ms", "4000"])) });
  for (const w of WORKLOADS) {
    if (o.only && !o.only.includes(w.name)) continue;
    const missing = w.needs.filter((t) => !has(t));
    if (missing.length) {
      ran.push({ name: w.name, what: w.what, skipped: `${missing.join(", ")} not installed` });
      continue;
    }
    await gameCheck();
    const dir = dirs[w.fixture];
    const log = path.join(root, `${w.name}.log`);
    const phase = await step(`${w.name}: ${w.what}`, () => probe(probeArgs(dir, cmdLine(w.argv(dir), log)), w.env?.(root)));
    const bad = phaseProblem(phase);
    if (bad) throw new Failure(`${w.name}: ${bad}`);
    if (phase.cmd && phase.cmd.exitCode !== 0 && !phase.cmd.timedOut)
      throw new Failure(`${w.name} exited ${phase.cmd.exitCode}:\n${existsSync(log) ? readFileSync(log, "utf8").slice(-2000) : "(no log)"}`);
    ran.push({ name: w.name, what: w.what, phase });
  }
  ran.push({ name: "idle-after", what: "nothing running (4 s)", phase: await step("idle again 4 s", () => probe(["bench", "--mode", "sample", "--ms", "4000"])) });

  const measured = ran.filter((r): r is Extract<Ran, { phase: Phase }> => "phase" in r);
  const ghosts = measured.flatMap((r) => r.phase.cmd?.survivors ?? []).filter((s) => pidAlive(s.pid));
  const result = { at: new Date().toISOString(), host: os.hostname(), cpus: os.cpus().length, ramGb: Math.round(os.totalmem() / 2 ** 30), tools, ran };
  if (o.out) {
    mkdirSync(path.dirname(path.resolve(o.out)), { recursive: true });
    writeFileSync(o.out, JSON.stringify(result, null, 2));
  }
  if (o.json) console.log(JSON.stringify(result));
  else {
    console.log(`toolchains: ${Object.entries(tools).map(([k, v]) => `${k}=${v ?? "missing"}`).join(" | ")}`);
    for (const r of ran) if ("skipped" in r) console.log(`skipped ${r.name}: ${r.skipped}`);
    console.log(render(table(ran)));
    console.log("* DWM counters frozen (Windows 11 barely updates them); the vblank frame canary is the frame-drop measure.");
  }
  await verify("every job emptied: 0 processes alive after kill", () => measured.every((r) => !r.phase.cmd || r.phase.cmd.activeAfterKill === 0));
  await verify("no process the workloads started is still alive", () => ghosts.length === 0 || `still alive: ${ghosts.map((g) => `${g.name}:${g.pid}`).join(", ")}`);
}

// ---------------------------------------------------------------- Linux copy-on-write

const sh = (argv: string[], o: { input?: string } = {}) => {
  const t = performance.now();
  const r = spawnSync(argv[0], argv.slice(1), { encoding: "utf8", input: o.input });
  const ms = performance.now() - t;
  if (r.status !== 0) throw new Failure(`${argv.join(" ")} exited ${r.status}: ${(r.stderr || r.stdout || String(r.error)).slice(-800)}`);
  return { out: r.stdout, ms };
};

/** Bytes actually allocated on disk under a path (du -sB1). */
const duBytes = (p: string) => Number(sh(["du", "-sB1", p]).out.split(/\s/)[0]);
/** Used bytes on the filesystem holding p (df), after flushing delayed allocation. */
const dfUsed = (p: string) => (sh(["sync", "-f", p]), 0) + Number(sh(["df", "-B1", "--output=used", p]).out.trim().split(/\s+/).pop());

/** cgroup.events "populated 0|1". */
export function populated(events: string): boolean {
  return /^populated 1$/m.test(events);
}

export function pct(xs: number[], p: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.max(0, Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1))] : NaN;
}

/** The per-sandbox job: edit 20 store files, add 200, delete 10, append to one 32 MB artifact, read everything, and leave a detached ghost behind. */
export function sandboxScript(marker: string): string {
  return [
    "set -e",
    "for i in $(seq 0 19); do echo edit >> src/f$i.txt; done",
    "mkdir -p new; for i in $(seq 0 199); do head -c 4096 /dev/urandom > new/n$i.bin; done",
    "for i in $(seq 20 29); do rm src/f$i.txt; done",
    "echo tail >> artifacts/a0.bin", // one small append to a 32 MB file: overlay copies the whole file up, a reflink copies one block
    "find . -type f -exec cat {} + > /dev/null",
    `setsid -f sleep ${marker} </dev/null >/dev/null 2>&1`, // escapes the process group like a daemonised build server
    "echo READY",
    "sleep 600",
  ].join("\n");
}

type CowRow = { fs: string; setupMs: number[]; teardownMs: number[]; ghostsAfterRootKill: number; ghostsAfterCgroupKill: number; extraDiskBytes: number; storeChanged: boolean; peakMemMb: number[]; pidsPeak: number[] };

async function runCow(o: Opts) {
  await need("on Linux", () => process.platform === "linux" || "the copy-on-write bench needs Linux");
  await need("running as root (overlay mounts and cgroups)", () => process.getuid?.() === 0 || "run with sudo");
  await need("cgroup v2 with cgroup.kill", () => existsSync("/sys/fs/cgroup/cgroup.controllers") || "no cgroup v2");
  const root = mkdtempSync("/tmp/sandbox-bench-");
  const cg = `/sys/fs/cgroup/sandbox-bench-${process.pid}`;
  const mounts: string[] = [];
  onCleanup(() => {
    for (const m of mounts.reverse()) spawnSync("umount", ["-l", m]);
    if (existsSync(cg)) {
      for (const d of readdirSync(cg)) if (d.startsWith("sbx")) {
        try { writeFileSync(`${cg}/${d}/cgroup.kill`, "1"); } catch {}
        spawnSync("rmdir", [`${cg}/${d}`]);
      }
      spawnSync("rmdir", [cg]);
    }
    rmSync(root, { recursive: true, force: true });
  });
  writeFileSync(`${root}/.owner`, "sandbox-bench\n");
  mkdirSync(cg);
  writeFileSync(`${cg}/cgroup.subtree_control`, "+memory +pids");

  // A read-only store shaped like a repo with deps: many small sources plus a few big artifacts.
  const store = path.join(root, "store");
  await step(`store: ${o.files} files`, () => {
    mkdirSync(path.join(store, "src"), { recursive: true });
    const buf = Buffer.alloc(4096, 97);
    for (let i = 0; i < o.files; i++) writeFileSync(path.join(store, "src", `f${i}.txt`), buf);
    mkdirSync(path.join(store, "artifacts"));
    for (let i = 0; i < 8; i++) sh(["dd", "if=/dev/urandom", `of=${store}/artifacts/a${i}.bin`, "bs=1M", "count=32", "status=none"]);
    sh(["chmod", "-R", "a-w", store]);
  });
  const storeBytes = duBytes(store);
  const storeHash = () => sh(["sh", "-c", `cd ${store} && find . -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum`]).out.trim();
  const hash0 = storeHash();
  const spawnFloor = pct(Array.from({ length: 20 }, () => sh(["true"]).ms), 50);

  // Full copy, the thing CoW replaces.
  const copyMs = sh(["cp", "-a", store, `${root}/fullcopy`]).ms;
  const copyBytes = duBytes(`${root}/fullcopy`);
  rmSync(`${root}/fullcopy`, { recursive: true, force: true });

  /** Runs the job in each sandbox in its own cgroup, kills root then the cgroup, and counts ghosts at each step. */
  const exercise = async (fs: string, dirs: string[]) => {
    const marker = (i: number) => `${90000 + (process.pid % 1000) * 10 + i}.${fs === "overlay" ? 1 : 2}`;
    const kids = dirs.map((d, i) => {
      const g = `${cg}/sbx-${fs}-${i}`;
      mkdirSync(g);
      // The child joins its cgroup before exec'ing the workload, so every descendant is born inside it.
      const p = Bun.spawn(["sh", "-c", `echo $$ > ${g}/cgroup.procs && exec sh -c '${sandboxScript(marker(i)).replace(/'/g, "'\\''")}'`], { cwd: d, stdout: "pipe", stderr: "pipe" });
      return { p, g, i };
    });
    // Wait (event-driven on stdout pipe) for each workload to spawn its detached ghost and print READY.
    await Promise.all(
      kids.map(async (k) => {
        const reader = k.p.stdout.getReader();
        const dec = new TextDecoder();
        let buf = "";
        try {
          while (!buf.includes("READY")) {
            const { value, done } = await reader.read();
            if (done) throw new Failure(`${fs} sandbox ${k.i} workload failed: ${await new Response(k.p.stderr).text()}`);
            buf += dec.decode(value, { stream: true });
          }
        } finally {
          reader.releaseLock();
        }
      }),
    );
    const peakMemMb = kids.map((k) => Math.round(Number(readFileSync(`${k.g}/memory.peak`, "utf8")) / 2 ** 20));
    const pidsPeak = kids.map((k) => Number(readFileSync(`${k.g}/pids.peak`, "utf8")));
    // Negative control: killing only the root process (what a plain child-process kill does) leaves the ghost alive.
    for (const k of kids) k.p.kill("SIGKILL");
    await Promise.all(kids.map((k) => k.p.exited));
    const count = () => kids.filter((k) => sh(["sh", "-c", `pgrep -f '^sleep ${marker(k.i)}$' || true`]).out.trim()).length;
    const ghostsAfterRootKill = count();
    const teardownMs: number[] = [];
    for (const k of kids) {
      const t = performance.now();
      writeFileSync(`${k.g}/cgroup.kill`, "1");
      if (populated(readFileSync(`${k.g}/cgroup.events`, "utf8"))) {
        await new Promise<void>((resolve) => {
          const w = watch(`${k.g}/cgroup.events`, () => {
            if (!populated(readFileSync(`${k.g}/cgroup.events`, "utf8"))) {
              w.close();
              resolve();
            }
          });
          if (!populated(readFileSync(`${k.g}/cgroup.events`, "utf8"))) {
            w.close();
            resolve();
          }
        });
      }
      sh(["rmdir", k.g]);
      teardownMs.push(performance.now() - t);
    }
    return { ghostsAfterRootKill, ghostsAfterCgroupKill: count(), teardownMs, peakMemMb, pidsPeak };
  };

  const rows: CowRow[] = [];
  // ---- overlayfs on the ext4 root
  await step(`overlayfs x${o.sandboxes}`, async () => {
    const setupMs: number[] = [];
    const merged: string[] = [];
    for (let i = 0; i < o.sandboxes; i++) {
      const b = `${root}/ovl${i}`;
      for (const d of ["upper", "work", "merged"]) mkdirSync(`${b}/${d}`, { recursive: true });
      setupMs.push(sh(["mount", "-t", "overlay", `ovl-sbx${i}`, "-o", `lowerdir=${store},upperdir=${b}/upper,workdir=${b}/work`, `${b}/merged`]).ms - spawnFloor);
      mounts.push(`${b}/merged`);
      merged.push(`${b}/merged`);
    }
    const ex = await exercise("overlay", merged);
    const upper = Array.from({ length: o.sandboxes }, (_, i) => duBytes(`${root}/ovl${i}/upper`));
    const td: number[] = [];
    for (let i = 0; i < o.sandboxes; i++) {
      const t = performance.now();
      sh(["umount", `${root}/ovl${i}/merged`]);
      mounts.splice(mounts.indexOf(`${root}/ovl${i}/merged`), 1);
      rmSync(`${root}/ovl${i}`, { recursive: true, force: true });
      td.push(performance.now() - t + ex.teardownMs[i]);
    }
    rows.push({ fs: "overlay", setupMs, teardownMs: td, ghostsAfterRootKill: ex.ghostsAfterRootKill, ghostsAfterCgroupKill: ex.ghostsAfterCgroupKill,
      extraDiskBytes: upper.reduce((a, b) => a + b, 0), storeChanged: storeHash() !== hash0, peakMemMb: ex.peakMemMb, pidsPeak: ex.pidsPeak });
  });

  // ---- XFS with reflink on a sparse loopback image in the same tmp dir
  let xfsMkfsMs = 0;
  let xfsMountMs = 0;
  let xfsSeedMs = 0;
  await step(`xfs reflink x${o.sandboxes}`, async () => {
    const img = `${root}/xfs.img`;
    const mnt = `${root}/xfs`;
    mkdirSync(mnt);
    sh(["truncate", "-s", "4G", img]);
    xfsMkfsMs = sh(["mkfs.xfs", "-q", "-m", "reflink=1", img]).ms;
    xfsMountMs = sh(["mount", "-o", "loop", img, mnt]).ms - spawnFloor;
    mounts.push(mnt);
    xfsSeedMs = sh(["cp", "-a", store, `${mnt}/store`]).ms;
    const used0 = dfUsed(mnt);
    const setupMs: number[] = [];
    const dirs: string[] = [];
    for (let i = 0; i < o.sandboxes; i++) {
      setupMs.push(sh(["cp", "-a", "--reflink=always", `${mnt}/store`, `${mnt}/sbx${i}`]).ms - spawnFloor);
      sh(["chmod", "-R", "u+w", `${mnt}/sbx${i}`]);
      dirs.push(`${mnt}/sbx${i}`);
    }
    const ex = await exercise("xfs", dirs);
    const extra = dfUsed(mnt) - used0;
    const td: number[] = [];
    for (let i = 0; i < o.sandboxes; i++) {
      const t = performance.now();
      rmSync(`${mnt}/sbx${i}`, { recursive: true, force: true });
      td.push(performance.now() - t + ex.teardownMs[i]);
    }
    rows.push({ fs: "xfs-reflink", setupMs, teardownMs: td, ghostsAfterRootKill: ex.ghostsAfterRootKill, ghostsAfterCgroupKill: ex.ghostsAfterCgroupKill,
      extraDiskBytes: extra, storeChanged: storeHash() !== hash0, peakMemMb: ex.peakMemMb, pidsPeak: ex.pidsPeak });
    sh(["umount", mnt]);
    mounts.splice(mounts.indexOf(mnt), 1);
  });

  const n2 = (v: number) => Math.round(v * 100) / 100;
  const mb = (b: number) => Math.round((b / 2 ** 20) * 10) / 10;
  const result = {
    at: new Date().toISOString(), host: os.hostname(), kernel: os.release(), sandboxes: o.sandboxes,
    store: { files: o.files + 8, mb: mb(storeBytes) }, spawnFloorMs: Math.round(spawnFloor * 100) / 100,
    fullCopy: { ms: Math.round(copyMs), mb: mb(copyBytes) }, xfsOneTime: { mkfsMs: Math.round(xfsMkfsMs), mountMs: Math.round(xfsMountMs), seedMs: Math.round(xfsSeedMs) },
    rows: rows.map((r) => ({
      fs: r.fs, setupMsP50: n2(pct(r.setupMs, 50)), setupMsMax: n2(Math.max(...r.setupMs)), teardownMsP50: n2(pct(r.teardownMs, 50)), teardownMsMax: n2(Math.max(...r.teardownMs)),
      extraDiskMb: mb(r.extraDiskBytes), extraDiskPerSandboxMb: mb(r.extraDiskBytes / o.sandboxes), storeChanged: r.storeChanged,
      ghostsAfterRootKill: r.ghostsAfterRootKill, ghostsAfterCgroupKill: r.ghostsAfterCgroupKill, peakMemMb: r.peakMemMb, pidsPeak: r.pidsPeak,
    })),
  };
  if (o.out) writeFileSync(o.out, JSON.stringify(result, null, 2));
  console.log(o.json ? JSON.stringify(result) : JSON.stringify(result, null, 2));
  await verify("the shared store is byte-identical after every sandbox wrote to it", () => rows.every((r) => !r.storeChanged));
  await verify("killing only the root left ghosts (negative control)", () => rows.every((r) => r.ghostsAfterRootKill === o.sandboxes) || "the ghost escape did not reproduce");
  await verify("cgroup.kill left 0 ghost processes", () => rows.every((r) => r.ghostsAfterCgroupKill === 0));
}

if (import.meta.main) {
  main("sandbox-bench", async (argv) => {
    const o = parseOpts(argv);
    if (o.kind === "windows") await runWindows(o);
    else await runCow(o);
  });
}
