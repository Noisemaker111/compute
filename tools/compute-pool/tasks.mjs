// Repo task discovery and batching for compute check, test, build and do.
import { statSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { parseNeed } from "./place.mjs";
import { manifestNeedTokens } from "./needs.mjs";
import { findRepoRoot, isObject, readManifest } from "./profile.mjs";
import { shQuote } from "./remote.mjs";

export const TASK_COMMANDS = ["check", "test", "build", "do"];
const CHECK_SCRIPTS = ["scripts/check.mjs", "scripts/check.ts", "tools/check.ts", "tools/check.mjs"];
const USAGE = "compute check | test | build | do <task> [--list] [--dry-run] [--here] [--out <glob>]... [-- <args>...]";
export { findRepoRoot as findTaskRoot };

export function discoverTasks(root) {
  const config = readManifest(root, "compute.json");
  const pkg = readManifest(root, "package.json");
  const has = (file) => statSync(path.join(root, file), { throwIfNoEntry: false })?.isFile();
  const script = CHECK_SCRIPTS.find(has);
  const cargo = has("Cargo.toml");
  const go = has("go.mod");
  const test = cargo ? "cargo test --workspace" : go ? "go test ./..." : has("pyproject.toml") ? "pytest" : null;
  const build = cargo ? "cargo build --release" : go ? "go build ./..." : null;
  const pkgScript = (name) => typeof pkg?.scripts?.[name] === "string" && pkg.scripts[name].trim() ? `bun run ${name}` : null;
  const tasks = new Map(Object.entries({
    check: script ? `${script.endsWith(".ts") ? "bun" : "node"} ${script}` : pkgScript("check") ?? test,
    test: pkgScript("test") ?? test,
    build: pkgScript("build") ?? build,
  }).filter(([, run]) => run));
  for (const [source, declared] of [["package.json compute.tasks", pkg?.compute?.tasks], ["compute.json tasks", config?.tasks]]) {
    if (declared === undefined) continue;
    if (!isObject(declared)) throw new Error(`${source} must be an object`);
    for (const [name, task] of Object.entries(declared)) tasks.set(name, task);
  }
  return tasks;
}

function stepDirectory(root, base, cwd = ".") {
  if (typeof cwd !== "string" || path.posix.isAbsolute(cwd) || path.win32.isAbsolute(cwd) || /^[a-z]:/i.test(cwd)) {
    throw new Error("cwd must be relative to the workspace");
  }
  const dir = path.posix.join(base, cwd.replace(/\\/g, "/"));
  if (dir === ".." || dir.startsWith("../")) throw new Error("cwd must stay inside the workspace");
  if (!statSync(path.join(root, dir), { throwIfNoEntry: false })?.isDirectory()) throw new Error(`directory not found: ${dir}`);
  return dir;
}

function stepEnv(env = {}) {
  if (!isObject(env) || Object.entries(env).some(([key, value]) => !/^[A-Za-z_]\w*$/.test(key) || typeof value !== "string" || value.includes("\0"))) {
    throw new Error("env must map shell variable names to strings");
  }
  return env;
}

function routing(task, step, options) {
  for (const config of [task, step]) {
    for (const flag of ["here", "cloud"]) {
      if (config[flag] !== undefined && typeof config[flag] !== "boolean") throw new Error(`${flag} must be true or false`);
    }
    if (config.here && config.cloud) throw new Error("here and cloud contradict each other");
  }
  const here = options.here || (!options.cloud && (step.here ?? (!step.cloud && task.here))) || false;
  const cloud = options.cloud || (!options.here && (step.cloud ?? (!step.here && task.cloud))) || false;
  let need = options.need ?? step.need ?? task.need ?? "cpu";
  if (typeof need !== "string" || !need.trim()) throw new Error("need must be a compute need string");
  need = need.split(",").map((part) => part.trim()).filter(Boolean).join(",") || "cpu";
  if (options.cloud && options.need === undefined) {
    // A CLI cloud override removes a configured PC pin and keeps the GPU requirement.
    need = need.split(",").filter((part) => part.toLowerCase() !== "local").map((part) => part.toLowerCase() === "rtx3070" ? "gpu" : part).join(",") || "cpu";
  }
  // The task's declared needs (needs.mjs schema) ride on every step's need, so placement and the preflight see them.
  const declared = manifestNeedTokens(task.needs, "needs");
  if (declared.length) need = [...need.split(","), ...declared].join(",");
  if (parseNeed(need).local && cloud) throw new Error("--cloud can't take local or the 3070");
  return { need, here, cloud };
}

/** A task's `setup`: a script in the repo (never an inline recipe) that runs on the target before the preflight. */
function taskSetup(root, base, setup) {
  if (setup === undefined) return null;
  if (typeof setup !== "string" || !setup.trim() || /[\s'"`$;&|<>\\]/.test(setup)) throw new Error("setup must be the path of a script in the repo, like scripts/setup.sh (no inline commands)");
  const rel = path.posix.join(base, setup.replace(/^\.\//, ""));
  if (rel === ".." || rel.startsWith("../") || path.posix.isAbsolute(setup)) throw new Error("setup must stay inside the workspace");
  if (!statSync(path.join(root, rel), { throwIfNoEntry: false })?.isFile()) throw new Error(`setup script not found: ${rel}`);
  return rel;
}

/** A task's `out`: globs of files the job makes that come back (as --out). */
function taskOuts(out) {
  if (out === undefined) return [];
  const list = typeof out === "string" ? [out] : out;
  if (!Array.isArray(list) || list.some((g) => typeof g !== "string" || !g.trim() || g.includes("\0"))) throw new Error("out must be a glob or a list of globs");
  return list;
}

export function buildTaskPlan(root, definition, options = {}) {
  const task = typeof definition === "string" ? { steps: [definition] } : Array.isArray(definition) ? { steps: definition } : definition;
  if (!isObject(task) || !Array.isArray(task.steps) || !task.steps.length) throw new Error("expected a command or a task with at least one step");
  const extra = options.extra ?? [];
  if (extra.length && task.steps.length !== 1) throw new Error("arguments after -- require a single-step task");
  if (options.here && options.cloud) throw new Error("--here and --cloud contradict each other");
  const base = stepDirectory(root, ".", task.cwd);
  const env = stepEnv(task.env);
  const setup = taskSetup(root, ".", task.setup);
  const outs = taskOuts(task.out);
  const batches = [];
  for (const [index, entry] of task.steps.entries()) {
    const step = typeof entry === "string" ? { run: entry } : entry;
    try {
      if (!isObject(step) || typeof step.run !== "string" || !step.run.trim() || step.run.includes("\0")) throw new Error("expected a non-empty run command");
      const route = routing(task, step, options);
      const dir = stepDirectory(root, base, step.cwd);
      const vars = Object.entries({ ...env, ...stepEnv(step.env) }).map(([key, value]) => `${key}=${shQuote(value)}`);
      const command = [step.run, ...extra.map(shQuote)].join(" ");
      let batch = batches.at(-1);
      if (!batch || batch.need !== route.need || batch.here !== route.here || batch.cloud !== route.cloud) {
        batch = { ...route, steps: [], setup, outs };
        batches.push(batch);
      }
      const label = step.name || command;
      const progress = task.steps.length > 1 || step.name
        ? `printf '%s\\n' ${shQuote(`[${index + 1}/${task.steps.length}] ${label}`)} >&2`
        : null;
      const body = [progress, dir !== "." && `cd -- ${shQuote(`./${dir}`)}`, vars.length && `export ${vars.join(" ")}`, command].filter(Boolean).join("\n");
      batch.steps.push({ name: step.name, dir, command, env: vars, body });
    } catch (error) {
      throw new Error(`step ${index + 1}: ${error.message}`);
    }
  }
  return batches;
}

/**
 * One bash script for a batch. A top-level errexit list keeps errexit inside each step (chaining with && would turn it
 * off). Every step but the last runs in a subshell so its cd, exports and shell options cannot reach the next step; the
 * last has no next step, so it runs in a { } group and costs no fork (Git Bash on Windows emulates fork: ~12 ms each).
 */
export function batchShell(steps) {
  return ["set -e", ...steps.map(({ body }, i) => (i < steps.length - 1 ? `(\n${body}\n)` : `{\n${body}\n}`))].join("\n");
}

export async function runTask(root, name, batches, options, runCommand) {
  let result = 0;
  for (const [index, { need, here, cloud, steps, setup = null, outs = [] }] of batches.entries()) {
    const flags = ["--cwd", root, "--need", need];
    for (const [enabled, flag] of [[here, "--here"], [cloud, "--cloud"], [options.noPaid, "--no-paid"], [options.noWait, "--no-wait"], [options.dryRun, "--dry-run"]]) {
      if (enabled) flags.push(flag);
    }
    for (const glob of new Set([...outs, ...(options.outs ?? [])])) flags.push("--out", glob);
    if (options.dryRun) {
      console.log(`${name} ${index + 1}/${batches.length} [${need}${here ? ", --here" : cloud ? ", --cloud" : ""}] in ${root}${setup ? `, setup ${setup}` : ""}`);
      for (const { name: stepName, dir, command, env } of steps) console.log(`  ${dir}  ${stepName ? `${stepName}: ` : ""}${[...env, command].join(" ")}`);
    }
    const shell = batchShell(steps);
    const code = await runCommand([...flags, "--", shell], {
      commands: steps.map((step) => step.command),
      // The history key is the task, not the command line: every task's batch shell starts with the same words.
      sig: `compute do ${name}${batches.length > 1 ? ` (${index + 1}/${batches.length})` : ""}`,
      setup,
    });
    if (code !== 0 && !options.dryRun) return code;
    result ||= code;
  }
  return result;
}

export async function taskCommand(verb, argv, runCommand) {
  let plan, root, name, options;
  try {
    const separator = argv.indexOf("--");
    const extra = separator < 0 ? [] : argv.slice(separator + 1);
    const { values, positionals } = parseArgs({ args: separator < 0 ? argv : argv.slice(0, separator), allowPositionals: true, options: {
      help: { type: "boolean", short: "h" }, list: { type: "boolean" }, "dry-run": { type: "boolean" },
      cwd: { type: "string" }, here: { type: "boolean" }, cloud: { type: "boolean" }, need: { type: "string" },
      "no-paid": { type: "boolean" }, "no-wait": { type: "boolean" }, out: { type: "string", multiple: true },
    } });
    if (values.help) {
      console.log(`${USAGE}\nDiscover tasks from compute.json, package.json or standard repo files. Use compute do --list to see what's available.`);
      return 0;
    }
    if (positionals.length > (verb === "do" ? 1 : 0)) throw new Error("pass task arguments after --");
    root = findRepoRoot(values.cwd ?? process.cwd());
    const tasks = discoverTasks(root);
    const names = [...tasks.keys()].sort();
    if (values.list) {
      if (!names.length) console.log(`No tasks found in ${root}.`);
      for (const key of names) {
        const description = tasks.get(key)?.description;
        console.log(typeof description === "string" && description ? `${key}  ${description}` : key);
      }
      return 0;
    }
    name = verb === "do" ? positionals[0] : verb;
    if (!tasks.has(name)) throw new Error(`${name ? `unknown task ${JSON.stringify(name)}` : "give a task name"}. Available tasks: ${names.join(", ") || "(none)"}`);
    options = { ...values, extra, outs: values.out, dryRun: values["dry-run"], noPaid: values["no-paid"], noWait: values["no-wait"] };
    plan = buildTaskPlan(root, tasks.get(name), options);
  } catch (error) {
    console.error(`compute ${verb}${verb === "do" && name ? ` ${name}` : ""}: ${error.message}`);
    return 2;
  }
  return runTask(root, name, plan, options, runCommand);
}
