// Tests for guard-cap.mjs: dynamic OS-enforced CPU rate + half-CPU affinity for main-t3-guard.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  computeGuardCap,
  createGuardCapController,
  GUARD_GAME_CEIL_PCT,
  GUARD_GAME_FLOOR_PCT,
  GUARD_IDLE_CEIL_PCT,
  GUARD_IDLE_FLOOR_PCT,
  halfCpuMask,
  readGuardSnapshot,
} from "./guard-cap.mjs";

test("halfCpuMask selects the upper half of logical CPUs (CCD 1 on 24-thread Ryzen)", () => {
  assert.equal(halfCpuMask(24), 0x00fff000);
  assert.equal(halfCpuMask(8), 0xf0);
  assert.equal(halfCpuMask(2), 0);
  assert.equal(halfCpuMask(64), 0);
});

test("computeGuardCap holds whole-PC CPU under 70%, drops immediately on spikes, ramps up gently", () => {
  // Gaming with heavy external load (ARK + Defender + OS = 54%): room is 16% -> drops immediately from 35% to 16%
  const drop = computeGuardCap({ pcCpuPct: 84, cores: 24, game: "ShooterGame.exe", guardCpuOneCorePct: 720, prevCpuPct: 35 });
  assert.equal(drop.otherPct, 54);
  assert.equal(drop.cpuPct, 16);
  assert.equal(drop.affinityMask, 0x00fff000);

  // External load past 55% while gaming still honors floor so T3 server + chats never freeze
  const floored = computeGuardCap({ pcCpuPct: 95, cores: 24, game: "ShooterGame.exe", guardCpuOneCorePct: 360, prevCpuPct: 25 });
  assert.equal(floored.cpuPct, GUARD_GAME_FLOOR_PCT);

  // Gaming ceiling reserves >=55% for game spikes even when PC looks quiet
  const gameCeil = computeGuardCap({ pcCpuPct: 20, cores: 24, game: "ShooterGame.exe", guardCpuOneCorePct: 240, prevCpuPct: 45 });
  assert.equal(gameCeil.cpuPct, GUARD_GAME_CEIL_PCT);

  // Recovery ramps up gently (+4 per tick) instead of jumping straight up and oscillating with Defender
  const rise = computeGuardCap({ pcCpuPct: 45, cores: 24, game: "ShooterGame.exe", guardCpuOneCorePct: 360, prevCpuPct: 20 });
  assert.equal(rise.rawPct, 40);
  assert.equal(rise.cpuPct, 24);

  // Deadband avoids churning limits.json on +/-2% noise while rising
  const db = computeGuardCap({ pcCpuPct: 68, cores: 24, game: "ShooterGame.exe", guardCpuOneCorePct: 480, prevCpuPct: 20 });
  assert.equal(db.rawPct, 22);
  assert.equal(db.cpuPct, 20);

  // No game: opens up to 75% ceiling (leaving 25% headroom below 100%) and clears affinity mask
  const idle = computeGuardCap({ pcCpuPct: 12, cores: 24, game: null, guardCpuOneCorePct: 120, prevCpuPct: 75 });
  assert.equal(idle.cpuPct, 68);
  assert.equal(idle.affinityMask, 0);
  const idleMax = computeGuardCap({ pcCpuPct: 2, cores: 24, game: null, guardCpuOneCorePct: 48, prevCpuPct: 75 });
  assert.equal(idleMax.cpuPct, GUARD_IDLE_CEIL_PCT);
  const idleFloor = computeGuardCap({ pcCpuPct: 90, cores: 24, game: null, guardCpuOneCorePct: 240, prevCpuPct: 35 });
  assert.equal(idleFloor.cpuPct, GUARD_IDLE_FLOOR_PCT);

  // Missing CPU reading fails safe to floor, never uncapped
  assert.equal(computeGuardCap({ pcCpuPct: null, cores: 24, game: "ShooterGame.exe" }).cpuPct, GUARD_GAME_FLOOR_PCT);
  assert.equal(computeGuardCap({ pcCpuPct: null, cores: 24, game: null }).cpuPct, GUARD_IDLE_FLOOR_PCT);

  // Over-reported guard CPU (legacy emit_tick wall skew) clamps to the cap active during that sample (guardLimitCpuPct),
  // so otherPct is never underestimated, and never double-drops against a newer not-yet-applied prevCpuPct.
  const skewed = computeGuardCap({ pcCpuPct: 79, cores: 24, game: null, guardCpuOneCorePct: 1445, guardLimitCpuPct: 53, prevCpuPct: 53 });
  assert.equal(skewed.guardCpuPct, 53);
  assert.equal(skewed.otherPct, 26);
  assert.equal(skewed.cpuPct, 49);
  const noDoubleDrop = computeGuardCap({ pcCpuPct: 90, cores: 24, game: "ShooterGame.exe", guardCpuOneCorePct: 960, guardLimitCpuPct: 100, prevCpuPct: 20 });
  assert.equal(noDoubleDrop.guardCpuPct, 40);
  assert.equal(noDoubleDrop.cpuPct, 20);
});

test("createGuardCapController writes limits.json atomically, preserves ramMb, and skips stale/absent guard dirs", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "guard-cap-"));
  try {
    // Missing telemetry.jsonl -> leaves limits.json untouched
    const empty = createGuardCapController({ dir, env: {}, now: () => 1_000_000 });
    assert.equal(empty.tick({ pcCpuPct: 90, cores: 24, game: "ShooterGame.exe" }).enabled, false);

    // Seed telemetry + existing ramMb
    const t0 = 1_000_000;
    writeFileSync(path.join(dir, "limits.json"), JSON.stringify({ cpuPct: 100, ramMb: 12345 }));
    writeFileSync(path.join(dir, "telemetry.jsonl"), `${JSON.stringify({ type: "tick", t: t0, active: 250, cpuPct: 960, limits: { cpuPct: 100, ramMb: 12345 } })}\n`);
    assert.equal(readGuardSnapshot(dir, { now: t0 + 1000 }).active, 250);
    assert.equal(readGuardSnapshot(dir, { now: t0 + 60_000 }).fresh, false);

    const ctrl = createGuardCapController({ dir, env: {}, now: () => t0 + 2000 });
    const res = ctrl.tick({ pcCpuPct: 90, cores: 24, game: "ShooterGame.exe" });
    assert.equal(res.enabled, true);
    assert.equal(res.changed, true);
    assert.equal(res.guardCpuPct, 40);
    // otherPct = 90 - 40 = 50 -> raw = 70 - 50 = 20
    const written = JSON.parse(readFileSync(path.join(dir, "limits.json"), "utf8"));
    assert.deepEqual(written, { cpuPct: 20, ramMb: 12345, affinityMask: 0x00fff000 });

    // Same reading does not rewrite
    const res2 = ctrl.tick({ pcCpuPct: 90, cores: 24, game: "ShooterGame.exe" });
    assert.equal(res2.changed, false);

    // Opt-out via COMPUTE_GUARD_CAP=0
    const off = createGuardCapController({ dir, env: { COMPUTE_GUARD_CAP: "0" }, now: () => t0 + 3000 });
    assert.equal(off.tick({ pcCpuPct: 95, cores: 24, game: "ShooterGame.exe" }).enabled, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
