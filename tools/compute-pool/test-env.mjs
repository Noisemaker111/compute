// Hermetic test bootstrap: isolates COMPUTE_STATE_DIR into a fresh empty temp dir (auto-cleaned on exit) and sets COMPUTE_ALLOW_REAL_CLOUD=0 before any Compute module runs.
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

let ownedTempDir = null;
let cleanupRegistered = false;

/** Ensure this test process has an isolated COMPUTE_STATE_DIR and COMPUTE_ALLOW_REAL_CLOUD=0 unless already configured by the caller. */
export function ensureTestEnv() {
  if (!process.env.COMPUTE_STATE_DIR || !process.env.COMPUTE_STATE_DIR.trim()) {
    const dir = mkdtempSync(path.join(os.tmpdir(), "compute-test-state-"));
    process.env.COMPUTE_STATE_DIR = dir;
    ownedTempDir = dir;
    if (!cleanupRegistered) {
      cleanupRegistered = true;
      process.once("exit", () => {
        if (!ownedTempDir) return;
        try {
          rmSync(ownedTempDir, { recursive: true, force: true });
        } catch {}
      });
    }
  }
  if (process.env.COMPUTE_ALLOW_REAL_CLOUD === undefined || process.env.COMPUTE_ALLOW_REAL_CLOUD === "") {
    process.env.COMPUTE_ALLOW_REAL_CLOUD = "0";
  }
  return {
    stateDir: process.env.COMPUTE_STATE_DIR,
    allowRealCloud: process.env.COMPUTE_ALLOW_REAL_CLOUD,
    ownedTempDir,
  };
}

export const TEST_ENV = ensureTestEnv();
export const TEST_STATE_DIR = TEST_ENV.stateDir;
