// Hermetic test bootstrap: gives each test process its own fresh COMPUTE_STATE_DIR (auto-cleaned on exit), sets COMPUTE_ALLOW_REAL_CLOUD=0 before any Compute module runs, and keeps the shells tests spawn from reading startup files.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

let ownedTempDir = null;
let cleanupRegistered = false;

/** Ensure this test process has its own COMPUTE_STATE_DIR (inside the caller's, when one is set) and COMPUTE_ALLOW_REAL_CLOUD=0 unless the caller set it. */
export function ensureTestEnv() {
  const given = process.env.COMPUTE_STATE_DIR?.trim();
  if (!ownedTempDir) {
    // One dir per process even when the caller gave one: the door and check.mjs hand every test file the same dir,
    // and state scoped to it leaked between files running at once (pin.test.mjs held the "pc-slot" lock while
    // pc-slots.test.mjs's first job asked for it, so that job was refused).
    if (given) mkdirSync(given, { recursive: true });
    const dir = mkdtempSync(given ? path.join(given, "proc-") : path.join(os.tmpdir(), "compute-test-state-"));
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
  // A `bash -c` a test spawns must not read startup files. Debian's bash sources /etc/bash.bashrc and ~/.bashrc
  // when SSH_CLIENT is set and SHLVL < 2, which is the door's case (`ssh box '... && exec node door.mjs'` leaves
  // SHLVL=0). Boat's /etc/bash.bashrc puts /usr/local/cargo/bin first before its interactive guard, so the box's
  // real rustc beat a test's fake one. BASH_ENV is the same leak by another door.
  for (const k of ["SSH_CLIENT", "SSH2_CLIENT", "BASH_ENV"]) delete process.env[k];
  return {
    stateDir: process.env.COMPUTE_STATE_DIR,
    allowRealCloud: process.env.COMPUTE_ALLOW_REAL_CLOUD,
    ownedTempDir,
  };
}

export const TEST_ENV = ensureTestEnv();
export const TEST_STATE_DIR = TEST_ENV.stateDir;
