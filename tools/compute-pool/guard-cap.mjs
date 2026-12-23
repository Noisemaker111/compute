// guard-cap — dynamic OS-enforced CPU rate + half-CPU affinity controller for main-t3-guard (win-supervise.exe guard).
//
// Why (2026-12-22, ask 111):
//   Command-list refusals and hooks missed pnpm/vp, chrome-headless-shell, openark.ts wrappers, and `COMPUTE_HOOK_OFF=1`
//   launched through pwsh under agy.exe. With limits.json left at {"cpuPct":100,"ramMb":0}, T3's guard Job Object burned
//   10-12 of 24 cores and pushed the PC to 94-99% while ARK dropped to 22-33 FPS (44-47 FPS at <=16.5/24 cores, ~70%).
//   Capping main-t3-guard in the kernel holds EVERY descendant T3 starts — whatever the command is called — inside the
//   room left under the 70% whole-PC target, while opening back up automatically when the game closes or the PC is idle.
//
// Runs inside compute-daemon.mjs on the existing `pc meter` tick (no extra timer, no extra subprocess). Atomic writes to
// limits.json only when values change. Preserves existing ramMb. Old win-supervise.exe ignores unknown `affinityMask`;
// updated win-supervise.exe enforces JOB_OBJECT_LIMIT_AFFINITY (upper half of logical CPUs / CCD 1 while gaming).
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PC_TARGET_PCT } from "./pc-budget.mjs";
import { statePath } from "./state-dir.mjs";

export const GUARD_DIR_NAME = "main-t3-guard";
export const GUARD_TELEMETRY_STALE_MS = 45_000; // 3x the 15 s file interval after guard telemetry rotation
export const GUARD_GAME_FLOOR_PCT = 15; // ~3.6 of 24 cores: T3 server + chats never freeze during heavy game spikes
export const GUARD_GAME_CEIL_PCT = 45;  // ~10.8 of 24 cores: keep >=55% unreserved while a game is open
export const GUARD_IDLE_FLOOR_PCT = 30; // ~7.2 of 24 cores when no game is open (avoids choking chats on brief spikes)
export const GUARD_IDLE_CEIL_PCT = 75;  // keep >=25% headroom below 100% when idle; gaming stays at PC_TARGET_PCT (70%)
export const GUARD_RAMP_UP_STEP = 4;    // slow rise avoids Defender-coupled sawtooth; drops are immediate
export const GUARD_RAISE_DEADBAND = 2;
export const GUARD_LOG_MAX_BYTES = 1 << 20;

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

/** Upper half of logical CPUs as a JS bitmask (e.g. 24 threads -> 0x00FFF000, CCD 1 on Ryzen 9 3900X). 0 = all cores. */
export function halfCpuMask(cores) {
  const n = Math.floor(Number(cores) || 0);
  if (n < 4 || n > 52) return 0; // JS safe integer limit is 53 bits
  const half = Math.floor(n / 2);
  let mask = 0;
  for (let i = half; i < n; i++) mask += 2 ** i;
  return mask;
}

/** Read the newest `tick` row from telemetry.jsonl by tailing at most 256 KB (safe on an 800 MB legacy file). */
export function readGuardSnapshot(dir = statePath(GUARD_DIR_NAME), { now = Date.now(), staleMs = GUARD_TELEMETRY_STALE_MS } = {}) {
  const file = path.join(dir, "telemetry.jsonl");
  if (!existsSync(file)) return null;
  let fd = null;
  try {
    fd = openSync(file, "r");
    const size = fstatSync(fd).size;
    if (size <= 0) return null;
    const len = Math.min(size, 256 * 1024);
    const buf = Buffer.allocUnsafe(len);
    const got = readSync(fd, buf, 0, len, size - len);
    const text = buf.toString("utf8", 0, got);
    const lines = text.split(/\r?\n/);
    for (let i = lines.length - 1; i >= (len < size ? 1 : 0); i--) {
      const line = lines[i];
      if (!line || !line.includes('"type":"tick"')) continue;
      try {
        const row = JSON.parse(line);
        if (row?.type !== "tick" || typeof row.t !== "number") continue;
        const fresh = now - row.t <= staleMs;
        return {
          at: row.t,
          fresh,
          cpuPctOneCore: Number.isFinite(Number(row.cpuPct)) ? Number(row.cpuPct) : null,
          active: Number.isFinite(Number(row.active)) ? Number(row.active) : null,
          limitCpuPct: Number.isFinite(Number(row.limits?.cpuPct)) ? Number(row.limits.cpuPct) : null,
          limitRamMb: Number.isFinite(Number(row.limits?.ramMb)) ? Number(row.limits.ramMb) : 0,
          limitAffinityMask: Number.isFinite(Number(row.limits?.affinityMask)) ? Number(row.limits.affinityMask) : 0,
        };
      } catch {}
    }
  } catch {} finally {
    if (fd !== null) try { closeSync(fd); } catch {}
  }
  return null;
}

/**
 * Pure policy step for main-t3-guard's OS ceiling.
 * Returns { cpuPct, affinityMask, targetPct, otherPct, guardCpuPct, rawPct, gaming, reason }.
 */
export function computeGuardCap({
  pcCpuPct,
  cores = 24,
  game = null,
  guardCpuOneCorePct = 0,
  guardLimitCpuPct = null,
  prevCpuPct = null,
  targetPct = PC_TARGET_PCT,
  gameFloorPct = GUARD_GAME_FLOOR_PCT,
  gameCeilPct = GUARD_GAME_CEIL_PCT,
  idleFloorPct = GUARD_IDLE_FLOOR_PCT,
  idleCeilPct = GUARD_IDLE_CEIL_PCT,
  rampUpStep = GUARD_RAMP_UP_STEP,
  raiseDeadband = GUARD_RAISE_DEADBAND,
} = {}) {
  const gaming = Boolean(game);
  const floor = gaming ? gameFloorPct : idleFloorPct;
  const ceil = gaming ? gameCeilPct : idleCeilPct;
  const affinityMask = gaming ? halfCpuMask(cores) : 0;

  if (pcCpuPct == null || !Number.isFinite(Number(pcCpuPct))) {
    return {
      cpuPct: floor,
      affinityMask,
      targetPct,
      otherPct: null,
      guardCpuPct: null,
      rawPct: floor,
      gaming,
      reason: `no live PC CPU reading; holding safe ${floor}% floor`,
    };
  }

  const c = Math.max(1, Number(cores) || 1);
  const whole = clamp(Number(pcCpuPct), 0, 100);
  const prevValid = prevCpuPct != null && Number.isFinite(Number(prevCpuPct));
  const rawGuardShare = Number.isFinite(Number(guardCpuOneCorePct)) && Number(guardCpuOneCorePct) > 0
    ? clamp(Number(guardCpuOneCorePct) / c, 0, whole)
    : 0;
  // Clamp reported guard share to the cap that was active during that telemetry sample (guardLimitCpuPct, when known),
  // never to a newer not-yet-applied prevCpuPct: prevents double-drops after a cap change while still correcting legacy
  // win-supervise emit_tick() wall-time skew (~15% overshoot above the active cap).
  const activeCap = guardLimitCpuPct != null && Number.isFinite(Number(guardLimitCpuPct))
    ? clamp(Number(guardLimitCpuPct), 5, 100)
    : null;
  const guardShare = activeCap != null ? Math.min(rawGuardShare, activeCap) : rawGuardShare;
  const effectiveTarget = gaming ? targetPct : Math.max(targetPct, ceil);
  const otherPct = Math.round(Math.max(0, whole - guardShare));
  const rawPct = clamp(Math.round(effectiveTarget - otherPct), floor, ceil);

  let cpuPct = rawPct;
  if (prevValid) {
    const prev = clamp(Math.round(Number(prevCpuPct)), 5, 100);
    if (rawPct > prev) {
      if (rawPct - prev <= raiseDeadband) cpuPct = prev;
      else cpuPct = Math.min(rawPct, prev + rampUpStep);
    }
    // Drops are immediate so sudden game/Defender/agent spikes cannot sit near 100%.
  }
  cpuPct = clamp(cpuPct, floor, ceil);
  const why = `${gaming ? `game ${game}` : "no game"}: PC ${Math.round(whole)}%, guard ${Math.round(guardShare)}%, other ${otherPct}% -> target ${effectiveTarget}% (${rawPct}% raw, floor ${floor}%, ceil ${ceil}%)`;
  return { cpuPct, affinityMask, targetPct: effectiveTarget, otherPct, guardCpuPct: Math.round(guardShare), rawPct, gaming, reason: why };
}

function readExistingLimits(file) {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    return raw && typeof raw === "object" ? raw : null;
  } catch {
    return null;
  }
}

function logCapChange(file, row, maxBytes = GUARD_LOG_MAX_BYTES) {
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    try {
      if (statSync(file).size > maxBytes) renameSync(file, `${file}.1`);
    } catch {}
    appendFileSync(file, `${JSON.stringify(row)}\n`);
  } catch {}
}

/**
 * Stateful controller driven on every compute-daemon `pc meter` tick.
 * Only acts when `<dir>/telemetry.jsonl` exists and COMPUTE_GUARD_CAP !== "0".
 */
export function createGuardCapController({ dir = statePath(GUARD_DIR_NAME), env = process.env, now = Date.now } = {}) {
  const limitsFile = path.join(dir, "limits.json");
  const teleFile = path.join(dir, "telemetry.jsonl");
  const logFile = path.join(dir, "guard-cap.jsonl");
  let lastWritten = readExistingLimits(limitsFile);
  let lastStatus = null;

  return {
    tick({ pcCpuPct, cores, game }) {
      const snap = readGuardSnapshot(dir, { now: now() });
      const guardCpuPct = snap?.fresh && snap.cpuPctOneCore != null && cores > 0
        ? Math.round((snap.cpuPctOneCore / cores) * 10) / 10
        : null;
      const enabled = String(env?.COMPUTE_GUARD_CAP ?? "").trim() !== "0";
      if (!enabled || !existsSync(teleFile)) {
        lastStatus = {
          enabled: false,
          guardCpuPct,
          guardCapPct: lastWritten?.cpuPct ?? snap?.limitCpuPct ?? null,
          guardProcs: snap?.fresh ? snap.active : null,
          guardAffinityMask: lastWritten?.affinityMask ?? snap?.limitAffinityMask ?? 0,
        };
        return lastStatus;
      }

      const existing = readExistingLimits(limitsFile) ?? lastWritten;
      const decision = computeGuardCap({
        pcCpuPct,
        cores,
        game,
        guardCpuOneCorePct: snap?.fresh ? (snap.cpuPctOneCore ?? 0) : 0,
        guardLimitCpuPct: snap?.fresh ? (snap.limitCpuPct ?? null) : null,
        prevCpuPct: existing?.cpuPct ?? null,
      });
      const ramMb = Number.isFinite(Number(existing?.ramMb)) ? Number(existing.ramMb) : 0;
      const next = { cpuPct: decision.cpuPct, ramMb, affinityMask: decision.affinityMask };
      const changed =
        !existing ||
        existing.cpuPct !== next.cpuPct ||
        (Number(existing.affinityMask) || 0) !== next.affinityMask ||
        (Number(existing.ramMb) || 0) !== next.ramMb;

      if (changed) {
        try {
          mkdirSync(dir, { recursive: true });
          const tmp = `${limitsFile}.${process.pid}.tmp`;
          writeFileSync(tmp, JSON.stringify(next));
          renameSync(tmp, limitsFile);
          lastWritten = next;
          logCapChange(logFile, { t: new Date(now()).toISOString(), ...next, pcCpuPct, guardCpuPct, game: game ?? null, why: decision.reason });
        } catch {}
      }

      lastStatus = {
        enabled: true,
        guardCpuPct,
        guardCapPct: next.cpuPct,
        guardProcs: snap?.fresh ? snap.active : null,
        guardAffinityMask: next.affinityMask,
        reason: decision.reason,
        changed,
      };
      return lastStatus;
    },
    get status() {
      return lastStatus;
    },
  };
}
