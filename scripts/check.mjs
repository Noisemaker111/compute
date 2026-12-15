#!/usr/bin/env node
// 4thwall check: this PC. The hook keeps `bun run check` here like `node scripts/check.mjs`: its display, Job Object
// and Git Bash tests hold only on this PC, and it places its Linux-only tests itself (below), so no run of it lies.
// Every check this repo has, in one run: `node scripts/check.mjs [--with-vps] [--here-only]` builds pc-probe and win-supervise, runs the Node and Bun tests, the compute-fleet hub's types/tests/build and UI audit, public-audit leak gate, vendored-copy drift and doc sync; --with-vps also proves the VPS install is in sync and runs.
//
// Every test that needs a machine says so in one place (tools/premise.mjs). Where its premise does not hold here, the
// test reports "not run"; the check then runs it where the premise holds (`compute run --need <premise>`; --here-only
// skips that) and lists what ran nowhere. Exit 0 only when everything ran and passed; exit 3 "NOT RUN" when all that ran
// passed but something ran on no machine (that is never a pass); a failure exits non-zero as always.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { needFor, parseNotRun } from "../tools/premise.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const IS_WIN = process.platform === "win32";
const bun = IS_WIN ? "bun.exe" : "bun";
const HERE_ONLY = process.argv.includes("--here-only");

/** What ran on no machine: { what, why }. Printed at the end; any entry makes the verdict NOT RUN (exit 3). */
const notRun = [];

/**
 * The program `name` resolves to, or null. On Windows, the runnable file `where` lists (.exe or .cmd), never a guessed
 * extension: `tear` installs as tear.exe, and the old `${name}.cmd` guess ran a tear.cmd that does not exist.
 */
function whichCmd(name) {
  const r = spawnSync(IS_WIN ? "where" : "which", [name], { encoding: "utf8", windowsHide: true });
  if (r.status !== 0) return null;
  const hits = r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return (IS_WIN ? hits.find((h) => /\.(?:exe|cmd)$/i.test(h)) : hits[0]) ?? null;
}
/** Tools from the maintainer's own toolbox (tear, ui-audit, repo-check): run when installed; when not, NOT RUN (never a pass). */
function runIfInstalled(name, label, args, cwd = root, env = undefined) {
  const exe = whichCmd(name);
  if (!exe) {
    console.log(`==> ${label}: \`${name}\` not installed, NOT RUN`);
    notRun.push({ what: label, why: `\`${name}\` is not installed here` });
    return;
  }
  run(label, exe, args, cwd, env);
}

function run(label, cmd, args, cwd = root, env = undefined) {
  console.log(`==> ${label}`);
  // A Windows .cmd shim needs cmd.exe; going through it explicitly keeps each argument quoted.
  if (IS_WIN && /\.cmd$/i.test(cmd)) [cmd, args] = ["cmd", ["/d", "/s", "/c", cmd, ...args]];
  execFileSync(cmd, args, { cwd, stdio: "inherit", ...(env ? { env } : {}) });
}

/** Vendored copies of 4th Wall's shared helpers: line 1-2 headers differ, the code must not. NOT RUN when ~/4thwall is not on this machine. */
const VENDORED = [
  ["tools/command-family.ts", "tools/command-family.ts", 2],
  ["tools/command-guards.ts", "tools/command-guards.ts", 1],
  ["tools/cli-kit/run.ts", "tools/cli-kit/run.ts", 2],
];
function vendoredDrift() {
  const fourth = path.join(os.homedir(), "4thwall");
  if (!existsSync(fourth)) {
    console.log("==> Vendored copies: ~/4thwall not on this machine, NOT RUN");
    notRun.push({ what: "vendored copies match ~/4thwall", why: "~/4thwall is not on this machine" });
    return;
  }
  console.log("==> Vendored copies match ~/4thwall's canonical ones");
  const body = (f, skip) => readFileSync(f, "utf8").replace(/\r\n/g, "\n").split("\n").slice(skip).join("\n");
  const drift = VENDORED.filter(([mine, theirs, skip]) => body(path.join(root, mine), skip) !== body(path.join(fourth, theirs), skip));
  if (drift.length) {
    for (const [mine, theirs] of drift) console.error(`  ${mine} differs from ~/4thwall/${theirs}: copy the canonical file over (keep this repo's header lines)`);
    process.exit(1);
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
      notRun.push({ what, why: `no pool machine can give ${g.missing.join(", ")} (this PC's own state)` });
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
          ["bash", "-c", `cd compute-fleet && bun install --frozen-lockfile >/dev/null && node node_modules/vitest/vitest.mjs run '${g.file.slice("compute-fleet/".length)}' -t '${pattern}'`]
        : ["bun", "test", g.file, "-t", pattern];
    // The placed run gets its own state dir in the job's checkout, never the machine's real compute state.
    const args = ["run", "--need", need, "--", "env", "COMPUTE_ALLOW_REAL_CLOUD=0", "COMPUTE_STATE_DIR=.compute-check-state", ...runner];
    console.log(`==> Placing ${what} (missing ${g.missing.join(", ")} here): compute run --need ${need} -- ${runner.slice(0, 2).join(" ")} ${g.file}`);
    let [cmd, argv] = [compute, args];
    if (IS_WIN && /\.cmd$/i.test(cmd)) [cmd, argv] = ["cmd", ["/d", "/s", "/c", cmd, ...args]];
    const r = spawnSync(cmd, argv, { cwd: root, encoding: "utf8", maxBuffer: 1 << 28, windowsHide: true });
    process.stdout.write(r.stdout ?? "");
    process.stderr.write(r.stderr ?? "");
    if ([69, 75, 127].includes(r.status ?? -1)) {
      notRun.push({ what, why: `no machine with ${need} could run it (compute exit ${r.status})` });
      continue;
    }
    if (r.status !== 0) {
      console.error(`FAILED where its premise holds: ${what} (exit ${r.status})`);
      process.exit(r.status || 1);
    }
    // Only the tests sent there count: the placed file also reports its other premises (the Windows tests this machine
    // already ran) as not run, which says nothing about the ones placed.
    const still = parseNotRun(`${r.stdout ?? ""}${r.stderr ?? ""}`).filter((s) => g.names.has(s.name));
    if (still.length) notRun.push({ what, why: `placed with --need ${need}, but there it still lacked ${[...new Set(still.flatMap((s) => s.missing))].join(", ")}` });
  }
}

if (IS_WIN) {
  run("Build pc-probe.exe", "cmd", ["/c", path.join(root, "tools", "compute", "build.cmd")]);
  run("Build pc-sandbox-supervisor.exe", "cmd", ["/c", path.join(root, "tools", "pc-sandbox", "build.cmd")]);
  run("Build win-supervise.exe (compute run's Job Object supervisor)", "cmd", ["/c", path.join(root, "tools", "compute-pool", "build-supervise.cmd")]);
}
// The root's tear models import @anomaly/tear from the root's own node_modules (it was only the fleet's, so they never ran).
const rootMods = path.join(root, "node_modules", "@anomaly", "tear");
if (!existsSync(rootMods) || statSync(path.join(root, "bun.lock")).mtimeMs > statSync(path.join(root, "node_modules")).mtimeMs) run("Install root dependencies", bun, ["install", "--frozen-lockfile"]);
// test:tear needs the fleet-local executable even on a brand-new clone.
const fleet = path.join(root, "compute-fleet");
const lock = path.join(fleet, "bun.lock");
const bin = path.join(fleet, "node_modules", ".bin");
if (!existsSync(bin) || statSync(lock).mtimeMs > statSync(bin).mtimeMs) run("compute-fleet: install dependencies", bun, ["install", "--frozen-lockfile"], fleet);

const testStateDir = mkdtempSync(path.join(os.tmpdir(), "compute-check-state-"));
const notRunFile = path.join(testStateDir, "not-run.jsonl");
const testEnv = { ...process.env, COMPUTE_STATE_DIR: testStateDir, COMPUTE_ALLOW_REAL_CLOUD: "0", COMPUTE_CHECK_NOT_RUN: notRunFile };
// pc-sandbox's tests are listed on every OS: off Windows its gated tests report not run instead of vanishing.
const bunTests = ["tools/compute/smoothness-bench.test.ts", "tools/compute/sandbox-bench.test.ts", "tools/compute-pool/hook.test.ts", "tools/compute-pool/disk-hygiene.test.ts", "tools/compute-pool/migrate.test.ts", "tools/compute-pool/hosts.test.ts", "tools/compute-pool/toolchains.test.ts", "tools/compute-pool/supervise.test.ts", "tools/compute-pool/door.test.ts", "tools/gpu-broker/gpu-broker.test.ts", "tools/pc-sandbox/pc-sandbox.test.ts"];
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
  run(`Node tests: the ${nodeTests.length} files of the package.json test script`, process.execPath, ["--test", ...nodeTests], root, testEnv);
  run("Bun tests: smoothness & sandbox bench, compute hook, disk hygiene, server migration, host registry, toolchains, event-driven supervisor, build door, GPU broker, pc-sandbox", bun, ["test", ...bunTests], root, testEnv);
  runIfInstalled("tear", "Tear concurrent models (200 runs each): gpu-broker, pc-sandbox fluid, pool-state", ["test", "tools/gpu-broker/gpu-broker.tear.ts", "tools/pc-sandbox/fluid.tear.ts", "tools/compute-pool/pool-state.tear.ts", "--runs", "200"], root, testEnv);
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
runIfInstalled("ui-audit", "compute-fleet: UI audit", ["compute-fleet"]);

run("Public open-source leak audit", process.execPath, ["scripts/public-audit.mjs"]);
run("Public export tool tests", bun, ["test", "scripts/publish-public.test.ts"]);
vendoredDrift();
runIfInstalled("repo-check", "Repo doc-sync & entrypoint check", ["--docs-only", root]);
if (process.argv.includes("--with-vps")) run("VPS compute in sync and runs", process.execPath, ["tools/compute-pool/vps.mjs"]);
if (notRun.length) {
  console.log(`\nNOT RUN (${notRun.length}): everything that ran passed, but these ran on no machine, so this is not a pass:`);
  for (const n of notRun) console.log(`  - ${n.what}: ${n.why}`);
  process.exit(3);
}
console.log("ALL COMPUTE CHECKS PASSED.");
