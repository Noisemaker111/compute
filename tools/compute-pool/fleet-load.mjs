// The PC's load from ~/.compute-fleet/fleet-load.json, which the Blood daemon writes (tools/compute-daemon-blood/):
// `pc: { cpuPct, cores, game, gameCpuPct, targetPct, at }`, read with no ssh and no PowerShell.
import { readFileSync } from "node:fs";
import { statePath } from "./state-dir.mjs";

export const FLEET_LOAD_STATE = "fleet-load.json";

/** The PC part of fleet-load.json when it is under `staleMs` old, else null (the daemon is down: a broken measurement). */
export function readFleetPc(file = statePath(FLEET_LOAD_STATE), { now = Date.now(), staleMs = 15_000 } = {}) {
  try {
    const f = JSON.parse(readFileSync(file, "utf8"));
    return f?.pc && typeof f.pc.at === "number" && now - f.pc.at <= staleMs ? f.pc : null;
  } catch {
    return null;
  }
}
