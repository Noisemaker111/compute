import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { scanLines, scanAll } from "./self-throttle.mjs";

const row = (rel, text) => ({ rel, line: 1, text });

test("a planted `start /low` in another repo's script fails; the same line in compute's supervisor is compute's own", () => {
  assert.equal(scanLines("jgengine", [row("scripts/gate.cmd", "start /low /wait node scripts/check.mjs")]).length, 1);
  assert.equal(scanLines("compute", [row("tools/compute-supervise/src/win_job.rs", "BELOW_NORMAL_PRIORITY_CLASS")]).length, 0);
  assert.equal(scanLines("compute", [row("tools/compute-pool/inputs.mjs", `"nice -n 10 python3 -c"`)]).length, 1, "compute outside its enforcement files is held to the rule too");
});

test("each mechanism is caught: priority classes, nice, Job Object caps, own cap env", () => {
  const lines = [
    "$p.PriorityClass = 'Idle'",
    "os.setPriority(pid, 19)",
    "RUSTFLAGS=x nice -n 5 cargo build",
    "ControlFlags = JOB_OBJECT_CPU_RATE_CONTROL_ENABLE | JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP,",
    'Environment.GetEnvironmentVariable("COMPUTE_WIN_CPU_CAP_PCT")',
  ];
  for (const l of lines) assert.equal(scanLines("other", [row("x.ts", l)]).length >= 1, true, l);
});

test("prose, comments, marked lines and look-alikes pass", () => {
  assert.equal(scanLines("other", [row("docs/PERF.md", "ran under nice -n 19")]).length, 0);
  assert.equal(scanLines("other", [row("x.cs", "// Priority stays Normal: BELOW_NORMAL choked live chats")]).length, 0);
  assert.equal(scanLines("other", [row("x.sh", 'cat "$dir/cpu.max" # self-throttle: ok (reads it for a status line)')]).length, 0);
  assert.equal(scanLines("other", [row("x.rs", "self.before = cpu.max(gpu);")]).length, 0);
});

test("a real repo: clean passes, a planted `start /low` fails, removing it passes again", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "self-throttle-"));
  const repo = path.join(root, "planted");
  mkdirSync(repo);
  const git = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  try {
    git("init", "-q");
    writeFileSync(path.join(repo, "gate.cmd"), "node scripts/check.mjs\n");
    git("add", "-A");
    assert.equal(scanAll([root], []).sites.length, 0);
    writeFileSync(path.join(repo, "gate.cmd"), "start /low /wait node scripts/check.mjs\r\n"); // CRLF, as .cmd files are
    git("add", "-A");
    const planted = scanAll([root], []).sites;
    assert.equal(planted.length, 1);
    assert.equal(planted[0].what, "start /low");
    writeFileSync(path.join(repo, "gate.cmd"), "node scripts/check.mjs\n");
    git("add", "-A");
    assert.equal(scanAll([root], []).sites.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
