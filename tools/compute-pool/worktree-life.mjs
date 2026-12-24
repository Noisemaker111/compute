// worktree-life — how long agent worktrees live, and which ones are finished (work on trunk, nothing local) but still on disk.
//
//   node tools/compute-pool/worktree-life.mjs [--json] [--log=file.jsonl] [--reap [--apply]] [--settled-hours=24] [--orphan-days=3] [root ...]   (default root: ~/.t3/worktrees)
//
// For every linked git worktree under the roots: its age (folder creation), whether its HEAD is on trunk (an ancestor of the
// remote default branch or door.json trunk, or every commit patch-equivalent to one there), local changes (uncommitted or
// untracked files), and the first non-regenerable ignored path. "finished" = on trunk and no local changes; --reap lists (and
// with --apply removes) the finished ones keepWhy() clears plus detached ghost worktree shells left behind by failed removals.
import { execFile } from "node:child_process";
import { appendFileSync, existsSync, lstatSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const IS_WIN = process.platform === "win32";
const DAY = 86_400_000;
const HOUR = 3_600_000;
export const DEFAULT_SETTLED_QUIET_MS = 24 * HOUR;
export const DEFAULT_ORPHAN_MIN_AGE_DAYS = 3;
export const DEFAULT_GHOST_MIN_AGE_MS = HOUR;

const REGENERABLE_DIR_NAMES = new Set(["node_modules", "target", "dist", "build", ".turbo", ".next", ".cache", "out", ".vite", ".parcel-cache"]);

/** True when a gitignored relative path is purely regenerable build/package output that should not block reaping a clean landed worktree. */
export function isRegenerableIgnored(relPath) {
  if (!relPath) return false;
  const norm = relPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!norm) return false;
  if (/\.tsbuildinfo$/i.test(norm)) return true;
  const parts = norm.split("/");
  return parts.some((p) => REGENERABLE_DIR_NAMES.has(p));
}

const git = (cwd, args, timeout = 120_000) =>
  new Promise((res) =>
    execFile("git", ["-C", cwd, ...args], { encoding: "utf8", timeout, windowsHide: true, maxBuffer: 64 << 20 }, (e, out, err) =>
      res({ code: e ? (typeof e.code === "number" ? e.code : -1) : 0, out: (out || "").trim(), err: (err || "").trim() }),
    ),
  );

/** Linked worktree dirs (a `.git` FILE) under root, not descending into a worktree or node_modules. */
export function findWorktrees(root, maxDepth = 4) {
  const out = [];
  const walk = (dir, depth) => {
    let ents;
    try {
      ents = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const dotgit = ents.find((e) => e.name === ".git");
    if (dotgit) {
      if (dotgit.isFile()) out.push(dir);
      return;
    }
    if (depth >= maxDepth) return;
    for (const e of ents) if (e.isDirectory() && !e.isSymbolicLink() && e.name !== "node_modules") walk(path.join(dir, e.name), depth + 1);
  };
  walk(root, 0);
  return out;
}

/** True when `dir` (no `.git`) is a detached/aborted worktree shell: either a `.removing-*` temp dir or a dir holding only
 *  regenerable build/dep dirs (node_modules/, target/, dist/, ...) and empty wrapper folders, with zero real files outside them. */
export function isGhostWorktreeDir(dir) {
  if (existsSync(path.join(dir, ".git"))) return false;
  const base = path.basename(dir);
  if (/\.removing-[A-Za-z0-9_-]+$/.test(base)) return true;
  let sawRegenerable = false;
  const check = (cur, depth) => {
    let ents;
    try {
      ents = readdirSync(cur, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const e of ents) {
      if (e.name === ".git") return false;
      const isDir = e.isDirectory() && !e.isSymbolicLink();
      if (!isDir) return false; // any file outside regenerable dirs -> not a ghost shell
      if (REGENERABLE_DIR_NAMES.has(e.name)) {
        sawRegenerable = true;
        continue;
      }
      if (depth >= 4) return false;
      if (!check(path.join(cur, e.name), depth + 1)) return false;
    }
    return true;
  };
  return check(dir, 0) && sawRegenerable;
}

/** Detached ghost worktree dirs under `<root>/<repo>/<wt>` (or `<root>/<wt>` if `root` is already a repo worktree folder). */
export function findGhostWorktrees(root) {
  const out = [];
  if (!existsSync(root)) return out;
  const isWorktreesTop = /[/\\]\.t3[/\\]worktrees$/i.test(path.resolve(root));
  let topEnts;
  try {
    topEnts = readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  const candidateDirs = [];
  if (isWorktreesTop) {
    for (const repoEnt of topEnts) {
      if (!repoEnt.isDirectory() || repoEnt.isSymbolicLink()) continue;
      const repoDir = path.join(root, repoEnt.name);
      try {
        for (const wtEnt of readdirSync(repoDir, { withFileTypes: true })) {
          if (wtEnt.isDirectory() && !wtEnt.isSymbolicLink()) candidateDirs.push(path.join(repoDir, wtEnt.name));
        }
      } catch {}
    }
  } else {
    for (const wtEnt of topEnts) {
      if (wtEnt.isDirectory() && !wtEnt.isSymbolicLink()) candidateDirs.push(path.join(root, wtEnt.name));
    }
  }
  for (const d of candidateDirs) {
    if (isGhostWorktreeDir(d)) out.push(d);
  }
  return out;
}

/** The remote default branch ref for a repo (door.json's `trunk`, else origin/HEAD, else origin/main, origin/master), or null. */
export async function trunkRef(cwd) {
  try {
    const doorTrunk = JSON.parse(readFileSync(path.join(cwd, "door.json"), "utf8")).trunk;
    if (typeof doorTrunk === "string" && doorTrunk) {
      const ref = `origin/${doorTrunk}`;
      if ((await git(cwd, ["rev-parse", "--verify", "--quiet", `refs/remotes/${ref}`])).code === 0) return ref;
    }
  } catch {}
  const h = await git(cwd, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
  if (h.code === 0 && h.out) return h.out.replace(/^refs\/remotes\//, "");
  for (const r of ["origin/main", "origin/master"]) if ((await git(cwd, ["rev-parse", "--verify", "--quiet", r])).code === 0) return r;
  return null;
}

/** Commits on HEAD that trunk has neither as ancestors nor as patch-equivalent commits (`git cherry` "+" lines). */
export function offTrunkCommits(cherryOut) {
  return cherryOut.split("\n").filter((l) => l.startsWith("+ ")).length;
}

/** One worktree's state. `now` for tests. */
export async function inspect(dir, now = Date.now()) {
  const st = { path: dir, branch: null, ageDays: null, trunk: null, onTrunk: null, offTrunk: null, changes: null, ignored: null, lastCommitDays: null, error: null };
  try {
    const s = statSync(dir);
    st.ageDays = (now - (s.birthtimeMs || s.ctimeMs)) / DAY;
  } catch (e) {
    st.error = `stat: ${e.code ?? e}`;
    return st;
  }
  const t = await git(dir, ["log", "-1", "--format=%ct"]);
  if (t.code !== 0) return { ...st, error: t.err.split("\n")[0] || "git log failed" };
  st.lastCommitDays = (now - Number(t.out) * 1000) / DAY;
  const b = await git(dir, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  st.branch = b.code === 0 ? b.out : null;
  st.trunk = await trunkRef(dir);
  if (st.trunk) {
    if ((await git(dir, ["merge-base", "--is-ancestor", "HEAD", st.trunk])).code === 0) st.offTrunk = 0;
    else {
      const c = await git(dir, ["cherry", st.trunk, "HEAD"], 120_000);
      st.offTrunk = c.code === 0 ? offTrunkCommits(c.out) : null;
    }
    st.onTrunk = st.offTrunk === 0;
  }
  const s = await git(dir, ["status", "--porcelain", "--untracked-files=normal"], 120_000);
  st.changes = s.code === 0 ? s.out.split("\n").filter(Boolean).length : null;
  const ig = await git(dir, ["-c", "core.quotePath=false", "ls-files", "--others", "--ignored", "--exclude-standard", "--directory"], 120_000);
  if (ig.code === 0) st.ignored = ig.out.split("\n").find((l) => l && !isRegenerableIgnored(l)) ?? "";
  return st;
}

export const finished = (w) => w.onTrunk === true && w.changes === 0;

const q = (xs, p) => (xs.length ? xs[Math.min(xs.length - 1, Math.floor(p * xs.length))] : null);
const d = (x) => (x === null ? "-" : x < 1 ? `${(x * 24).toFixed(1)} h` : `${x.toFixed(1)} d`);

/** Totals for a list of inspected worktrees. */
export function summarize(ws) {
  const ages = ws.map((w) => w.ageDays).filter((x) => x !== null).sort((a, b) => a - b);
  const fin = ws.filter(finished);
  const linger = fin.map((w) => w.ageDays).filter((x) => x !== null).sort((a, b) => a - b);
  return {
    total: ws.length,
    ageMedianDays: q(ages, 0.5),
    ageP90Days: q(ages, 0.9),
    ageMaxDays: ages.at(-1) ?? null,
    finished: fin.length,
    finishedWithIgnored: fin.filter((w) => w.ignored && !isRegenerableIgnored(w.ignored)).length,
    lingerMedianDays: q(linger, 0.5),
    lingerMaxDays: linger.at(-1) ?? null,
    offTrunk: ws.filter((w) => w.offTrunk > 0).length,
    localChanges: ws.filter((w) => w.changes > 0).length,
    unknown: ws.filter((w) => w.error || w.onTrunk === null || w.changes === null).length,
  };
}

export function formatSummary(s) {
  return [
    `${s.total} worktrees; age median ${d(s.ageMedianDays)}, 90th pct ${d(s.ageP90Days)}, oldest ${d(s.ageMaxDays)}`,
    `finished (on trunk, no local changes) but still on disk: ${s.finished} — ${s.finishedWithIgnored} of them hold non-regenerable ignored files; their age median ${d(s.lingerMedianDays)}, max ${d(s.lingerMaxDays)}`,
    `hold commits not on trunk: ${s.offTrunk}; hold uncommitted/untracked changes: ${s.localChanges}; state unknown: ${s.unknown}`,
  ].join("\n");
}

/** T3's threads with a worktree, read-only from its state DB: {path, branch, archived, settled, snoozed, pinned, quietMs, settledMs}.
 *  null when unreadable: callers reap nothing. */
export async function t3Threads(db = path.join(os.homedir(), ".t3", "userdata", "statev2.sqlite"), now = Date.now()) {
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const h = new DatabaseSync(db, { readOnly: true });
    try {
      return h
        .prepare("select payload_json, archived_at, deleted_at from orchestration_v2_projection_threads")
        .all()
        .map((r) => ({ ...JSON.parse(r.payload_json), archived: r.archived_at, deleted: r.deleted_at }))
        .filter((t) => t.worktreePath)
        .map((t) => {
          const updatedAtMs = Date.parse(t.updatedAt ?? 0) || 0;
          const settledAtMs = Date.parse(t.settledAt ?? 0) || 0;
          return {
            path: t.worktreePath,
            branch: t.branch ?? null,
            archived: !!(t.archivedAt || t.archived || t.deleted || t.deletedAt),
            settled: !!t.settledAt,
            snoozed: !!(t.snoozedUntil && Date.parse(t.snoozedUntil) > now),
            pinned: !!t.pinnedAt,
            quietMs: now - updatedAtMs,
            settledMs: settledAtMs ? now - settledAtMs : null,
          };
        });
    } finally {
      h.close();
    }
  } catch {
    return null;
  }
}

const k = (p) => path.resolve(p).replace(/\\/g, "/").replace(/\/$/, "").toLowerCase();
/** Why worktree `w` must stay, or null when it is safe to remove. Removable only when ALL hold:
 *  - its HEAD is on trunk (every commit is on the remote or patch-equivalent to trunk),
 *  - it has no uncommitted, untracked, or non-regenerable ignored files (node_modules/, target/, dist/, build/, .turbo/, .next/ are regenerable),
 *  - its branch is not in `protect` (parked work),
 *  - and either:
 *    (a) every owning T3 thread is archived/deleted (quiet >= quietMs, default 1 h) OR settled (not snoozed/pinned, quiet >= settledQuietMs, default 24 h), or
 *    (b) no T3 thread owns it AND it sits inside `~/.t3/worktrees/` AND is at least `orphanMinAgeDays` old (default 3 d).
 *  Active, snoozed, pinned, or freshly settled threads keep theirs; unknown state keeps everything. */
export function keepWhy(w, threads, quietMs = HOUR, protect = new Set(), opts = {}) {
  const settledQuietMs = opts.settledQuietMs ?? DEFAULT_SETTLED_QUIET_MS;
  const orphanMinAgeDays = opts.orphanMinAgeDays ?? DEFAULT_ORPHAN_MIN_AGE_DAYS;
  if (w.error) return `state unknown: ${w.error}`;
  if (w.branch && protect.has(w.branch)) return `branch ${w.branch} is protected`;
  if (w.onTrunk !== true) return w.offTrunk > 0 ? `${w.offTrunk} commit(s) not on trunk` : "trunk unknown";
  if (w.changes !== 0) return w.changes === null ? "status unknown" : `${w.changes} uncommitted/untracked file(s)`;
  if (w.ignored === null) return "ignored files unknown";
  if (w.ignored && !isRegenerableIgnored(w.ignored)) return `holds ignored ${w.ignored}`;
  if (!threads) return "T3 thread state unreadable";
  const me = k(w.path), folder = path.posix.dirname(me);
  const mine = threads.filter((t) => { const p = k(t.path); return p === me || path.posix.dirname(p) === folder && /\/\.t3\/worktrees\/projects\//.test(me); });
  if (!mine.length) {
    if (typeof w.ageDays === "number" && w.ageDays >= orphanMinAgeDays && /\/\.t3\/worktrees\//.test(me)) return null;
    return "no T3 thread owns it";
  }
  const hit = mine.find((t) => t.branch && protect.has(t.branch));
  if (hit) return `its thread's branch ${hit.branch} is protected`;
  for (const t of mine) {
    if (t.archived) {
      if (t.quietMs < quietMs) return "its T3 thread was archived under an hour ago";
      continue;
    }
    if (t.settled && !t.snoozed && !t.pinned) {
      const elapsed = Math.min(t.quietMs, t.settledMs ?? t.quietMs);
      if (elapsed < settledQuietMs) return `its T3 thread was settled under ${(settledQuietMs / HOUR).toFixed(0)} h ago`;
      continue;
    }
    return "its T3 thread is not archived or settled";
  }
  return null;
}

/** Branches never reaped: one per line in ~/.compute-fleet/worktree-protect.txt (# comments). */
export function protectedBranches(file = path.join(os.homedir(), ".compute-fleet", "worktree-protect.txt")) {
  try {
    return new Set(readFileSync(file, "utf8").split("\n").map((l) => l.replace(/#.*/, "").trim()).filter(Boolean));
  } catch {
    return new Set();
  }
}

/** Unlinks top-level/nested symlinks/junctions inside `dir` before recursive deletion so removal never follows links. */
export function unlinkReparsePoints(dir, maxDepth = 4) {
  const walk = (cur, depth) => {
    let ents;
    try {
      ents = readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const p = path.join(cur, e.name);
      let st;
      try {
        st = lstatSync(p);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        try {
          if (IS_WIN) rmdirSync(p);
          else rmSync(p, { force: true });
        } catch {}
        continue;
      }
      if (st.isDirectory() && depth < maxDepth) walk(p, depth + 1);
    }
  };
  walk(dir, 0);
}

/** inspect() over many dirs, `n` at a time; `onEach` sees each result as it lands (for a progress log). */
export async function inspectAll(dirs, n = 6, onEach = () => {}) {
  const out = new Array(dirs.length);
  let next = 0;
  const worker = async () => {
    while (next < dirs.length) {
      const i = next++;
      out[i] = await inspect(dirs[i]);
      onEach(out[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, dirs.length) }, worker));
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const json = args.includes("--json");
  const log = args.find((a) => a.startsWith("--log="))?.slice(6);
  const settledHoursArg = args.find((a) => a.startsWith("--settled-hours="))?.slice(16);
  const orphanDaysArg = args.find((a) => a.startsWith("--orphan-days="))?.slice(14);
  const settledQuietMs = settledHoursArg !== undefined ? Math.max(1, Number(settledHoursArg)) * HOUR : DEFAULT_SETTLED_QUIET_MS;
  const orphanMinAgeDays = orphanDaysArg !== undefined ? Math.max(1, Number(orphanDaysArg)) : DEFAULT_ORPHAN_MIN_AGE_DAYS;
  const roots = args.filter((a) => !a.startsWith("--"));
  if (!roots.length) roots.push(path.join(os.homedir(), ".t3", "worktrees"));
  const ws = await inspectAll(roots.flatMap((r) => findWorktrees(r)), 6, (w) => log && appendFileSync(log, `${JSON.stringify(w)}\n`));
  const s = summarize(ws);
  if (args.includes("--reap")) {
    const threads = await t3Threads();
    const protect = protectedBranches();
    const apply = args.includes("--apply");
    const res = { removed: [], removedGhosts: [], failed: [], kept: {} };
    const pruneRepos = new Set();
    for (const w of ws) {
      const why = keepWhy(w, threads, undefined, protect, { settledQuietMs, orphanMinAgeDays });
      if (why) {
        const key = why.replace(/\b\d+\b/g, "N").replace(/ignored .*/, "ignored files");
        res.kept[key] = (res.kept[key] ?? 0) + 1;
        continue;
      }
      if (!apply) { res.removed.push(w.path); continue; }
      const aside = `${w.path}.reap-${process.pid}`;
      try {
        renameSync(w.path, aside);
        renameSync(aside, w.path);
      } catch (e) {
        res.failed.push(`${w.path}: in use (${e.code ?? e})`);
        continue;
      }
      const common = await git(w.path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
      unlinkReparsePoints(w.path);
      // keepWhy() already verified changes === 0 and onTrunk === true; --force lets git remove worktrees holding ignored target/ or node_modules/.
      const r = await git(w.path, ["worktree", "remove", "--force", w.path]);
      if (existsSync(w.path)) {
        try {
          rmSync(w.path, { recursive: true, force: true, maxRetries: 3 });
        } catch (e) {
          if (r.code !== 0) { res.failed.push(`${w.path}: ${r.err.split("\n")[0]} / ${e.message}`); continue; }
        }
      }
      if (existsSync(w.path)) { res.failed.push(`${w.path}: still on disk after remove`); continue; }
      if (common.code === 0 && common.out) pruneRepos.add(path.dirname(common.out));
      res.removed.push(w.path);
      if (/\/\.t3\/worktrees\/projects\/[^/]+$/.test(k(path.dirname(w.path)))) try { rmdirSync(path.dirname(w.path)); } catch {}
    }
    for (const repoRoot of pruneRepos) await git(repoRoot, ["worktree", "prune"]);
    // Also reap detached ghost worktree shells (no .git, only leftover node_modules/target or .removing-* dirs) older than 1h.
    const now = Date.now();
    for (const g of roots.flatMap((r) => findGhostWorktrees(r))) {
      try {
        if (now - statSync(g).mtimeMs < DEFAULT_GHOST_MIN_AGE_MS) continue;
      } catch { continue; }
      if (!apply) { res.removedGhosts.push(g); continue; }
      const aside = `${g}.reap-${process.pid}`;
      try {
        renameSync(g, aside);
      } catch (e) {
        res.failed.push(`${g}: in use (${e.code ?? e})`);
        continue;
      }
      unlinkReparsePoints(aside);
      try {
        rmSync(aside, { recursive: true, force: true, maxRetries: 3 });
        if (!existsSync(aside)) res.removedGhosts.push(g);
        else res.failed.push(`${g}: ghost still on disk`);
      } catch (e) {
        res.failed.push(`${g}: ${e.message}`);
      }
    }
    console.log(`${apply ? "removed" : "would remove"} ${res.removed.length} worktree(s) + ${res.removedGhosts.length} ghost(s); failed ${res.failed.length}; kept: ${JSON.stringify(res.kept)}`);
    for (const p of res.removed) console.log(`  ${p}`);
    for (const p of res.removedGhosts) console.log(`  [ghost] ${p}`);
    for (const p of res.failed) console.log(`  FAILED ${p}`);
  }
  if (json) console.log(JSON.stringify({ summary: s, worktrees: ws }, null, 1));
  else console.log(formatSummary(s));
}
