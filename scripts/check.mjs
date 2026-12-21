#!/usr/bin/env node
// compute check: this PC. The hook keeps `bun run check` here like `node scripts/check.mjs`: its display, Job Object
// and Git Bash tests hold only on this PC, and it places its Linux-only tests itself (below), so no run of it lies.
//   node scripts/check.mjs [--here-only] [--with-vps]   the landing gate: the checks what changed touches (scripts/affected.mjs)
//   node scripts/check.mjs --full [--here-only]          every check: all tests, both type checks, the hub build
//   node scripts/check.mjs --sweep                       --full of trunk on a Linux pool box (off this PC); records the verdict
// The landing gate (`bun run check`) runs the tests, tear models and type checks whose files reach a changed one, plus
// the privacy audit and the test-list guard every time; on a pass it starts the sweep of trunk in the background when
// trunk's commit has none yet, and it prints the last sweep that failed. The owner's call (2026-12-20): a gate that pinned the
// PC for 10 minutes is no gate; the whole sweep never blocks a worker and never runs here.
//
// Every test that needs a machine says so in one place (tools/premise.mjs). Where its premise does not hold here, the
// test reports "not run"; the check then runs it where the premise holds (`compute run --need <premise>`; --here-only
// skips that) and lists what ran nowhere. Exit 0 only when everything ran and passed; exit 3 "NOT RUN" when all that ran
// passed but something ran on no machine (that is never a pass); a failure exits non-zero as always.
//
// One run says everything: a failed check stage is recorded and the next one still runs (a build or install that
// fails still stops it: what follows needs it), and the end lists every failure with each stage's time. Stopping at
// the first failure hid every stage after it, so one unrelated failure cost a full rerun per stage it hid.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { needFor, parseNotRun } from "../tools/premise.mjs";
import { HELPERS, staleness } from "../tools/native.mjs";
import { affected, changedFiles, repoFiles, repoGraph, touches } from "./affected.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const IS_WIN = process.platform === "win32";
const bun = IS_WIN ? "bun.exe" : "bun";
const HERE_ONLY = process.argv.includes("--here-only");

/** What ran on no machine: { what, why }. Printed at the end; any entry makes the verdict NOT RUN (exit 3). */
const notRun = [];
/** Check stages that failed: { what, why }. Printed at the end; any entry fails the check (exit 1). */
const failed = [];
/** Every stage's wall time, printed at the end: { what, ms, ok }. */
const stages = [];
const tStart = performance.now();

/**
 * The program `name` resolves to, or null. On Windows, the runnable file `where` lists (.exe or .cmd), never a guessed
 * extension: `tear` installs as tear.exe, and the old `${name}.cmd` guess ran a tear.cmd that does not exist.
 */
function whichCmd(name) {
  const r = spawnSync(IS_WIN ? "where" : "which", [name], { encoding: "utf8", windowsHide: true });
  if (r.status !== 0) return null;
  const hits = r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!IS_WIN) return hits[0] ?? null;
  const first = hits.find((h) => /\.(?:exe|cmd)$/i.test(h));
  // where.exe can list the compatibility shim before its native sibling.
  // Preserve PATH precedence when other installations also exist.
  if (first && name === "compute" && /\.cmd$/i.test(first)) {
    const native = first.replace(/\.cmd$/i, ".exe");
    if (existsSync(native)) return native;
  }
  return first ?? null;
}
/**
 * Runs one stage. A failing check stage is recorded and the check goes on; a failing `setup` stage (a build or an
 * install the rest needs) stops it at once.
 */
function run(label, cmd, args, cwd = root, env = undefined, { setup = false } = {}) {
  console.log(`==> ${label}`);
  // A Windows .cmd shim needs cmd.exe; going through it explicitly keeps each argument quoted.
  if (IS_WIN && /\.cmd$/i.test(cmd)) [cmd, args] = ["cmd", ["/d", "/s", "/c", cmd, ...args]];
  const t = performance.now();
  try {
    execFileSync(cmd, args, { cwd, stdio: "inherit", ...(env ? { env } : {}) });
    stages.push({ what: label, ms: performance.now() - t, ok: true });
  } catch (e) {
    stages.push({ what: label, ms: performance.now() - t, ok: false });
    if (setup) throw e;
    failed.push({ what: label, why: `exit ${e.status ?? e.signal ?? "?"}` });
    console.error(`==> FAILED: ${label} (exit ${e.status ?? e.signal ?? "?"}); going on with the other stages`);
  }
}

/** Which need words `compute run --need` knows (place.mjs parseNeed); `display` arrives with S3's vocabulary. */
async function needWords() {
  try {
    const { parseNeed } = await import("../tools/compute-pool/place.mjs");
    return (w) => {
      try {
        parseNeed(w);
        return true;
      } catch {
        return false;
      }
    };
  } catch {
    return () => false;
  }
}

/**
 * Runs each test that reported "not run" here on a machine where its premise holds: one `compute run --need` per
 * (file, premise), only that file's gated tests (by name). A placed run that fails is a failure; one no machine can
 * take (no compute here, exit 69/75/127, or still "not run" there) is NOT RUN.
 */
async function placeNotRun(records, nodeTests) {
  if (!records.length) return;
  const groups = new Map();
  for (const r of records) {
    const k = `${r.file}\0${r.premise}`;
    if (!groups.has(k)) groups.set(k, { file: r.file, premise: r.premise, missing: r.missing, names: new Set() });
    groups.get(k).names.add(r.name);
  }
  const accepts = await needWords();
  const compute = HERE_ONLY ? null : whichCmd("compute");
  for (const g of groups.values()) {
    const what = `${g.file}: ${g.names.size} test(s) needing ${g.premise}`;
    const need = needFor(g.premise.split(","), accepts);
    if (!need) {
      const how = g.missing.includes("owner-desktop") ? "; this check ran on a private compute job desktop, so run it from a terminal on the owner's desktop" : "";
      notRun.push({ what, why: `no pool machine can give ${g.missing.join(", ")} (this PC's own state)${how}` });
      continue;
    }
    if (!compute) {
      notRun.push({ what, why: HERE_ONLY ? `--here-only: not placed on a machine with ${need}` : `missing ${g.missing.join(", ")} here, and no \`compute\` to place it on a machine with ${need}` });
      continue;
    }
    // Names become a regex of letters, digits and spaces (any other character matches any character): nothing to quote.
    const pattern = [...g.names].map((n) => n.replace(/[^A-Za-z0-9 ]/g, ".")).join("|");
    // compute-fleet's tests are vitest, run from the fleet folder like its own check does.
    const runner = nodeTests.includes(g.file)
      ? ["node", "--test", `--test-name-pattern=${pattern}`, g.file]
      : g.file.startsWith("compute-fleet/")
        ? // The placed checkout installs only the root's dependencies; the fleet's own (vitest) come from its lockfile.
          ["bash", "-c", `cd compute-fleet && bun install --frozen-lockfile >/dev/null && bun run test '${g.file.slice("compute-fleet/".length)}' -t '${pattern}'`]
        : ["bun", "test", g.file, "-t", pattern];
    // The placed run gets its own state dir in the job's checkout, never the machine's real compute state.
    const args = ["run", "--need", need, "--", "env", "COMPUTE_ALLOW_REAL_CLOUD=0", "COMPUTE_STATE_DIR=.compute-check-state", ...runner];
    console.log(`==> Placing ${what} (missing ${g.missing.join(", ")} here): compute run --need ${need} -- ${runner.slice(0, 2).join(" ")} ${g.file}`);
    let [cmd, argv] = [compute, args];
    if (IS_WIN && /\.cmd$/i.test(cmd)) [cmd, argv] = ["cmd", ["/d", "/s", "/c", cmd, ...args]];
    const t = performance.now();
    const r = spawnSync(cmd, argv, { cwd: root, encoding: "utf8", maxBuffer: 1 << 28, windowsHide: true });
    stages.push({ what: `placed: ${what}`, ms: performance.now() - t, ok: r.status === 0 });
    process.stdout.write(r.stdout ?? "");
    process.stderr.write(r.stderr ?? "");
    if ([69, 75, 127].includes(r.status ?? -1)) {
      notRun.push({ what, why: `no machine with ${need} could run it (compute exit ${r.status})` });
      continue;
    }
    if (r.status !== 0) {
      console.error(`FAILED where its premise holds: ${what} (exit ${r.status})`);
      failed.push({ what: `placed with --need ${need}: ${what}`, why: `exit ${r.status}` });
      continue;
    }
    // Only the tests sent there count: the placed file also reports its other premises (the Windows tests this machine
    // already ran) as not run, which says nothing about the ones placed.
    const still = parseNotRun(`${r.stdout ?? ""}${r.stderr ?? ""}`).filter((s) => g.names.has(s.name));
    if (still.length) notRun.push({ what, why: `placed with --need ${need}, but there it still lacked ${[...new Set(still.flatMap((s) => s.missing))].join(", ")}` });
  }
}

const FULL = process.argv.includes("--full");
const nodeTests = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).scripts.test.replace(/^node --test\s+/, "").split(/\s+/).filter(Boolean);
// pc-sandbox's tests are listed on every OS: off Windows its gated tests report not run instead of vanishing.
const bunTests = ["tools/compute/smoothness-bench.test.ts", "tools/compute/sandbox-bench.test.ts", "tools/compute-pool/hook.test.ts", "tools/compute-pool/disk-hygiene.test.ts", "tools/compute-pool/migrate.test.ts", "tools/compute-pool/hosts.test.ts", "tools/compute-pool/toolchains.test.ts", "tools/compute-pool/supervise.test.ts", "tools/compute-pool/door.test.ts", "tools/gpu-broker/gpu-broker.test.ts", "tools/pc-sandbox/pc-sandbox.test.ts"];
const tearModels = ["tools/gpu-broker/gpu-broker.tear.ts", "tools/pc-sandbox/fluid.tear.ts", "tools/compute-pool/pool-state.tear.ts"];
const fleetTear = ["compute-fleet/shared/lease.tear.ts", "compute-fleet/shared/queue.tear.ts"];
const fleet = path.join(root, "compute-fleet");

if (process.argv.includes("--sweep")) process.exit(await sweep());

// A *.test.mjs left off package.json's test list never ran (profile.test.mjs sat unrun until 2026-12-14): every tracked one must be on it.
const unlisted = execFileSync("git", ["ls-files", "*.test.mjs"], { cwd: root, encoding: "utf8" }).split("\n").filter((f) => f && !nodeTests.includes(f));
if (unlisted.length) {
  console.error(`==> Node test files not in package.json's test script, so they never run:\n  ${unlisted.join("\n  ")}\n  add them to "scripts.test"`);
  process.exit(1);
}

/** What this run checks: everything (--full), or what the changed files reach. */
const plan = FULL ? fullPlan() : changedPlan();
if (process.argv.includes("--plan")) {
  console.log(JSON.stringify(plan, null, 2));
  process.exit(0);
}

const supervisorStale = () => {
  const exe = path.join(root, "tools", "pc-sandbox", "pc-sandbox-supervisor.exe");
  return !existsSync(exe) || statSync(exe).mtimeMs < statSync(path.join(root, "tools", "pc-sandbox", "supervisor.cs")).mtimeMs;
};
// Native helpers rebuild only when stale (a source is newer than the exe), so a warm run spawns no compiler.
if (IS_WIN) {
  if (staleness("pc-probe")) run("Build pc-probe.exe", "cmd", ["/c", path.join(root, "tools", "compute", "build.cmd")], root, undefined, { setup: true });
  if (supervisorStale()) run("Build pc-sandbox-supervisor.exe", "cmd", ["/c", path.join(root, "tools", "pc-sandbox", "build.cmd")], root, undefined, { setup: true });
  if (staleness("win-supervise")) run("Build win-supervise.exe (compute run's Job Object supervisor)", "cmd", ["/c", path.join(root, "tools", "compute-pool", "build-supervise.cmd")], root, undefined, { setup: true });
}
// The root's tear models import @anomaly/tear from the root's own node_modules (it was only the fleet's, so they never ran).
const rootMods = path.join(root, "node_modules", "@anomaly", "tear");
if (!existsSync(rootMods) || statSync(path.join(root, "bun.lock")).mtimeMs > statSync(path.join(root, "node_modules")).mtimeMs) run("Install root dependencies", bun, ["install", "--frozen-lockfile"], root, undefined, { setup: true });
// test:tear needs the fleet-local executable even on a brand-new clone.
const lock = path.join(fleet, "bun.lock");
const bin = path.join(fleet, "node_modules", ".bin");
if (!existsSync(bin) || statSync(lock).mtimeMs > statSync(bin).mtimeMs) run("compute-fleet: install dependencies", bun, ["install", "--frozen-lockfile"], fleet, undefined, { setup: true });

const testStateDir = mkdtempSync(path.join(os.tmpdir(), "compute-check-state-"));
const notRunFile = path.join(testStateDir, "not-run.jsonl");
const testEnv = { ...process.env, COMPUTE_STATE_DIR: testStateDir, COMPUTE_ALLOW_REAL_CLOUD: "0", COMPUTE_CHECK_NOT_RUN: notRunFile };
const tsc = path.join(fleet, "node_modules", "typescript", "bin", "tsc");
/** Per-checkout incremental type-check state in this worktree's git dir: a warm type check re-reads only what changed. */
const tsState = (name) => {
  const dir = path.resolve(root, execFileSync("git", ["rev-parse", "--git-dir"], { cwd: root, encoding: "utf8" }).trim(), "compute-check");
  mkdirSync(dir, { recursive: true });
  return ["--incremental", "--tsBuildInfoFile", path.join(dir, `${name}.tsbuildinfo`)];
};
try {
  if (plan.node.length) run(`Node tests: ${plan.node.length} of the ${nodeTests.length} files of the package.json test script`, process.execPath, ["--test", "--test-concurrency=3", ...plan.node], root, testEnv);
  if (plan.bun.length) run(`Bun tests: ${plan.bun.length} of ${bunTests.length} files`, bun, ["test", "--timeout", "60000", ...plan.bun], root, testEnv);
  if (plan.tear.length) run("Tear concurrency models", path.join(root, "node_modules", ".bin", IS_WIN ? "tear.exe" : "tear"), ["test", ...plan.tear, "--runs", "200"], root, testEnv);
  if (plan.fleetTear) run("Tear concurrent models (compute-fleet leases & durable queue)", bun, ["run", "test:tear"], fleet, testEnv);
  if (FULL) {
    // The fleet's own check keeps its env (its tests set their own state); only the not-run report is added.
    run("compute-fleet: agent bundle, types, tests & build", bun, ["run", "check"], fleet, { ...process.env, COMPUTE_CHECK_NOT_RUN: notRunFile });
  } else {
    if (plan.fleetTypes) {
      run("compute-fleet: agent bundle", process.execPath, ["scripts/bundle-agent.mjs"], fleet);
      run("compute-fleet: types", process.execPath, [tsc, "--noEmit", ...tsState("fleet")], fleet);
    }
    if (plan.fleetTests.length) run(`compute-fleet: ${plan.fleetTests.length} test file(s)`, bun, ["run", "test", ...plan.fleetTests.map((f) => f.slice("compute-fleet/".length))], fleet, { ...process.env, COMPUTE_CHECK_NOT_RUN: notRunFile });
  }
  const local = existsSync(notRunFile) ? readFileSync(notRunFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  await placeNotRun(local, nodeTests);
} finally {
  rmSync(testStateDir, { recursive: true, force: true });
}

// The command spec is the one source of the CLI, `compute help all`, the MCP server and docs/cli.md: its types must hold
// against the hub's own (RoutingPolicy, NodeLimits, NodeHardware), and the docs must be what it generates.
if (plan.apiTypes) run("compute-api: typed command spec checks against the hub's types", process.execPath, [tsc, "-p", "tools/compute-api", ...(FULL ? [] : tsState("compute-api"))]);
if (plan.apiDocs) run("compute-api: docs/cli.md matches the command spec", process.execPath, ["tools/compute-api/docs.ts", "--check"]);

run("Public open-source leak audit", process.execPath, ["scripts/public-audit.mjs"]);

if (process.argv.includes("--with-vps")) run("VPS compute in sync and runs", process.execPath, ["tools/compute-pool/vps.mjs"]);

const secs = (ms) => `${(ms / 1000).toFixed(1).padStart(6)} s`;
console.log(`\nStage times (${secs(performance.now() - tStart).trim()} in all):`);
for (const st of stages) console.log(`  ${secs(st.ms)}  ${st.ok ? "ok  " : "FAIL"}  ${st.what}`);
if (!FULL) lastSweep();
if (failed.length) {
  console.log(`\nFAILED (${failed.length}):`);
  for (const f of failed) console.log(`  - ${f.what}: ${f.why}`);
  if (notRun.length) for (const n of notRun) console.log(`  - not run: ${n.what}: ${n.why}`);
  process.exit(1);
}
if (notRun.length) {
  console.log(`\nNOT RUN (${notRun.length}): everything that ran passed, but these ran on no machine, so this is not a pass:`);
  for (const n of notRun) console.log(`  - ${n.what}: ${n.why}`);
  process.exit(3);
}
if (!FULL) startSweep();
console.log(FULL ? "ALL COMPUTE CHECKS PASSED." : "LANDING GATE PASSED: every check the changed files reach ran and passed.");

function fullPlan() {
  return { node: nodeTests, bun: bunTests, tear: tearModels, fleetTear: true, fleetTypes: true, fleetTests: [], apiTypes: true, apiDocs: true };
}

/** The checks the changed files reach (scripts/affected.mjs), printed with what changed. */
function changedPlan() {
  const { base, files: changed } = changedFiles(root);
  const files = repoFiles(root);
  const present = new Set(files);
  // A deleted file stays a node: whatever named it must now be checked against its absence.
  const nodes = [...files, ...changed.filter((f) => !present.has(f))];
  const extra = Object.fromEntries(Object.values(HELPERS).map((h) => [h.exe, h.sources]));
  // Generated and git-ignored: the hub imports it, scripts/bundle-agent.mjs writes it from the files it names.
  extra["compute-fleet/worker/agent-bundle.ts"] = ["compute-fleet/scripts/bundle-agent.mjs"];
  const graph = repoGraph(root, nodes, extra);
  const fleetTypeRoots = files.filter((f) => /^compute-fleet\/(?:src|worker|shared)\//.test(f) || ["compute-fleet/vite.config.ts", "compute-fleet/alchemy.run.ts", "compute-fleet/tsconfig.json", "compute-fleet/package.json", "compute-fleet/bun.lock", "compute-fleet/scripts/bundle-agent.mjs"].includes(f));
  const fleetTests = files.filter((f) => /^compute-fleet\/.*\.test\.tsx?$/.test(f));
  const apiRoots = files.filter((f) => /^tools\/compute-api\/[^/]+\.(?:ts|json)$/.test(f));
  const p = {
    node: affected(graph, nodeTests, changed),
    bun: affected(graph, bunTests, changed),
    // The root manifest and lockfile pin @anomaly/tear, which only the tear models load.
    tear: changed.some((f) => f === "package.json" || f === "bun.lock") ? tearModels : affected(graph, tearModels, changed),
    fleetTear: touches(graph, fleetTear, changed),
    fleetTypes: touches(graph, fleetTypeRoots, changed),
    fleetTests: affected(graph, fleetTests, changed),
    apiTypes: touches(graph, apiRoots, changed),
    apiDocs: touches(graph, ["tools/compute-api/docs.ts", "docs/cli.md"], changed),
  };
  const n = p.node.length + p.bun.length + p.tear.length + p.fleetTests.length + [p.fleetTear, p.fleetTypes, p.apiTypes, p.apiDocs].filter(Boolean).length;
  console.log(`==> Landing gate: ${changed.length} file(s) changed since ${base.slice(0, 8)}; ${n} check(s) reach them (all of them: --full; off this PC: --sweep)`);
  for (const f of changed.slice(0, 20)) console.log(`    ${f}`);
  if (changed.length > 20) console.log(`    ... and ${changed.length - 20} more`);
  return p;
}

/** The git dir every worktree of this repo shares: sweep records live there, one per trunk commit. */
function sweepDir() {
  const dir = path.resolve(root, execFileSync("git", ["rev-parse", "--git-common-dir"], { cwd: root, encoding: "utf8" }).trim(), "compute-sweep");
  mkdirSync(dir, { recursive: true });
  return dir;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

/** Prints the newest sweep record: a failed or partly-not-run sweep of trunk is news for whoever lands next. */
function lastSweep() {
  try {
    const dir = sweepDir();
    const recs = readdirSync(dir).filter((f) => /^[0-9a-f]{40}\.json$/.test(f)).map((f) => JSON.parse(readFileSync(path.join(dir, f), "utf8"))).sort((a, b) => (a.at < b.at ? 1 : -1));
    const last = recs[0];
    if (!last) return console.log("\nFull sweep: none recorded yet (`node scripts/check.mjs --sweep`).");
    const verdict = last.exit === 0 ? "passed" : last.exit === 3 ? "NOT RUN in part" : "FAILED";
    console.log(`\nLast full sweep: trunk ${last.sha.slice(0, 8)} ${verdict} on ${last.where} at ${last.at} (${Math.round(last.seconds)} s)${last.exit === 0 ? "" : `; log: ${last.log}`}`);
  } catch {}
}

/** Starts the off-PC sweep of trunk in the background when trunk's commit has no record and none is running. */
function startSweep() {
  if (process.env.COMPUTE_CHECK_NO_SWEEP === "1" || process.env.COMPUTE_JOB_ID || HERE_ONLY) return;
  try {
    const sha = execFileSync("git", ["rev-parse", "origin/main"], { cwd: root, encoding: "utf8" }).trim();
    const dir = sweepDir();
    if (existsSync(path.join(dir, `${sha}.json`))) return;
    const lockFile = path.join(dir, "running.json");
    if (existsSync(lockFile) && alive(JSON.parse(readFileSync(lockFile, "utf8")).pid)) return;
    const child = spawn(process.execPath, [path.join(root, "scripts", "check.mjs"), "--sweep"], { cwd: root, detached: true, stdio: "ignore", windowsHide: true });
    child.unref();
    console.log(`Full sweep of trunk ${sha.slice(0, 8)} started off this PC (pid ${child.pid}); the next check prints its verdict.`);
  } catch (e) {
    console.log(`Full sweep not started: ${e.message}`);
  }
}

/**
 * The whole sweep of trunk on a Linux pool box: a clean worktree at origin/main (no other worker's edits), then
 * `compute run --need os=linux -- node scripts/check.mjs --full` (the os need overrides this script's PC mark). Its
 * Windows-premise tests are placed back on this PC by that run: no other machine has Windows. Writes
 * <git-common-dir>/compute-sweep/<sha>.json and .log; exits with the sweep's code.
 */
async function sweep() {
  const dir = sweepDir();
  const lockFile = path.join(dir, "running.json");
  if (existsSync(lockFile) && alive(JSON.parse(readFileSync(lockFile, "utf8")).pid)) {
    console.log(`A sweep is already running: ${readFileSync(lockFile, "utf8")}`);
    return 0;
  }
  spawnSync("git", ["fetch", "-q", "origin", "main"], { cwd: root, windowsHide: true });
  const sha = execFileSync("git", ["rev-parse", "origin/main"], { cwd: root, encoding: "utf8" }).trim();
  writeFileSync(lockFile, JSON.stringify({ pid: process.pid, sha, at: new Date().toISOString() }));
  const log = path.join(dir, `${sha}.log`);
  const wt = mkdtempSync(path.join(os.tmpdir(), "compute-sweep-"));
  const t = performance.now();
  let exit = 1;
  try {
    // No hooks: the worktree's dependency install would run on this PC; the box installs its own.
    const empty = mkdtempSync(path.join(os.tmpdir(), "compute-nohooks-"));
    execFileSync("git", ["-c", `core.hooksPath=${empty}`, "worktree", "add", "--force", "--detach", wt, sha], { cwd: root, stdio: "ignore", windowsHide: true });
    rmSync(empty, { recursive: true, force: true });
    const compute = whichCmd("compute");
    if (!compute) throw new Error("no `compute` on PATH to place the sweep");
    let [cmd, argv] = [compute, ["run", "--need", "os=linux", "--", "node", "scripts/check.mjs", "--full"]];
    if (IS_WIN && /\.cmd$/i.test(cmd)) [cmd, argv] = ["cmd", ["/d", "/s", "/c", cmd, ...argv]];
    const r = spawnSync(cmd, argv, { cwd: wt, encoding: "utf8", maxBuffer: 1 << 28, windowsHide: true });
    writeFileSync(log, `${r.stdout ?? ""}${r.stderr ?? ""}${r.error ? `\n${r.error.message}` : ""}`);
    exit = r.status ?? 1;
  } catch (e) {
    writeFileSync(log, String(e.stack ?? e));
  } finally {
    spawnSync("git", ["worktree", "remove", "--force", wt], { cwd: root, windowsHide: true });
    rmSync(wt, { recursive: true, force: true });
    rmSync(lockFile, { force: true });
  }
  const rec = { sha, exit, where: "a Linux pool box (compute run --need os=linux)", at: new Date().toISOString(), seconds: (performance.now() - t) / 1000, log };
  writeFileSync(path.join(dir, `${sha}.json`), JSON.stringify(rec, null, 2));
  console.log(`Full sweep of ${sha.slice(0, 8)}: exit ${exit}; log ${log}`);
  return exit;
}
