// trash — how compute deletes a big tree. On Windows a synchronous recursive delete of a few hundred thousand files pins
// the disk and stalls the PC, so the tree is renamed into the volume's .trash at once and trash-reaper (Blood,
// tools/trash-reaper-blood/) deletes it at background CPU and very low I/O priority, never following a junction.
// Elsewhere (and only where no reaper is configured) it is a plain recursive delete.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, rmSync } from "node:fs";
import { nativeExe } from "../native.mjs";

let unbuilt = false;
/** The reaper to use: COMPUTE_TRASH_REAPER, else the built one on Windows, else none (cleanup still works, only slower). */
export function trashReaper(env = process.env) {
  if (env.COMPUTE_TRASH_REAPER) return env.COMPUTE_TRASH_REAPER;
  if (process.platform !== "win32" || unbuilt) return null;
  try {
    return nativeExe("trash-reaper");
  } catch (e) {
    unbuilt = true;
    console.error(`trash: deleting in place, the reaper did not build: ${e.message}`);
    return null;
  }
}

const run = (exe, args) => spawnSync(exe, args, { encoding: "utf8", windowsHide: true });

/**
 * Removes the tree at `p` and returns only when it is gone. Throws when it could not be moved (in use: nothing was
 * deleted) or could not be fully deleted (the rest is left in .trash, where the next drain retries it).
 */
export function removeTree(p, { exe = trashReaper() } = {}) {
  if (!lstatSync(p, { throwIfNoEntry: false })) return;
  if (!exe) return rmSync(p, { recursive: true, force: true, maxRetries: 3 });
  const tossed = run(exe, ["toss", "--no-drain", "--", p]);
  const m = /-> (.+) \(rename \d+ us\)/.exec(tossed.stdout ?? "");
  if (tossed.status !== 0 || !m) throw new Error((tossed.stderr || tossed.error?.message || "trash-reaper toss failed").trim());
  const dest = m[1];
  const drained = run(exe, ["drain", "--trash", dest.slice(0, Math.max(dest.lastIndexOf("/"), dest.lastIndexOf("\\")))]);
  if (existsSync(dest)) throw new Error(`partly deleted, the rest is at ${dest}: ${(drained.stderr || drained.stdout || "").trim()}`);
}
