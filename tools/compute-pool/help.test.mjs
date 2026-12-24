// What agents read is what they type (the 2026-12-12 flag audit: a Lead read `compute run --help`, then put
// `--no-paid --node <host>` into every brief it wrote). Help is one short screen with no machine-picking flag in it;
// everything else is `compute help all` or `compute help <command>`.
import "./test-env.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { helpFor, routeArgs, SHORT_HELP, SUBCOMMANDS } from "../compute.mjs";

const CLI = path.join(import.meta.dirname, "..", "compute.mjs");
const cli = (...args) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: { ...process.env, COMPUTE_TRACE: "" } });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
// Flags that pick a machine, or that `compute run` no longer takes. None belongs in any help an agent reads first.
const NOT_TAUGHT = ["--cloud", "--node", "--no-paid", "--need", "--queue", "--priority", "--gcp-hours", "--keep", "--no-warm", "--no-sync", "--no-wait", "--cwd", "--local-gpu", "--cpu"];

test("short help snapshot: one screen, every line fits, no flag that picks a machine", () => {
  assert.equal(SHORT_HELP, `compute: runs a command on the best machine; output streams, changed files come back. You never pick one.

Everyday:
  compute 'bun test src/db.test.ts'      # one Bash line; pipes work: compute 'make 2>&1 | tail -20' (pipefail)
  compute check | test | build           # this repo's own check, test or build
  compute --here bun run dev             # stays on this machine (dev server, local port, Windows-only test)
  compute status                         # machines and their load
  compute why last                       # where the last job went and why; also: ps | stop <id> | cost

  --gpu             On a GPU (--gpu=24 for GB of VRAM, --gpu=h100 for a tier, --gpu=3070! for this PC's card)
  --out <glob>      Also bring back files git ignores (build output)
  --inputs <json>   Cache SHA-256 pinned inputs on a configured Linux SSH host
  --file <path|->   Run a Bash script from a file or stdin (-)
  --need quiet      A machine to itself for a timed run (a fresh VM, never a shared box); fails if none
  --until-log <re> | --until-port <port> | --fail-on <re> | --stall <s>     End on an event, never a timeout
Put compute flags first. Use -- before a command that shares a compute name, e.g. compute -- node --help.
compute help all | compute help <command>   Everything else`);
  const lines = SHORT_HELP.split("\n");
  assert.ok(lines.length <= 25, `${lines.length} lines`);
  // Every word an example teaches is a real built-in or a flag, never something that would run as a remote job.
  for (const [, word] of SHORT_HELP.matchAll(/^ {2}compute ([a-z]+)/gm)) assert.ok(SUBCOMMANDS.includes(word), `compute ${word} is taught but is not a built-in`);
  for (const l of lines) assert.ok(l.length <= 120, `${l.length} chars: ${l}`);
  // `--need quiet` is the one need taught: it says what the job needs (a machine to itself), never which machine.
  for (const flag of NOT_TAUGHT) assert.ok(!new RegExp(`${flag}(?![\\w-])${flag === "--need" ? "(?! quiet )" : ""}`).test(SHORT_HELP), `${flag} in short help`);
});

test("compute help, --help, -h and run --help print the short screen; help all prints everything", () => {
  for (const args of [["help"], ["--help"], ["-h"], ["run", "--help"], ["help", "run"]]) {
    const r = cli(...args);
    assert.equal(r.code, 0, args.join(" "));
    assert.equal(r.out, `${SHORT_HELP}\n`, args.join(" "));
  }
  const all = cli("help", "all");
  assert.equal(all.code, 0);
  assert.ok(all.out.split("\n").length > 50, "help all is the long form");
  // Run's own lines in help all teach no machine pinning, no placement flag and no deleted flag.
  const runLines = all.out.split("\n").filter((l) => /^ {0,2}compute (--|<cmd)/.test(l)).join("\n");
  for (const flag of ["--cloud", "--node", "--queue", "--priority", "--gcp-hours", "--keep", "--no-sync", "--no-wait", "--cwd"]) {
    assert.ok(!new RegExp(`${flag}(?![\\w-])`).test(runLines), `${flag} in help all run lines`);
  }
  for (const gone of ["--cloud", "--gcp-hours", "--keep-warm", "--local-gpu", "--no-wait", "--queue"]) assert.ok(!all.out.includes(gone), `${gone} in help all`);
  assert.match(all.out, /Money: Google Cloud VMs are switched off in code/);
});

test("mistaken inspection requests explain the built-in without sending a speculative job", () => {
  for (const args of [["hosts"], ["runs", "--limit", "15"], ["issues", "list"]]) {
    const r = cli(...args);
    assert.equal(r.code, 2);
    assert.equal(r.out, "");
    assert.ok(r.err.includes("compute -- " + args[0]));
  }
  assert.match(cli("node", "-e", "0").err, /compute -- node/);
});

test("compute help <command>: every subcommand has an entry; an unknown one exits 2 with one line", () => {
  const all = cli("help", "all").out;
  for (const sub of SUBCOMMANDS.filter((s) => s !== "help" && s !== "run")) {
    const one = helpFor(all, sub);
    assert.ok(one, `no help entry for ${sub}`);
    assert.match(one.split("\n")[0], /^ {2}compute /, sub);
  }
  assert.match(helpFor(all, "test"), /compute check \| test \| build \| do <task>/);
  assert.match(helpFor(all, "map"), /--each/);
  assert.match(helpFor(all, "usage"), /compute cost/);
  assert.equal(helpFor(all, "gpu").split("\n").length, 1, "`gpu` is not `gpu-lease`");
  const migrate = cli("help", "migrate");
  assert.equal(migrate.code, 0);
  assert.match(migrate.out, /--keep-source-running/);
  const bad = cli("help", "nope");
  assert.equal(bad.code, 2);
  assert.equal(bad.err.trim().split("\n").length, 1);
});

test("a lone word one slip from a built-in names it instead of launching a remote job", () => {
  for (const [typed, meant] of [["statsu", "status"], ["chekc", "check"], ["buld", "build"], ["whyy", "why"]]) {
    const r = cli(typed);
    assert.equal(r.code, 2, typed);
    assert.ok(r.err.includes(`Use compute ${meant}.`), r.err);
    assert.ok(r.err.includes(`compute -- ${typed}`), r.err);
  }
  for (const argv of [["make"], ["date"], ["statsu", "x"]]) assert.equal(routeArgs(argv).sub, "exec", argv.join(" "));
});
