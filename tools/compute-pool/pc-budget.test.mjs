// The one rule for how much of Jon's PC agent work may use (ask 11): a ~70% whole-PC target, the game at its floor.
import { test } from "node:test";
import assert from "node:assert/strict";
import { GAME_FLOOR_PCT, PC_TARGET_PCT, pcOverTarget, pcRoomPct } from "./pc-budget.mjs";
import { waitPcRoom } from "./job.mjs";

test("room is what is left under the target; a game counts at no less than its floor", () => {
  assert.equal(PC_TARGET_PCT, 70);
  assert.equal(pcRoomPct({ cpuPct: 20 }), 50);
  assert.equal(pcRoomPct({ cpuPct: 20, game: "ROB RUN.exe", gameCpuPct: 5 }), 70 - (15 + GAME_FLOOR_PCT), "a quiet game still holds its floor");
  assert.equal(pcRoomPct({ cpuPct: 60, game: "ROB RUN.exe", gameCpuPct: 50 }), 10, "a busy game counts as what it uses");
  assert.equal(pcRoomPct({ cpuPct: null }), null);
});

test("a job that would push the PC past the target does not start there; one that fits does", () => {
  const pc = { cpuPct: 50, cores: 24 };
  assert.equal(pcOverTarget(pc, 4), null, "4 of 24 cores (~17%) fits in 20%");
  assert.match(pcOverTarget(pc, 6), /20% left under the 70% whole-PC target, the job needs ~25%/);
  assert.match(pcOverTarget({ cpuPct: 30, cores: 24, activeGames: [{ name: "ROB RUN.exe" }] }, 6), /the game counted at >= 35%/);
  assert.match(pcOverTarget({ cores: 24 }, 1), /no live whole-PC CPU reading/);
  assert.match(pcOverTarget({ cpuPct: 70 }), /0% left/, "at the target is full, even with unknown cores");
  assert.equal(pcOverTarget({ cpuPct: 60 }), null);
});

test("a queued PC job waits for room and starts when the PC drops under target; no reading never blocks it", async () => {
  const reads = [{ cpuPct: 90, cores: 24 }, { cpuPct: 80, cores: 24 }, { cpuPct: 30, cores: 24 }];
  const waits = [];
  const r = await waitPcRoom({ cores: 6, read: () => reads.shift(), sleepMs: 1, onWait: (w) => waits.push(w) });
  assert.equal(r, null);
  assert.equal(reads.length, 0, "it re-read until there was room");
  assert.equal(waits.length, 1, "it says why once");
  assert.match(await waitPcRoom({ read: () => null, sleepMs: 1 }), /no live whole-PC reading/);
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(waitPcRoom({ read: () => ({ cpuPct: 99, cores: 24 }), signal: ac.signal }), /aborted/);
});
