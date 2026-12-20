// Repo task proof: discovery precedence, route batching, and the CLI's exit status and shell behavior.
import "./test-env.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseRunArgs } from "../compute.mjs";
import { buildCandidates } from "./place.mjs";
import { windowsBash } from "./remote.mjs";
import { batchShell, buildTaskPlan, discoverTasks, findTaskRoot, runTask } from "./tasks.mjs";

function fixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "compute tasks-"));
  // A job's exited children can hold the dir for a moment on Windows (EPERM).
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function write(root, file, body = "") {
  const dest = path.join(root, file);
  mkdirSync(path.dirname(dest), { recursive: true });
  writeFileSync(dest, typeof body === "string" ? body : JSON.stringify(body));
}

const cli = path.resolve(import.meta.dirname, "../compute.mjs");
function compute(root, ...args) {
  const env = {
    ...process.env, USERPROFILE: root, HOME: root, COMPUTE_HUB_URL: "", COMPUTE_HUB_TOKEN: "",
    COMPUTE_LEDGER_FILE: path.join(root, "ledger.jsonl"), COMPUTE_DECISIONS_FILE: path.join(root, "decisions.jsonl"),
    COMPUTE_USAGE_FILE: path.join(root, "usage.jsonl"), ISSUES_OFF: "1",
  };
  // Use a fixture for the workstation probe. A live game must not change
  // these tiny task-discovery and argument forwarding checks.
  const idle = new URL("./fixtures/idle-workstation.mjs", import.meta.url).href;
  const result = spawnSync(process.execPath, ["--import", idle, cli, ...args], { cwd: root, env, encoding: "utf8", windowsHide: true });
  if (result.error) throw result.error;
  return result;
}

test("starts at the nearest Git root, including a worktree marker, or keeps a non-Git cwd", (t) => {
  const root = fixture(t);
  const nested = path.join(root, "worktree", "packages", "ui");
  mkdirSync(nested, { recursive: true });
  assert.equal(findTaskRoot(nested), nested);
  mkdirSync(path.join(root, ".git"));
  assert.equal(findTaskRoot(nested), root);
  write(root, "worktree/.git", "gitdir: elsewhere\n");
  assert.equal(findTaskRoot(nested), path.join(root, "worktree"));
});

test("discovers check scripts, package scripts, Rust, Go and Python in priority order", (t) => {
  const root = fixture(t);
  const discovered = () => Object.fromEntries(discoverTasks(root));
  assert.deepEqual(discovered(), {});
  write(root, "pyproject.toml");
  assert.deepEqual(discovered(), { check: "pytest", test: "pytest" });
  write(root, "go.mod");
  assert.deepEqual(discovered(), { check: "go test ./...", test: "go test ./...", build: "go build ./..." });
  write(root, "Cargo.toml");
  assert.deepEqual(discovered(), { check: "cargo test --workspace", test: "cargo test --workspace", build: "cargo build --release" });
  write(root, "package.json", { scripts: { check: "tsc", test: "vitest", build: "vite build" } });
  assert.deepEqual(discovered(), { check: "bun run check", test: "bun run test", build: "bun run build" });
  for (const [file, runner] of [["tools/check.mjs", "node"], ["tools/check.ts", "bun"], ["scripts/check.ts", "bun"], ["scripts/check.mjs", "node"]]) {
    write(root, file);
    assert.equal(discovered().check, `${runner} ${file}`);
  }
});

test("merges task sources per name, with compute.json above package.json above discovery", (t) => {
  const root = fixture(t);
  write(root, "Cargo.toml");
  write(root, "package.json", { compute: { tasks: { check: "bun ci.ts", test: ["bun test"], docs: "bun docs.ts" } } });
  write(root, "compute.json", { tasks: { check: { steps: ["cargo check"], need: "cpu:8g" } } });
  assert.deepEqual(Object.fromEntries(discoverTasks(root)), {
    check: { steps: ["cargo check"], need: "cpu:8g" }, test: ["bun test"], build: "cargo build --release", docs: "bun docs.ts",
  });
});

test("six Rust steps share a single job with per-step Cargo targets, env and cwd", async (t) => {
  const root = fixture(t);
  const workspace = "Rust workspace's";
  mkdirSync(path.join(root, workspace, "gpu proofs"), { recursive: true });
  const targets = ["target/core", "target/asset", "target/scene", "target/render", "target/window's $value", "target/proof"];
  write(root, "compute.json", { tasks: { check: { need: "cpu", cwd: workspace, env: { PROFILE: "base" }, steps: targets.map((target, i) => ({
    run: `cargo test -p crate-${i}`,
    env: { CARGO_TARGET_DIR: target, ...(i === 4 ? { PROFILE: "override" } : {}) },
    ...(i === 5 ? { cwd: "gpu proofs" } : {}),
  })) } } });
  const plan = buildTaskPlan(root, discoverTasks(root).get("check"));
  const jobs = [];
  const code = await runTask(root, "check", plan, { noPaid: true, outs: ["reports/*.json", "result.txt"] }, async (argv, task) => {
    jobs.push({ argv, task });
    return 0;
  });
  assert.equal(code, 0);
  assert.equal(jobs.length, 1);
  const job = parseRunArgs(jobs[0].argv);
  assert.equal(job.cwd, root);
  assert.equal(job.noPaid, true);
  assert.deepEqual(job.outs, ["reports/*.json", "result.txt"]);
  assert.deepEqual(jobs[0].task.commands, targets.map((_, i) => `cargo test -p crate-${i}`));
  assert.equal(job.cmdParts.length, 1);
  const bash = process.platform === "win32" ? windowsBash() : "bash";
  assert.ok(bash, "Git Bash is required on Windows");
  // A shell function records each cargo invocation without running six builds.
  const capture = 'cargo() { printf "%s|%s|%s|%s\\n" "$3" "$CARGO_TARGET_DIR" "$PROFILE" "${PWD##*/}"; }';
  const ran = spawnSync(bash, ["-c", `${capture}\n${job.cmdParts[0]}`], { cwd: root, encoding: "utf8", windowsHide: true });
  assert.equal(ran.status, 0, ran.error ?? ran.stderr);
  assert.deepEqual(ran.stdout.trim().split(/\r?\n/), targets.map((target, i) => `crate-${i}|${target}|${i === 4 ? "override" : "base"}|${i === 5 ? "gpu proofs" : workspace}`));
});

test("splits consecutive routes and stops scheduling batches at the first failure", async (t) => {
  const root = fixture(t);
  const task = { need: "cpu", steps: ["cargo build", { run: "cargo test", need: "rtx3070" }, "cargo test --doc"] };
  const plan = buildTaskPlan(root, task);
  assert.deepEqual(plan.map((b) => b.need), ["cpu", "rtx3070", "cpu"]);
  const ran = [];
  const code = await runTask(root, "proof", plan, {}, async (argv) => {
    const route = parseRunArgs(argv).need.text;
    ran.push(route);
    return route === "rtx3070" ? 7 : 0;
  });
  assert.deepEqual(ran, ["cpu", "rtx3070"]);
  assert.equal(code, 7);
  assert.deepEqual(buildTaskPlan(root, task, { here: true, need: "cpu:8g" }).map(({ need, here, cloud, steps }) => [need, here, cloud, steps.length]), [["cpu:8g", true, false, 3]]);
  assert.deepEqual(buildTaskPlan(root, { here: true, steps: task.steps }, { cloud: true }).map(({ need, here, cloud }) => [need, here, cloud]), [["cpu", false, true], ["gpu", false, true], ["cpu", false, true]]);
  assert.deepEqual(buildTaskPlan(root, { here: true, steps: [{ run: "cargo test", cloud: true }] }).map(({ here, cloud }) => [here, cloud]), [[false, true]]);
});

test("only steps before the last pay a subshell fork, and the script behaves exactly as the all-subshell one did", (t) => {
  const root = fixture(t);
  mkdirSync(path.join(root, "sub"));
  const bash = process.platform === "win32" ? windowsBash() : "bash";
  // The script before: every step in its own subshell.
  const allSubshells = (steps) => ["set -e", ...steps.map(({ body }) => `(\n${body}\n)`)].join("\n");
  const cases = [
    ["echo one"],
    ["cd sub && export LEAK=1 && set -o pipefail && echo first", "echo \"${PWD##*/}|${LEAK-unset}\"; set -o | grep -c 'pipefail.*on' || true"],
    [{ run: "echo a", env: { V: "x y" } }, { run: "printf '%s|%s\\n' \"$V\" \"${PWD##*/}\"", cwd: "sub" }],
    ["echo first", "false; echo after-false", "echo never"],
    ["echo first", "exit 4", "echo never"],
    ["trap 'echo trapped' EXIT; echo last"],
    ["echo first", "bash -c 'exit 9'"],
  ];
  for (const steps of cases) {
    const [batch] = buildTaskPlan(root, { steps });
    const now = batchShell(batch.steps);
    assert.equal((now.match(/^\($/gm) ?? []).length, batch.steps.length - 1, "one fork per step but the last");
    const run = (script) => spawnSync(bash, ["-c", script], { cwd: root, encoding: "utf8", windowsHide: true });
    const [before, after] = [run(allSubshells(batch.steps)), run(now)];
    assert.deepEqual({ code: after.status, out: after.stdout }, { code: before.status, out: before.stdout }, JSON.stringify(steps));
  }
});

test("batch placement considers toolchains from every step", async (t) => {
  const root = fixture(t);
  const plan = buildTaskPlan(root, ["cargo test", "bun tools/check.ts"]);
  await runTask(root, "check", plan, {}, async (argv, task) => {
    const job = parseRunArgs(argv);
    const placement = buildCandidates(job.need, {
      vps: { reachable: true, cores: 8, ramAvailGb: 32, diskFreeGb: 100, load1: 0 },
      cmd: job.cmdParts[0], routingCommands: task.commands,
      caps: { hosts: { vps: { tools: { bun: null } } } },
    });
    assert.ok(placement.notes.includes("vps: it has no bun"), placement.notes.join("\n"));
    return 0;
  });
});

test("CLI lists tasks from a subdirectory and reports unknown tasks with exit 2", (t) => {
  const root = fixture(t);
  mkdirSync(path.join(root, ".git"));
  mkdirSync(path.join(root, "nested"));
  write(root, "Cargo.toml");
  write(root, "compute.json", { tasks: { smoke: { description: "Small proof", steps: ["exit 17"] } } });
  const list = compute(root, "do", "--list", "--cwd", "nested");
  assert.equal(list.status, 0, list.stderr);
  assert.deepEqual(list.stdout.trim().split(/\r?\n/), ["build", "check", "smoke  Small proof", "test"]);
  const unknown = compute(root, "do", "missing");
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown task "missing".*Available tasks: build, check, smoke, test/);
});

test("CLI dry-run prints the plan and actual placement without running or writing a receipt", (t) => {
  const root = fixture(t);
  write(root, "compute.json", { tasks: { build: { cloud: true, steps: [{ name: "mark", run: "touch ran" }] } } });
  const dry = compute(root, "build", "--here", "--dry-run");
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  assert.match(dry.stdout, /build 1\/1 \[cpu, --here\]/);
  assert.match(dry.stdout, /mark: touch ran/);
  assert.match(dry.stderr, /would use \S+: --here/);
  assert.equal(existsSync(path.join(root, "ran")), false);
  assert.equal(existsSync(path.join(root, "ledger.jsonl")), false);
});

test("CLI runs an auto-discovered check and passes literal single-step arguments", (t) => {
  const root = fixture(t);
  write(root, "scripts/check.mjs", 'console.log(JSON.stringify(process.argv.slice(2)))');
  const args = ["a spaced arg", "it's literal", "$(echo wrong)", "--flag", ""];
  const ran = compute(root, "check", "--here", "--", ...args);
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  assert.ok(ran.stdout.includes(JSON.stringify(args)), ran.stdout);
});

test("CLI fails the batch on exit 7 before the rest of that step or later steps", (t) => {
  const root = fixture(t);
  write(root, "compute.json", { tasks: { test: ["echo first > trace", "bash -c 'exit 7'; echo masked >> trace", "echo third >> trace"] } });
  const multiArgs = compute(root, "test", "--", "--unit");
  assert.equal(multiArgs.status, 2);
  assert.match(multiArgs.stderr, /arguments after -- require a single-step task/);
  const ran = compute(root, "test", "--here");
  assert.equal(ran.status, 7, ran.stdout + ran.stderr);
  assert.equal(readFileSync(path.join(root, "trace"), "utf8").trim(), "first");
  const receipts = readFileSync(path.join(root, "ledger.jsonl"), "utf8").trim().split(/\r?\n/).map(JSON.parse);
  assert.deepEqual(receipts.map(({ exit, sig }) => ({ exit, sig })), [{ exit: 7, sig: "compute do test" }]);
});
