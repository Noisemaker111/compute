import "./test-env.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readFleetPc } from "./fleet-load.mjs";

test("the PC part of fleet-load.json counts only while fresh", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fleet-load-"));
  try {
    const file = path.join(dir, "fleet-load.json");
    writeFileSync(file, JSON.stringify({ pc: { cpuPct: 6, at: 1000 } }));
    assert.equal(readFleetPc(file, { now: 1000 }).cpuPct, 6);
    assert.equal(readFleetPc(file, { now: 100_000 }), null);
    writeFileSync(file, JSON.stringify({ pc: null }));
    assert.equal(readFleetPc(file, { now: 1000 }), null);
    assert.equal(readFleetPc(path.join(dir, "missing.json")), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
