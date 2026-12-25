#!/usr/bin/env node
// compute clean — take this box from full to clean, safely. Same file on the PC, dev-box and every Linux box.
//
//   compute clean             what would go (nothing is changed)
//   compute clean --apply     do it
//   compute clean --auto      apply only when the disk is over 80% (what `door` starts after a run; once an hour)
//
// It only ever removes things that rebuild themselves, plus T3 worktrees whose threads are all settled and whose work is
// clean and pushed. It works as the user it runs as, so a box with two users (runner and worker) runs it as each.
// Never entered: anything outside this user's folders, ShooterGame/Saved, /srv/ark.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

export const AUTO_PCT = 80;
const HOUR = 3600_000;
const GIB = 2 ** 30;
const BLOOD_CACHE_MAX_GB = 4;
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

/** Newest mtime under `dir`, `depth` levels down. */
function newest(dir, depth = 3) {
  let at = stat(dir)?.mtimeMs ?? 0;
  if (depth > 0)
    for (const e of ls(dir)) {
      const p = path.join(dir, e.name);
      at = Math.max(at, e.isDirectory() ? newest(p, depth - 1) : (stat(p)?.mtimeMs ?? 0));
    }
  return at;
}

/** Bytes that deleting `p` would give back: a file another folder still hardlinks costs nothing. */
function bytes(p) {
  const s = stat(p);
  if (!s) return 0;
  if (!s.isDirectory()) return s.nlink > 1 ? 0 : s.blocks ? s.blocks * 512 : s.size;
  return ls(p).reduce((n, e) => n + bytes(path.join(p, e.name)), 0);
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

/** One walk of this user's folders: Blood object folders, Blood stores and cargo targets. */
export function scan(roots) {
  const found = { objects: [], stores: [], targets: [] };
  const walk = (dir, depth) => {
    const entries = ls(dir);
    const names = new Set(entries.map((e) => e.name));
    const base = path.basename(dir);
    if (OBJECT_DIRS.has(base) && /[\\/](\.blood|blood)[\\/]|[\\/]s\d-db[\\/]|[\\/]db[^\\/]*[\\/]/.test(dir)) return void found.objects.push(dir);
    if (names.has("CACHEDIR.TAG") || (base.startsWith("target") && (names.has(".rustc_info.json") || names.has("debug") || names.has("release"))))
      return void found.targets.push(dir);
    if (depth <= 0) return;
    for (const e of entries) {
      if (!e.isDirectory() || e.name === "node_modules" || e.name === ".git" || e.name === "Saved") continue;
      const p = path.join(dir, e.name);
      if (base === ".blood" && e.name.startsWith("store")) found.stores.push(p);
      walk(p, depth - 1);
    }
  };
  for (const r of roots) walk(r, 9);
  return found;
}

/**
 * Hardlinks Blood objects that are the same bytes under the same name across stores. Safe because Blood writes an object
 * to a temp file and renames it into place, so no write ever reaches the other link. Nothing is lost.
 */
export async function dedupe(objectDirs, apply) {
  const seen = new Map();
  const pairs = [];
  for (const dir of objectDirs)
    for (const e of ls(dir)) {
      if (!e.isFile() || !/\.(o|obj)$/.test(e.name)) continue;
      const file = path.join(dir, e.name);
      const s = stat(file);
      if (!s || !mine(s)) continue;
      const key = `${s.dev}:${e.name}:${s.size}`;
      const first = seen.get(key);
      if (!first) seen.set(key, { file, ino: s.ino });
      else if (first.ino !== s.ino) pairs.push([first.file, file, s]);
    }
  let saved = 0;
  let files = 0;
  let next = 0;
  const worker = async () => {
    for (let p = pairs[next++]; p; p = pairs[next++]) {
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
  return { saved, files };
}

/** Renames first, so a folder something holds (Windows) is left whole, then deletes. */
function remove(p) {
  const aside = `${p}.cleaning-${process.pid}`;
  try {
    fs.renameSync(p, aside);
    fs.rmSync(aside, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/** Rebuildable things idle long enough, as [why, path] rows. */
export function stale(home, found, held, now = Date.now()) {
  const rows = [];
  const listed = new Set();
  const add = (why, p, hours) => {
    if (listed.has(p)) return;
    const s = stat(p);
    if (s && mine(s) && now - newest(p) > hours * HOUR && !inUse(held, p) && !slotHeld(p)) {
      listed.add(p);
      rows.push([why, p]);
    }
  };
  for (const t of found.targets) add("cargo target idle 1 d", t, 24);
  for (const s of found.stores) if (/\.slots[\\/]|[\\/]\.cache[\\/]/.test(s)) add("Blood store of a runner slot or scratch build idle 2 d", s, 48);
  for (const e of ls(path.join(home, ".cache/compute-pool/kept"))) add("kept job output older than 2 d", path.join(home, ".cache/compute-pool/kept", e.name), 48);
  for (const d of [path.join(home, ".cache/sccache"), ...ls(path.join(home, ".cache")).map((e) => path.join(home, ".cache", e.name, "sccache"))]) add("sccache idle 2 d", d, 48);
  const tmp = os.tmpdir();
  const keep = /^(claude|systemd-private|snap|tmux|ssh-|\.)/;
  for (const e of ls(tmp)) if ((e.isDirectory() || e.isFile()) && !keep.test(e.name)) add("temp file idle 6 h", path.join(tmp, e.name), process.platform === "win32" ? 48 : 6);
  return rows;
}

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
      const key = path.resolve(t.worktreePath);
      states.set(key, (states.get(key) ?? true) && done);
    }
    return states;
  } catch {
    return null;
  }
}

/** T3 worktrees safe to remove: no live thread, no process, nothing uncommitted, nothing unpushed. */
export async function settledWorktrees(home, held, states) {
  const out = [];
  if (!states) return out;
  const root = path.join(home, ".t3/worktrees");
  for (const repo of ls(root))
    for (const e of ls(path.join(root, repo.name))) {
      const dir = path.join(root, repo.name, e.name);
      const done = states.get(dir);
      if (done === false || (done === undefined && Date.now() - newest(dir, 2) < 72 * HOUR)) continue;
      if (inUse(held, dir) || process.cwd().startsWith(dir)) continue;
      const dirty = await sh("git", ["-C", dir, "status", "--porcelain"]);
      if (!dirty.ok || dirty.out) continue;
      const unpushed = await sh("git", ["-C", dir, "log", "--oneline", "-1", "HEAD", "--not", "--remotes"]);
      if (!unpushed.ok || unpushed.out) continue;
      out.push(dir);
    }
  return out;
}

/** Fast-forwards each clean main checkout under ~/Projects; a dirty or diverged one is named and left alone. */
export async function mainCheckouts(home, apply) {
  const root = path.join(home, "Projects");
  const repos = ls(root).map((e) => path.join(root, e.name)).filter((d) => stat(path.join(d, ".git"))?.isDirectory());
  const rows = await Promise.all(
    repos.map(async (dir) => {
      const name = path.basename(dir);
      const git = (...a) => sh("git", ["-C", dir, ...a], { timeout: 20_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
      if (!(await git("fetch", "-q")).ok) return `${name}: could not fetch`;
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

export async function clean({ home = os.homedir(), apply = false, log = console.log } = {}) {
  const gb = (n) => `${(n / GIB).toFixed(1)} GB`;
  const before = freeGb(home);
  log(`compute clean${apply ? "" : " (dry run, add --apply)"}: ${os.hostname()} ${os.userInfo().username}, disk ${diskPct(home)}% full, ${before.toFixed(1)} GB free`);
  const roots = ["Projects", ".t3/worktrees", "door", ".cache"].map((r) => path.join(home, r));
  const states = await threadStates(home);
  if (!states && fs.existsSync(path.join(home, ".t3/userdata"))) log("  T3 state could not be read: no worktree is removed");
  let held = heldPaths();

  for (const dir of await settledWorktrees(home, held, states)) {
    const size = bytes(dir);
    const ok = !apply || (await sh("git", ["-C", dir, "worktree", "remove", dir])).ok;
    log(`  ${ok ? "" : "FAILED "}${gb(size)}  settled worktree  ${dir}`);
  }

  const found = scan(roots);
  held = heldPaths();
  let total = 0;
  for (const [why, p] of stale(home, found, held)) {
    const size = bytes(p);
    const ok = !apply || remove(p);
    total += size;
    if (size > GIB / 10 || !ok) log(`  ${ok ? "" : "IN USE "}${gb(size)}  ${why}  ${p}`);
  }
  log(`  ${gb(total)}  idle build output and temp files in all`);

  const exe = [path.join(home, ".local/bin/blood"), path.join(home, ".blood/bin", process.platform === "win32" ? "blood.exe" : "blood")].find((p) => fs.existsSync(p));
  if (exe) {
    const r = await sh(exe, ["cache", "prune", "--max-gb", String(BLOOD_CACHE_MAX_GB), ...(apply ? [] : ["--dry-run"])]);
    log(`  Blood cache: ${r.out.split("\n").pop()}`);
  }

  const shared = await dedupe(found.objects.filter((d) => stat(d)), apply);
  log(`  ${gb(shared.saved)}  ${shared.files} duplicate Blood object(s) ${apply ? "now" : "can be"} shared by hardlink`);

  for (const line of await mainCheckouts(home, apply)) log(`  checkout ${line}`);
  if (apply) log(`compute clean: ${before.toFixed(1)} -> ${freeGb(home).toFixed(1)} GB free, disk ${diskPct(home)}% full`);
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

export async function main(argv) {
  const unknown = argv.filter((a) => !["--apply", "--auto", "--dry-run"].includes(a));
  if (unknown.length) {
    console.error(`compute clean [--apply | --auto]: unknown ${unknown.join(" ")}`);
    return 2;
  }
  if (argv.includes("--auto") && !autoDue()) return 0;
  await clean({ apply: argv.includes("--auto") || argv.includes("--apply") });
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"))) process.exitCode = await main(process.argv.slice(2));
