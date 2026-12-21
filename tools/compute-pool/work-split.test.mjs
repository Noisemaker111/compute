import { test } from "node:test";
import assert from "node:assert/strict";
import { judgeWorkSplit, STALE_MS } from "./work-split.mjs";

const now = 1_800_000_000_000;
const rep = (o) => ({ type: "work", t: now - 1000, placed: 4, failed: 0, workPct: 12, budgetPct: 40, groups: [{}, {}], ...o });

test("split on, fresh reports, nothing refused: ok", () => {
  const v = judgeWorkSplit({ cpuPct: 100, workCpuPct: 40 }, [rep(), rep()], now);
  assert.equal(v.ok, true, v.problems.join("; "));
  assert.equal(v.groups, 2);
});

test("T3 still under the work cap fails", () => {
  const v = judgeWorkSplit({ cpuPct: 40, workCpuPct: 40 }, [rep()], now);
  assert.equal(v.ok, false);
  assert.match(v.problems.join(), /cpuPct 40/);
});

test("no work budget fails", () => {
  assert.equal(judgeWorkSplit({ cpuPct: 100 }, [rep()], now).ok, false);
  assert.equal(judgeWorkSplit({ cpuPct: 100, workCpuPct: 100 }, [rep()], now).ok, false);
});

test("a work cap that stopped reporting fails", () => {
  assert.equal(judgeWorkSplit({ cpuPct: 100, workCpuPct: 40 }, [], now).ok, false);
  assert.equal(judgeWorkSplit({ cpuPct: 100, workCpuPct: 40 }, [rep({ t: now - STALE_MS - 1 })], now).ok, false);
});

test("refused placements fail past 10% (the shared-job failure: 151 of 151 refused)", () => {
  const shared = judgeWorkSplit({ cpuPct: 100, workCpuPct: 40 }, [rep({ placed: 0, failed: 151 })], now);
  assert.equal(shared.ok, false);
  assert.match(shared.problems.join(), /151 of 151/);
  assert.equal(judgeWorkSplit({ cpuPct: 100, workCpuPct: 40 }, [rep({ placed: 60, failed: 4 })], now).ok, true);
  assert.equal(judgeWorkSplit({ cpuPct: 100, workCpuPct: 40 }, [rep({ placed: 2, failed: 3 })], now).ok, true, "a handful is noise");
});
