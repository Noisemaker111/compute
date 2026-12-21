// worktree-life — how long agent worktrees live, and which ones are finished (work on trunk, nothing local) but still on disk.
//
//   node tools/compute-pool/worktree-life.mjs [--json] [--log=file.jsonl] [--reap [--apply]] [root ...]   (default root: ~/.t3/worktrees)
//
// For every linked git worktree under the roots: its age (folder creation), whether its HEAD is on trunk (an ancestor of the
// remote default branch, or every commit patch-equivalent to one there), local changes (uncommitted or untracked files), and
// the first ignored path other than node_modules/ (what T3's "any-local-files" keep rule sees). "finished" = on trunk and no
// local changes; --reap lists (and with --apply removes) the finished ones keepWhy() clears; nothing else ever deletes.
import { execFile } from "node:child_process";
import { appendFileSync } from "node:fs";
import { readdirSync, readFileSync, rmdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DAY = 86_400_000;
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

/** The remote default branch ref for a repo (origin/HEAD, else origin/main, origin/master), or null. */
export async function trunkRef(cwd) {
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
  if (ig.code === 0) st.ignored = ig.out.split("\n").find((l) => l && !/(^|\/)node_modules\/$/.test(l)) ?? "";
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
    finishedWithIgnored: fin.filter((w) => w.ignored).length,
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
    `finished (on trunk, no local changes) but still on disk: ${s.finished} — ${s.finishedWithIgnored} of them hold ignored files; their age median ${d(s.lingerMedianDays)}, max ${d(s.lingerMaxDays)}`,
    `hold commits not on trunk: ${s.offTrunk}; hold uncommitted/untracked changes: ${s.localChanges}; state unknown: ${s.unknown}`,
  ].join("\n");
}

/** T3's threads with a worktree, read-only from its state DB: {path, open, quietMs}. null when unreadable: callers reap nothing.
 *  archived = archived or deleted (settled, snoozed and parked threads are not); quietMs = time since its last update. */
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
        .map((t) => ({ path: t.worktreePath, branch: t.branch ?? null, archived: !!(t.archivedAt || t.archived || t.deleted || t.deletedAt), quietMs: now - Date.parse(t.updatedAt ?? 0) }));
    } finally {
      h.close();
    }
  } catch {
    return null;
  }
}

const k = (p) => path.resolve(p).replace(/\\/g, "/").replace(/\/$/, "").toLowerCase();
/** Why worktree `w` must stay, or null when it is safe to remove. Removable only when ALL hold: its HEAD is on trunk (every
 *  commit is on the remote), it has no uncommitted, untracked or ignored files (node_modules/ aside: reinstallable), its branch
 *  is not in `protect` (parked work), and at least one T3 thread owns it (bound to it, or to its task folder: one checkout per
 *  repo) and every such thread is archived or deleted and quiet for `quietMs`. Settled, snoozed and parked threads keep
 *  theirs; a worktree no thread owns is kept (helpers, ad-hoc checkouts); unknown state keeps everything. */
export function keepWhy(w, threads, quietMs = 3_600_000, protect = new Set()) {
  if (w.error) return `state unknown: ${w.error}`;
  if (w.branch && protect.has(w.branch)) return `branch ${w.branch} is protected`;
  if (w.onTrunk !== true) return w.offTrunk > 0 ? `${w.offTrunk} commit(s) not on trunk` : "trunk unknown";
  if (w.changes !== 0) return w.changes === null ? "status unknown" : `${w.changes} uncommitted/untracked file(s)`;
  if (w.ignored === null) return "ignored files unknown";
  if (w.ignored) return `holds ignored ${w.ignored}`;
  if (!threads) return "T3 thread state unreadable";
  const me = k(w.path), folder = path.posix.dirname(me);
  const mine = threads.filter((t) => { const p = k(t.path); return p === me || path.posix.dirname(p) === folder && /\/\.t3\/worktrees\/projects\//.test(me); });
  if (!mine.length) return "no T3 thread owns it";
  const hit = mine.find((t) => t.branch && protect.has(t.branch));
  if (hit) return `its thread's branch ${hit.branch} is protected`;
  if (mine.some((t) => !t.archived)) return "its T3 thread is not archived";
  return mine.some((t) => t.quietMs < quietMs) ? "its T3 thread was archived under an hour ago" : null;
}

/** Branches never reaped: one per line in ~/.compute-fleet/worktree-protect.txt (# comments). */
export function protectedBranches(file = path.join(os.homedir(), ".compute-fleet", "worktree-protect.txt")) {
  try {
    return new Set(readFileSync(file, "utf8").split("\n").map((l) => l.replace(/#.*/, "").trim()).filter(Boolean));
  } catch {
    return new Set();
  }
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
  const roots = args.filter((a) => !a.startsWith("--"));
  if (!roots.length) roots.push(path.join(os.homedir(), ".t3", "worktrees"));
  const ws = await inspectAll(roots.flatMap((r) => findWorktrees(r)), 6, (w) => log && appendFileSync(log, `${JSON.stringify(w)}\n`));
  const s = summarize(ws);
  if (args.includes("--reap")) {
    // Removes only what keepWhy clears, with `git worktree remove` (no --force: git itself refuses a dirty one), then the
    // emptied task folder. Dry run unless --apply.
    const threads = await t3Threads();
    const protect = protectedBranches();
    const apply = args.includes("--apply");
    const res = { removed: [], failed: [], kept: {} };
    for (const w of ws) {
      const why = keepWhy(w, threads, undefined, protect);
      if (why) {
        const key = why.replace(/\b\d+\b/g, "N").replace(/ignored .*/, "ignored files");
        res.kept[key] = (res.kept[key] ?? 0) + 1;
        continue;
      }
      if (!apply) { res.removed.push(w.path); continue; }
      const r = await git(w.path, ["worktree", "remove", w.path]);
      // git deletes the files and the registration, then may fail to remove the folder itself while another process
      // (a file watcher) has it open: that is a removal with an empty folder left, not a failure.
      const emptied = r.code !== 0 && (() => { try { return readdirSync(w.path).length === 0; } catch { return true; } })();
      if (r.code !== 0 && !emptied) { res.failed.push(`${w.path}: ${r.err.split("\n")[0]}`); continue; }
      if (emptied) try { rmdirSync(w.path); } catch {}
      res.removed.push(w.path);
      if (/\/\.t3\/worktrees\/projects\/[^/]+$/.test(k(path.dirname(w.path)))) try { rmdirSync(path.dirname(w.path)); } catch {}
    }
    console.log(`${apply ? "removed" : "would remove"} ${res.removed.length}; failed ${res.failed.length}; kept: ${JSON.stringify(res.kept)}`);
    for (const p of res.removed) console.log(`  ${p}`);
    for (const p of res.failed) console.log(`  FAILED ${p}`);
  }
  if (json) console.log(JSON.stringify({ summary: s, worktrees: ws }, null, 1));
  else console.log(formatSummary(s));
}
