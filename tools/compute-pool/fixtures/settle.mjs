// Test helper: wait until every cleanup a remote job leaves running has finished, by taking the jobs' own locks.
// A job's cleanup runs after the job has answered (off the caller's clock), so a test that deletes a folder a job used
// (its cache, its fresh dir, or a HOME holding both) must settle first or it races the cleanup's writes.
//
// The contract with remoteScript's watcher: a job's lock (jobs/<id>.lock, or wt/<key>/<n>.lock for a slot) is held
// until its last write, except the prune, which takes <cache>/prune.lock before the job's lock is let go and holds it
// until the watcher exits. So: wait on every job lock, then look again and wait on every prune.lock. Both the job's
// base (its jobs/ folder) and its cache must be under the folder settled: a job whose lock is elsewhere is invisible.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

const entries = (d) => {
  try {
    return readdirSync(d, { withFileTypes: true });
  } catch {
    return [];
  }
};

let flockOk;
/** True where a `flock` command exists (every Linux place); without it jobs use a fresh dir and leave no cleanup. */
export const hasFlockCommand = () =>
  (flockOk ??= (() => {
    try {
      execFileSync("flock", ["--version"], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  })());

// Never entered: repo trees and stores (a slot or a fresh job dir is a tree too; its lock sits beside it).
const SKIP = new Set([".git", "node_modules", "git", "deps", "target", "cargo-target"]);

/** Job locks and prune locks under `dir`: a cache (.cache/compute-pool), a jobs folder, or a temp HOME holding them. */
function locksUnder(dir, depth = 0, out = { job: [], prune: [] }) {
  const base = path.basename(dir);
  const inWt = path.basename(path.dirname(dir)) === "wt";
  for (const e of entries(dir)) {
    const full = path.join(dir, e.name);
    if (e.isFile() && e.name.endsWith(".lock")) {
      if (e.name === "prune.lock") out.prune.push(full);
      else if (base === "jobs" || inWt) out.job.push(full);
    } else if (e.isDirectory() && depth < 6 && base !== "jobs" && !inWt && !SKIP.has(e.name)) {
      // A dotted name is a repo's file or tool folder, never a cache, except the two a HOME holds (and a repo key in wt/).
      if (base === "wt" || !e.name.includes(".") || e.name === ".cache" || e.name === ".compute-pool") locksUnder(full, depth + 1, out);
    }
  }
  return out;
}

/** Take and drop one lock; a lock file flock had to make (its job already removed it) is removed again. */
function waitOn(lock) {
  const had = existsSync(lock);
  execFileSync("flock", [lock, "true"]);
  if (!had || (!lock.endsWith("prune.lock") && !existsSync(lock.slice(0, -5)))) rmSync(lock, { force: true });
}

/** Wait (on the jobs' own locks) until every cleanup after a job under `dir` is done: no write of it is left. */
export function settle(dir) {
  if (!hasFlockCommand()) return;
  for (const l of locksUnder(dir).job) waitOn(l);
  // Looked for again: a watcher makes its prune.lock (and the cache folder) before it lets its job's lock go.
  for (const l of locksUnder(dir).prune) waitOn(l);
}

/**
 * rmSync for a test's temp folder that a remote job may have used: waits for that job's cleanup first. Tests that
 * run remote scripts import this as their rmSync, so none of them can race a cleanup by forgetting to settle.
 */
export function rmTree(target, opts = { recursive: true, force: true }) {
  settle(target);
  rmSync(target, opts);
}
