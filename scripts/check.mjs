#!/usr/bin/env node
// compute check: this PC. The hook keeps `bun run check` here like `node scripts/check.mjs`: its display, Job Object
// and Git Bash tests hold only on this PC, and it places its Linux-only tests itself (below), so no run of it lies.
// Every check this repo has, in one run: `node scripts/check.mjs [--with-vps] [--here-only] [--not-run-json <file>]` builds pc-probe and win-supervise, runs the Node and Bun tests, the compute-fleet hub's types/tests/build and privacy audit and doc sync; --with-vps also proves the VPS install is in sync and runs.
//
// Every test that needs a machine says so in one place (tools/premise.mjs). Where its premise does not hold here, the
// test reports "not run"; the check then runs it where the premise holds (`compute run --need <premise>`; --here-only
// skips that) and lists what ran nowhere. Exit 0 only when everything ran and passed; exit 3 "NOT RUN" when all that ran
// passed but something ran on no machine (that is never a pass); a failure exits non-zero as always.
//
// One run says everything: a failed check stage is recorded and the next one still runs (a build or install that
// fails still stops it: what follows needs it), and the end lists every failure with each stage's time. Stopping at
// the first failure hid every stage after it, so one unrelated failure cost a full rerun per stage it hid.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { needFor, parseNotRun } from "../tools/premise.mjs";
import { junitFailuresIn } from "../tools/junit-failures.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const IS_WIN = process.platform === "win32";
const bun = IS_WIN ? "bun.exe" : "bun";
const HERE_ONLY = process.argv.includes("--here-only");
// --not-run-json <file>: the groups that ran on no machine, as { groups: [{ file, premise, missing, names, argv, cwd }] }.
// The door's after-land run on its Linux runner passes it; the door hands the file to the PC's Windows lane.
const NOT_RUN_JSON = (() => {
  const i = process.argv.indexOf("--not-run-json");
  return i >= 0 ? process.argv[i + 1] : null;
})();

/** What ran on no machine: { what, why }. Printed at the end; any entry makes the verdict NOT RUN (exit 3). */
const notRun = [];
/** The not-run groups the Windows PC can still hold (never os=linux/darwin or systemd-user), for --not-run-json. */
const handoff = [];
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
function run(label, cmd, args, cwd = root, env = undefined, { setup = false, junit = null } = {}) {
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
    // The failing tests by name, from the stage's JUnit report: the door keeps only an after-land run's last lines.
    failed.push({ what: label, why: `exit ${e.status ?? e.signal ?? "?"}`, tests: junit ? junitFailuresIn(junit) : [] });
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

/** Test names as one regex of letters, digits and spaces (any other character matches any one): nothing to quote. */
const namePattern = (names) => [...names].map((n) => n.replace(/[^A-Za-z0-9 ]/g, ".")).join("|");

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
  const hand = (g) => {
    if (g.premise.split(",").some((w) => ["os=linux", "os=darwin", "systemd-user"].includes(w))) return;
    const pattern = namePattern(g.names);
    const fleetFile = g.file.startsWith("compute-fleet/") ? g.file.slice("compute-fleet/".length) : null;
    const [argv, cwd] = nodeTests.includes(g.file)
      ? [["node", "--test", `--test-name-pattern=${pattern}`, g.file], ""]
      : fleetFile
        ? [["bun", "run", "test", fleetFile, "-t", pattern], "compute-fleet"]
        : [["bun", "test", "--timeout", "60000", `./${g.file}`, "-t", pattern], ""];
    handoff.push({ file: g.file, premise: g.premise, missing: g.missing, names: [...g.names], argv, cwd });
  };
  const compute = HERE_ONLY ? null : whichCmd("compute");
  for (const g of groups.values()) {
    const what = `${g.file}: ${g.names.size} test(s) needing ${g.premise}`;
    const need = needFor(g.premise.split(","), accepts);
    if (!need) {
      const how = g.missing.includes("owner-desktop") ? "; this check ran on a private compute job desktop, so run it from a terminal on the owner's desktop" : "";
      notRun.push({ what, why: `no pool machine can give ${g.missing.join(", ")} (this PC's own state)${how}` });
      hand(g);
      continue;
    }
    if (!compute) {
      notRun.push({ what, why: HERE_ONLY ? `--here-only: not placed on a machine with ${need}` : `missing ${g.missing.join(", ")} here, and no \`compute\` to place it on a machine with ${need}` });
      hand(g);
      continue;
    }
    const pattern = namePattern(g.names);
    // compute-fleet's tests are vitest, run from the fleet folder like its own check does.
    const runner = nodeTests.includes(g.file)
      ? ["node", "--test", `--test-name-pattern=${pattern}`, g.file]
      : g.file.startsWith("compute-fleet/")
        ? // The placed checkout installs only the root's dependencies; the fleet's own (vitest) come from its lockfile.
          ["bash", "-c", `cd compute-fleet && bun install --frozen-lockfile >/dev/null && bun run test '${g.file.slice("compute-fleet/".length)}' -t '${pattern}'`]
        : // A ./ path: bun runs a file not named *.test.ts (a split body, <name>.tests.ts) only when given as a path.
          ["bun", "test", `./${g.file}`, "-t", pattern];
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
      hand(g);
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
    if (still.length) notRun.push({ what, why: `placed with --need ${need}, but there it still lacked ${[...new Set(still.flatMap((s) => s.missing))].join(", ")}` }), hand(g);
  }
}

if (IS_WIN) {
  run("Build pc-probe.exe", "cmd", ["/c", path.join(root, "tools", "compute", "build.cmd")], root, undefined, { setup: true });
  run("Build pc-sandbox-supervisor.exe", "cmd", ["/c", path.join(root, "tools", "pc-sandbox", "build.cmd")], root, undefined, { setup: true });
  run("Build win-supervise.exe (compute run's Job Object supervisor)", "cmd", ["/c", path.join(root, "tools", "compute-pool", "build-supervise.cmd")], root, undefined, { setup: true });
}
// The root's tear models import @anomaly/tear from the root's own node_modules (it was only the fleet's, so they never ran).
const rootMods = path.join(root, "node_modules", "@anomaly", "tear");
if (!existsSync(rootMods) || statSync(path.join(root, "bun.lock")).mtimeMs > statSync(path.join(root, "node_modules")).mtimeMs) run("Install root dependencies", bun, ["install", "--frozen-lockfile"], root, undefined, { setup: true });
// test:tear needs the fleet-local executable even on a brand-new clone.
const fleet = path.join(root, "compute-fleet");
const lock = path.join(fleet, "bun.lock");
const bin = path.join(fleet, "node_modules", ".bin");
if (!existsSync(bin) || statSync(lock).mtimeMs > statSync(bin).mtimeMs) run("compute-fleet: install dependencies", bun, ["install", "--frozen-lockfile"], fleet, undefined, { setup: true });

const testStateDir = mkdtempSync(path.join(os.tmpdir(), "compute-check-state-"));
const notRunFile = path.join(testStateDir, "not-run.jsonl");
const testEnv = { ...process.env, COMPUTE_STATE_DIR: testStateDir, COMPUTE_ALLOW_REAL_CLOUD: "0", COMPUTE_CHECK_NOT_RUN: notRunFile };
// pc-sandbox's tests are listed on every OS: off Windows its gated tests report not run instead of vanishing.
// Every tracked Bun test file, so a new or split one can never sit unrun (the node list drifted that way). A split file's
// body (<name>.tests.ts, fixtures/part-bun-test.ts) runs through its <name>-<k>of<n>.test.ts stubs.
const bunTests = execFileSync("git", ["ls-files", "tools/*.test.ts"], { cwd: root, encoding: "utf8" }).split("\n").filter(Boolean);
try {
  // One list of Node tests: the `test` script in package.json. A second copy here drifted (six files missing) and
  // conflicted on every merge.
  const nodeTests = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).scripts.test.replace(/^node --test\s+/, "").split(/\s+/).filter(Boolean);
  // A *.test.mjs left off that list never ran (profile.test.mjs sat unrun until 2026-12-14): every tracked one must be on it.
  const unlisted = execFileSync("git", ["ls-files", "*.test.mjs"], { cwd: root, encoding: "utf8" }).split("\n").filter((f) => f && !nodeTests.includes(f));
  if (unlisted.length) {
    console.error(`==> Node test files not in package.json's test script, so they never run:\n  ${unlisted.join("\n  ")}\n  add them to "scripts.test"`);
    process.exit(1);
  }
  const nodeJunit = path.join(testStateDir, "node-junit.xml");
  run(`Node tests: the ${nodeTests.length} files of the package.json test script`, process.execPath, ["--test", "--test-concurrency=3", "--test-reporter=spec", "--test-reporter-destination=stdout", "--test-reporter=junit", `--test-reporter-destination=${nodeJunit}`, ...nodeTests], root, testEnv, { junit: nodeJunit });
  const bunJunit = path.join(testStateDir, "bun-junit.xml");
  run("Bun tests: smoothness & sandbox bench, compute hook, disk hygiene, server migration, host registry, toolchains, event-driven supervisor, build door, GPU broker, pc-sandbox", bun, ["test", "--timeout", "60000", "--reporter=junit", `--reporter-outfile=${bunJunit}`, ...bunTests], root, testEnv, { junit: bunJunit });
  run("Tear concurrency models", path.join(root, "node_modules", ".bin", IS_WIN ? "tear.exe" : "tear"), ["test", "tools/gpu-broker/gpu-broker.tear.ts", "tools/pc-sandbox/fluid.tear.ts", "tools/compute-pool/pool-state.tear.ts", "--runs", "200"], root, testEnv);
  run("Tear concurrent models (compute-fleet leases & durable queue)", bun, ["run", "test:tear"], path.join(root, "compute-fleet"), testEnv);
  // The fleet's own check keeps its env (its tests set their own state); only the not-run report is added.
  run("compute-fleet: agent bundle, types, tests & build", bun, ["run", "check"], fleet, { ...process.env, COMPUTE_CHECK_NOT_RUN: notRunFile });
  const local = existsSync(notRunFile) ? readFileSync(notRunFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  await placeNotRun(local, nodeTests);
} finally {
  rmSync(testStateDir, { recursive: true, force: true });
}

// The command spec is the one source of the CLI, `compute help all`, the MCP server and docs/cli.md: its types must hold
// against the hub's own (RoutingPolicy, NodeLimits, NodeHardware), and the docs must be what it generates.
run("compute-api: typed command spec checks against the hub's types", process.execPath, [path.join(fleet, "node_modules", "typescript", "bin", "tsc"), "-p", "tools/compute-api"]);
run("compute-api: docs/cli.md matches the command spec", process.execPath, ["tools/compute-api/docs.ts", "--check"]);


run("Public open-source leak audit", process.execPath, ["scripts/public-audit.mjs"]);
// A rented box that is not renewed is left inside its exit window (hosts.json cancelDate; 48 h to 24 h before its term
// ends): not earlier (its paid compute is free until then), and nothing may point at it later. Its jobs live in this
// PC's config, so the stage runs only here.
if (IS_WIN) run("Retired hosts: a box going away is left inside its exit window, not early and not late", process.execPath, ["tools/compute-pool/retired-hosts.mjs"]);
// A door runner under its disk floor stops every repo's door; `door prune` keeps it over, and this says when it can't.
if (IS_WIN) run("Disk floor: every ssh door runner has 40 GB free", process.execPath, ["tools/compute-pool/box-floor.mjs", "--door-runners"]);



if (process.argv.includes("--with-vps")) run("VPS compute in sync and runs", process.execPath, ["tools/compute-pool/vps.mjs"]);

if (NOT_RUN_JSON) writeFileSync(path.resolve(NOT_RUN_JSON), `${JSON.stringify({ groups: handoff }, null, 2)}\n`);

const secs = (ms) => `${(ms / 1000).toFixed(1).padStart(6)} s`;
console.log(`\nStage times (${secs(performance.now() - tStart).trim()} in all):`);
for (const st of stages) console.log(`  ${secs(st.ms)}  ${st.ok ? "ok  " : "FAIL"}  ${st.what}`);
if (failed.length) {
  console.log(`\nFAILED (${failed.length}):`);
  for (const f of failed) {
    console.log(`  - ${f.what}: ${f.why}`);
    const t = f.tests ?? [];
    for (const { name, why } of t.slice(0, 12)) console.log(`      failed: ${name}${why ? `\n        why: ${why}` : ""}`);
    if (t.length > 12) console.log(`      ... and ${t.length - 12} more`);
  }
  if (notRun.length) for (const n of notRun) console.log(`  - not run: ${n.what}: ${n.why}`);
  process.exit(1);
}
if (notRun.length) {
  console.log(`\nNOT RUN (${notRun.length}): everything that ran passed, but these ran on no machine, so this is not a pass:`);
  for (const n of notRun) console.log(`  - ${n.what}: ${n.why}`);
  process.exit(3);
}
console.log("ALL COMPUTE CHECKS PASSED.");
