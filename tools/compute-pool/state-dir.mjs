// Layer-0 hermetic state boundary (COMPUTE_STATE_DIR) and fail-closed real-cloud guard (COMPUTE_ALLOW_REAL_CLOUD=0) for all Compute pool modules and tests.
import os from "node:os";
import path from "node:path";

/** Root directory for Compute state files: resolved COMPUTE_STATE_DIR when set, else ~/.compute-fleet. Evaluated dynamically per call. */
export function computeStateDir(env = process.env) {
  const raw = env?.COMPUTE_STATE_DIR;
  if (typeof raw === "string" && raw.trim()) return path.resolve(raw.trim());
  return path.join(os.homedir(), ".compute-fleet");
}

/** Resolve a Compute state path under computeStateDir() dynamically at call time (never frozen at import time). */
export function statePath(...parts) {
  return path.join(computeStateDir(), ...parts);
}

/** True when unmocked cloud/remote subprocess spawns are blocked (COMPUTE_ALLOW_REAL_CLOUD=0). */
export function isRealCloudBlocked(env = process.env) {
  return String(env?.COMPUTE_ALLOW_REAL_CLOUD ?? "").trim() === "0";
}

/** Thrown when code attempts to spawn an unmocked cloud CLI or live SSH while COMPUTE_ALLOW_REAL_CLOUD=0. */
export class RealCloudBlockedError extends Error {
  constructor(tool, detail = "") {
    const suffix = detail ? ` (${detail})` : "";
    super(
      `Real cloud/remote call blocked by COMPUTE_ALLOW_REAL_CLOUD=0: attempted to spawn ${tool}${suffix}. ` +
      `Pass a mock runner/transport in tests, or unset COMPUTE_ALLOW_REAL_CLOUD for live runs.`,
    );
    this.name = "RealCloudBlockedError";
    this.code = "COMPUTE_REAL_CLOUD_BLOCKED";
    this.tool = tool;
    this.detail = detail;
  }
}

/** Fail closed before spawning an unmocked external cloud CLI or live SSH process when COMPUTE_ALLOW_REAL_CLOUD=0. */
export function assertCloudAllowed(tool, detail = "", env = process.env) {
  if (isRealCloudBlocked(env)) {
    throw new RealCloudBlockedError(tool, detail);
  }
}
