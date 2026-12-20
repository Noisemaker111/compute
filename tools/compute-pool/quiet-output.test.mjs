// A caller that is not a terminal sees only the command's own output; pool lines appear when the pool is why it failed.
import "./test-env.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { POOL_EXITS, quietFor, whereLine } from "../compute.mjs";
import { premise } from "../premise.mjs";
import { lineSplitter } from "./remote.mjs";
// What each gated test needs from the machine (premise.mjs): where it does not hold, the test is reported not run.
const on_os_linux = premise("os=linux", import.meta.url);

const cli = path.join(import.meta.dirname, "..", "compute.mjs");

test("partial UTF-8 characters and CRLF across reads keep their exact text and line count", () => {
  const bytes = Buffer.from("✓ café\r\nsecond\rthird\nlast 💡");
  for (let width = 1; width <= bytes.length; width++) {
    const lines = [];
    const stream = lineSplitter((s) => lines.push(s));
    for (let i = 0; i < bytes.length; i += width) stream.push(bytes.subarray(i, i + width));
    stream.end();
    assert.deepEqual(lines, ["✓ café", "second", "third", "last 💡"]);
  }
});

test("quietFor: quiet for pipes and agents, verbose for a terminal, --dry-run and COMPUTE_VERBOSE", () => {
  assert.deepEqual(quietFor({ dryRun: false }, { env: {}, isTTY: false }), { held: [] });
  assert.equal(quietFor({ dryRun: false }, { env: {}, isTTY: true }), null);
  assert.deepEqual(quietFor({ dryRun: false }, { env: { T3CODE_THREAD_ID: "t1" }, isTTY: true }), { held: [] }, "an agent shell with a console is still an agent");
  assert.equal(quietFor({ dryRun: false }, { env: { T3CODE_THREAD_ID: "t1", COMPUTE_VERBOSE: "1" }, isTTY: true }), null);
  assert.equal(quietFor({ dryRun: true }, { env: {}, isTTY: false }), null);
  assert.equal(quietFor({ dryRun: false }, { env: { COMPUTE_VERBOSE: "1" }, isTTY: false }), null);
  for (const code of [69, 75, 124, 125, 126, 127, 130]) assert.ok(POOL_EXITS.has(code), `exit ${code} shows the pool lines`);
  for (const code of [0, 1, 2, 101]) assert.ok(!POOL_EXITS.has(code), `exit ${code} is the command's own`);
});

// On the owner's Windows PC a --here job depends on whether a game is running, so the end-to-end run is for Linux.
on_os_linux.gate(test)("CLI: a piped job prints exactly what the command printed, and its exit code", () => {
  const state = mkdtempSync(path.join(os.tmpdir(), "compute-quiet-"));
  try {
    const run = (extraEnv) =>
      spawnSync(process.execPath, [cli, "--here", "--no-sync", "--", "echo out-line; echo 'compute: err-line' 1>&2; exit 3"], {
        encoding: "utf8",
        cwd: state,
        env: { ...process.env, COMPUTE_STATE_DIR: state, COMPUTE_ALLOW_REAL_CLOUD: "0", ISSUES_OFF: "1", ...extraEnv },
      });
    const quiet = run({ COMPUTE_VERBOSE: "" });
    assert.equal(quiet.status, 3);
    assert.equal(quiet.stdout, "out-line\n");
    assert.equal(quiet.stderr, "compute: err-line\n", "never hide child stderr based on its prefix");
    const verbose = run({ COMPUTE_VERBOSE: "1" });
    assert.equal(verbose.status, 3);
    assert.match(verbose.stdout, /^\[\+ +\d+\.\d+s\] out-line$/m);
    assert.match(verbose.stderr, /compute: exit 3 on /);
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
});

test("whereLine: silent on success; a quiet Windows caller gets one honest line when a remote Linux run fails", () => {
  assert.equal(whereLine({ code: 0, place: "vps (8 cores)" }, { isWin: true }), null);
  assert.equal(whereLine({ code: 0, place: "boat:sbx1" }, { isWin: true }), null);
  assert.equal(whereLine({ code: 0, place: "fleet:worker-east" }, { isWin: true }), null);
  assert.equal(whereLine({ code: 1, place: "boat:sbx1 x" }, { isWin: true }), "compute: this ran on Linux (boat:sbx1), not on this Windows PC");
  assert.equal(whereLine({ code: 1, place: "fleet:worker-east" }, { isWin: true }), "compute: this ran on Linux (fleet:worker-east), not on this Windows PC");
  assert.equal(whereLine({ code: 101, place: "vps", cross: { whole: true } }, { isWin: true }), "compute: ran on Linux (vps), cross-built for this PC's target");
  assert.equal(whereLine({ code: 1, place: "pc (here)" }, { isWin: true }), null);
  assert.equal(whereLine({ code: 1, place: "vps" }, { isWin: false }), null);
});
