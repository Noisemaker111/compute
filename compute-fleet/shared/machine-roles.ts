// Machine roles: public code names a machine by what it does, never by which machine it is.
//
// The owner's real names (a hostname, a host key, an ssh alias) live only in the untracked ~/.compute-fleet/machines.json
// ({ "roles": { "game-host": "...", "pool-box": "...", "door-runner": "..." } }). The hub gets them at deploy time:
// alchemy.run.ts passes `roles` as MACHINE_ROLES, and the hub tags each fleet node with the role it plays. A hub deployed
// without the file still knows a machine labelled by its role name ("game-host", "pool-box").

/** The box that hosts the live game servers: the "vps" place and its T3 environment. */
export const GAME_HOST = "game-host";
/** The 12-core Linux pool box (a dedicated fleet node; host-guard key "pool-box"). */
export const POOL_BOX = "pool-box";
/** The ssh alias the door runs its checks on. */
export const DOOR_RUNNER = "door-runner";
export const MACHINE_ROLE_NAMES = [GAME_HOST, POOL_BOX, DOOR_RUNNER] as const;
export type MachineRole = (typeof MACHINE_ROLE_NAMES)[number];
export type MachineRoles = Partial<Record<MachineRole, string>>;

/** Role -> real name from MACHINE_ROLES (a JSON object string) or machines.json's `roles`; junk reads as none. */
export function parseMachineRoles(raw: unknown): MachineRoles {
  let v: unknown = raw;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      return {};
    }
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return {};
  const out: MachineRoles = {};
  for (const role of MACHINE_ROLE_NAMES) {
    const real = (v as Record<string, unknown>)[role];
    if (typeof real === "string" && real.trim()) out[role] = real.trim();
  }
  return out;
}

/** True when `text` (a node's id, label or hostname) names `role`: its real name or the role name appears in it. */
export function mentionsRole(text: string, role: MachineRole, roles: MachineRoles = {}): boolean {
  const hay = String(text ?? "").toLowerCase();
  if (!hay) return false;
  const real = roles[role]?.toLowerCase();
  return Boolean((real && hay.includes(real)) || hay.includes(role));
}

/** The role a fleet node plays (game host first), or null. */
export function nodeRole(node: { id: string; label: string; hardware?: { hostname?: string } | null }, roles: MachineRoles = {}): MachineRole | null {
  const hay = `${node.id} ${node.label} ${node.hardware?.hostname ?? ""}`;
  return MACHINE_ROLE_NAMES.find((r) => mentionsRole(hay, r, roles)) ?? null;
}

/** A guard-policy host key as public code spells it: a key written with a machine's real name becomes its role. */
export function canonicalHostKey(key: string, roles: MachineRoles = {}): string {
  const k = String(key ?? "");
  for (const role of MACHINE_ROLE_NAMES) if (roles[role]?.toLowerCase() === k.toLowerCase()) return role;
  return k;
}
