import { test } from "node:test";
import assert from "node:assert/strict";
import { isoSeconds, judgeRecurring, readRecurring, residentCosts } from "./recurring.mjs";
import { WIN_TIMERS } from "./daemon-timers.mjs";

test("ISO durations from Task Scheduler", () => {
  assert.equal(isoSeconds("PT2M"), 120);
  assert.equal(isoSeconds("PT1H30M"), 5400);
  assert.equal(isoSeconds("P1D"), 86400);
  assert.ok(Number.isNaN(isoSeconds("")));
});

test("the every-minute ghost reaper fails: no reason, no measured cost", () => {
  const v = judgeRecurring([{ source: "compute daemon", name: "ghost reaper", everyS: 60 }]);
  assert.equal(v.ok, false);
  assert.match(v.rows[0].problems.join(), /no written reason/);
  assert.match(v.rows[0].problems.join(), /no measured cost/);
});

test("a fast job passes only with a reason and a measured cost under budget", () => {
  const base = { source: "x", name: "meter", everyS: 5, reason: "no event carries CPU load" };
  assert.equal(judgeRecurring([{ ...base, cpuMsPerHour: 18_800, diskMbPerDay: 5 }]).ok, true);
  assert.equal(judgeRecurring([{ ...base, cpuMsPerHour: 101_000, diskMbPerDay: 5 }]).ok, false, "over the CPU budget");
  assert.equal(judgeRecurring([{ ...base, cpuMsPerHour: 1000, diskMbPerDay: 1200 }]).ok, false, "over the disk budget");
  assert.equal(judgeRecurring([{ source: "x", name: "slow", everyS: 600 }]).ok, true, "every 10 minutes needs nothing");
});

test("the daemon's own table passes, and an unlisted scheduled task fails", () => {
  const v = readRecurring({ allowFile: "nonexistent.json", tasks: () => [{ name: "SomeTask", path: "\\", everyS: 60 }], residents: () => [] });
  const daemon = v.rows.filter((r) => r.source === "compute daemon");
  assert.equal(daemon.length, WIN_TIMERS.length);
  assert.ok(daemon.every((r) => r.ok), JSON.stringify(daemon.filter((r) => !r.ok)));
  assert.ok(!WIN_TIMERS.some((t) => /reap/i.test(t.name)), "the reaper is gone from the daemon");
  assert.equal(v.rows.find((r) => r.name === "SomeTask").ok, false);
});

test("a resident poller is measured live: under budget passes, over budget fails until its owner fixes it", () => {
  const procs = [
    { pid: 1, cmd: 'python.exe "C:\\x\\tagger_daemon.py"', cpuS: 289 * 4, ageH: 4 },
    { pid: 2, cmd: "node C:/p/compute/tools/compute-daemon.mjs", cpuS: 19 * 3, ageH: 3 },
    { pid: 3, cmd: "notepad.exe", cpuS: 9999, ageH: 1 },
  ];
  const costs = residentCosts(procs);
  assert.deepEqual(costs.map((c) => [c.name, c.cpuMsPerHour]), [["compute daemon (PC meter)", 19_000], ["thread-control tagger", 289_000]]);
  const v = readRecurring({ allowFile: "nonexistent.json", tasks: () => [], residents: () => costs });
  assert.equal(v.rows.find((r) => r.name === "compute daemon (PC meter)").ok, true);
  const tagger = v.rows.find((r) => r.name === "thread-control tagger");
  assert.equal(tagger.ok, false);
  assert.match(tagger.problems.join(), /289 s CPU an hour \(budget 60 s\)/);
});
