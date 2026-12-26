#!/usr/bin/env node
// compute clean — take this box from full to clean, safely. Same file on the PC, the game host and every Linux box.
//
//   compute clean             what would go (nothing is changed)
//   compute clean --apply     do it
//   compute clean <machine> [--apply]   the same on a Linux box, from here (clean-server.mjs)
//   compute clean --auto      apply only when the disk is over 80% (what `door` starts after a run; once an hour)
//
// It only ever removes things that rebuild themselves, plus T3 worktrees whose threads are all settled and whose work is
// clean and pushed. It works as the user it runs as, so a box with two users (runner and worker) runs it as each.
// Never entered: anything outside this user's folders, ShooterGame/Saved, /srv/ark, worktrees that stay.
// Each has its time: the preview PREVIEW_MS, --apply APPLY_MS, and --auto, which nobody waits for, AUTO_MS. Every step
// stops at the deadline, what was not reached is said, and the next run carries on (what is already clean costs nothing).
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { trashReaper } from "./trash.mjs";
import { DOWNLOAD_CACHES, idleRunnerCopies, reapOrphanProcesses, remoteClean, spareBuilds, vet } from "./clean-server.mjs";
import { promisify } from "node:util";

export const AUTO_PCT = 80;
const FULL_PCT = 90; // from here build output idle an hour goes; under it only what sat half a day, or the next landing builds cold
const HOUR = 3600_000;
const GIB = 2 ** 30;
const BLOOD_CACHE_MAX_GB = 4;
const BLOOD_STORE_MAX_GB = 2; // a cold build of the largest package writes 1.5 GB
export const PREVIEW_MS = 8000;
export const APPLY_MS = 12_000;
export const AUTO_MS = 240_000; // 12 s never got past the first look at a busy box of 80 GB: it filled to 91% that way
/** Results kept by the hash of what made them, one more per change, that nothing else drops: [folder, name, how many stay]. */
const KEEP_NEWEST = [
  [".cache/mc-hyper/truth/servers", /^[0-9a-f]{16}$/, 40],
  [".cache/mc-hyper/truth", /^client-[0-9a-f]+\.jsa$/, 6],
];
/** What Blood writes at the top of a store. A folder with `k2-objects` and nothing else is a build's `--db`, wherever it is; one more name in it and it may hold a program's own data. */
const STORE_ENTRY = /^(k2|k2[-.].+|ffi-symbols|test-runs|trim\.lock)$/;
export const isScratchStore = (names) => names.includes("k2-objects") && names.every((n) => STORE_ENTRY.test(n));
const NEVER = Number.POSITIVE_INFINITY;
const OBJECT_DIRS = new Set(["k2-objects", "objs"]);
const run = promisify(execFile);
const sh = async (cmd, args, opts = {}) => {
  try {
    const r = await run(cmd, args, { timeout: 60_000, maxBuffer: 1 << 26, windowsHide: true, ...opts });
    return { ok: true, out: r.stdout.trim() };
  } catch (e) {
    return { ok: false, out: String(e.stderr || e.message).trim() };
  }
};

const ls = (dir) => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
};
const stat = (p) => {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
};
const mine = (s) => !process.getuid || s.uid === process.getuid();
export const diskPct = (dir) => {
  const s = fs.statfsSync(dir);
  return Math.round(100 * (1 - s.bavail / s.blocks));
};
const freeGb = (dir) => {
  const s = fs.statfsSync(dir);
  return (s.bavail * s.bsize) / GIB;
};

/** Runs `fn` over `items`, 32 at a time. `fn` may push more items. */
async function pool(items, fn) {
  let next = 0;
  let busy = 0;
  await new Promise((done, fail) => {
    const pump = () => {
      while (busy < 32 && next < items.length) {
        busy++;
        fn(items[next++]).then(() => {
          busy--;
          pump();
        }, fail);
      }
      if (!busy && next >= items.length) done();
    };
    pump();
  });
}

/** Whether anything `depth` levels down was written after `cutoff`; stops at the first such thing. Past `deadline` the answer is yes: nothing goes unread. */
function writtenSince(p, cutoff, depth = 3, deadline = NEVER) {
  if (Date.now() > deadline) return true;
  const s = stat(p);
  if (!s) return false;
  if (s.mtimeMs > cutoff) return true;
  return depth > 0 && s.isDirectory() && ls(p).some((e) => writtenSince(path.join(p, e.name), cutoff, depth - 1, deadline));
}

/** Bytes that deleting `p` would give back (a file another folder still hardlinks costs nothing), and whether all of it was counted by `deadline`. Links are never followed. */
async function size(p, deadline) {
  let total = 0;
  let whole = true;
  const this_ = [p];
  await pool(this_, async (item) => {
    if (Date.now() > deadline) {
      whole = false;
      return;
    }
    try {
      const s = await fs.promises.lstat(item);
      if (s.isDirectory()) for (const name of await fs.promises.readdir(item)) this_.push(path.join(item, name));
      else if (s.nlink <= 1) total += s.blocks ? s.blocks * 512 : s.size;
    } catch {}
  });
  return { total, whole };
}

/** Every path a live process has as cwd, program or open file (Linux; on Windows the rename in `remove` is the guard). */
function heldPaths() {
  const held = [];
  for (const pid of ls("/proc").filter((e) => /^\d+$/.test(e.name))) {
    const base = `/proc/${pid.name}`;
    const links = [`${base}/cwd`, `${base}/exe`, ...ls(`${base}/fd`).map((e) => `${base}/fd/${e.name}`)];
    for (const l of links)
      try {
        held.push(fs.readlinkSync(l));
      } catch {}
    try {
      for (const line of fs.readFileSync(`${base}/maps`, "utf8").split("\n")) if (line.includes(" /")) held.push(line.slice(line.indexOf(" /") + 1));
    } catch {}
  }
  return held;
}
const inUse = (held, dir) => held.some((h) => h === dir || h.startsWith(dir + path.sep));

/** A door slot someone holds: `<repo>.slots/<n>.lock/pid` names a live process. */
function slotHeld(p) {
  const m = /^(.*\.slots[\\/][^\\/]+)/.exec(p) ?? /^(.*)[\\/]\.cache[\\/]([^\\/]+)[\\/](\d+|after)[\\/]/.exec(p);
  if (!m) return false;
  const lock = m.length > 2 ? path.join(m[1], `${m[2]}.slots`, `${m[3]}.lock`) : `${m[1]}.lock`;
  try {
    process.kill(Number(fs.readFileSync(path.join(lock, "pid"), "utf8")), 0);
    return true;
  } catch {
    return false;
  }
}

const cargoTag = (dir) => {
  try {
    return fs.readFileSync(path.join(dir, "CACHEDIR.TAG"), "utf8").includes("created by cargo");
  } catch {
    return false;
  }
};
/** A folder an earlier run set aside and did not finish deleting. */
const LEFTOVER = /\.cleaning-\d+$/;

/** One walk of this user's folders: Blood object folders, Blood stores and cargo targets. */
export async function scan(roots, { deadline = NEVER } = {}) {
  const found = { objects: [], stores: [], scratch: [], targets: [], leftovers: [], whole: true };
  const queue = roots.map((dir) => [dir, 9]);
  await pool(queue, async ([dir, depth]) => {
    if (Date.now() > deadline) {
      found.whole = false;
      return;
    }
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const names = new Set(entries.map((e) => e.name));
    const base = path.basename(dir);
    if (OBJECT_DIRS.has(base) && /[\\/](\.blood|blood)[\\/]|[\\/]s\d-db[\\/]|[\\/]db[^\\/]*[\\/]/.test(dir)) return void found.objects.push(dir);
    // Cargo's own marks only. CACHEDIR.TAG alone is any tool's cache (uv, Hugging Face): those are never ours to delete.
    if (names.has(".rustc_info.json") || (names.has("CACHEDIR.TAG") && cargoTag(dir))) return void found.targets.push(dir);
    if (!base.startsWith("store") && isScratchStore([...names])) {
      found.objects.push(path.join(dir, "k2-objects"));
      return void found.scratch.push(dir);
    }
    if (depth <= 0) return;
    // In a checkout git names the packages from its index; walking 50,000 source folders took the whole time limit.
    if (names.has(".git")) {
      const listed = await sh("git", ["--no-optional-locks", "-C", dir, "ls-files", "-z", "--", "*package.blood", "*workspace.blood", "*Cargo.toml"], { timeout: Math.max(1, Math.min(60_000, deadline - Date.now())) });
      if (listed.ok) {
        const packages = new Set([dir, ...listed.out.split("\0").filter(Boolean).map((f) => path.dirname(path.join(dir, f)))]);
        for (const at of packages) for (const e of at === dir ? entries : ls(at)) if (e.isDirectory() && (e.name === ".blood" || e.name.startsWith("target"))) queue.push([path.join(at, e.name), 3]);
        return;
      }
      if (Date.now() > deadline) return void (found.whole = false);
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name === "node_modules" || e.name === ".git" || e.name === "Saved") continue;
      const p = path.join(dir, e.name);
      if (LEFTOVER.test(e.name)) {
        found.leftovers.push(p);
        continue;
      }
      // Of a store only the objects are ours to look at.
      if (path.basename(path.dirname(dir)) === ".blood" && base.startsWith("store") && e.name !== "k2-objects") continue;
      if (base === ".blood" && e.name.startsWith("store")) found.stores.push(p);
      queue.push([p, depth - 1]);
    }
  });
  return found;
}

/**
 * Hardlinks Blood objects that are the same bytes under the same name across stores. Safe because Blood writes an object
 * to a temp file and renames it into place, so no write ever reaches the other link. Nothing is lost.
 */
export async function dedupe(objectDirs, apply, deadline = NEVER) {
  const seen = new Map();
  const pairs = [];
  let whole = true;
  const files_ = objectDirs.flatMap((dir) => ls(dir).filter((e) => e.isFile() && /\.(o|obj)$/.test(e.name)).map((e) => path.join(dir, e.name)));
  await pool(files_, async (file) => {
    if (Date.now() > deadline) return void (whole = false);
    const s = await fs.promises.lstat(file).catch(() => null);
    if (!s || !mine(s)) return;
    const key = `${s.dev}:${path.basename(file)}:${s.size}`;
    const first = seen.get(key);
    if (!first) seen.set(key, { file, ino: s.ino });
    else if (first.ino !== s.ino) pairs.push([first.file, file, s]);
  });
  let saved = 0;
  let files = 0;
  let next = 0;
  const worker = async () => {
    for (let p = pairs[next++]; p; p = pairs[next++]) {
      if (Date.now() > deadline) return void (whole = false);
      const [first, file, s] = p;
      try {
        if (apply) {
          const [a, b] = await Promise.all([fs.promises.readFile(first), fs.promises.readFile(file)]);
          if (!a.equals(b)) continue;
          const tmp = `${file}.link-${process.pid}`;
          await fs.promises.link(first, tmp);
          await fs.promises.rename(tmp, file);
        }
        if (s.nlink === 1) saved += s.blocks ? s.blocks * 512 : s.size;
        files++;
      } catch {}
    }
  };
  await Promise.all(Array.from({ length: 16 }, worker));
  return { saved, files, whole };
}

/** Sets a folder aside under a name every run recognises. False when something holds it (Windows): it is left whole. */
function setAside(p) {
  if (LEFTOVER.test(p)) return p;
  const aside = `${p}.cleaning-${process.pid}`;
  try {
    fs.renameSync(p, aside);
    return aside;
  } catch {
    return null;
  }
}

/**
 * Deletes folders already set aside. On Windows the trash reaper does it in the background (tools/trash-reaper-blood);
 * elsewhere it happens here, together, and what is not gone by `deadline` keeps its leftover name for the next run.
 */
async function discard(asides, deadline) {
  const reaper = asides.length ? trashReaper() : null;
  if (reaper) return Promise.all(asides.map((p) => sh(reaper, ["toss", "--", p])));
  if (!asides.length) return;
  // One process, one folder after another: a thousand temp folders were a thousand node processes.
  const kid = spawn(process.execPath, ["-e", "for (const p of process.argv.slice(1)) try { require('node:fs').rmSync(p,{recursive:true,force:true}) } catch {}", "--", ...asides], { stdio: "ignore", windowsHide: true, detached: process.platform === "win32" });
  let timer;
  await Promise.race([new Promise((done) => kid.on("close", done).on("error", done)), new Promise((done) => (timer = setTimeout(done, Math.max(0, deadline - Date.now()))))]);
  clearTimeout(timer);
  kid.unref();
}

const REGENERABLE_DIR_NAMES = new Set(["node_modules", "target", "dist", "build", ".turbo", ".next", ".cache", "out", ".vite", ".parcel-cache"]);

/** True when `dir` (no `.git`) is a detached/aborted worktree shell: either a `.removing-*` temp dir or a dir holding only
 *  regenerable build/dep dirs (node_modules/, target/, dist/, ...) and empty wrapper folders, with zero real files outside them. */
export function isGhostWorktreeDir(dir) {
  if (fs.existsSync(path.join(dir, ".git"))) return false;
  const base = path.basename(dir);
  if (/\.removing-[A-Za-z0-9_-]+$/.test(base)) return true;
  let sawRegenerable = false;
  const check = (cur, depth) => {
    let ents;
    try {
      ents = fs.readdirSync(cur, { withFileTypes: true });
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

/** Rebuildable things idle long enough, as [why, path] rows. */
export function stale(home, found, held, now = Date.now(), deadline = NEVER, server = false) {
  const rows = [];
  const listed = new Set();
  const add = (why, p, hours) => {
    if (listed.has(p) || Date.now() > deadline) return;
    const s = stat(p);
    if (s && mine(s) && !writtenSince(p, now - hours * HOUR, 3, deadline) && !inUse(held, p) && !slotHeld(p)) {
      listed.add(p);
      rows.push([why, p]);
    }
  };
  const trees = path.join(home, ".t3/worktrees");
  const shells = ls(trees).filter((e) => e.isDirectory() && !stat(path.join(trees, e.name, ".git"))).flatMap((e) => ls(path.join(trees, e.name)).filter((d) => d.isDirectory()).map((d) => path.join(trees, e.name, d.name)));
  for (const d of shells) if (isGhostWorktreeDir(d)) add("dead worktree shell", d, 1);
  for (const t of found.targets) add("cargo target idle 1 d", t, 24);
  for (const s of found.stores) if (/\.slots[\\/]|[\\/]\.cache[\\/]/.test(s)) add("Blood store of a runner slot or scratch build idle 2 d", s, 48);
  for (const s of found.scratch ?? []) add("Blood scratch store idle 2 d", s, 48);
  for (const [folder, name, keep] of KEEP_NEWEST) {
    const dir = path.join(home, folder);
    const kept = ls(dir).filter((e) => e.isFile() && name.test(e.name)).map((e) => [path.join(dir, e.name), stat(path.join(dir, e.name))?.mtimeMs ?? 0]).sort((a, b) => b[1] - a[1]);
    for (const [p] of kept.slice(keep)) add(`older than the newest ${keep}`, p, 1);
  }
  for (const e of ls(path.join(home, ".cache/compute-pool/kept"))) add("kept job output older than 2 d", path.join(home, ".cache/compute-pool/kept", e.name), 48);
  for (const d of [path.join(home, ".cache/sccache"), ...ls(path.join(home, ".cache")).map((e) => path.join(home, ".cache", e.name, "sccache"))]) add("sccache idle 2 d", d, 48);
  const tmp = os.tmpdir();
  const keep = /^(claude|systemd-private|snap|tmux|ssh-|\.)/;
  for (const e of ls(tmp)) if ((e.isDirectory() || e.isFile()) && !keep.test(e.name)) add(server ? "temp file idle 1 d" : "temp file idle 6 h", path.join(tmp, e.name), server ? 24 : process.platform === "win32" ? 48 : 6);
  if (server) for (const c of DOWNLOAD_CACHES) add("download cache idle 2 d", path.join(home, c), 48);
  return rows;
}

/** Cargo targets (and Blood scratch stores) no build wrote for `hours` and no process or door slot holds, coldest first. */
export function coldTargets(targets, held, now = Date.now(), deadline = NEVER, hours = 1) {
  const built = (t) => Math.max(...[t, ...ls(t).map((e) => path.join(t, e.name))].map((p) => stat(p)?.mtimeMs ?? 0));
  return targets.filter((t) => !writtenSince(t, now - hours * HOUR, 3, deadline) && !inUse(held, t) && !slotHeld(t)).sort((a, b) => built(a) - built(b));
}

/** What only Jon's PC piles up; each has its own keep rules in disk-hygiene.ts. */
const PC_RETENTION = ["--prune-releases", "--prune-unpacked", "--prune-captures", "--capture-age-hours", "24", "--prune-mbx", "--prune-openark-accept", "--accept-age-hours", "24"];

/**
 * Trims each project's Blood store to its cap, oldest use first, active worktrees too: Blood never deletes an object it
 * superseded. The home it is given does not exist, so the cap covers that store and not the user's shared cache. The
 * `blood` launcher (tokens-and-context, tools/blood-test-watch) does the same hourly on Linux and holds the same lock
 * while it builds. Small stores are not worth a line.
 */
async function trimStores(exe, stores, apply, deadline) {
  const lines = [];
  const nowhere = path.join(path.parse(os.homedir()).root, "nonexistent");
  const env = { ...process.env, HOME: nowhere, USERPROFILE: nowhere, LOCALAPPDATA: nowhere };
  for (const k of ["XDG_CACHE_HOME", "BLOOD_PKG_CACHE", "BLOOD_OBJ_CACHE"]) delete env[k];
  await pool(stores.filter((s) => ls(path.join(s, "k2-objects")).length > 2000), async (store) => {
    const args = ["cache", "prune", "--db", store, "--max-gb", String(BLOOD_STORE_MAX_GB), ...(apply ? [] : ["--dry-run"])];
    const lock = path.join(path.basename(path.dirname(store)) === ".blood" ? path.dirname(store) : store, "trim.lock");
    const opts = { env, timeout: Math.max(1000, deadline - Date.now()) };
    const r = process.platform === "win32" || !apply ? await sh(exe, args, opts) : await sh("flock", ["-xn", lock, exe, ...args], opts);
    if (r.ok && /removed? 0 entries/.test(r.out)) return;
    lines.push(`Blood store ${r.ok ? r.out.split("\n").pop() : `not finished (${why(r)})`}  ${store}`);
  });
  return lines;
}

const key = (p) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));

/** Worktree path -> whether every T3 thread using it is settled, archived or deleted. Null: T3's state can't be read. */
async function threadStates(home) {
  const db = path.join(home, ".t3/userdata/statev2.sqlite");
  if (!fs.existsSync(db)) return null;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const open = new DatabaseSync(db, { readOnly: true });
    const rows = open.prepare("select payload_json p from orchestration_v2_projection_threads").all();
    open.close();
    const states = new Map();
    for (const r of rows) {
      const t = JSON.parse(r.p);
      if (!t.worktreePath) continue;
      const done = Boolean(t.deletedAt || t.archivedAt || t.settledAt || t.settledOverride === "settled") && t.settledOverride !== "active";
      states.set(key(t.worktreePath), (states.get(key(t.worktreePath)) ?? true) && done);
    }
    return states;
  } catch {
    return null;
  }
}

/**
 * The linked worktrees under ~/.t3/worktrees, `<name>` or `<project>/<name>`. A folder holding `.git` is one checkout
 * and is never looked inside; only a `.git` *file* makes it a linked worktree (a `.git` folder is a clone: left alone).
 */
export function worktrees(home) {
  const out = [];
  const visit = (dir, depth) => {
    const git = stat(path.join(dir, ".git"));
    if (git) return void (git.isFile() && out.push(dir));
    if (depth > 0) for (const e of ls(dir)) if (e.isDirectory()) visit(path.join(dir, e.name), depth - 1);
  };
  const root = path.join(home, ".t3/worktrees");
  for (const e of ls(root)) if (e.isDirectory()) visit(path.join(root, e.name), 1);
  return out;
}

/** Ignored files that a rebuild does not bring back: a worktree holding one stays. */
const PRECIOUS = /(^|\/)(Saved|saves|backups)(\/|$)|\.(sqlite3?|db3?|gguf|safetensors)$/i;

/** Is `rel` precious, or a folder holding something precious? Git names an ignored folder but not what is in it.
 *  Installed packages are not entered. A folder that cannot be read, or not before `deadline`, counts as precious. */
async function holdsPrecious(dir, rel, deadline) {
  if (PRECIOUS.test(rel)) return true;
  if (!rel.endsWith("/")) return false;
  const folders = [rel.slice(0, -1)];
  for (const folder of folders) {
    if (/^node_modules(\.|$)/.test(path.posix.basename(folder))) continue;
    if (Date.now() >= deadline) return true;
    let entries;
    try {
      entries = await fs.promises.readdir(path.join(dir, folder), { withFileTypes: true });
    } catch {
      return true;
    }
    for (const e of entries) {
      const child = `${folder}/${e.name}`;
      if (PRECIOUS.test(child)) return true;
      if (e.isDirectory()) folders.push(child);
    }
  }
  return false;
}

/**
 * T3 worktrees safe to remove: no live thread, no process, not locked, nothing uncommitted, unlanded or precious, and
 * no branch named in ~/.compute-fleet/worktree-protect.txt.
 * `idle` lists those whose threads are done (safe to look inside even when they stay); `whole` is false past `deadline`.
 */
export async function settledWorktrees(home, held, states, deadline = NEVER) {
  const found = { remove: [], idle: [], whole: true };
  if (!states) return found;
  let list = "";
  try {
    list = fs.readFileSync(path.join(home, ".compute-fleet/worktree-protect.txt"), "utf8");
  } catch {}
  const kept = new Set(list.split("\n").map((l) => l.replace(/#.*/, "").trim()).filter(Boolean));
  await pool(worktrees(home), async (dir) => {
    const done = states.get(key(dir));
    if (done === false || (done === undefined && writtenSince(dir, Date.now() - 72 * HOUR, 2, deadline))) return;
    if (inUse(held, dir) || key(process.cwd()).startsWith(key(dir))) return;
    found.idle.push(dir);
    const git = (...a) => sh("git", ["--no-optional-locks", "-C", dir, ...a], { timeout: Math.max(1, Math.min(60_000, deadline - Date.now())) });
    const [dirs, status, unpushed, branch] = await Promise.all([
      git("rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"),
      git("status", "--porcelain", "--ignored", "-z"),
      // A landing rebases, so a landed commit is often on trunk under another hash: `-` marks those, `+` is unlanded work.
      git("log", "--oneline", "-1", "HEAD", "--not", "--remotes").then(async (r) => {
        if (!r.ok || !r.out) return r;
        const cherry = await git("cherry", "origin/HEAD", "HEAD");
        const merges = await git("log", "--oneline", "-1", "--merges", "HEAD", "--not", "--remotes");
        return cherry.ok && merges.ok && !merges.out && !/^\+/m.test(cherry.out) ? merges : r;
      }),
      git("branch", "--show-current"),
    ]);
    if (!dirs.ok || !status.ok || !unpushed.ok || !branch.ok) {
      if (Date.now() >= deadline) found.whole = false;
      return;
    }
    const [gitDir, commonDir] = dirs.out.split("\n");
    const lines = status.out.split("\0").filter(Boolean);
    if (kept.has(branch.out) || unpushed.out || lines.some((l) => !l.startsWith("!! ")) || fs.existsSync(path.join(gitDir, "locked"))) return;
    for (const l of lines) {
      if (!(await holdsPrecious(dir, l.slice(3), deadline))) continue;
      if (Date.now() >= deadline) found.whole = false;
      return;
    }
    found.remove.push({ dir, commonDir });
  });
  return found;
}

/** Sets a worktree aside and has git forget it (git's own remove can follow a junction into a shared store). The path to discard, or null. */
export async function removeWorktree({ dir, commonDir }) {
  const aside = setAside(dir);
  if (aside) await sh("git", ["--git-dir", commonDir, "worktree", "prune"]);
  return aside;
}

/** Fast-forwards each clean main checkout under ~/Projects; a dirty or diverged one is named and left alone. */
export async function mainCheckouts(home, apply, deadline = NEVER) {
  const root = path.join(home, "Projects");
  const repos = ls(root).map((e) => path.join(root, e.name)).filter((d) => stat(path.join(d, ".git"))?.isDirectory());
  const rows = await Promise.all(
    repos.map(async (dir) => {
      const name = path.basename(dir);
      const git = (...a) => sh("git", ["-C", dir, ...a], { timeout: Math.max(1, Math.min(20_000, deadline - Date.now())), env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
      if (apply && !(await git("fetch", "-q")).ok) return `${name}: could not fetch`;
      const counts = await git("rev-list", "--left-right", "--count", "HEAD...@{upstream}");
      if (!counts.ok) return null;
      const [ahead, behind] = counts.out.split(/\s+/).map(Number);
      const dirty = (await git("status", "--porcelain", "--untracked-files=no")).out;
      if (dirty || ahead) return `${name}: left alone (${dirty ? "uncommitted changes" : `${ahead} unpushed commit(s)`}, ${behind} behind)`;
      if (!behind) return null;
      if (!apply) return `${name}: ${behind} behind, would fast-forward`;
      return (await git("merge", "-q", "--ff-only", "@{upstream}")).ok ? `${name}: fast-forwarded ${behind}` : `${name}: fast-forward failed, ${behind} behind`;
    }),
  );
  return rows.filter(Boolean);
}

/** The last line a failed command said, else why it said none. */
const why = (r) => r.out.split("\n").filter((l) => l && !l.startsWith("Command failed")).pop() || "out of time or in use; the next run carries on";

/** disk-hygiene.ts measures tens of GB before it deletes, so it runs by itself, hourly at most, and logs. */
function startPcRetention(home) {
  const stamp = path.join(home, ".cache/compute-clean-pc.stamp");
  const log = path.join(home, ".cache/compute-clean.log");
  if (Date.now() - (stat(stamp)?.mtimeMs ?? 0) < HOUR) return `ran within the hour, see ${log}`;
  fs.writeFileSync(stamp, "");
  const out = fs.openSync(log, "a");
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "disk-hygiene.ts");
  spawn("bun", [script, ...PC_RETENTION, "--apply"], { detached: true, stdio: ["ignore", out, out], windowsHide: true }).on("error", (e) => fs.appendFileSync(log, `disk-hygiene did not start: ${e.message}\n`)).unref();
  return `started, results in ${log}`;
}

export async function clean({ home = os.homedir(), apply = false, server = false, budget = apply ? APPLY_MS : PREVIEW_MS, log = console.log } = {}) {
  const started = Date.now();
  const deadline = started + budget;
  const by = (share) => started + budget * share;
  let whole = true;
  const gb = (n, all = true) => `${all ? "" : ">="}${(n / GIB).toFixed(1)} GB`;
  const before = freeGb(home);
  log(`compute clean${apply ? "" : " (dry run, add --apply)"}: ${os.hostname()} ${os.userInfo().username}, disk ${diskPct(home)}% full, ${before.toFixed(1)} GB free`);
  if (process.platform === "linux") await reapOrphanProcesses({ home, apply, log });
  // On a server this only removes: nobody asked it to move a checkout.
  const checkouts = server ? [] : mainCheckouts(home, apply, deadline);
  const states = await threadStates(home);
  if (!states && fs.existsSync(path.join(home, ".t3/userdata"))) log("  T3 state could not be read: no worktree is removed");
  const held = heldPaths();

  const roots = [".t3/worktrees", "door", ".cache", "Projects"].map((r) => path.join(home, r));
  // Checkouts someone made elsewhere in their home: only their stores are trimmed, nothing there is deleted.
  const elsewhere = process.platform === "win32" ? [] : ls(home).filter((e) => e.isDirectory() && !/^(\.|door$|Projects$)/.test(e.name)).map((e) => path.join(home, e.name));
  // Queue worktrees keep compiler output between combinations. Only trim their
  // compiler stores, never treat the checkout or its target as a deletion candidate.
  const queueRoot = path.join(home, ".queue");
  if (stat(queueRoot)?.isDirectory()) elsewhere.unshift(queueRoot);
  const [trees, found, other] = await Promise.all([settledWorktrees(home, held, states, by(0.5)), scan(roots, { deadline: by(0.5) }), scan(elsewhere, { deadline: by(0.5) })]);
  whole = trees.whole && found.whole && other.whole;
  const going = trees.remove.map((t) => t.dir);
  // Nothing is deleted or relinked in an active worktree (its stores are only trimmed), nor in one about to go whole.
  const apart = [...going, ...worktrees(home).filter((d) => !trees.idle.includes(d))];
  const under = (dirs, p) => dirs.some((d) => p.startsWith(d + path.sep));
  // No lock guards a build in a scratch store, so one in use or written these two minutes is not trimmed.
  const quiet = [...found.scratch, ...other.scratch].filter((s) => !inUse(held, s) && !writtenSince(s, Date.now() - 120_000, 1, deadline));
  const live = [...found.stores, ...quiet].filter((s) => !under(going, s)).concat(other.stores.filter((s) => {
    if (!s.startsWith(queueRoot + path.sep)) return true;
    const checkout = path.join(queueRoot, path.relative(queueRoot, s).split(path.sep)[0]);
    return !inUse(held, checkout) && !writtenSince(s, Date.now() - 120_000, 1, deadline);
  }));
  for (const k of ["objects", "stores", "scratch", "targets"]) found[k] = found[k].filter((p) => !under(apart, p));

  let rows = [...trees.remove.map((t) => ["settled worktree", t.dir, t]), ...found.leftovers.map((p) => ["left by an earlier clean", p]), ...stale(home, found, held, Date.now(), by(0.6), server)];
  const asides = [];
  if (server) rows = await vetted(home, rows, held, by(0.8), log);
  if (server && !apply) listRows(rows, gb, log);
  if (apply) {
    for (const [reason, p, tree] of rows) {
      const aside = tree ? await removeWorktree(tree) : setAside(p);
      if (aside) asides.push(aside);
      if (tree || !aside || !p.startsWith(os.tmpdir())) log(`  ${aside ? "removed" : "IN USE"}  ${reason}  ${p}`);
    }
    log(`  ${asides.length} settled worktree(s), idle build output(s) and temp file(s) removed`);
  } else if (!server) {
    let total = 0;
    for (const [reason, p, tree] of rows) {
      const n = await size(p, by(0.8));
      total += n.total;
      whole &&= n.whole;
      if (tree || !n.whole || n.total > GIB / 10) log(`  ${gb(n.total, n.whole)}  ${reason}  ${p}`);
    }
    log(`  ${gb(total, whole)}  settled worktrees, idle build output and temp files in all`);
  }
  const deleting = discard(asides, deadline);

  // The compiler itself, not the launcher in front of it.
  const local = process.env.LOCALAPPDATA ?? path.join(home, "AppData/Local");
  const exe = [path.join(home, ".blood/default/blood"), path.join(local, "Programs/Blood/bin/blood.exe"), path.join(home, ".blood/bin/blood.exe")].find((p) => fs.existsSync(p));
  const shared = dedupe(found.objects.filter((d) => stat(d)), apply, deadline);
  if (exe) {
    const cache = sh(exe, ["cache", "prune", "--max-gb", String(BLOOD_CACHE_MAX_GB), ...(apply ? [] : ["--dry-run"])], { cwd: home, timeout: Math.max(1000, deadline - Date.now()) });
    for (const line of await trimStores(exe, live.filter((s) => stat(s)), apply, deadline)) log(`  ${line}`);
    const r = await cache;
    log(`  Blood cache: ${r.ok ? r.out.split("\n").pop() : `not finished (${why(r)})`}`);
  }
  const same = await shared;
  whole &&= same.whole;
  log(`  ${gb(same.saved, same.whole)}  ${same.files} duplicate Blood object(s) ${apply ? "now" : "can be"} shared by hardlink`);
  await deleting;

  // Cold build output is not in a server's preview, so a server's apply leaves it.
  if (apply && !server) {
    if (process.platform === "win32") log(`  PC releases, captures, mbx cache and test rigs: ${startPcRetention(home)}`);
    for (const p of coldTargets([...found.targets, ...found.scratch].filter((t) => stat(t)), heldPaths(), Date.now(), deadline, diskPct(home) >= FULL_PCT ? 1 : 12)) {
      if (diskPct(home) < AUTO_PCT || Date.now() > deadline) break;
      const aside = setAside(p);
      if (aside) await discard([aside], deadline);
      log(`  ${aside ? `still over ${AUTO_PCT}%, coldest build output removed` : "IN USE"}  ${p}`);
    }
  }

  for (const line of await checkouts) log(`  checkout ${line}`);
  const cut = asides.some((p) => stat(p)) || !whole;
  if (apply) log(`compute clean: ${before.toFixed(1)} -> ${freeGb(home).toFixed(1)} GB free, disk ${diskPct(home)}% full, ${((Date.now() - started) / 1000).toFixed(1)} s`);
  if (cut) log(`  CUT OFF at ${budget / 1000} s: ${apply ? "not everything was reached or deleted yet; run it again to carry on" : "totals are floors and some rows are missing"}`);
}

/** A server's rows plus its idle runner copies, each walked once: what must stay is said and dropped from the list. */
async function vetted(home, rows, held, deadline, log) {
  const recent = (p, cutoff) => writtenSince(p, cutoff, 3, deadline) || inUse(held, p);
  const runners = idleRunnerCopies(home, { recent });
  if (diskPct(home) >= FULL_PCT) runners.rows.push(...spareBuilds(home, { recent }).filter(([, p]) => !runners.rows.some(([, r]) => p.startsWith(r + path.sep))));
  // A runner copy goes whole, so what is inside one is not listed twice.
  const all = [...runners.rows, ...rows.filter(([, p]) => !runners.rows.some(([, r]) => p === r || p.startsWith(r + path.sep)))];
  const keep = [];
  const left = new Map(runners.left.map(([why_, p]) => [p, why_]));
  for (const [reason, p, tree, runnerCopy] of all) {
    // A settled worktree was already asked about its work and its saves.
    const got = await vet(p, { deadline, runnerCopy: Boolean(runnerCopy || tree) });
    const install = reason === "dependencies of idle runner build";
    if (install && !got.keep) {
      const tracked = await sh("git", ["-C", path.dirname(p), "ls-files", "--", "node_modules"], { timeout: Math.max(1, deadline - Date.now()) });
      if (!tracked.ok || tracked.out || inUse(held, path.dirname(p))) got.keep = "cannot verify an unused, untracked install";
    }
    const day = (install || reason.startsWith("temp file")) && got.newest > Date.now() - 24 * HOUR;
    if (tree ? got.keep === "not checked in time" : got.keep || day) left.set(p, got.keep ?? "written inside the last day");
    else keep.push([reason, p, tree, got.bytes]);
  }
  const byWhy = Map.groupBy(left, ([, why_]) => why_);
  for (const [why_, list] of byWhy) {
    log(`  left alone (${list.length}): ${why_}`);
    for (const [p] of list.slice(0, 12)) log(`    ${p}`);
    if (list.length > 12) log(`    and ${list.length - 12} more`);
  }
  return keep;
}

/** Everything a server's apply would remove: each folder over 100 MB by name, and every kind's count and total. */
function listRows(rows, gb, log) {
  for (const [reason, list] of Map.groupBy(rows, (r) => r[0])) {
    const sum = list.reduce((n, r) => n + r[3], 0);
    log(`  ${gb(sum)}  ${list.length} x ${reason}`);
    for (const r of list.sort((a, b) => b[3] - a[3]).filter((r) => r[3] > GIB / 10 || !reason.startsWith("temp"))) log(`    ${gb(r[3])}  ${r[1]}`);
  }
  log(`  ${gb(rows.reduce((n, r) => n + r[3], 0))}  in all, plus the Blood stores below`);
}

/** `--auto`: only over AUTO_PCT, once an hour. */
export function autoDue(home = os.homedir(), now = Date.now()) {
  if (diskPct(home) < AUTO_PCT) return false;
  const stamp = path.join(home, ".cache/compute-clean.stamp");
  if (now - (stat(stamp)?.mtimeMs ?? 0) < HOUR) return false;
  fs.mkdirSync(path.dirname(stamp), { recursive: true });
  fs.writeFileSync(stamp, "");
  return true;
}

/** Scheduled passes only touch build caches. Never settle checkouts, reap processes or expire /tmp. */
export async function workerCaches(home, apply, log = console.log, usage = diskPct) {
  const before = freeGb(home);
  if (usage(home) < AUTO_PCT) return;
  const deadline = Date.now() + AUTO_MS;
  const roots = ["door", "door2", ".cache", ".queue", ".t3/worktrees", "Projects"]
    .map((r) => path.join(home, r)).filter((r) => stat(r)?.isDirectory());
  const found = await scan(roots, { deadline });
  const held = heldPaths();
  const exe = path.join(home, ".blood/default/blood");
  const cutoff = Date.now() - (usage(home) >= FULL_PCT ? 1 : 12) * HOUR;
  const candidates = [];
  // Keep checkouts and queue output. Only remove recognised builds in disposable runner/cache locations.
  for (const p of [...found.targets, ...found.scratch, ...found.stores]) {
    const rel = path.relative(home, p);
    if (!/^(door\/(?:\.cache\/|[^/]+\.slots\/\d+\/)|door2\/wt\/|\.cache\/mc-hyper\/(?:c|wt|truth\/build)\/)/.test(rel)) continue;
    if (!found.targets.includes(p) && !isScratchStore(ls(p).map(e => e.name))) continue;
    if (!writtenSince(p, cutoff, 1, deadline)) candidates.push([p, cutoff]);
  }
  const door = path.join(home, "door");
  const depCutoff = Date.now() - 12 * HOUR;
  for (const e of (roots.includes(door) ? ls(door) : []).filter(e => e.isDirectory() && e.name.endsWith(".slots"))) {
    const slots = path.join(door, e.name);
    for (const n of ls(slots).filter(n => n.isDirectory() && /^\d+$/.test(n.name))) {
      const dir = path.join(slots, n.name);
      const modules = path.join(dir, "node_modules");
      if (!stat(modules)?.isDirectory() || !stat(path.join(modules, ".modules.yaml"))?.isFile() ||
          !stat(path.join(dir, "pnpm-lock.yaml"))?.isFile() || writtenSince(dir, depCutoff, 2, deadline)) continue;
      const gitdir = path.join(door, e.name.slice(0, -6), ".git", "worktrees", n.name);
      try {
        if (fs.readFileSync(path.join(dir, ".git"), "utf8").trim() !== "gitdir: " + gitdir) continue;
      } catch { continue; }
      const tracked = await sh("git", ["-C", dir, "ls-files", "--", "node_modules"]);
      if (tracked.ok && !tracked.out) candidates.push([modules, depCutoff]);
    }
  }
  for (const [p, since] of candidates) {
    if (Date.now() >= deadline || usage(home) < AUTO_PCT) break;
    const owner = p.match(/^.*\.slots\/\d+(?=\/)/)?.[0] ?? path.dirname(p);
    if (slotHeld(p) || inUse(held, owner)) continue;
    const got = await vet(p, { deadline });
    if (got.keep || got.newest > since || inUse(heldPaths(), owner) || slotHeld(p) || writtenSince(p, since, 1, deadline)) continue;
    if (apply) {
      const aside = setAside(p);
      if (!aside) continue;
      await discard([aside], deadline);
      if (stat(aside)) { log("unfinished " + aside); continue; }
    }
    log((apply ? "removed " : "idle ") + (got.bytes / GIB).toFixed(2) + " GiB " + p);
  }
  if (stat(exe) && Date.now() < deadline) {
    const quiet = [...found.stores, ...found.scratch].filter(p => {
      const [root, repo] = path.relative(home, p).split(path.sep);
      const owner = root === ".queue" ? path.join(home, root, repo) : path.dirname(p);
      return stat(p)?.isDirectory() && !inUse(held, owner) && !writtenSince(p, Date.now() - 120000, 1, deadline);
    });
    for (const line of await trimStores(exe, quiet, apply, deadline)) log(line);
    const r = await sh(exe, ["cache", "prune", "--max-gb", String(BLOOD_CACHE_MAX_GB), ...(apply ? [] : ["--dry-run"])], { cwd: home });
    log("Blood cache " + (r.ok ? r.out.split("\n").pop() : why(r)));
  }
  log("worker caches " + before.toFixed(1) + " -> " + freeGb(home).toFixed(1) + " GiB free");
}

export async function main(argv) {
  const [host, ...more] = argv.filter((a) => !a.startsWith("-"));
  const unknown = [...more, ...argv.filter((a) => a.startsWith("-") && !["--apply", "--auto", "--dry-run", "--server"].includes(a))];
  if (unknown.length) {
    console.error(`compute clean [<machine>] [--apply | --auto]: unknown ${unknown.join(" ")}`);
    return 2;
  }
  if (host) return remoteClean(host, { apply: argv.includes("--apply") });
  if (argv.includes("--server")) {
    if (argv.includes("--auto")) return workerCaches(os.homedir(), argv.includes("--apply"));
    await clean({ apply: argv.includes("--apply"), server: true, budget: Number(process.env.COMPUTE_CLEAN_BUDGET_MS) || PREVIEW_MS });
    return 0;
  }
  if (argv.includes("--auto") && !autoDue()) return 0;
  await clean(argv.includes("--auto") ? { apply: true, budget: AUTO_MS } : { apply: argv.includes("--apply") });
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"))) process.exitCode = await main(process.argv.slice(2));
