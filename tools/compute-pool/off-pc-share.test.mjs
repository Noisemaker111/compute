// The off-PC share counts heavy shell and pool work once each, and fails a day under 90% (off-pc-share.mjs).
import "./test-env.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { foldRow, judge, line, MIN_OFF_PC_SHARE } from "./off-pc-share.mjs";

const at = (h) => new Date(2026, 11, 20, h).toISOString();
const shell = (cmd, cpu, h = 10) => ({ v: 2, ts: at(h), src: "git-bash-shim", cmd, userS: cpu, kernelS: 0 });
const pool = (place, cpu, h = 10) => ({ v: 2, ts: at(h), src: "pool", place, cpuUserS: cpu, cpuKernelS: 0 });

test("heavy shell work and PC pool jobs count on the PC; pool jobs elsewhere count off it; a shell row that called compute is the ledger's", () => {
  const days = {};
  foldRow(days, shell("cargo build -p a", 3000), "shell");
  foldRow(days, shell("ls", 1), "shell"); // light: not counted
  foldRow(days, shell("cd x && compute -- cargo build", 900), "shell"); // the ledger has it
  foldRow(days, shell("FOO=1 compute --here -- bun test", 900), "shell");
  foldRow(days, { ...shell("x", 900), src: "compute-guard" }, "shell");
  foldRow(days, pool("pc", 1000), "pool");
  foldRow(days, pool("fleet:box-1", 4000), "pool");
  foldRow(days, pool("vps", 500), "pool");
  foldRow(days, pool("boat:bx_1 (large)", 500), "pool");
  const d = days["2026-12-20"];
  assert.equal(d.onPcS, 4000);
  assert.equal(d.offPcS, 5000);
  assert.deepEqual(d.byPlace, { pc: 4000, fleet: 4000, "build-box": 500, boat: 500 });
  const j = judge(d);
  assert.equal(j.share, 5000 / 9000);
  assert.equal(j.ok, false);
  assert.match(line({ day: "2026-12-20", ...d, ...j }), /55\.6% off the PC \(FAIL, under 90%\).*build-box is the live game host/);
});

test("a day passes at 90% off the PC, and a day with no heavy work has nothing to fail", () => {
  assert.equal(MIN_OFF_PC_SHARE, 0.9);
  assert.equal(judge({ onPcS: 100, offPcS: 900 }).ok, true);
  assert.equal(judge({ onPcS: 101, offPcS: 899 }).ok, false);
  assert.deepEqual(judge({ onPcS: 0, offPcS: 0 }), { share: null, ok: true });
});
