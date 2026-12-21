// Machine roles: public code names a machine by what it does, never by which machine it is.
//
// The owner's real names live only in the untracked machines.json in the state dir (~/.compute-fleet/machines.json):
//
//   {
//     "roles": { "game-host": "<its hostname>", "pool-box": "<its host key>", "door-runner": "<its ssh alias>" },
//     "providers": { "api-vps": { "id": "<provider id in hosts.json>", "name": "<display name>", "api": "https://…", "signIn": "https://…" } }
//   }
//
// A role with no entry resolves to its own name, so a fresh install and every test (each has its own state dir) see
// only role names. Old keys in local files (guard-policy hosts.*, hosts.json provider values) read through the map.
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { computeStateDir } from "./state-dir.mjs";

/** The box that hosts the live game servers (the "vps" place, its T3 environment, host-guard key "vps"). */
export const GAME_HOST = "game-host";
/** The 12-core Linux pool box (a dedicated fleet node; host-guard key "pool-box"). */
export const POOL_BOX = "pool-box";
/** The ssh alias the door runs its checks on. */
export const DOOR_RUNNER = "door-runner";
export const ROLES = Object.freeze([GAME_HOST, POOL_BOX, DOOR_RUNNER]);
/** The rented-server provider whose cancel goes through its own API (hosts.ts `compute host cancel --apply`). */
export const API_PROVIDER = "api-vps";

export const MACHINES_STATE = "machines.json";

export function machinesPath(env = process.env) {
  return env?.COMPUTE_MACHINES_FILE || path.join(computeStateDir(env), MACHINES_STATE);
}

const EMPTY = Object.freeze({ roles: Object.freeze({}), providers: Object.freeze({}) });
const cache = new Map();

/** { roles, providers } from machines.json (empty when the file is missing or unreadable). Re-read when it changes. */
export function readMachines(file = machinesPath()) {
  let st;
  try {
    st = statSync(file);
  } catch {
    cache.delete(file);
    return EMPTY;
  }
  const hit = cache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.value;
  let value = EMPTY;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
    const roles = Object.fromEntries(Object.entries(obj(raw.roles)).filter(([, v]) => typeof v === "string" && v.trim()).map(([k, v]) => [k, v.trim()]));
    const providers = Object.fromEntries(Object.entries(obj(raw.providers)).filter(([, v]) => v && typeof v === "object"));
    value = { roles, providers };
  } catch {}
  cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, value });
  return value;
}

/** The real name for `role` (an ssh alias, hostname or host key), or the role name itself when none is mapped. */
export function machineName(role, machines = readMachines()) {
  return machines.roles?.[role] || role;
}

/** The role a real name stands for (case-insensitive exact match), or null. A role name is its own role. */
export function roleOf(name, machines = readMachines()) {
  const n = String(name ?? "").trim().toLowerCase();
  if (!n) return null;
  if (ROLES.includes(n)) return n;
  for (const [role, real] of Object.entries(machines.roles ?? {})) if (real.toLowerCase() === n) return role;
  return null;
}

/** True when `text` (a hostname, a node's id or label) names `role`: its real name or the role name appears in it. */
export function mentions(text, role, machines = readMachines()) {
  const hay = String(text ?? "").toLowerCase();
  if (!hay) return false;
  const real = machines.roles?.[role]?.toLowerCase();
  return Boolean((real && hay.includes(real)) || hay.includes(role));
}

/** A host key as public code spells it: an old real-name key from a local file becomes its role. */
export function canonicalHostKey(key, machines = readMachines()) {
  const k = String(key ?? "").toLowerCase();
  return roleOf(k, machines) ?? k;
}

/** The neutral provider id for a provider value read from a local file (the real id maps to its neutral one). */
export function canonicalProvider(provider, machines = readMachines()) {
  const p = String(provider ?? "");
  for (const [id, cfg] of Object.entries(machines.providers ?? {})) if (cfg?.id && String(cfg.id).toLowerCase() === p.toLowerCase()) return id;
  return p;
}

/** The provider value to write back to a local file: the owner's real id when one is mapped, else the neutral id. */
export function localProvider(provider, machines = readMachines()) {
  const cfg = machines.providers?.[provider];
  return typeof cfg?.id === "string" && cfg.id ? cfg.id : provider;
}

/** How to show a neutral provider id: its mapped display name, else the id. */
export function providerName(provider, machines = readMachines()) {
  const cfg = machines.providers?.[provider];
  return typeof cfg?.name === "string" && cfg.name ? cfg.name : provider;
}

/** The provider's API config ({ api, signIn, name }) from machines.json, or null when none is set up. */
export function providerApi(provider, machines = readMachines()) {
  const cfg = machines.providers?.[provider];
  if (!cfg || typeof cfg.api !== "string" || typeof cfg.signIn !== "string") return null;
  return { api: cfg.api.replace(/\/+$/, ""), signIn: cfg.signIn, name: providerName(provider, machines) };
}
