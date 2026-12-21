// Tests for Compute Router v2's foundation: ledger v2 rows and summaries, the capability probe and speed model,
// and the Defender / Dev Drive setup script's dry run and refusal without admin. Run: node --test <this file>.
import "./test-env.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { allCore, disk, javaMajor, parseProcStat, predictWall, singleCore, stealPct, toolchains } from "./capabilities.mjs";
import { missingTool, readCaps, recordMissingTools, saveCaps, toolsNeeded } from "./history.mjs";
import { appendLedger, exitClass, fromShim, makeRow, readLedger, repoOf, summarize, upgradeV1, validateRow } from "./ledger.mjs";
import { premise } from "../premise.mjs";
// What each gated test needs from the machine (premise.mjs): where it does not hold, the test is reported not run.
const on_os_windows = premise("os=windows", import.meta.url);
const on_os_windows_unelevated = premise("os=windows,unelevated", import.meta.url);

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(path.join(os.tmpdir(), "v2-foundation-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));

test("exit classes follow sysexits", () => {
  assert.deepEqual([0, 69, 127, 75, 137, 1, 2, null].map(exitClass), ["ok", "unavailable", "unavailable", "yielded", "oom", "failure", "failure", null]);
});

test("toolchain requirements cover every shell segment and peel env and command wrappers", () => {
  assert.deepEqual(toolsNeeded("cd x && NODE_ENV=test bun test | tail"), ["bun"]);
  assert.deepEqual(toolsNeeded("FOO=1 cargo test"), ["cargo"]);
  assert.deepEqual(toolsNeeded("export X=1; node --test"), ["node"]);
  assert.deepEqual(toolsNeeded("env -u DEBUG FOO='a; b' timeout -s TERM 30s nice -n 2 time bun test || cargo test\nnode --test | bun test"), ["bun", "cargo", "node"]);
  assert.deepEqual(toolsNeeded('watch-run run --until-log "done -- cargo" -- env CI=1 bun test'), ["watch-run", "bun"]);
  assert.deepEqual(toolsNeeded(`printf 'hello; cargo test' && bun -e "console.log('|| node --test')"`), ["bun"]);
  assert.deepEqual(toolsNeeded("FOO=$(echo x && echo y) bun test # skip; cargo test\nnode --test"), ["bun", "node"]);
});

test("a script run by sh -c / bash -lc needs its own tools, so it is never placed where they are missing", () => {
  // cj-97a990 (2026-12-12): this went to a Colab session with no cargo and `| tail` made "cargo: not found" exit 0.
  const real = "sh -c 'cargo check -p bo3-tunnel -p bo3-dll --target x86_64-pc-windows-gnu --locked 2>&1 | tail -n 6'";
  assert.deepEqual(toolsNeeded(real), ["cargo"]);
  assert.equal(missingTool(real, "colab", null), "it has no cargo");
  assert.equal(missingTool("bash -lc 'cd compute-fleet && bun run check && bun run test:tear'", "colab", null), "it has no bun");
  assert.deepEqual(toolsNeeded("bash -o pipefail -c 'cargo test | tail'"), ["cargo"]);
  assert.deepEqual(toolsNeeded("env CI=1 bash --login -ec 'cd x; bun test'"), ["bun"]);
  assert.deepEqual(toolsNeeded(`sh -c "cd x && \\"bun\\" test" && node -v`), ["bun", "node"]);
  assert.deepEqual(toolsNeeded("bash -c 'C:/tools/foo.exe --x'"), ["windows"]);
  // Not a -c script: a script file, a shell with no command, and shell words quoted as data stay unknown.
  assert.deepEqual(toolsNeeded("bash script.sh cargo"), []);
  assert.deepEqual(toolsNeeded("sh -c"), []);
  assert.deepEqual(toolsNeeded("printf 'sh -c cargo test' && echo bash -c 'bun test'"), []);
});

test("missing tool capabilities preserve cached probes and reject the next placement immediately", () => {
  const file = path.join(tmp, "caps.json");
  saveCaps("vps", { cpu: { model: "test" }, tools: { node: "24", bun: "1.4.5", cargo: "1" } }, file);
  saveCaps("gcp", { tools: { bun: "1.4.5", cargo: false } }, file);
  assert.equal(missingTool("bun test", "gcp", readCaps(file)), null);
  assert.equal(missingTool("cargo test", "gcp", readCaps(file)), "it has no cargo");
  assert.equal(missingTool("node --test", "gcp", readCaps(file)), "it has no node");
  assert.deepEqual(recordMissingTools("vps", "bun test && npx vitest", { stderr: "bash: line 1: npx: command not found\n", file }), ["npx"]);
  assert.deepEqual(recordMissingTools("gcp", "cd x && bun test", { file }), ["bun"]);
  assert.deepEqual(recordMissingTools("vps", "bun test", { stderr: "sh: 1: project-helper: not found", file }), []);
  assert.deepEqual(recordMissingTools("vps", "env npx vitest", { stderr: "env: ‘npx’: No such file or directory", file }), ["npx"]);
  assert.deepEqual(recordMissingTools("vps", "bun test && cargo test", { file }), []);
  const caps = readCaps(file);
  assert.deepEqual(caps.hosts, {
    vps: { cpu: { model: "test" }, tools: { node: "24", bun: "1.4.5", cargo: "1", npx: null } },
    gcp: { tools: { bun: null, cargo: false } },
  });
  assert.equal(missingTool("bun test && npx vitest", "vps", caps), "it has no npx");
  assert.equal(missingTool("node --test", "vps", caps), null);
  assert.equal(missingTool("cd x && bun test", "gcp", caps), "it has no bun");
});

test("rows are keyed by command signature, including the build profile", () => {
  const r = makeRow({ place: "vps", cmd: "cd /srv/ark && MSYS_NO_PATHCONV=1 cargo build --release -p sim", wallMs: 31900, exit: 0 });
  assert.equal(r.sig, "cargo build sim --release");
  assert.equal(r.exitClass, "ok");
  assert.equal(makeRow({ cmd: "timeout 600 cargo test -p sim --profile fast", wallMs: 1, exit: 75 }).sig, "cargo test sim --profile=fast");
  assert.deepEqual(validateRow(r), []);
});

test("validateRow rejects rows that would mislead the router", () => {
  const ok = makeRow({ cmd: "bun test", wallMs: 1000, exit: 0, split: { openMs: 100, syncMs: 200, depsMs: 0, runMs: 700 } });
  assert.deepEqual(validateRow(ok), []);
  assert.match(validateRow({ ...ok, split: { ...ok.split, runMs: 5000 } }).join(), /more than wallMs/);
  assert.match(validateRow({ ...ok, split: { ...ok.split, readyMs: 60, closeMs: 60 } }).join(), /more than wallMs/);
  assert.match(validateRow({ ...ok, exitClass: "ok", exit: 1 }).join(), /exitClass/);
  assert.match(validateRow({ ...ok, cpuUserS: -1 }).join(), /cpuUserS/);
  assert.match(validateRow({ ...ok, sig: null }).join(), /sig/);
  assert.throws(() => appendLedger({ cmd: "", wallMs: 5 }, path.join(tmp, "bad.jsonl")), /sig missing/);
});

test("repoOf maps a git worktree back to its main checkout", () => {
  const main = path.join(tmp, "main");
  const wt = path.join(tmp, "wt", "sub");
  mkdirSync(path.join(main, ".git", "worktrees", "x"), { recursive: true });
  mkdirSync(wt, { recursive: true });
  writeFileSync(path.join(tmp, "wt", ".git"), `gitdir: ${main.replace(/\\/g, "/")}/.git/worktrees/x\n`);
  assert.equal(repoOf(path.join(main)), main);
  assert.equal(repoOf(wt), path.normalize(main));
});

test("readLedger merges v2 rows, shim history and upgraded v1 usage", () => {
  const ledger = path.join(tmp, "ledger.jsonl");
  const history = path.join(tmp, "cmd-history.jsonl");
  const usage = path.join(tmp, "usage.jsonl");
  appendLedger({ ts: "2026-12-08T10:00:00Z", place: "vps", repo: "/srv/ark", cmd: "cargo build --release", wallMs: 2800, cpuUserS: 20, cpuKernelS: 2, exit: 0, split: { openMs: 50, syncMs: 300, depsMs: 0, runMs: 2400 } }, ledger);
  // A real row the shim wrote on 2026-12-08, as it lands on disk.
  writeFileSync(history, `${JSON.stringify({ v: 2, ts: "2026-12-08T22:15:08.719Z", src: "git-bash-shim", repo: "C:\\Users\\alice\\Projects\\monitor", cwd: "C:\\x", cmd: "sed -n 175,225p pkg/monitor/bans/store.go; sed -n 335,370p pkg/monitor/bans/store.go", wallMs: 123.1, userS: 0.031, kernelS: 0.047, procs: 8, peakRamMb: 25.9, ioReadB: 28612, ioWriteB: 4306, exit: 0, prio: "below_normal", ovUs: 748 })}\nnot json\n`); // public-leak: ok
  writeFileSync(usage, `${JSON.stringify({ t: "2026-12-08T03:43:37.068Z", id: "cj-7a98e6", place: "vps", tier: null, need: "cpu:4g", code: 0, ms: 17995, billedMs: 17995, usd: 0, cu: 0, host: "owner-pc", cmd: "bun run check" })}\n`);
  const rows = readLedger({ ledger, history, usage });
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((r) => r.src), ["usage-v1", "pool", "git-bash-shim"]);
  const shim = rows[2];
  assert.equal(shim.place, "pc");
  assert.equal(shim.sig, "sed #,#p store.go");
  assert.equal(shim.procs, 8);
  assert.ok(Math.abs(shim.ioReadMb - 0.027) < 0.001);
  assert.equal(rows[0].sig, "bun run check");
  assert.equal(rows[0].cpuUserS, null, "v1 never measured CPU; it must stay unknown, not 0");
  for (const r of rows) assert.deepEqual(validateRow(r), []);
});

test("summarize gives p50/p90, parallelism, spawn rate and exit counts per repo, signature and place", () => {
  const mk = (wallMs, cpu, exit = 0, place = "pc") => fromShim({ ts: "2026-12-08T00:00:00Z", repo: "r", cmd: "cargo build --release", wallMs, userS: cpu, kernelS: 0, procs: 20, peakRamMb: 900, exit });
  const rows = [mk(10000, 80), mk(12000, 84), mk(20000, 100), mk(500, 0.2, 101), mk(1, 0, 75), { ...mk(3000, 24), place: "vps" }];
  const [pc, vps] = summarize(rows);
  assert.equal(pc.place, "pc");
  assert.equal(pc.n, 5);
  assert.equal(pc.wallMsP50, 12000, "failed and yielded runs don't count toward timing");
  assert.equal(pc.wallMsP90, 20000);
  assert.equal(pc.cpuSP50, 84);
  assert.equal(pc.parallelism, 7);
  assert.equal(pc.spawnPerS, 1.7);
  assert.deepEqual(pc.exits, { ok: 3, unavailable: 0, yielded: 1, oom: 0, failure: 1 });
  assert.equal(vps.n, 1);
  assert.equal(upgradeV1({ t: "2026-12-08T00:00:00Z", place: "gcp:pool-1 (e2)", code: 69, ms: 5, cmd: "x" }).exitClass, "unavailable");
});

test("predictWall: the L5 speed model", () => {
  const caps = (single, all, cores, write, extra = {}) => ({ cpu: { singleMips: single, allMips: all }, load: { cores, load1: 0, stealPct: 0, ...extra }, disk: { writeMBs: write } });
  const pc = caps(700, 14000, 24, 1000);
  assert.equal(predictWall({ cpuS: 10, parallelism: 1 }, pc, pc), 10, "a serial job on the PC takes its CPU time");
  assert.equal(predictWall({ cpuS: 80, parallelism: 8 }, pc, pc), 80 / 8 + (80 * (7 / 8)) / 8);
  const slowSingle = caps(350, 7000, 24, 1000);
  assert.equal(predictWall({ cpuS: 10, parallelism: 1 }, pc, slowSingle), 20, "half the single-core speed, twice the time");
  const vps = caps(700, 7000, 12, 500, { load1: 6, stealPct: 50 });
  // 3 free cores after load and steal cap the 8-way job.
  assert.ok(predictWall({ cpuS: 80, parallelism: 8, ioS: 2 }, pc, vps) > predictWall({ cpuS: 80, parallelism: 8, ioS: 2 }, pc, pc));
  assert.equal(predictWall({ cpuS: 0, parallelism: 1, ioS: 2 }, pc, vps), 4, "half the disk speed doubles IO time");
});

test("java major version parsing", () => {
  assert.equal(javaMajor('java version "1.8.0_392"'), 8);
  assert.equal(javaMajor('openjdk version "21.0.2" 2024-01-16'), 21);
  assert.equal(javaMajor('openjdk version "25" 2025-09-16'), 25);
  assert.equal(javaMajor("bash: java: command not found"), null);
});

test("steal from two /proc/stat samples", () => {
  const a = parseProcStat("cpu  100 0 50 800 10 0 0 40 0 0\ncpu0 1 2 3");
  const b = parseProcStat("cpu  200 0 100 1600 20 0 0 80 0 0\n");
  assert.equal(stealPct(a, b), 4);
  assert.equal(parseProcStat("no cpu line"), null);
  assert.equal(stealPct(a, a), null);
});

test("capability probe smoke: short, light and sane", async () => {
  const single = singleCore(40);
  const multi = await allCore(40, 2);
  // Under heavy parallel test load the 40 ms worker window can be preempted by the OS scheduler, so assert sanity, not wall-clock speedup.
  assert.ok(Number.isFinite(single) && single > 0 && Number.isFinite(multi) && multi > 0, `single ${single}, two threads ${multi}`);
  const d = disk({ mb: 2, dir: tmp, syncs: 3 });
  assert.ok(d.writeMBs > 0 && d.readMBs > 0 && d.fsyncPerS > 0);
  const tools = await toolchains(["node", "no-such-tool-xyz"]);
  assert.equal(tools.node, process.versions.node);
  assert.equal(tools["no-such-tool-xyz"], null);
});

const ps1 = path.join(here, "..", "compute", "setup-defender-or-devdrive.ps1");
const runPs1 = (...args) => spawnSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps1, ...args], { encoding: "utf8" });
const exclusions = () => execFileSync("powershell", ["-NoProfile", "-Command", "$p = Get-MpPreference; ($p.ExclusionPath + $p.ExclusionProcess) -join '|'"], { encoding: "utf8" });

on_os_windows.gate(test)("Defender setup: dry run changes nothing and lists legacy cleanup candidates", () => {
  const r = runPs1("-Json");
  if (r.status === 69) return; // Defender isn't the active antivirus on this machine.
  assert.equal(r.status, 0, r.stderr);
  const plan = JSON.parse(r.stdout);
  assert.equal(plan.apply, false);
  assert.match(plan.note, /Dry run: nothing changed/);
  assert.ok(plan.steps.some((s) => s.action === "check process" && s.target === "cargo.exe"));
  assert.ok(!plan.steps.some((s) => /\\(node|bun|python|powershell)\.exe$/i.test(s.target) || /^(node|bun|python)\.exe$/i.test(s.target)), "interpreters stay scanned");
  assert.ok(plan.steps.some(s => s.target.endsWith("\\.t3")));
  assert.ok(plan.steps.every(s => s.action.startsWith("check ")));
  assert.doesNotMatch(readFileSync(ps1, "utf8"), /(?:Add|Set)-MpPreference/i);
  const dd = runPs1("-Mode", "devdrive", "-Json");
  assert.ok([0, 69].includes(dd.status), dd.stderr);
});

on_os_windows_unelevated.gate(test)("Defender setup: -Apply refuses without admin and never elevates", () => {
  let before = null;
  try { before = exclusions(); } catch {} // reading exclusions needs admin on some builds; then compare nothing
  const blocked = runPs1("-Apply", "-Json");
  if (blocked.status === 69) return;
  assert.equal(blocked.status, 2);
  assert.match(JSON.parse(blocked.stdout).note, /Creating exclusions is disabled/);
  const r = runPs1("-Apply", "-Undo", "-Json");
  if (r.status === 69) return;
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(JSON.parse(r.stdout).note, /never asks for elevation/);
  if (before !== null) assert.equal(exclusions(), before);
  assert.ok(!/Start-Process[^\n]*RunAs|-Verb\s+RunAs/i.test(readFileSync(ps1, "utf8")), "the script must not self-elevate");
});
