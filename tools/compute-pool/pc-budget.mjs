// pc-budget — the one rule for how much of Jon's PC agent work may use: a whole-PC CPU target.
//
// Jon (2026-12-21, ask 11): "we can use more just not 99% all the time like maybe 70% idk". Decided: the whole PC aims
// at ~70% CPU. Agent work gets what is left after his game, Defender and the desktop (everything that is not agent work,
// measured live), and a running game is always counted at no less than its floor, so a game in a quiet scene still has
// room to spike. Over the target, work queues or spills to the remote boxes, never onto the PC. Whatever does run here
// runs with no CPU cap (agents' background jobs below-normal, host-guard.mjs): this admission rule is the only throttle (self-throttle.mjs keeps it so).
//
//   room = TARGET - (whole-PC CPU, with the game raised to its floor)
//   a job needing `cores` fits when cores / pc cores * 100 <= room

/** The whole-PC CPU target, % of all cores. */
export const PC_TARGET_PCT = 70;
/** A running game always counts as at least this share of the PC, % of all cores. */
export const GAME_FLOOR_PCT = 35;

/**
 * Room for more agent work on the PC, in % of the whole machine (may be negative: over target).
 * pc: { cpuPct, gameCpuPct?, game? | activeGames? }. Unknown CPU counts as over target: no measurement, no room.
 */
export function pcRoomPct(pc, { targetPct = PC_TARGET_PCT, gameFloorPct = GAME_FLOOR_PCT } = {}) {
  const cpu = Number(pc?.cpuPct);
  if (pc?.cpuPct == null || !Number.isFinite(cpu)) return null;
  const gaming = Boolean(pc?.game) || Boolean(pc?.activeGames?.length);
  const game = Number.isFinite(Number(pc?.gameCpuPct)) ? Number(pc.gameCpuPct) : 0;
  const used = gaming ? cpu - Math.min(game, cpu) + Math.max(game, gameFloorPct) : cpu;
  return Math.round(targetPct - used);
}

/** A job's share of the PC, %: `cores` of the PC's cores (default one core). Unknown PC cores: 0, so only the PC's own CPU decides. */
export const jobPct = (cores, pcCores) => (pcCores > 0 ? (Math.max(1, Number(cores) || 1) / pcCores) * 100 : 0);

/**
 * Why a job of `cores` cores may not start on the PC now, else null. Over the target it never starts here: it queues or
 * goes to a remote box (the caller decides which).
 */
export function pcOverTarget(pc, cores = 1, opts = {}) {
  const room = pcRoomPct(pc, opts);
  const target = opts.targetPct ?? PC_TARGET_PCT;
  if (room == null) return "no live whole-PC CPU reading, so no room is assumed";
  const need = jobPct(cores, Number(pc?.cores) || 0);
  if (room > 0 && need <= room) return null; // at the target is full
  const gaming = Boolean(pc?.game) || Boolean(pc?.activeGames?.length);
  const gameNote = gaming ? `, the game counted at >= ${opts.gameFloorPct ?? GAME_FLOOR_PCT}%` : "";
  return `CPU ${pc.cpuPct}%${gameNote}: ${Math.max(0, room)}% left under the ${target}% whole-PC target, the job needs ~${Math.round(need)}%`;
}
