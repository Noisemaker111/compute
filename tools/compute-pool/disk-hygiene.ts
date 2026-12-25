// disk-hygiene — finds regenerable build output, settled git worktrees and stale pool job dirs that are safe to reap, dry run by default; --apply deletes only those.
//
//   bun tools/compute-pool/disk-hygiene.ts [--dry-run | --apply] [--min-age-days 3] [--json] [--sizes] [path ...]
//   bun tools/compute-pool/disk-hygiene.ts [--prune-releases] [--prune-unpacked] [--prune-captures] [--prune-worktrees] [--prune-mbx] [--prune-openark-accept] [--keep 2] [--keep-captures 3] [--unpack-age-hours 2] [--capture-age-hours 48] [--worktree-age-hours 24] [--mbx-age-hours 48] [--mbx-budget-gb 10] [--accept-age-hours 48] [--dry-run | --apply] [--json]
//   (--sizes also walks every skipped and protected path in full for its size; without it a blocked path stops at the first blocker)
//   compute disk [same flags]
//
// With no paths it scans ~/Projects, ~/.t3/worktrees and ~/.compute-worker/work. GB here means 2^30 bytes, as `du -h`/`df -h`.
// The rules come from ~/.claude/research/2026-12-08-sandbox-lag-and-local-cow.md §4. A path is reaped only when all hold:
//   - It is a candidate: target/, build/, dist/, .turbo/, .next/cache/ (inside a git repo: no tracked files; outside one: a
//     Cargo/npm/Gradle/CMake marker next to it or CACHEDIR.TAG inside), a ~/.compute-worker/work/<job> dir, a dev-build-*
//     copy with no .git, or a linked git worktree that is clean, fully pushed and old.
//   1. No process has it (or, for build output, its project) as cwd, root, exe, open fd or mapped file (/proc on Linux), no
//      running process names it on its command line, no active systemd unit names it; on Windows --apply also renames it
//      aside first, which Windows refuses while any process holds a file or cwd inside.
//   2. Its git repo has no uncommitted or untracked changes and no commit missing from every remote (unknown state = skip).
//   3. Nothing inside was modified within --min-age-days (default 3).
//   4. Nothing inside is protected: *.gguf, *.safetensors, calib/, vault/, models/, server/, ShooterGame/Saved, backups/,
//      .rustup/, .cargo/, cache/*-cas*, releases/ (all of it, so the last 5 too). Protected dirs are never entered. Inside a
//      worktree a protected dir NAME blocks only when it holds an untracked or ignored file (tracked files are on the remote),
//      and names inside node_modules are package code; *.gguf, *.safetensors and CAS files block everywhere.
//   Package-install trees are never entered: their dist/ and build/ dirs are package payload, not this machine's build output
//   (node_modules and any copy of one, i.e. a dir holding .bin/ or @scope/ dirs; pip venvs and site-packages; the bun, npm, pnpm,
//   yarn, gradle, maven, nuget, deno and XDG caches, which their own tools prune).
//   5. kache and sccache stores are never deleted: their size and GC state are reported; cap them in their own config.
// --apply re-checks every rule per path just before deleting it, measures the free space before and after, and proves
// every reaped path is gone. Symlinks and junctions are never followed. Exit 0 dry run; --apply exits 3 if a path survived.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, rmSync, statfsSync, statSync, type Dirent } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main, step, verify } from "../cli-kit/run.ts";
import { removeTree } from "./trash.mjs";

const IS_WIN = process.platform === "win32";
const DAY = 86_400_000;
const GB = 2 ** 30;
const MAX_DEPTH = 10;

export const CAPTURE_ACTIVE_GUARD_HOURS = 6;
export const DEFAULT_KEEP_CAPTURES = 3;
export const DEFAULT_CAPTURE_AGE_HOURS = 48;
export const CAPTURE_BLOAT_WARN_BYTES = 10 * GB;
export const DEFAULT_WORKTREE_AGE_HOURS = 24;
export const DEFAULT_MBX_AGE_HOURS = 48;
export const DEFAULT_MBX_BUDGET_GB = 10;
export const MBX_ACTIVE_GUARD_HOURS = 1;
export const DEFAULT_ACCEPT_AGE_HOURS = 48;
export const ACCEPT_ACTIVE_GUARD_HOURS = 6;
export const ACCEPT_PRIMARY_IDLE_HOURS = 168; // 7 days before idle rig-1 is pruned
export const ACCEPT_BLOAT_WARN_BYTES = 60 * GB;

export type Kind = "target" | "build" | "dist" | ".turbo" | ".next/cache" | "job-dir" | "build-copy" | "worktree" | "ghost-worktree" | "wt-slot" | "rdc-unpack" | "rdc-capture" | "release" | "mbx-cache" | "accept-rig";
export type Item = { path: string; kind: Kind; bytes: number; newestMs: number; newestPath?: string; reason?: string; repo?: string; measured?: boolean };
export type CaptureItem = Item & { sessionDir: string };
export type CaptureSessionInfo = { name: string; path: string; rdcCount: number; rdcBytes: number; newestMs: number; keepReasons?: string[] };
export type CapturePlan = {
  keep: CaptureSessionInfo[];
  remove: CaptureItem[];
  activeGuardHours: number;
  minAgeHours: number;
  keepNewest: number;
  totalRdcBytes: number;
  reclaimableBytes: number;
};
export type CaptureResult = { removed: CaptureItem[]; failed: CaptureItem[]; expectedBytes: number; freedBytes: number };
export type MbxPlan = {
  root: string;
  totalCacheBytes: number;
  budgetBytes: number;
  minAgeHours: number;
  keep: Item[];
  remove: Item[];
  reclaimableBytes: number;
  blockedBy?: string;
};
export type MbxResult = { removed: Item[]; failed: Item[]; expectedBytes: number; freedBytes: number };
export type AcceptPlan = {
  root: string;
  minAgeHours: number;
  keep: Item[];
  remove: Item[];
  reclaimableBytes: number;
  blockedBy?: string;
};
export type AcceptResult = { removed: Item[]; failed: Item[]; expectedBytes: number; freedBytes: number };
export type WorktreePlan = {
  root: string;
  minAgeHours: number;
  candidates: Item[];
  skipped: Item[];
  reclaimableBytes: number;
};
export type Protected = { path: string; why: string; bytes: number };
export type CacheInfo = { name: string; path: string; bytes: number; limitBytes?: number; gc?: string };
export type ProcSnap = { cwds: string[]; held: { pid: number; path: string; how: string }[]; cmdlines: { pid: number; cmd: string }[]; units: string[]; checked: number; unreadable: number; method: string };
export type Opts = {
  apply: boolean; json: boolean; minAgeDays: number; roots: string[]; now?: number; noCaches?: boolean; sizes?: boolean;
  pruneReleases?: boolean; pruneUnpacked?: boolean; pruneCaptures?: boolean;
  pruneWorktrees?: boolean; pruneMbx?: boolean; pruneAccept?: boolean;
  keepReleases: number; keepCaptures: number; unpackAgeHours: number; captureAgeHours: number;
  worktreeAgeHours: number; mbxAgeHours: number; mbxBudgetGb: number; acceptAgeHours: number;
  explicitRoots: boolean;
};
export type ReleaseEntry = { app: "CustomT3"; path: string; bytes: number; reasons?: string[] };
export type ReleasePlan = { keep: ReleaseEntry[]; remove: ReleaseEntry[] };
export type ReleaseResult = { kept: ReleaseEntry[]; removed: ReleaseEntry[]; failed: ReleaseEntry[]; freedBytes: number };
export type UnpackedResult = { removed: Item[]; failed: Item[]; expectedBytes: number; freedBytes: number };
export type Applied = { deleted: Item[]; failed: Item[]; expectedBytes: number; freedBytes: number };
export type Report = {
  mode: "dry-run" | "apply"; host: string; platform: string; minAgeDays: number; roots: string[]; at: string;
  candidates: Item[]; skipped: Item[]; protected: Protected[]; caches: CacheInfo[];
  procs: { checked: number; unreadable: number; method: string; units: number };
  reclaimableBytes: number; skippedBytes: number; applied?: Applied;
  releases?: { keep: ReleaseEntry[]; remove: ReleaseEntry[]; result?: ReleaseResult };
  unpacked?: { candidates: Item[]; result?: UnpackedResult };
  captures?: CapturePlan & { result?: CaptureResult };
  worktrees?: WorktreePlan & { result?: Applied };
  mbx?: MbxPlan & { result?: MbxResult };
  openarkAccept?: AcceptPlan & { result?: AcceptResult };
};

// ---------- arguments ----------

export function parseArgs(argv: string[]): Opts {
  const o: Opts = {
    apply: false,
    json: false,
    minAgeDays: 3,
    roots: [],
    keepReleases: 2,
    keepCaptures: DEFAULT_KEEP_CAPTURES,
    unpackAgeHours: 2,
    captureAgeHours: DEFAULT_CAPTURE_AGE_HOURS,
    worktreeAgeHours: DEFAULT_WORKTREE_AGE_HOURS,
    mbxAgeHours: DEFAULT_MBX_AGE_HOURS,
    mbxBudgetGb: DEFAULT_MBX_BUDGET_GB,
    acceptAgeHours: DEFAULT_ACCEPT_AGE_HOURS,
    explicitRoots: false,
  };
  let dry = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") o.apply = true;
    else if (a === "--dry-run") dry = true;
    else if (a === "--json") o.json = true;
    else if (a === "--no-caches") o.noCaches = true;
    else if (a === "--sizes") o.sizes = true;
    else if (a === "--prune-releases") o.pruneReleases = true;
    else if (a === "--prune-unpacked") o.pruneUnpacked = true;
    else if (a === "--prune-captures") o.pruneCaptures = true;
    else if (a === "--prune-worktrees") o.pruneWorktrees = true;
    else if (a === "--prune-mbx") o.pruneMbx = true;
    else if (a === "--prune-openark-accept") o.pruneAccept = true;
    else if (a === "--keep" || a.startsWith("--keep=")) {
      const v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : argv[++i];
      const n = Number(v);
      if (!Number.isInteger(n) || n < 2) throw new Error(`--keep needs an integer >= 2 so live + rollback survive (got ${v})`);
      o.keepReleases = n;
    } else if (a === "--keep-captures" || a.startsWith("--keep-captures=")) {
      const v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : argv[++i];
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) throw new Error(`--keep-captures needs an integer >= 1 (got ${v})`);
      o.keepCaptures = n;
    } else if (a === "--unpack-age-hours" || a.startsWith("--unpack-age-hours=")) {
      const v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : argv[++i];
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0.25) throw new Error(`--unpack-age-hours needs a number >= 0.25 (got ${v})`);
      o.unpackAgeHours = n;
    } else if (a === "--capture-age-hours" || a.startsWith("--capture-age-hours=")) {
      const v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : argv[++i];
      const n = Number(v);
      if (!Number.isFinite(n) || n < CAPTURE_ACTIVE_GUARD_HOURS) {
        throw new Error(`--capture-age-hours needs a number >= ${CAPTURE_ACTIVE_GUARD_HOURS} to protect active perf-loop runs (got ${v})`);
      }
      o.captureAgeHours = n;
    } else if (a === "--worktree-age-hours" || a.startsWith("--worktree-age-hours=")) {
      const v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : argv[++i];
      const n = Number(v);
      if (!Number.isFinite(n) || n < 1) throw new Error(`--worktree-age-hours needs a number >= 1 (got ${v})`);
      o.worktreeAgeHours = n;
    } else if (a === "--mbx-age-hours" || a.startsWith("--mbx-age-hours=")) {
      const v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : argv[++i];
      const n = Number(v);
      if (!Number.isFinite(n) || n < 1) throw new Error(`--mbx-age-hours needs a number >= 1 (got ${v})`);
      o.mbxAgeHours = n;
    } else if (a === "--mbx-budget-gb" || a.startsWith("--mbx-budget-gb=")) {
      const v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : argv[++i];
      const n = Number(v);
      if (!Number.isFinite(n) || n < 1) throw new Error(`--mbx-budget-gb needs a number >= 1 (got ${v})`);
      o.mbxBudgetGb = n;
    } else if (a === "--accept-age-hours" || a.startsWith("--accept-age-hours=")) {
      const v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : argv[++i];
      const n = Number(v);
      if (!Number.isFinite(n) || n < ACCEPT_ACTIVE_GUARD_HOURS) {
        throw new Error(`--accept-age-hours needs a number >= ${ACCEPT_ACTIVE_GUARD_HOURS} to protect active rig runs (got ${v})`);
      }
      o.acceptAgeHours = n;
    } else if (a === "--min-age-days" || a.startsWith("--min-age-days=")) {
      const v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : argv[++i];
      const n = Number(v);
      if (!Number.isFinite(n) || n < 1) throw new Error(`--min-age-days needs a number of days >= 1 (got ${v})`);
      o.minAgeDays = n;
    } else if (a.startsWith("--")) {
      throw new Error(`unknown flag ${a} (use --dry-run, --apply, --min-age-days N, --prune-releases, --prune-unpacked, --prune-captures, --prune-worktrees, --prune-mbx, --prune-openark-accept, --keep N, --keep-captures N, --unpack-age-hours H, --capture-age-hours H, --worktree-age-hours H, --mbx-age-hours H, --mbx-budget-gb G, --accept-age-hours H, --json, --sizes)`);
    } else o.roots.push(path.resolve(a));
  }
  if (o.apply && dry) throw new Error("--apply and --dry-run together; pick one");
  o.explicitRoots = o.roots.length > 0;
  // When only targeted retention flags are passed (no explicit paths), skip the broad project/worktree walk so lifecycle calls finish fast.
  if (!o.roots.length && !o.pruneReleases && !o.pruneUnpacked && !o.pruneCaptures && !o.pruneWorktrees && !o.pruneMbx && !o.pruneAccept) {
    const h = os.homedir();
    o.roots = [path.join(h, "Projects"), path.join(h, ".t3", "worktrees"), path.join(h, ".compute-worker", "work")].filter((p) => existsSync(p));
  }
  return o;
}

// ---------- rules ----------

const norm = (p: string) => {
  const r = path.resolve(p).replace(/\\/g, "/").replace(/\/+$/, "");
  return IS_WIN ? r.toLowerCase() : r;
};
/** True when `child` is `parent` or below it (case-insensitive on Windows). */
export const isInside = (child: string, parent: string) => {
  const c = norm(child), p = norm(parent);
  return c === p || c.startsWith(p.endsWith("/") ? p : `${p}/`);
};

const PROTECTED_DIRS: Record<string, string> = {
  calib: "model calibration", vault: "model weights", models: "model weights", server: "live game server",
  backups: "backups", ".rustup": "toolchain", ".cargo": "toolchain", releases: "releases (the last 5 are protected; none are candidates)",
};
const CACHE_STORES = new Set(["kache", "sccache", ".kache", ".kache-ipc"]);

/** Why `name` (in dir `parent`) is never touched, or null. Applies to dirs and files. */
export function protectedWhy(name: string, parent: string, isDir: boolean): string | null {
  if (!isDir && /\.(gguf|safetensors)$/i.test(name)) return "model weights";
  if (path.basename(parent).toLowerCase() === "cache" && /-cas/i.test(name)) return "CAS store";
  if (!isDir) return null;
  if (name === "Saved" && path.basename(parent) === "ShooterGame") return "game saves";
  if (PROTECTED_DIRS[name]) return PROTECTED_DIRS[name];
  if (CACHE_STORES.has(name)) return "compiler cache store (its own GC evicts)";
  return null;
}

const BUILD_MARKERS = ["package.json", "Cargo.toml", "build.gradle", "build.gradle.kts", "settings.gradle", "pom.xml", "CMakeLists.txt", "pyproject.toml", "setup.py", "meson.build"];

/** What kind of reapable dir `name` is inside `parent` (whose listing is `siblings`), or null. `inRepo`: inside a git work tree. */
export function candidateKind(name: string, parent: string, siblings: Set<string>, inRepo: boolean, full: string): Kind | null {
  const pb = path.basename(parent);
  if (pb === "work" && path.basename(path.dirname(parent)) === ".compute-worker") return "job-dir";
  if (path.basename(path.dirname(parent)) === "wt" && /^\d+$/.test(name) && (siblings.has(`${name}.state`) || siblings.has(`${name}.lock`))) return "wt-slot";
  if (/^dev-build(-wt)?-./.test(name) && !existsSync(path.join(full, ".git"))) return "build-copy";
  if (name === ".turbo") return ".turbo";
  if (name === "cache" && pb === ".next") return ".next/cache";
  const marked = BUILD_MARKERS.some((m) => siblings.has(m));
  if (name === "target") return inRepo || marked || existsSync(path.join(full, "CACHEDIR.TAG")) ? "target" : null;
  if (name === "build" || name === "dist") return inRepo || marked ? name : null;
  return null;
}

/** The dir whose processes "use" a candidate: build output belongs to its project, everything else to itself. */
export const ownerOf = (it: Pick<Item, "path" | "kind">) =>
  it.kind === ".next/cache" ? path.dirname(path.dirname(it.path)) : ["target", "build", "dist", ".turbo"].includes(it.kind) ? path.dirname(it.path) : it.path;

/** Tool caches whose contents are installed packages; their own tool prunes them. */
const PACKAGE_CACHES = new Set([".bun", ".npm", ".pnpm-store", ".yarn", ".gradle", ".m2", ".nuget", ".deno", ".cache", "site-packages"]);

/** Is `dir` (listing `names`) a package-install tree rather than a project? Such trees are never entered. */
export function isPackageStore(dir: string, names: Set<string>): boolean {
  const base = path.basename(dir);
  if (base === "node_modules" || PACKAGE_CACHES.has(base) || names.has("pyvenv.cfg")) return true;
  // A copy of node_modules under another name (e.g. panel-web-nm/) or bun's install cache: .bin/ or @scope/ package dirs.
  return names.has(".bin") || [...names].some((n) => n.startsWith("@"));
}

// ---------- measuring ----------

export type Measure = { bytes: number; newestMs: number; newestPath: string; protectedHit: string | null; files: number };
const seenInodes = new Set<string>();

export type MeasureOpts = {
  /** Stop at the first protected hit or file newer than this (the path is skipped anyway); bytes are then partial. */
  stopAfterMs?: number;
  /** A git worktree: its tracked files (rel paths, "/"-separated) are safe on the remote, so a protected dir NAME (models/, server/…)
   *  blocks only when it holds an untracked or ignored file. *.gguf / *.safetensors / CAS files block whether tracked or not;
   *  a database blocks when git does not have it. */
  tracked?: Set<string>;
};

/** Walks a subtree without following links: real disk bytes (hardlinks counted once per run), newest mtime, first protected hit.
 *  Protected dir names inside node_modules are package code, not assets (node_modules is regenerable by its package manager). */
export function measure(root: string, o: MeasureOpts = {}): Measure {
  const m: Measure = { bytes: 0, newestMs: 0, newestPath: root, protectedHit: null, files: 0 };
  const stack: { dir: string; prot: string | null; nm: boolean }[] = [{ dir: root, prot: null, nm: false }];
  const rel = (p: string) => {
    const r = path.relative(root, p).replace(/\\/g, "/");
    return IS_WIN ? r.toLowerCase() : r;
  };
  const stop = () => o.stopAfterMs !== undefined && (m.protectedHit !== null || m.newestMs > o.stopAfterMs);
  while (stack.length && !stop()) {
    const { dir, prot, nm } = stack.pop()!;
    let st;
    try {
      st = lstatSync(dir);
    } catch {
      continue;
    }
    if (st.mtimeMs > m.newestMs) (m.newestMs = st.mtimeMs), (m.newestPath = dir);
    let ents: Dirent[];
    try {
      ents = readdirSync(dir, { withFileTypes: true });
    } catch {
      m.protectedHit ??= `unreadable ${dir}`;
      continue;
    }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      const isDir = e.isDirectory() && !e.isSymbolicLink();
      const why = protectedWhy(e.name, dir, isDir);
      if (isDir) {
        const nameRule = !!why && !nm;
        if (nameRule && !o.tracked) m.protectedHit ??= `${why}: ${p}`;
        stack.push({ dir: p, prot: nameRule ? `${why}: ${p}` : prot, nm: nm || e.name === "node_modules" });
        continue;
      }
      if (why) m.protectedHit ??= `${why}: ${p}`;
      if (o.tracked && !nm && /\.(sqlite3?|db3?)$/i.test(e.name) && !o.tracked.has(rel(p))) m.protectedHit ??= `database: ${p}`;
      if (prot && o.tracked && !o.tracked.has(rel(p))) m.protectedHit ??= `${prot} (holds untracked ${path.basename(p)})`;
      let s;
      try {
        s = lstatSync(p);
      } catch {
        continue;
      }
      m.files++;
      if (s.mtimeMs > m.newestMs) (m.newestMs = s.mtimeMs), (m.newestPath = p);
      if (s.nlink > 1 && !IS_WIN) {
        const k = `${s.dev}:${s.ino}`;
        if (seenInodes.has(k)) continue;
        seenInodes.add(k);
      }
      m.bytes += !IS_WIN && typeof s.blocks === "number" ? s.blocks * 512 : s.size;
    }
  }
  return m;
}

// ---------- processes ----------

function sh(argv: string[], cwd?: string, timeout = 60_000) {
  const r = spawnSync(argv[0], argv.slice(1), { cwd, encoding: "utf8", timeout, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" }, maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  return { code: r.status ?? -1, out: r.stdout ?? "", err: (r.stderr ?? "") + (r.error ? String(r.error) : "") };
}

/** Every path a running process holds, every command line, and every path an active systemd unit names. Excludes this process. */
export function snapshotProcs(): ProcSnap {
  const snap: ProcSnap = { cwds: [], held: [], cmdlines: [], units: [], checked: 0, unreadable: 0, method: "" };
  if (IS_WIN) {
    snap.method = "Win32_Process exe + command line; --apply also rename-probes each path (Windows refuses while a file or cwd inside is held)";
    const r = sh(["powershell", "-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | Select-Object ProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress"]);
    let rows: { ProcessId: number; ExecutablePath: string | null; CommandLine: string | null }[] = [];
    try {
      rows = JSON.parse(r.out || "[]");
    } catch {
      throw new Error(`could not list processes: ${r.err.slice(0, 200)}`);
    }
    for (const p of rows) {
      if (p.ProcessId === process.pid) continue;
      snap.checked++;
      if (!p.ExecutablePath) snap.unreadable++;
      else snap.held.push({ pid: p.ProcessId, path: p.ExecutablePath, how: "exe" });
      if (p.CommandLine) snap.cmdlines.push({ pid: p.ProcessId, cmd: p.CommandLine });
    }
    return snap;
  }
  snap.method = "/proc cwd, root, exe, fd, maps + cmdline; systemd unit paths";
  for (const d of readdirSync("/proc")) {
    if (!/^\d+$/.test(d)) continue;
    const pid = Number(d);
    if (pid === process.pid) continue;
    snap.checked++;
    const base = `/proc/${d}`;
    try {
      snap.cmdlines.push({ pid, cmd: readFileSync(`${base}/cmdline`, "utf8").replace(/\0/g, " ").trim() });
    } catch {}
    let ok = true;
    const link = (p: string) => {
      try {
        return readlinkSync(p).replace(/ \(deleted\)$/, "");
      } catch {
        ok = false;
        return null;
      }
    };
    const cwd = link(`${base}/cwd`);
    if (cwd) snap.cwds.push(cwd), snap.held.push({ pid, path: cwd, how: "cwd" });
    const root = link(`${base}/root`);
    if (root && root !== "/") snap.held.push({ pid, path: root, how: "root" });
    const exe = link(`${base}/exe`);
    if (exe) snap.held.push({ pid, path: exe, how: "exe" });
    try {
      for (const fd of readdirSync(`${base}/fd`)) {
        const t = link(`${base}/fd/${fd}`);
        if (t?.startsWith("/")) snap.held.push({ pid, path: t, how: "open file" });
      }
      ok = true;
    } catch {
      ok = false;
    }
    try {
      for (const line of readFileSync(`${base}/maps`, "utf8").split("\n")) {
        const i = line.indexOf("/");
        if (i > 0 && line.length > 30) snap.held.push({ pid, path: line.slice(i).replace(/ \(deleted\)$/, ""), how: "mapped file" });
      }
    } catch {}
    if (!ok) snap.unreadable++;
  }
  // Dedupe mapped-file noise (shared libraries appear once per process).
  const seen = new Set<string>();
  snap.held = snap.held.filter((h) => {
    const k = `${h.pid}\0${h.path}`;
    return seen.has(k) ? false : (seen.add(k), true);
  });
  for (const scope of [[], ["--user"]]) {
    const l = sh(["systemctl", ...scope, "list-units", "--state=active", "--no-legend", "--plain", "--no-pager"], undefined, 15_000);
    if (l.code !== 0) continue;
    const units = l.out.split("\n").map((x) => x.trim().split(/\s+/)[0]).filter((u) => u && /\.(service|timer|mount|socket|path)$/.test(u));
    if (!units.length) continue;
    const props = ["WorkingDirectory", "RootDirectory", "ExecStart", "ExecStartPre", "Environment", "ReadWritePaths", "BindPaths", "Where", "What"];
    // "--": the root mount unit is literally "-.mount", which systemctl otherwise parses as a flag and fails the whole call.
    const s = sh(["systemctl", ...scope, "show", "--no-pager", ...props.map((p) => `--property=${p}`), "--", ...units], undefined, 30_000);
    // Units were listed but their paths can't be read: an empty answer would make rule 1 silently pass, so stop instead.
    if (s.code !== 0) throw new Error(`systemctl ${scope.join(" ")} show failed for ${units.length} active units: ${s.err.trim().slice(0, 200)}`);
    for (const m of s.out.matchAll(/\/[^\s;"'=:,]+/g)) snap.units.push(m[0]);
  }
  return snap;
}

/** Why `it` is in use right now, or null. */
export function inUse(it: Pick<Item, "path" | "kind">, snap: ProcSnap): string | null {
  const owner = ownerOf(it);
  for (const c of snap.cwds) if (isInside(c, owner)) return `a process works in ${owner} (cwd ${c})`;
  for (const h of snap.held) if (isInside(h.path, it.path)) return `pid ${h.pid} holds ${h.path} (${h.how})`;
  const needle = norm(it.path);
  for (const c of snap.cmdlines) {
    const cmd = (IS_WIN ? c.cmd.toLowerCase() : c.cmd).replace(/\\/g, "/");
    const i = cmd.indexOf(needle);
    if (i >= 0 && !/[A-Za-z0-9_.-]/.test(cmd[i + needle.length] ?? "")) return `pid ${c.pid} names it on its command line`;
  }
  for (const u of snap.units) if (isInside(u, it.path)) return `an active systemd unit names ${u}`;
  return null;
}

// ---------- git ----------

export type RepoState = { root: string; linked: boolean; commonDir: string; branch: string | null; dirty: number; unpushed: number; onTrunk?: boolean; error?: string };

/** Resolves a repo's remote trunk ref (door.json's `trunk`, else origin/HEAD, else origin/main / origin/master). */
export function resolveTrunkRef(root: string): string | null {
  try {
    const doorTrunk = JSON.parse(readFileSync(path.join(root, "door.json"), "utf8")).trunk;
    if (typeof doorTrunk === "string" && doorTrunk) {
      const ref = `origin/${doorTrunk}`;
      if (sh(["git", "-C", root, "rev-parse", "--verify", "--quiet", `refs/remotes/${ref}`], undefined, 10_000).code === 0) return ref;
    }
  } catch {}
  const sym = sh(["git", "-C", root, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], undefined, 10_000);
  if (sym.code === 0 && sym.out.trim()) return sym.out.trim().replace(/^refs\/remotes\//, "");
  for (const r of ["origin/main", "origin/master"]) {
    if (sh(["git", "-C", root, "rev-parse", "--verify", "--quiet", r], undefined, 10_000).code === 0) return r;
  }
  return null;
}

export function repoState(root: string): RepoState {
  const st: RepoState = { root, linked: false, commonDir: "", branch: null, dirty: 0, unpushed: 0 };
  try {
    st.linked = lstatSync(path.join(root, ".git")).isFile();
  } catch {}
  const b = sh(["git", "-C", root, "symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (b.code === 0 && b.out.trim()) st.branch = b.out.trim();
  const s = sh(["git", "-C", root, "status", "--porcelain", "--untracked-files=normal"]);
  if (s.code !== 0) return { ...st, error: s.err.trim().split("\n")[0] || `git status exit ${s.code}` };
  st.dirty = s.out.split("\n").filter(Boolean).length;
  const u = sh(["git", "-C", root, "rev-list", "--count", "HEAD", "--not", "--remotes"]);
  if (u.code !== 0) return { ...st, error: u.err.trim().split("\n")[0] || `git rev-list exit ${u.code}` };
  st.unpushed = Number(u.out.trim());
  const c = sh(["git", "-C", root, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
  st.commonDir = c.out.trim();
  // A branch landed via door/rebase has commits patch-equivalent to trunk even when the local branch ref was never pushed.
  if (st.linked && st.unpushed > 0) {
    const trunk = resolveTrunkRef(root);
    if (trunk) {
      if (sh(["git", "-C", root, "merge-base", "--is-ancestor", "HEAD", trunk], undefined, 15_000).code === 0) {
        st.unpushed = 0;
        st.onTrunk = true;
      } else {
        const ah = sh(["git", "-C", root, "rev-list", "--count", `${trunk}..HEAD`], undefined, 15_000);
        const ahead = ah.code === 0 ? Number(ah.out.trim()) : NaN;
        if (Number.isFinite(ahead) && ahead <= 30) {
          const ch = sh(["git", "-C", root, "cherry", trunk, "HEAD"], undefined, 20_000);
          if (ch.code === 0 && !ch.out.split("\n").some((l) => l.startsWith("+ "))) {
            st.unpushed = 0;
            st.onTrunk = true;
          }
        }
      }
    }
  } else if (st.unpushed === 0) {
    st.onTrunk = true;
  }
  return st;
}

/** Branches never reaped: one per line in ~/.compute-fleet/worktree-protect.txt (# comments). */
export function loadProtectedBranches(file = path.join(os.homedir(), ".compute-fleet", "worktree-protect.txt")): Set<string> {
  try {
    return new Set(readFileSync(file, "utf8").split("\n").map((l) => l.replace(/#.*/, "").trim()).filter(Boolean));
  } catch {
    return new Set();
  }
}

const REGENERABLE_SHELL_DIRS = new Set(["node_modules", "target", "dist", "build", ".turbo", ".next", ".cache", "out", ".vite", ".parcel-cache"]);

/** True when `dir` (no `.git`) is a detached/aborted worktree shell: a `.removing-*` dir or a dir holding only
 *  regenerable build/dep subdirs and empty wrapper dirs, with zero real files outside them. */
export function isGhostWorktreeDir(dir: string): boolean {
  if (existsSync(path.join(dir, ".git"))) return false;
  if (/\.removing-[A-Za-z0-9_-]+$/.test(path.basename(dir))) return true;
  let sawRegenerable = false;
  const check = (cur: string, depth: number): boolean => {
    let ents: Dirent[];
    try {
      ents = readdirSync(cur, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const e of ents) {
      if (e.name === ".git") return false;
      const isDir = e.isDirectory() && !e.isSymbolicLink();
      if (!isDir) return false;
      if (REGENERABLE_SHELL_DIRS.has(e.name)) {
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

/** Unlinks nested symlinks/junctions inside `dir` before recursive removal so deletion never follows links outside `dir`. */
export function unlinkReparsePoints(dir: string, maxDepth = 4): void {
  const walk = (cur: string, depth: number) => {
    let ents: Dirent[];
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

const repoBlock = (r: RepoState | null) =>
  !r ? null : r.error ? `git state unknown in ${r.root}: ${r.error}` : r.dirty ? `repo ${r.root} has ${r.dirty} uncommitted/untracked change(s)` : r.unpushed ? `repo ${r.root} has ${r.unpushed} unpushed commit(s)` : null;

const trackedCache = new Map<string, string[] | null>();
/** A repo's tracked files, "/"-separated and sorted (lowercase on Windows); one `git ls-files` per repo per run. null = unknown. */
export function trackedFiles(root: string): string[] | null {
  const k = norm(root);
  if (!trackedCache.has(k)) {
    const r = sh(["git", "-C", root, "ls-files", "-z"]);
    trackedCache.set(k, r.code !== 0 ? null : r.out.split("\0").filter(Boolean).map((x) => (IS_WIN ? x.toLowerCase() : x)).sort());
  }
  return trackedCache.get(k)!;
}

/** True when git tracks any file at or under p (or when that can't be told). */
function hasTracked(repo: RepoState, p: string) {
  const files = trackedFiles(repo.root);
  if (!files) return true;
  let rel = path.relative(repo.root, p).replace(/\\/g, "/");
  if (IS_WIN) rel = rel.toLowerCase();
  const prefix = `${rel}/`;
  return files.some((f) => f === rel || f.startsWith(prefix));
}

// ---------- scanning ----------

export type Ctx = { cutoffMs: number; now: number; sizes: boolean; snap: ProcSnap; candidates: Item[]; skipped: Item[]; protected: Protected[]; roots: string[] };

const ago = (ms: number) => (ms < DAY ? `${(ms / 3_600_000).toFixed(1)} h` : `${(ms / DAY).toFixed(1)} d`);

/** Every rule for one path; null means safe to reap. Fills bytes/newest on `it`. */
export function assess(it: Item, repo: RepoState | null, ctx: Pick<Ctx, "cutoffMs" | "now" | "snap" | "sizes">): string | null {
  const fill = (o: MeasureOpts) => {
    const m = measure(it.path, o);
    it.bytes = m.bytes;
    it.newestMs = m.newestMs;
    it.newestPath = m.newestPath;
    it.measured = o.stopAfterMs === undefined || !(m.protectedHit || m.newestMs > o.stopAfterMs);
    return m;
  };
  if (it.kind === "wt-slot") {
    let state = "";
    try {
      state = readFileSync(`${it.path}.state`, "utf8").trim();
    } catch {}
    if (!/^clean\b/.test(state)) {
      if (ctx.sizes) fill({});
      else it.measured = false;
      return `working-copy slot is not clean (${state || "no state file"})`;
    }
    const lockUse = inUse({ path: `${it.path}.lock`, kind: "wt-slot" }, ctx.snap);
    if (lockUse) {
      if (ctx.sizes) fill({});
      else it.measured = false;
      return lockUse;
    }
    const m = fill({ stopAfterMs: ctx.sizes ? undefined : ctx.cutoffMs });
    if (m.protectedHit) return `contains protected ${m.protectedHit}`;
    if (m.newestMs > ctx.cutoffMs) return `modified ${ago(ctx.now - m.newestMs)} ago (${path.relative(it.path, m.newestPath) || "."})`;
    return inUse(it, ctx.snap);
  }
  // Cheap git checks first; a path they block is only walked for its size when --sizes asks.
  const blocked = repoBlock(repo) ?? (repo && it.kind !== "worktree" && hasTracked(repo, it.path) ? "has files tracked by git (not build output)" : null);
  if (blocked) {
    if (ctx.sizes) fill({});
    else it.measured = false;
    return blocked;
  }
  let tracked: Set<string> | undefined;
  if (it.kind === "worktree") {
    const t = trackedFiles(it.path);
    if (!t) return "could not list its tracked files";
    tracked = new Set(t);
  }
  const m = fill({ tracked, stopAfterMs: ctx.sizes ? undefined : ctx.cutoffMs });
  if (m.protectedHit) return `contains protected ${m.protectedHit}`;
  if (m.newestMs > ctx.cutoffMs) return `modified ${ago(ctx.now - m.newestMs)} ago (${path.relative(it.path, m.newestPath) || "."})`;
  return inUse(it, ctx.snap);
}

function record(ctx: Ctx, it: Item, reason: string | null) {
  if (reason) ctx.skipped.push({ ...it, reason });
  else ctx.candidates.push(it);
}

function visit(dir: string, repo: RepoState | null, depth: number, ctx: Ctx) {
  let ents: Dirent[];
  try {
    ents = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  const names = new Set(ents.map((e) => e.name));
  if (isPackageStore(dir, names) && !ctx.roots.some((r) => norm(r) === norm(dir))) return;
  if (names.has(".git") && norm(dir) !== norm(repo?.root ?? "")) {
    repo = repoState(dir);
    if (repo.linked && !repo.error && !repoBlock(repo) && !ctx.roots.some((r) => norm(r) === norm(dir))) {
      const protect = loadProtectedBranches();
      const it: Item = { path: dir, kind: "worktree", bytes: 0, newestMs: 0, repo: repo.commonDir };
      const why = repo.branch && protect.has(repo.branch) ? `branch ${repo.branch} is protected` : assess(it, repo, ctx);
      if (!why) return void ctx.candidates.push(it);
      ctx.skipped.push({ ...it, reason: why });
    }
  } else if (!repo && /\/\.t3\/worktrees\/[^/]+\/[^/]+$/.test(norm(dir)) && isGhostWorktreeDir(dir)) {
    const it: Item = { path: dir, kind: "ghost-worktree", bytes: 0, newestMs: 0 };
    const why = assess(it, null, ctx);
    record(ctx, it, why);
    return;
  }
  for (const e of ents) {
    if (!e.isDirectory() || e.isSymbolicLink() || e.name === ".git" || e.name === "node_modules") continue;
    const full = path.join(dir, e.name);
    const why = protectedWhy(e.name, dir, true);
    if (why) {
      ctx.protected.push({ path: full, why, bytes: ctx.sizes ? measure(full).bytes : -1 });
      continue;
    }
    const kind = candidateKind(e.name, dir, names, !!repo, full);
    if (kind) {
      const it: Item = { path: full, kind, bytes: 0, newestMs: 0, ...(repo ? { repo: repo.root } : {}) };
      record(ctx, it, assess(it, repo, ctx));
      continue;
    }
    if (depth < MAX_DEPTH) visit(full, repo, depth + 1, ctx);
  }
}

/** The git repo enclosing `p` from above (a root that sits inside a work tree), or null. */
function enclosingRepo(p: string): RepoState | null {
  const r = sh(["git", "-C", p, "rev-parse", "--show-toplevel"]);
  if (r.code !== 0) return null;
  const top = path.resolve(r.out.trim());
  return norm(top) === norm(p) ? null : repoState(top);
}

export function scan(o: Opts, snap = snapshotProcs()): Ctx {
  const now = o.now ?? Date.now();
  const ctx: Ctx = { cutoffMs: now - o.minAgeDays * DAY, now, sizes: !!o.sizes, snap, candidates: [], skipped: [], protected: [], roots: o.roots };
  seenInodes.clear();
  trackedCache.clear();
  for (const r of o.roots) if (existsSync(r)) visit(r, enclosingRepo(r), 0, ctx);
  ctx.candidates.sort((a, b) => b.bytes - a.bytes);
  ctx.skipped.sort((a, b) => b.bytes - a.bytes);
  ctx.protected.sort((a, b) => b.bytes - a.bytes);
  return ctx;
}

// ---------- caches (report only) ----------

/** Accounts for ~/.cache/compute-pool (wt/ working-copy slots plus cargo-target/deps/git/kept stores). Report-only unless wt/ is explicitly passed as a root. */
export function poolCacheReport(poolDir = process.env.COMPUTE_POOL_CACHE || path.join(os.homedir(), ".cache", "compute-pool")): CacheInfo[] {
  const out: CacheInfo[] = [];
  if (!existsSync(poolDir)) return out;
  const wtDir = path.join(poolDir, "wt");
  if (existsSync(wtDir)) {
    let totalBytes = 0;
    let repos = 0;
    let slots = 0;
    let busy = 0;
    let clean = 0;
    const perRepo: { name: string; bytes: number; slots: number }[] = [];
    try {
      for (const rEnt of readdirSync(wtDir, { withFileTypes: true })) {
        if (!rEnt.isDirectory() || rEnt.isSymbolicLink()) continue;
        const rPath = path.join(wtDir, rEnt.name);
        let rBytes = 0;
        let rSlots = 0;
        try {
          for (const sEnt of readdirSync(rPath, { withFileTypes: true })) {
            if (!sEnt.isDirectory() || sEnt.isSymbolicLink() || !/^\d+$/.test(sEnt.name)) continue;
            const sPath = path.join(rPath, sEnt.name);
            rSlots++;
            slots++;
            let st = "";
            try {
              st = readFileSync(`${sPath}.state`, "utf8").trim();
            } catch {}
            if (st.startsWith("busy ")) busy++;
            else if (st.startsWith("clean ")) clean++;
            const b = measure(sPath).bytes;
            rBytes += b;
            totalBytes += b;
          }
        } catch {}
        if (rSlots > 0) {
          repos++;
          perRepo.push({ name: rEnt.name, bytes: rBytes, slots: rSlots });
        }
      }
    } catch {}
    perRepo.sort((a, b) => b.bytes - a.bytes);
    const top = perRepo.slice(0, 2).map((r) => `${r.name} ${gb(r.bytes)}`).join(", ");
    out.push({
      name: "compute-pool wt/",
      path: wtDir,
      bytes: totalBytes,
      gc: `${slots} slot(s) across ${repos} repo(s) (${busy} busy, ${clean} clean${top ? `; top: ${top}` : ""}; remote.mjs prunes idle >14 d)`,
    });
  }
  const stores = ["cargo-target", "deps", "git", "kept", "runs"];
  const parts: string[] = [];
  let storeBytes = 0;
  for (const s of stores) {
    const p = path.join(poolDir, s);
    if (!existsSync(p)) continue;
    const b = measure(p).bytes;
    if (b > 0) {
      storeBytes += b;
      parts.push(`${s} ${gb(b)}`);
    }
  }
  if (storeBytes > 0) {
    out.push({
      name: "compute-pool store",
      path: poolDir,
      bytes: storeBytes,
      gc: `${parts.join(", ")} (remote.mjs prunes unused >14 d)`,
    });
  }
  return out;
}

export function agentStorageReport(
  localAppData = process.env.LOCALAPPDATA ?? "",
  home = os.homedir(),
  sizes = false,
  now = Date.now(),
  captureBloatWarnBytes = CAPTURE_BLOAT_WARN_BYTES,
): CacheInfo[] {
  const out: CacheInfo[] = [];
  if (localAppData) {
    const accept = path.join(localAppData, "OpenARK-accept");
    if (existsSync(accept)) {
      const known = new Set(["rig-1", "rig-2", "stream-cache", "testmaps", "goldberg"]);
      const orphans: string[] = [];
      const parts: string[] = [];
      let bytes = 0;
      try {
        for (const e of readdirSync(accept, { withFileTypes: true })) {
          if (!e.isDirectory() || e.isSymbolicLink()) continue;
          const p = path.join(accept, e.name);
          if (!known.has(e.name) && !existsSync(path.join(p, "lease.json"))) orphans.push(e.name);
          if (e.name === "stream-cache") {
            const b = measure(p).bytes;
            bytes += b;
            parts.push(`stream-cache ${gb(b)}`);
          } else if (sizes && /^rig-\d+$/.test(e.name)) {
            const b = measure(p).bytes;
            bytes += b;
            parts.push(`${e.name} ${gb(b)}`);
          } else if (/^rig-\d+$/.test(e.name)) {
            parts.push(`${e.name}${existsSync(path.join(p, "lease.json")) ? " (leased)" : ""}`);
          }
        }
      } catch {}
      const bloat = bytes >= ACCEPT_BLOAT_WARN_BYTES ? "OPENARK-ACCEPT BLOAT — " : "";
      out.push({
        name: "OpenARK-accept",
        path: accept,
        bytes,
        gc: `${bloat}${parts.join(", ") || "empty"}${orphans.length ? `; ORPHAN slot(s) with no lease: ${orphans.join(", ")}` : ""}${sizes ? "" : " (pass --sizes to walk rig copies)"}; --prune-openark-accept reaps stale rig-2/orphans/dumps`,
      });
    }
    const mbxRoot = process.env.MBX_HOME || path.join(localAppData, "mbx");
    if (existsSync(mbxRoot)) {
      const cacheDirs = ["targets", "actions", "incremental", "out-dirs"];
      const parts: string[] = [];
      let bytes = 0;
      for (const sub of cacheDirs) {
        const p = path.join(mbxRoot, sub);
        if (!existsSync(p)) continue;
        const b = measureNoJunctions(p);
        bytes += b;
        if (b > 0) parts.push(`${sub} ${gb(b)}`);
      }
      const bloat = bytes >= DEFAULT_MBX_BUDGET_GB * GB ? `MBX CACHE BLOAT (>${DEFAULT_MBX_BUDGET_GB} GB) — ` : "";
      out.push({
        name: "mbx cache",
        path: mbxRoot,
        bytes,
        limitBytes: DEFAULT_MBX_BUDGET_GB * GB,
        gc: `${bloat}${parts.join(", ") || "empty"} (bin/shims preserved; --prune-mbx [--mbx-budget-gb ${DEFAULT_MBX_BUDGET_GB}] [--mbx-age-hours ${DEFAULT_MBX_AGE_HOURS}] [--apply])`,
      });
    }
  }
  const sess = path.join(home, ".openark", "perf-loop", "sessions");
  if (existsSync(sess)) {
    const capPlan = planRawCaptures(sess, { now });
    const rdcBytes = capPlan.totalRdcBytes;
    const capSessions = capPlan.keep.length + new Set(capPlan.remove.map((i) => i.sessionDir)).size;
    let unpackBytes = 0;
    let unpackCount = 0;
    try {
      for (const e of readdirSync(sess, { withFileTypes: true })) {
        if (!e.isDirectory() || e.isSymbolicLink()) continue;
        const d = path.join(sess, e.name);
        for (const f of readdirSync(d, { withFileTypes: true })) {
          if (!f.isFile() || !/\.zip(\.xml)?$/i.test(f.name)) continue;
          try {
            unpackBytes += statSync(path.join(d, f.name)).size;
            unpackCount++;
          } catch {}
        }
      }
    } catch {}
    if (rdcBytes > 0 || unpackBytes > 0) {
      const bloat = rdcBytes >= captureBloatWarnBytes ? "RAW .rdc BLOAT — no auto cap; " : "";
      out.push({
        name: "perf-loop sessions",
        path: sess,
        bytes: rdcBytes + unpackBytes,
        gc: `${gb(rdcBytes)} .rdc captures in ${capSessions} session(s) (${bloat}${gb(capPlan.reclaimableBytes)} >${capPlan.minAgeHours} h outside newest ${capPlan.keepNewest}; --prune-captures [--capture-age-hours 24] [--apply]), ${gb(unpackBytes)} in ${unpackCount} unpacked .zip/.xml (--prune-unpacked reaps stale ones beside their .rdc)`,
      });
    }
  }
  return out;
}

export function cacheReport(poolDir?: string, sizes = false): CacheInfo[] {
  const out: CacheInfo[] = [];
  const k = sh(["kache", "stats", "--json"], undefined, 20_000);
  try {
    const j = JSON.parse(k.out.slice(k.out.indexOf("{")));
    for (const s of j.stores ?? [])
      out.push({ name: "kache", path: s.path, bytes: s.bytes ?? 0, limitBytes: s.max_size, gc: j.gc?.last_run ? `GC last ran ${j.gc.last_run}, evicted ${j.gc.entries_evicted ?? 0}` : "GC has not run" });
  } catch {}
  const local = IS_WIN ? path.join(process.env.LOCALAPPDATA ?? "", "Mozilla", "sccache", "cache") : path.join(os.homedir(), ".cache", "sccache");
  const sdir = process.env.SCCACHE_DIR ?? local;
  if (existsSync(sdir)) out.push({ name: "sccache", path: sdir, bytes: measure(sdir).bytes, gc: "sccache evicts LRU on write past SCCACHE_CACHE_SIZE (default 10 GiB)" });
  out.push(...poolCacheReport(poolDir));
  out.push(...agentStorageReport(undefined, undefined, sizes));
  return out;
}

// ---------- release retention (CustomT3) ----------

function sha256File(p: string): string {
  try {
    return createHash("sha256").update(readFileSync(p)).digest("hex");
  } catch {
    return "";
  }
}

function procCommandBlob(snap: ProcSnap): string {
  return [...snap.held.map((h) => h.path), ...snap.cmdlines.map((c) => c.cmd)].join("\n").toLowerCase();
}

/**
 * Decides which versioned releases under CustomT3/releases to keep vs remove.
 * Always keeps: newest `keep` (>= 2: live + previous rollback), any release matching the Desktop live launcher hash,
 * any release referenced by a running process, and (transitively) every CustomT3 release whose
 * `runtime/` is referenced by a kept release's `runtime.txt`.
 */
export function planReleasePrune(cfg: {
  ct3Root?: string;
  keep?: number;
  desktopExe?: string;
  procText?: string;
  snap?: ProcSnap;
} = {}): ReleasePlan {
  const keepN = Math.max(2, cfg.keep ?? 2);
  const localAppData = process.env.LOCALAPPDATA ?? "";
  const ct3Root = cfg.ct3Root ?? (localAppData ? path.join(localAppData, "CustomT3", "releases") : "");
  const procText = (cfg.procText ?? (cfg.snap ? procCommandBlob(cfg.snap) : "")).toLowerCase();
  const keep: ReleaseEntry[] = [];
  const remove: ReleaseEntry[] = [];

  if (ct3Root && existsSync(ct3Root)) {
    const dirs = readdirSync(ct3Root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.isSymbolicLink() && /^\d{8}-\d{6}$/.test(e.name))
      .map((e) => path.join(ct3Root, e.name))
      .sort((a, b) => path.basename(b).localeCompare(path.basename(a)));
    const desktopExe = cfg.desktopExe ?? (IS_WIN ? path.join(os.homedir(), "Desktop", "T3 Code.exe") : "");
    const liveHash = desktopExe && existsSync(desktopExe) ? sha256File(desktopExe) : "";
    const kept = new Map<string, Set<string>>();
    const markKeep = (dir: string, why: string) => {
      const k = norm(dir);
      if (!kept.has(k)) kept.set(k, new Set());
      kept.get(k)!.add(why);
    };
    for (const d of dirs.slice(0, keepN)) markKeep(d, `newest ${keepN}`);
    for (const d of dirs) {
      const name = path.basename(d).toLowerCase();
      if (liveHash && sha256File(path.join(d, "Custom T3.exe")) === liveHash) markKeep(d, "live desktop launcher");
      if (procText && procText.includes(name)) markKeep(d, "running process");
    }
    const queue = dirs.filter((d) => kept.has(norm(d)));
    while (queue.length) {
      const cur = queue.shift()!;
      const rtf = path.join(cur, "runtime.txt");
      if (!existsSync(rtf)) continue;
      let rt = "";
      try {
        rt = readFileSync(rtf, "utf8").trim();
      } catch {
        continue;
      }
      if (!rt) continue;
      const parent = path.dirname(rt);
      if (isInside(parent, ct3Root) && norm(parent) !== norm(ct3Root) && existsSync(parent)) {
        const had = kept.has(norm(parent));
        markKeep(parent, `runtime.txt of ${path.basename(cur)}`);
        if (!had) queue.push(parent);
      }
    }
    for (const d of dirs) {
      const reasons = kept.get(norm(d));
      const bytes = measureNoJunctions(d);
      if (reasons) keep.push({ app: "CustomT3", path: d, bytes, reasons: [...reasons] });
      else remove.push({ app: "CustomT3", path: d, bytes });
    }
  }

  return { keep, remove };
}

/** Measures real bytes inside `root` without following symlinks or Windows junctions. */
function measureNoJunctions(root: string): number {
  let bytes = 0;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    let ents: Dirent[];
    try {
      ents = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      let st;
      try {
        st = lstatSync(p);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) stack.push(p);
      else bytes += st.size;
    }
  }
  return bytes;
}

function unlinkNodeModulesJunctions(dir: string): string | null {
  for (const sub of [".", path.join("apps", "desktop"), path.join("apps", "server")]) {
    const nm = path.join(dir, sub, "node_modules");
    let st;
    try {
      st = lstatSync(nm);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) {
      try {
        if (IS_WIN) rmdirSync(nm);
        else rmSync(nm, { force: true });
      } catch (e) {
        return `could not unlink junction ${nm}: ${(e as Error).message}`;
      }
    }
  }
  // Refuse recursive deletion if any nested reparse point remains (never risk deleting into node_modules/main checkout).
  const check = (cur: string, depth: number): string | null => {
    let ents: Dirent[];
    try {
      ents = readdirSync(cur, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const e of ents) {
      const p = path.join(cur, e.name);
      let st;
      try {
        st = lstatSync(p);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) return `reparse point remains: ${p}`;
      if (st.isDirectory() && depth < 3) {
        const hit = check(p, depth + 1);
        if (hit) return hit;
      }
    }
    return null;
  };
  return check(dir, 0);
}

export function applyReleasePrune(plan: ReleasePlan, { apply = false } = {}): ReleaseResult {
  const res: ReleaseResult = { kept: plan.keep, removed: [], failed: [], freedBytes: 0 };
  if (!apply) return res;
  for (const entry of plan.remove) {
    const before = freeBytes(path.dirname(entry.path));
    if (entry.app === "CustomT3") {
      const blocked = unlinkNodeModulesJunctions(entry.path);
      if (blocked) {
        res.failed.push({ ...entry, reasons: [blocked] });
        continue;
      }
    }
    try {
      removeTree(entry.path);
    } catch (e) {
      res.failed.push({ ...entry, reasons: [(e as Error).message] });
      continue;
    }
    if (existsSync(entry.path)) {
      res.failed.push({ ...entry, reasons: ["still on disk after delete"] });
      continue;
    }
    res.removed.push(entry);
    res.freedBytes += Math.max(0, freeBytes(path.dirname(entry.path)) - before);
  }
  return res;
}

// ---------- regenerable unpacked RenderDoc frames (perf-loop) ----------

/** Finds unpacked `*.zip` and `*.zip.xml` files inside `sessionsRoot` whose sibling `*.rdc` exists and whose age >= `minAgeHours`. Never selects `.rdc`. */
export function planUnpackedFrames(
  sessionsRoot = path.join(os.homedir(), ".openark", "perf-loop", "sessions"),
  { now = Date.now(), minAgeHours = 2 }: { now?: number; minAgeHours?: number } = {},
): Item[] {
  if (!existsSync(sessionsRoot)) return [];
  const cutoff = now - minAgeHours * 3_600_000;
  const out: Item[] = [];
  let sessions: Dirent[];
  try {
    sessions = readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const s of sessions) {
    if (!s.isDirectory() || s.isSymbolicLink()) continue;
    const dir = path.join(sessionsRoot, s.name);
    let files: Dirent[];
    try {
      files = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.isFile() || !/\.zip(\.xml)?$/i.test(f.name)) continue;
      const rdcName = f.name.replace(/\.zip(\.xml)?$/i, ".rdc");
      const rdcPath = path.join(dir, rdcName);
      if (!existsSync(rdcPath)) continue;
      const full = path.join(dir, f.name);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.mtimeMs > cutoff) continue;
      out.push({ path: full, kind: "rdc-unpack", bytes: st.size, newestMs: st.mtimeMs, measured: true });
    }
  }
  return out.sort((a, b) => b.bytes - a.bytes);
}

export function applyUnpackedFrames(items: Item[], { apply = false, now = Date.now(), minAgeHours = 2 } = {}): UnpackedResult {
  const res: UnpackedResult = { removed: [], failed: [], expectedBytes: 0, freedBytes: 0 };
  if (!apply) return res;
  const cutoff = now - minAgeHours * 3_600_000;
  for (const it of items) {
    const rdcPath = it.path.replace(/\.zip(\.xml)?$/i, ".rdc");
    if (!existsSync(rdcPath)) {
      res.failed.push({ ...it, reason: "sibling .rdc disappeared" });
      continue;
    }
    let st;
    try {
      st = statSync(it.path);
    } catch {
      continue;
    }
    if (st.mtimeMs > cutoff) {
      res.failed.push({ ...it, reason: "modified since scan" });
      continue;
    }
    const before = freeBytes(path.dirname(it.path));
    try {
      rmSync(it.path, { force: true });
    } catch (e) {
      res.failed.push({ ...it, reason: (e as Error).message });
      continue;
    }
    if (existsSync(it.path)) {
      res.failed.push({ ...it, reason: "still on disk after delete" });
      continue;
    }
    res.removed.push(it);
    res.expectedBytes += st.size;
    res.freedBytes += Math.max(0, freeBytes(path.dirname(it.path)) - before);
  }
  return res;
}

// ---------- raw RenderDoc captures (perf-loop) ----------

type ScannedCaptureSession = { name: string; path: string; newestMs: number; rdcFiles: CaptureItem[]; rdcBytes: number };

/** Newest mtime across non-symlink files in `sessionDir`; falls back to dir mtime only when no files exist (so deleting one .rdc doesn't bump the session's active timestamp). */
function sessionNewestFileMs(sessionDir: string): number {
  let newestFile = 0;
  let dirMtime = 0;
  const stack = [sessionDir];
  while (stack.length) {
    const dir = stack.pop()!;
    try {
      const dst = lstatSync(dir);
      if (dst.isSymbolicLink()) continue;
      if (dst.mtimeMs > dirMtime) dirMtime = dst.mtimeMs;
    } catch {
      continue;
    }
    let ents: Dirent[];
    try {
      ents = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      let st;
      try {
        st = lstatSync(p);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) stack.push(p);
      else if (st.isFile() && st.mtimeMs > newestFile) newestFile = st.mtimeMs;
    }
  }
  return newestFile > 0 ? newestFile : dirMtime;
}

function scanCaptureSessions(sessionsRoot: string): ScannedCaptureSession[] {
  if (!existsSync(sessionsRoot)) return [];
  let entries: Dirent[];
  try {
    entries = readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const sessions: ScannedCaptureSession[] = [];
  for (const s of entries) {
    if (!s.isDirectory() || s.isSymbolicLink()) continue;
    const sessionDir = path.join(sessionsRoot, s.name);
    const rdcFiles: CaptureItem[] = [];
    let rdcBytes = 0;
    let newestFile = 0;
    let dirMtime = 0;
    const stack = [sessionDir];
    while (stack.length) {
      const dir = stack.pop()!;
      try {
        const dst = lstatSync(dir);
        if (dst.isSymbolicLink()) continue;
        if (dst.mtimeMs > dirMtime) dirMtime = dst.mtimeMs;
      } catch {
        continue;
      }
      let ents: Dirent[];
      try {
        ents = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of ents) {
        const p = path.join(dir, e.name);
        let st;
        try {
          st = lstatSync(p);
        } catch {
          continue;
        }
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          stack.push(p);
          continue;
        }
        if (!st.isFile()) continue;
        if (st.mtimeMs > newestFile) newestFile = st.mtimeMs;
        if (/\.rdc$/i.test(e.name)) {
          rdcBytes += st.size;
          rdcFiles.push({ path: p, kind: "rdc-capture", bytes: st.size, newestMs: st.mtimeMs, measured: true, sessionDir });
        }
      }
    }
    if (!rdcFiles.length) continue;
    sessions.push({ name: s.name, path: sessionDir, newestMs: newestFile > 0 ? newestFile : dirMtime, rdcFiles, rdcBytes });
  }
  return sessions.sort((a, b) => b.newestMs - a.newestMs || b.name.localeCompare(a.name));
}

/**
 * Plans safe pruning of raw `*.rdc` captures inside perf-loop sessions.
 * Keeps every capture-bearing session that is:
 *   1. modified within the hard 6 h active-session guard (never overridden, even if caller passes less),
 *   2. modified within `minAgeHours` (default 48 h; emergency cleanup passes 24 h),
 *   3. among the newest `keepNewest` capture-bearing sessions (metrics-only sessions never consume slots), or
 *   4. referenced/held by a running process when `snap` is provided.
 * Only `.rdc` files are selected; session logs, summaries and images stay intact.
 */
export function planRawCaptures(
  sessionsRoot = path.join(os.homedir(), ".openark", "perf-loop", "sessions"),
  {
    now = Date.now(),
    keepNewest = DEFAULT_KEEP_CAPTURES,
    minAgeHours = DEFAULT_CAPTURE_AGE_HOURS,
    activeGuardHours = CAPTURE_ACTIVE_GUARD_HOURS,
    snap,
  }: { now?: number; keepNewest?: number; minAgeHours?: number; activeGuardHours?: number; snap?: ProcSnap } = {},
): CapturePlan {
  const guardHours = Math.max(CAPTURE_ACTIVE_GUARD_HOURS, activeGuardHours);
  const effectiveMinAgeHours = Math.max(guardHours, minAgeHours);
  const keepCount = Math.max(1, Math.floor(keepNewest));
  const guardCutoff = now - guardHours * 3_600_000;
  const ageCutoff = now - effectiveMinAgeHours * 3_600_000;
  const sessions = scanCaptureSessions(sessionsRoot);
  const keep: CaptureSessionInfo[] = [];
  const remove: CaptureItem[] = [];
  let totalRdcBytes = 0;
  for (let i = 0; i < sessions.length; i++) {
    const s = sessions[i];
    totalRdcBytes += s.rdcBytes;
    const reasons: string[] = [];
    if (s.newestMs > guardCutoff) reasons.push(`active <${guardHours} h guard`);
    if (s.newestMs > ageCutoff) reasons.push(`within ${effectiveMinAgeHours} h`);
    if (i < keepCount) reasons.push(`newest ${keepCount} capture session(s)`);
    if (snap) {
      const sessUse = inUse({ path: s.path, kind: "rdc-capture" }, snap);
      if (sessUse) reasons.push(`in use (${sessUse})`);
      else {
        for (const f of s.rdcFiles) {
          const fu = inUse({ path: f.path, kind: "rdc-capture" }, snap);
          if (fu) {
            reasons.push(`in use (${fu})`);
            break;
          }
        }
      }
    }
    if (reasons.length) {
      keep.push({ name: s.name, path: s.path, rdcCount: s.rdcFiles.length, rdcBytes: s.rdcBytes, newestMs: s.newestMs, keepReasons: reasons });
    } else {
      remove.push(...s.rdcFiles);
    }
  }
  remove.sort((a, b) => b.bytes - a.bytes);
  return {
    keep,
    remove,
    activeGuardHours: guardHours,
    minAgeHours: effectiveMinAgeHours,
    keepNewest: keepCount,
    totalRdcBytes,
    reclaimableBytes: remove.reduce((sum, it) => sum + it.bytes, 0),
  };
}

export function applyRawCaptures(
  items: CaptureItem[],
  {
    apply = false,
    now = Date.now(),
    keepNewest = DEFAULT_KEEP_CAPTURES,
    minAgeHours = DEFAULT_CAPTURE_AGE_HOURS,
    activeGuardHours = CAPTURE_ACTIVE_GUARD_HOURS,
    sessionsRoot,
    snap,
  }: {
    apply?: boolean;
    now?: number;
    keepNewest?: number;
    minAgeHours?: number;
    activeGuardHours?: number;
    sessionsRoot?: string;
    snap?: ProcSnap;
  } = {},
): CaptureResult {
  const res: CaptureResult = { removed: [], failed: [], expectedBytes: 0, freedBytes: 0 };
  if (!apply) return res;
  const guardHours = Math.max(CAPTURE_ACTIVE_GUARD_HOURS, activeGuardHours);
  const effectiveMinAgeHours = Math.max(guardHours, minAgeHours);
  const ageCutoff = now - effectiveMinAgeHours * 3_600_000;
  let eligible: Set<string> | null = null;
  if (sessionsRoot) {
    const freshPlan = planRawCaptures(sessionsRoot, { now, keepNewest, minAgeHours: effectiveMinAgeHours, activeGuardHours: guardHours, snap });
    eligible = new Set(freshPlan.remove.map((it) => norm(it.path)));
  }
  for (const it of items) {
    if (!/\.rdc$/i.test(path.basename(it.path))) {
      res.failed.push({ ...it, reason: "not an .rdc file" });
      continue;
    }
    if (eligible && !eligible.has(norm(it.path))) {
      res.failed.push({ ...it, reason: "no longer eligible (session active, modified, in use, or within keep window)" });
      continue;
    }
    let st;
    try {
      st = lstatSync(it.path);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      res.failed.push({ ...it, reason: "not a regular file" });
      continue;
    }
    if (sessionNewestFileMs(it.sessionDir) > ageCutoff) {
      res.failed.push({ ...it, reason: "session modified since scan" });
      continue;
    }
    if (snap) {
      const why = inUse({ path: it.path, kind: "rdc-capture" }, snap) ?? inUse({ path: it.sessionDir, kind: "rdc-capture" }, snap);
      if (why) {
        res.failed.push({ ...it, reason: `in use (${why})` });
        continue;
      }
    }
    const before = freeBytes(path.dirname(it.path));
    const aside = `${it.path}.disk-hygiene-${process.pid}`;
    try {
      renameSync(it.path, aside);
    } catch (e) {
      res.failed.push({ ...it, reason: `in use (rename refused: ${(e as NodeJS.ErrnoException).code ?? e})` });
      continue;
    }
    try {
      rmSync(aside, { force: true, maxRetries: 2 });
    } catch (e) {
      res.failed.push({ ...it, reason: `moved aside at ${aside} but delete failed: ${(e as Error).message}` });
      continue;
    }
    if (existsSync(it.path) || existsSync(aside)) {
      res.failed.push({ ...it, reason: "still on disk after delete" });
      continue;
    }
    res.removed.push(it);
    res.expectedBytes += st.size;
    res.freedBytes += Math.max(0, freeBytes(path.dirname(it.path)) - before);
  }
  return res;
}

// ---------- targeted worktree retention (~/.t3/worktrees) ----------

export type ThreadWorktreeInfo = {
  path: string;
  branch: string | null;
  archived: boolean;
  settled: boolean;
  snoozed: boolean;
  pinned: boolean;
  quietMs: number;
  settledMs: number | null;
};

/** Reads T3 thread states for worktrees (read-only); null when unreadable so callers stay fail-closed. */
export function readT3ThreadStates(
  db = path.join(os.homedir(), ".t3", "userdata", "statev2.sqlite"),
  now = Date.now(),
): ThreadWorktreeInfo[] | null {
  if (!existsSync(db)) return null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (p: string, o?: { readOnly?: boolean }) => { prepare(sql: string): { all(): Record<string, unknown>[] }; close(): void } };
    const h = new DatabaseSync(db, { readOnly: true });
    try {
      const rows = h.prepare("select payload_json, archived_at, deleted_at from orchestration_v2_projection_threads").all();
      const out: ThreadWorktreeInfo[] = [];
      for (const r of rows) {
        const t = JSON.parse(String(r.payload_json)) as Record<string, unknown>;
        if (typeof t.worktreePath !== "string" || !t.worktreePath) continue;
        const updatedMs = Date.parse(String(t.updatedAt ?? "")) || 0;
        const settledMs = Date.parse(String(t.settledAt ?? "")) || 0;
        const snoozedUntil = Date.parse(String(t.snoozedUntil ?? "")) || 0;
        out.push({
          path: t.worktreePath,
          branch: typeof t.branch === "string" ? t.branch : null,
          archived: !!(t.archivedAt || r.archived_at || r.deleted_at || t.deletedAt),
          settled: !!t.settledAt,
          snoozed: snoozedUntil > now,
          pinned: !!t.pinnedAt,
          quietMs: now - updatedMs,
          settledMs: settledMs ? now - settledMs : null,
        });
      }
      return out;
    } finally {
      h.close();
    }
  } catch {
    return null;
  }
}

function listLinkedAndGhostWorktrees(wtRoot: string): { linked: string[]; ghosts: string[] } {
  const linked: string[] = [];
  const ghosts: string[] = [];
  if (!existsSync(wtRoot)) return { linked, ghosts };
  const walk = (dir: string, depth: number) => {
    let ents: Dirent[];
    try {
      ents = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const dotgit = ents.find((e) => e.name === ".git");
    if (dotgit) {
      if (dotgit.isFile()) linked.push(dir);
      return;
    }
    if (depth >= 1 && isGhostWorktreeDir(dir)) {
      ghosts.push(dir);
      return;
    }
    if (depth >= 3) return;
    for (const e of ents) {
      if (!e.isDirectory() || e.isSymbolicLink() || e.name === "node_modules") continue;
      walk(path.join(dir, e.name), depth + 1);
    }
  };
  walk(wtRoot, 0);
  return { linked, ghosts };
}

/**
 * Plans targeted worktree reaping under `wtRoot` (default `~/.t3/worktrees`):
 * - Reaps linked worktrees that are clean, on trunk (including patch-equivalent door landings), not protected,
 *   not in use, and whose owning T3 thread(s) are archived (>1 h) or settled (>minAgeHours, default 24 h), or
 *   unowned orphans older than max(minAgeHours, 72 h).
 * - Reaps detached ghost worktree shells (no `.git`, only leftover node_modules/target or `.removing-*`) older than 1 h.
 */
export function planWorktreePrune(
  wtRoot = path.join(os.homedir(), ".t3", "worktrees"),
  {
    now = Date.now(),
    minAgeHours = DEFAULT_WORKTREE_AGE_HOURS,
    snap,
    threads,
    protect,
    sizes = false,
  }: {
    now?: number;
    minAgeHours?: number;
    snap: ProcSnap;
    threads?: ThreadWorktreeInfo[] | null;
    protect?: Set<string>;
    sizes?: boolean;
  },
): WorktreePlan {
  const candidates: Item[] = [];
  const skipped: Item[] = [];
  if (!existsSync(wtRoot)) return { root: wtRoot, minAgeHours, candidates, skipped, reclaimableBytes: 0 };
  const resolvedThreads = threads !== undefined ? threads : readT3ThreadStates(undefined, now);
  const prot = protect ?? loadProtectedBranches();
  const settledQuietMs = Math.max(1, minAgeHours) * 3_600_000;
  const archiveQuietMs = 3_600_000;
  const orphanQuietMs = Math.max(settledQuietMs, 72 * 3_600_000);
  const { linked, ghosts } = listLinkedAndGhostWorktrees(wtRoot);

  for (const dir of linked) {
    const it: Item = { path: dir, kind: "worktree", bytes: 0, newestMs: 0 };
    const st = repoState(dir);
    it.repo = st.commonDir;
    const useWhy = inUse(it, snap);
    if (useWhy) {
      skipped.push({ ...it, reason: useWhy, measured: false });
      continue;
    }
    if (st.branch && prot.has(st.branch)) {
      skipped.push({ ...it, reason: `branch ${st.branch} is protected`, measured: false });
      continue;
    }
    const gitWhy = repoBlock(st);
    if (gitWhy) {
      skipped.push({ ...it, reason: gitWhy, measured: false });
      continue;
    }
    if (!resolvedThreads) {
      skipped.push({ ...it, reason: "T3 thread state unreadable", measured: false });
      continue;
    }
    const me = norm(dir);
    const folder = path.posix.dirname(me);
    const mine = resolvedThreads.filter((t) => {
      const tp = norm(t.path);
      return tp === me || (path.posix.dirname(tp) === folder && /\/\.t3\/worktrees\/projects\//.test(me));
    });
    let threadWhy: string | null = null;
    if (!mine.length) {
      let ageMs = 0;
      try {
        const ds = statSync(dir);
        ageMs = now - (ds.birthtimeMs || ds.ctimeMs || ds.mtimeMs);
      } catch {}
      if (ageMs < orphanQuietMs) threadWhy = `no T3 thread owns it (under ${(orphanQuietMs / 3_600_000).toFixed(0)} h old)`;
    } else {
      const protHit = mine.find((t) => t.branch && prot.has(t.branch));
      if (protHit) threadWhy = `its thread's branch ${protHit.branch} is protected`;
      else {
        for (const t of mine) {
          if (t.archived) {
            if (t.quietMs < archiveQuietMs) {
              threadWhy = "its T3 thread was archived under 1 h ago";
              break;
            }
            continue;
          }
          if (t.settled && !t.snoozed && !t.pinned) {
            const elapsed = Math.min(t.quietMs, t.settledMs ?? t.quietMs);
            if (elapsed < settledQuietMs) {
              threadWhy = `its T3 thread was settled under ${minAgeHours} h ago`;
              break;
            }
            continue;
          }
          threadWhy = "its T3 thread is active/snoozed/pinned";
          break;
        }
      }
    }
    if (threadWhy) {
      skipped.push({ ...it, reason: threadWhy, measured: false });
      continue;
    }
    const tracked = trackedFiles(dir);
    if (!tracked) {
      skipped.push({ ...it, reason: "could not list tracked files", measured: false });
      continue;
    }
    // Only a protected file may end the walk early: a recent file says nothing about what is in the folders after it.
    const m = measure(dir, { tracked: new Set(tracked), stopAfterMs: sizes ? undefined : Infinity });
    it.bytes = m.bytes;
    it.newestMs = m.newestMs;
    it.newestPath = m.newestPath;
    it.measured = sizes || !m.protectedHit;
    if (m.protectedHit) {
      skipped.push({ ...it, reason: `contains protected ${m.protectedHit}` });
      continue;
    }
    candidates.push(it);
  }

  for (const g of ghosts) {
    const it: Item = { path: g, kind: "ghost-worktree", bytes: 0, newestMs: 0 };
    const useWhy = inUse(it, snap);
    if (useWhy) {
      skipped.push({ ...it, reason: useWhy, measured: false });
      continue;
    }
    let mtimeMs = now;
    try {
      mtimeMs = statSync(g).mtimeMs;
    } catch {}
    if (now - mtimeMs < archiveQuietMs) {
      skipped.push({ ...it, reason: "ghost worktree modified under 1 h ago", newestMs: mtimeMs, measured: false });
      continue;
    }
    it.bytes = measureNoJunctions(g);
    it.newestMs = mtimeMs;
    it.measured = true;
    candidates.push(it);
  }

  candidates.sort((a, b) => b.bytes - a.bytes);
  return {
    root: wtRoot,
    minAgeHours,
    candidates,
    skipped,
    reclaimableBytes: candidates.reduce((sum, c) => sum + c.bytes, 0),
  };
}

export function applyWorktreePrune(
  plan: WorktreePlan,
  {
    apply = false,
    now = Date.now(),
    snap = snapshotProcs(),
    threads,
    protect,
  }: { apply?: boolean; now?: number; snap?: ProcSnap; threads?: ThreadWorktreeInfo[] | null; protect?: Set<string> } = {},
): Applied {
  const res: Applied = { deleted: [], failed: [], expectedBytes: 0, freedBytes: 0 };
  if (!apply || !plan.candidates.length) return res;
  const fresh = planWorktreePrune(plan.root, { now, minAgeHours: plan.minAgeHours, snap, threads, protect });
  const eligible = new Set(fresh.candidates.map((c) => norm(c.path)));
  const pruneRepos = new Set<string>();
  for (const c of plan.candidates) {
    if (!eligible.has(norm(c.path))) {
      res.failed.push({ ...c, reason: "no longer eligible on re-check" });
      continue;
    }
    const before = freeBytes(path.dirname(c.path));
    const aside = `${c.path}.disk-hygiene-${process.pid}`;
    try {
      renameSync(c.path, aside);
    } catch (e) {
      res.failed.push({ ...c, reason: `in use (rename refused: ${(e as NodeJS.ErrnoException).code ?? e})` });
      continue;
    }
    if (c.kind === "worktree") {
      renameSync(aside, c.path);
      const st = repoState(c.path);
      const mainRepo = st.commonDir ? path.dirname(st.commonDir) : "";
      unlinkReparsePoints(c.path);
      const r = mainRepo ? sh(["git", "-C", mainRepo, "worktree", "remove", "--force", c.path]) : { code: 1, out: "", err: "missing commonDir" };
      if (existsSync(c.path)) {
        try {
          removeTree(c.path);
        } catch (e) {
          res.failed.push({ ...c, reason: `${r.code !== 0 ? r.err.trim().split("\n")[0] : "leftovers remained"}: ${(e as Error).message}` });
          continue;
        }
      }
      if (mainRepo) pruneRepos.add(mainRepo);
    } else {
      unlinkReparsePoints(aside);
      try {
        removeTree(aside);
      } catch (e) {
        res.failed.push({ ...c, reason: `ghost delete failed at ${aside}: ${(e as Error).message}` });
        continue;
      }
    }
    if (existsSync(c.path) || existsSync(aside)) {
      res.failed.push({ ...c, reason: "still on disk after delete" });
      continue;
    }
    res.deleted.push(c);
    res.expectedBytes += c.bytes;
    res.freedBytes += Math.max(0, freeBytes(path.dirname(c.path)) - before);
  }
  for (const mainRepo of pruneRepos) sh(["git", "-C", mainRepo, "worktree", "prune"]);
  return res;
}

// ---------- mbx Cargo build cache retention ----------

const MBX_CACHE_SUBDIRS = ["targets", "actions", "incremental", "out-dirs"] as const;

function mbxProcessActive(snap?: ProcSnap): string | null {
  if (!snap) return null;
  for (const h of snap.held) {
    const base = (h.path.replace(/\\/g, "/").split("/").pop() ?? "").toLowerCase();
    if (base === "mbx.exe" || base === "mbx" || base === "cargo.exe" || base === "cargo" || base === "rustc.exe" || base === "rustc") {
      return `pid ${h.pid} (${base}) is running`;
    }
  }
  return null;
}

function measureDirMtimeAndBytes(root: string): { bytes: number; newestMs: number } {
  let bytes = 0;
  let newestMs = 0;
  const stack = [root];
  while (stack.length) {
    const cur = stack.pop()!;
    let dst;
    try {
      dst = lstatSync(cur);
    } catch {
      continue;
    }
    if (dst.isSymbolicLink()) continue;
    if (dst.mtimeMs > newestMs) newestMs = dst.mtimeMs;
    let ents: Dirent[];
    try {
      ents = readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of ents) {
      const p = path.join(cur, e.name);
      let st;
      try {
        st = lstatSync(p);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) stack.push(p);
      else {
        bytes += st.size;
        if (st.mtimeMs > newestMs) newestMs = st.mtimeMs;
      }
    }
  }
  return { bytes, newestMs };
}

function enumerateMbxCacheUnits(mbxRoot: string): Item[] {
  const out: Item[] = [];
  const pushUnits = (baseDir: string) => {
    if (!existsSync(baseDir)) return;
    let ents: Dirent[];
    try {
      ents = readdirSync(baseDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const p = path.join(baseDir, e.name);
      let st;
      try {
        st = lstatSync(p);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        const m = measureDirMtimeAndBytes(p);
        out.push({ path: p, kind: "mbx-cache", bytes: m.bytes, newestMs: m.newestMs || st.mtimeMs, measured: true });
      } else if (st.isFile()) {
        out.push({ path: p, kind: "mbx-cache", bytes: st.size, newestMs: st.mtimeMs, measured: true });
      }
    }
  };
  // targets/v1/<hash> (or targets/* if layout varies)
  const targetsV1 = path.join(mbxRoot, "targets", "v1");
  pushUnits(existsSync(targetsV1) ? targetsV1 : path.join(mbxRoot, "targets"));
  // incremental/* and out-dirs/*
  pushUnits(path.join(mbxRoot, "incremental"));
  pushUnits(path.join(mbxRoot, "out-dirs"));
  // actions/cas/v1/blake3/<shard> (or actions/*)
  const casBlake = path.join(mbxRoot, "actions", "cas", "v1", "blake3");
  pushUnits(existsSync(casBlake) ? casBlake : path.join(mbxRoot, "actions"));
  return out;
}

/**
 * Plans safe pruning of regenerable Cargo build caches under `%LOCALAPPDATA%\mbx` (`targets`, `actions`, `incremental`, `out-dirs`).
 * Always preserves `bin/`, `shims/`, `scheduler/`, `cargo-roots/`, and config files.
 * Evicts entries older than `minAgeHours` (default 48 h), then oldest entries above `budgetBytes` (default 10 GiB),
 * never touching anything modified within the 1 h active guard or while cargo/rustc/mbx is running.
 */
export function planMbxPrune(
  mbxRoot = process.env.MBX_HOME || (process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "mbx") : ""),
  {
    now = Date.now(),
    minAgeHours = DEFAULT_MBX_AGE_HOURS,
    budgetBytes = DEFAULT_MBX_BUDGET_GB * GB,
    snap,
  }: { now?: number; minAgeHours?: number; budgetBytes?: number; snap?: ProcSnap } = {},
): MbxPlan {
  const empty: MbxPlan = { root: mbxRoot, totalCacheBytes: 0, budgetBytes, minAgeHours, keep: [], remove: [], reclaimableBytes: 0 };
  if (!mbxRoot || !existsSync(mbxRoot)) return empty;
  const units = enumerateMbxCacheUnits(mbxRoot);
  const totalCacheBytes = units.reduce((s, u) => s + u.bytes, 0);
  const activeProc = mbxProcessActive(snap);
  if (activeProc) {
    return { ...empty, totalCacheBytes, keep: units, blockedBy: activeProc };
  }
  const guardCutoff = now - MBX_ACTIVE_GUARD_HOURS * 3_600_000;
  const ageCutoff = now - Math.max(MBX_ACTIVE_GUARD_HOURS, minAgeHours) * 3_600_000;
  const remove: Item[] = [];
  const keep: Item[] = [];
  for (const u of units) {
    if (u.newestMs > guardCutoff) {
      keep.push({ ...u, reason: `active <${MBX_ACTIVE_GUARD_HOURS} h guard` });
    } else if (u.newestMs <= ageCutoff) {
      remove.push({ ...u, reason: `older than ${minAgeHours} h` });
    } else {
      keep.push(u);
    }
  }
  // If remaining cache still exceeds the retention budget, evict oldest non-active entries until within budget.
  let remainingBytes = keep.reduce((s, u) => s + u.bytes, 0);
  if (remainingBytes > budgetBytes) {
    const evictable = keep.filter((u) => u.newestMs <= guardCutoff).sort((a, b) => a.newestMs - b.newestMs);
    const evictedSet = new Set<string>();
    for (const u of evictable) {
      if (remainingBytes <= budgetBytes) break;
      evictedSet.add(norm(u.path));
      remainingBytes -= u.bytes;
      remove.push({ ...u, reason: `oldest over ${gb(budgetBytes)} budget` });
    }
    const nextKeep = keep.filter((u) => !evictedSet.has(norm(u.path)));
    keep.length = 0;
    keep.push(...nextKeep);
  }
  remove.sort((a, b) => b.bytes - a.bytes);
  return {
    root: mbxRoot,
    totalCacheBytes,
    budgetBytes,
    minAgeHours,
    keep,
    remove,
    reclaimableBytes: remove.reduce((s, u) => s + u.bytes, 0),
  };
}

export function applyMbxPrune(plan: MbxPlan, { apply = false, snap = snapshotProcs() }: { apply?: boolean; snap?: ProcSnap } = {}): MbxResult {
  const res: MbxResult = { removed: [], failed: [], expectedBytes: 0, freedBytes: 0 };
  if (!apply || !plan.remove.length) return res;
  const activeProc = mbxProcessActive(snap);
  if (activeProc) {
    for (const it of plan.remove) res.failed.push({ ...it, reason: activeProc });
    return res;
  }
  const allowedRoots = MBX_CACHE_SUBDIRS.map((s) => path.join(plan.root, s));
  for (const it of plan.remove) {
    if (!allowedRoots.some((r) => isInside(it.path, r) && norm(it.path) !== norm(r))) {
      res.failed.push({ ...it, reason: "outside regenerable mbx cache subdirs" });
      continue;
    }
    const before = freeBytes(path.dirname(it.path));
    const aside = `${it.path}.disk-hygiene-${process.pid}`;
    try {
      renameSync(it.path, aside);
    } catch (e) {
      res.failed.push({ ...it, reason: `in use (rename refused: ${(e as NodeJS.ErrnoException).code ?? e})` });
      continue;
    }
    unlinkReparsePoints(aside);
    try {
      removeTree(aside);
    } catch (e) {
      res.failed.push({ ...it, reason: `delete failed at ${aside}: ${(e as Error).message}` });
      continue;
    }
    if (existsSync(it.path) || existsSync(aside)) {
      res.failed.push({ ...it, reason: "still on disk after delete" });
      continue;
    }
    res.removed.push(it);
    res.expectedBytes += it.bytes;
    res.freedBytes += Math.max(0, freeBytes(path.dirname(it.path)) - before);
  }
  return res;
}

// ---------- OpenARK-accept retention ----------

function isSlotLeaseActive(slotDir: string, now: number): string | null {
  const leasePath = path.join(slotDir, "lease.json");
  if (!existsSync(leasePath)) return null;
  try {
    const j = JSON.parse(readFileSync(leasePath, "utf8")) as { pid?: number; expires?: string; owner?: string };
    const expMs = Date.parse(j.expires ?? "");
    if (Number.isFinite(expMs) && expMs > now) return `active lease (${j.owner ?? "leased"} until ${j.expires})`;
  } catch {}
  return null;
}

/**
 * Plans safe cleanup inside `%LOCALAPPDATA%\OpenARK-accept`:
 * - Never touches any slot with an active unexpired lease or held by a running process.
 * - Cleans stale `lease.json.*.tmp` files (>1 h), crash dumps (`Crashes/`, `*.dmp`, `*.crashstack`), and stale `Logs/` inside idle slots.
 * - Removes orphan slot directories (outside rig-1/rig-2/stream-cache/testmaps/goldberg) with no active lease (>2 h).
 * - Removes stale `bench-client/` and idle secondary slots (`rig-2`, `rig-3`, ...) older than `minAgeHours` (default 48 h).
 * - Removes idle `rig-1` only after `ACCEPT_PRIMARY_IDLE_HOURS` (7 days) of inactivity; never touches `stream-cache` when rig-1 is kept.
 * Unlinks `ark-stream-cache` junctions before deleting any rig slot so shared `stream-cache` is never touched.
 */
export function planOpenArkAcceptPrune(
  acceptRoot = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "OpenARK-accept") : "",
  {
    now = Date.now(),
    minAgeHours = DEFAULT_ACCEPT_AGE_HOURS,
    primaryIdleHours = ACCEPT_PRIMARY_IDLE_HOURS,
    snap,
  }: { now?: number; minAgeHours?: number; primaryIdleHours?: number; snap?: ProcSnap } = {},
): AcceptPlan {
  const effectiveHours = Math.max(ACCEPT_ACTIVE_GUARD_HOURS, minAgeHours);
  const empty: AcceptPlan = { root: acceptRoot, minAgeHours: effectiveHours, keep: [], remove: [], reclaimableBytes: 0 };
  if (!acceptRoot || !existsSync(acceptRoot)) return empty;
  const ageCutoff = now - effectiveHours * 3_600_000;
  const primaryCutoff = now - Math.max(effectiveHours, primaryIdleHours) * 3_600_000;
  const tmpCutoff = now - 3_600_000;
  const orphanCutoff = now - 2 * 3_600_000;
  const known = new Set(["rig-1", "rig-2", "stream-cache", "testmaps", "goldberg"]);
  const keep: Item[] = [];
  const remove: Item[] = [];

  let entries: Dirent[];
  try {
    entries = readdirSync(acceptRoot, { withFileTypes: true });
  } catch {
    return empty;
  }

  for (const e of entries) {
    if (!e.isDirectory() || e.isSymbolicLink()) continue;
    const p = path.join(acceptRoot, e.name);
    if (e.name === "stream-cache" || e.name === "testmaps" || e.name === "goldberg") {
      keep.push({ path: p, kind: "accept-rig", bytes: measureNoJunctions(p), newestMs: statSync(p).mtimeMs, reason: `shared ${e.name}`, measured: true });
      continue;
    }
    const useWhy = snap ? inUse({ path: p, kind: "accept-rig" }, snap) : null;
    const leaseWhy = isSlotLeaseActive(p, now);
    if (useWhy || leaseWhy) {
      keep.push({ path: p, kind: "accept-rig", bytes: measureNoJunctions(p), newestMs: statSync(p).mtimeMs, reason: useWhy ?? leaseWhy ?? "active", measured: true });
      continue;
    }
    // Orphan slot outside known names
    if (!known.has(e.name) && !/^rig-\d+$/.test(e.name)) {
      const m = measureDirMtimeAndBytes(p);
      if (m.newestMs <= orphanCutoff) {
        remove.push({ path: p, kind: "accept-rig", bytes: m.bytes, newestMs: m.newestMs, reason: "orphan slot with no lease", measured: true });
      } else {
        keep.push({ path: p, kind: "accept-rig", bytes: m.bytes, newestMs: m.newestMs, reason: "orphan modified under 2 h ago", measured: true });
      }
      continue;
    }
    // Rig slot: rig-1 (primary) vs rig-2+ (secondary)
    if (/^rig-\d+$/.test(e.name)) {
      const slotM = measureDirMtimeAndBytes(p);
      const isPrimary = e.name === "rig-1";
      const slotCutoff = isPrimary ? primaryCutoff : ageCutoff;
      if (slotM.newestMs <= slotCutoff) {
        remove.push({
          path: p,
          kind: "accept-rig",
          bytes: slotM.bytes,
          newestMs: slotM.newestMs,
          reason: isPrimary ? `idle primary slot >${primaryIdleHours} h` : `idle secondary slot >${effectiveHours} h`,
          measured: true,
        });
        continue;
      }
      // Slot is kept, but reap stale temp lease files, crash dumps, logs, and old bench-client inside it.
      keep.push({ path: p, kind: "accept-rig", bytes: slotM.bytes, newestMs: slotM.newestMs, reason: `kept within ${isPrimary ? primaryIdleHours : effectiveHours} h`, measured: true });
      try {
        for (const f of readdirSync(p, { withFileTypes: true })) {
          const fp = path.join(p, f.name);
          if (f.isFile() && /^lease\.json\..+\.tmp$/i.test(f.name)) {
            const st = statSync(fp);
            if (st.mtimeMs <= tmpCutoff) remove.push({ path: fp, kind: "accept-rig", bytes: st.size, newestMs: st.mtimeMs, reason: "stale lease temp file", measured: true });
          } else if (f.isDirectory() && !f.isSymbolicLink() && f.name === "bench-client") {
            const bm = measureDirMtimeAndBytes(fp);
            if (bm.newestMs <= ageCutoff) remove.push({ path: fp, kind: "accept-rig", bytes: bm.bytes, newestMs: bm.newestMs, reason: `stale bench-client >${effectiveHours} h`, measured: true });
          }
        }
      } catch {}
      const arkSaved = path.join(p, "ARK (Stream)", "ShooterGame", "Saved");
      for (const sub of ["Crashes", "Logs"]) {
        const sp = path.join(arkSaved, sub);
        if (!existsSync(sp)) continue;
        const sm = measureDirMtimeAndBytes(sp);
        if (sm.newestMs <= tmpCutoff && sm.bytes > 0) {
          remove.push({ path: sp, kind: "accept-rig", bytes: sm.bytes, newestMs: sm.newestMs, reason: `stale rig ${sub}`, measured: true });
        }
      }
    }
  }
  remove.sort((a, b) => b.bytes - a.bytes);
  return { root: acceptRoot, minAgeHours: effectiveHours, keep, remove, reclaimableBytes: remove.reduce((s, x) => s + x.bytes, 0) };
}

export function applyOpenArkAcceptPrune(plan: AcceptPlan, { apply = false, snap = snapshotProcs() }: { apply?: boolean; snap?: ProcSnap } = {}): AcceptResult {
  const res: AcceptResult = { removed: [], failed: [], expectedBytes: 0, freedBytes: 0 };
  if (!apply || !plan.remove.length) return res;
  for (const it of plan.remove) {
    if (!isInside(it.path, plan.root) || norm(it.path) === norm(plan.root)) {
      res.failed.push({ ...it, reason: "outside OpenARK-accept root" });
      continue;
    }
    const useWhy = inUse(it, snap);
    if (useWhy) {
      res.failed.push({ ...it, reason: useWhy });
      continue;
    }
    // If deleting a rig slot itself, re-check its lease right before removing.
    if (/^rig-\d+$/.test(path.basename(it.path))) {
      const leaseWhy = isSlotLeaseActive(it.path, Date.now());
      if (leaseWhy) {
        res.failed.push({ ...it, reason: leaseWhy });
        continue;
      }
    }
    const before = freeBytes(path.dirname(it.path));
    const aside = `${it.path}.disk-hygiene-${process.pid}`;
    try {
      renameSync(it.path, aside);
    } catch (e) {
      res.failed.push({ ...it, reason: `in use (rename refused: ${(e as NodeJS.ErrnoException).code ?? e})` });
      continue;
    }
    // Always unlink junctions (especially ark-stream-cache!) BEFORE recursive removal so stream-cache is untouched.
    try {
      const st = lstatSync(aside);
      if (st.isDirectory()) unlinkReparsePoints(aside, 6);
      removeTree(aside);
    } catch (e) {
      res.failed.push({ ...it, reason: `delete failed at ${aside}: ${(e as Error).message}` });
      continue;
    }
    if (existsSync(it.path) || existsSync(aside)) {
      res.failed.push({ ...it, reason: "still on disk after delete" });
      continue;
    }
    res.removed.push(it);
    res.expectedBytes += it.bytes;
    res.freedBytes += Math.max(0, freeBytes(path.dirname(it.path)) - before);
  }
  return res;
}

// ---------- applying ----------

const freeBytes = (p: string) => {
  try {
    const s = statfsSync(p);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return 0;
  }
};

/** Re-checks and deletes each candidate. Build output and job dirs are renamed aside first (fails while held on Windows), then removed;
 *  worktrees go through `git worktree remove` (which refuses a dirty one again). */
export function applyCandidates(cands: Item[], o: Opts, snap = snapshotProcs()): Applied {
  const now = o.now ?? Date.now();
  const res: Applied = { deleted: [], failed: [], expectedBytes: 0, freedBytes: 0 };
  seenInodes.clear();
  for (const c of cands) {
    const repo = c.kind === "worktree" ? repoState(c.path) : c.repo ? repoState(c.repo) : null;
    if (c.kind === "worktree" && !repo?.linked) {
      res.failed.push({ ...c, reason: "no longer a linked worktree" });
      continue;
    }
    trackedCache.clear();
    const why = assess(c, repo, { cutoffMs: now - o.minAgeDays * DAY, now, snap, sizes: true });
    if (why) {
      res.failed.push({ ...c, reason: `changed since scan: ${why}` });
      continue;
    }
    const before = freeBytes(path.dirname(c.path));
    const aside = `${c.path}.disk-hygiene-${process.pid}`;
    try {
      renameSync(c.path, aside);
    } catch (e) {
      res.failed.push({ ...c, reason: `in use (rename refused: ${(e as NodeJS.ErrnoException).code ?? e})` });
      continue;
    }
    if (c.kind === "worktree") {
      renameSync(aside, c.path);
      const main = path.dirname(repo!.commonDir);
      unlinkReparsePoints(c.path);
      const r = sh(["git", "-C", main, "worktree", "remove", "--force", c.path]);
      if (r.code !== 0 && existsSync(path.join(c.path, ".git"))) {
        res.failed.push({ ...c, reason: `git worktree remove refused: ${r.err.trim().split("\n")[0]}` });
        continue;
      }
      // On Windows, `git worktree remove` can exit 0 after unlinking .git and tracked files while leaving gitignored
      // directories (like node_modules) behind; finish clearing those leftovers now that git has detached the worktree.
      if (existsSync(c.path)) {
        try {
          removeTree(c.path);
        } catch (e) {
          res.failed.push({ ...c, reason: `worktree detached, leftovers remained: ${(e as Error).message}` });
          continue;
        }
      }
      sh(["git", "-C", main, "worktree", "prune"]);
    } else {
      try {
        if (c.kind === "ghost-worktree") unlinkReparsePoints(aside);
        removeTree(aside);
        if (c.kind === "wt-slot") {
          for (const side of [`${c.path}.state`, `${c.path}.gitconfig`]) {
            try {
              if (existsSync(side)) rmSync(side, { force: true });
            } catch {}
          }
        }
      } catch (e) {
        res.failed.push({ ...c, reason: `partly deleted, rest left at ${aside}: ${(e as Error).message}` });
        continue;
      }
    }
    if (existsSync(c.path) || existsSync(aside)) {
      res.failed.push({ ...c, reason: "still on disk after delete" });
      continue;
    }
    res.deleted.push(c);
    res.expectedBytes += c.bytes;
    res.freedBytes += Math.max(0, freeBytes(path.dirname(c.path)) - before);
  }
  return res;
}

// ---------- report ----------

export const gb = (b: number) => `${(b / GB).toFixed(2)} GB`;

export function buildReport(o: Opts, ctx: Ctx, caches: CacheInfo[], applied?: Applied): Report {
  return {
    mode: o.apply ? "apply" : "dry-run", host: os.hostname(), platform: process.platform, minAgeDays: o.minAgeDays, roots: o.roots, at: new Date(ctx.now).toISOString(),
    candidates: ctx.candidates, skipped: ctx.skipped, protected: ctx.protected, caches,
    procs: { checked: ctx.snap.checked, unreadable: ctx.snap.unreadable, method: ctx.snap.method, units: ctx.snap.units.length },
    reclaimableBytes: ctx.candidates.reduce((s, c) => s + c.bytes, 0), skippedBytes: ctx.skipped.reduce((s, c) => s + (c.measured === false ? 0 : c.bytes), 0), ...(applied ? { applied } : {}),
  };
}

export function formatReport(r: Report): string {
  const L: string[] = [];
  const row = (b: number, kind: string, p: string, why = "") => `  ${(b < 0 ? "-" : gb(b)).padStart(10)}  ${kind.padEnd(11)} ${p}${why ? `  — ${why}` : ""}`;
  L.push(`disk-hygiene ${r.mode} on ${r.host} (${r.platform}), min age ${r.minAgeDays} d, roots: ${r.roots.join(", ") || "(none found)"}`);
  L.push(`Reclaimable: ${gb(r.reclaimableBytes)} in ${r.candidates.length} path(s)`);
  for (const c of r.candidates) L.push(row(c.bytes, c.kind, c.path));
  L.push(`Skipped (would be candidates but a safety rule says no): ${gb(r.skippedBytes)}${r.skipped.some((s) => s.measured === false) ? "+" : ""} in ${r.skipped.length} path(s)`);
  for (const s of r.skipped) L.push(row(s.measured === false ? -1 : s.bytes, s.kind, s.path, s.reason));
  if (r.skipped.some((s) => s.measured === false)) L.push("  (\"-\": walk stopped at the first blocking file; --sizes measures skipped and protected paths in full)");
  if (r.protected.length) {
    L.push(`Protected, never entered: ${r.protected.some((p) => p.bytes < 0) ? "(sizes with --sizes)" : gb(r.protected.reduce((s, p) => s + p.bytes, 0))} in ${r.protected.length} path(s)`);
    for (const p of r.protected) L.push(row(p.bytes, "protected", p.path, p.why));
  }
  for (const c of r.caches) L.push(`Cache (never deleted): ${c.name} ${gb(c.bytes)}${c.limitBytes ? ` of ${gb(c.limitBytes)} cap` : ""} at ${c.path}; ${c.gc ?? ""}`);
  L.push(`Processes checked: ${r.procs.checked} (${r.procs.unreadable} only by command line), systemd paths: ${r.procs.units}; ${r.procs.method}`);
  if (r.releases) {
    const rel = r.releases;
    const remBytes = rel.remove.reduce((s, e) => s + e.bytes, 0);
    L.push(`Releases: keeping ${rel.keep.length} (live/rollback/runtime-linked), removable ${rel.remove.length} (${gb(remBytes)})`);
    for (const k of rel.keep) L.push(row(k.bytes, `keep:${k.app}`, k.path, k.reasons?.join(", ")));
    for (const e of rel.remove) L.push(row(e.bytes, `old:${e.app}`, e.path));
    if (rel.result) {
      L.push(`Releases applied: removed ${rel.result.removed.length}, free space grew ${gb(rel.result.freedBytes)}; ${rel.result.failed.length} left alone`);
      for (const f of rel.result.failed) L.push(row(f.bytes, `fail:${f.app}`, f.path, f.reasons?.join(", ")));
    }
  }
  if (r.unpacked) {
    const u = r.unpacked;
    const bytes = u.candidates.reduce((s, c) => s + c.bytes, 0);
    L.push(`Unpacked perf-loop frames (sibling .rdc kept): ${u.candidates.length} file(s), ${gb(bytes)}`);
    for (const c of u.candidates) L.push(row(c.bytes, c.kind, c.path));
    if (u.result) {
      L.push(`Unpacked applied: removed ${u.result.removed.length}, free space grew ${gb(u.result.freedBytes)}; ${u.result.failed.length} left alone`);
      for (const f of u.result.failed) L.push(row(f.bytes, f.kind, f.path, f.reason));
    }
  }
  if (r.captures) {
    const cp = r.captures;
    const sessCount = cp.keep.length + new Set(cp.remove.map((i) => i.sessionDir)).size;
    const bloat = cp.totalRdcBytes >= CAPTURE_BLOAT_WARN_BYTES ? " [RAW .rdc BLOAT — no auto cap]" : "";
    L.push(
      `Raw perf-loop captures (.rdc): ${gb(cp.totalRdcBytes)} across ${sessCount} session(s)${bloat}; keeping ${cp.keep.length} session(s), reclaimable ${cp.remove.length} file(s) (${gb(cp.reclaimableBytes)}) [rules: >${cp.minAgeHours} h, active guard ${cp.activeGuardHours} h, keep newest ${cp.keepNewest}]`,
    );
    for (const k of cp.keep) L.push(row(k.rdcBytes, "keep:rdc", `${k.path} (${k.rdcCount} .rdc)`, k.keepReasons?.join(", ")));
    for (const f of cp.remove) L.push(row(f.bytes, f.kind, f.path));
    if (cp.result) {
      L.push(`Captures applied: removed ${cp.result.removed.length}, ${gb(cp.result.expectedBytes)} measured before delete, free space grew ${gb(cp.result.freedBytes)}; ${cp.result.failed.length} left alone`);
      for (const f of cp.result.failed) L.push(row(f.bytes, f.kind, f.path, f.reason));
    }
  }
  if (r.worktrees) {
    const wt = r.worktrees;
    L.push(`Worktrees (${wt.root}, settled >${wt.minAgeHours} h + detached ghosts): ${wt.candidates.length} reclaimable (${gb(wt.reclaimableBytes)}), ${wt.skipped.length} kept`);
    for (const c of wt.candidates) L.push(row(c.bytes, c.kind, c.path));
    if (wt.result) {
      L.push(`Worktrees applied: removed ${wt.result.deleted.length}, ${gb(wt.result.expectedBytes)} measured before delete, free space grew ${gb(wt.result.freedBytes)}; ${wt.result.failed.length} left alone`);
      for (const f of wt.result.failed) L.push(row(f.bytes, f.kind, f.path, f.reason));
    }
  }
  if (r.mbx) {
    const mb = r.mbx;
    L.push(`mbx build cache (${mb.root}): ${gb(mb.totalCacheBytes)} total (budget ${gb(mb.budgetBytes)}, >${mb.minAgeHours} h); reclaimable ${mb.remove.length} entry(s) (${gb(mb.reclaimableBytes)})${mb.blockedBy ? ` [blocked: ${mb.blockedBy}]` : ""}`);
    for (const c of mb.remove) L.push(row(c.bytes, c.kind, c.path, c.reason));
    if (mb.result) {
      L.push(`mbx applied: removed ${mb.result.removed.length}, ${gb(mb.result.expectedBytes)} measured before delete, free space grew ${gb(mb.result.freedBytes)}; ${mb.result.failed.length} left alone`);
      for (const f of mb.result.failed) L.push(row(f.bytes, f.kind, f.path, f.reason));
    }
  }
  if (r.openarkAccept) {
    const oa = r.openarkAccept;
    L.push(`OpenARK-accept (${oa.root}, idle >${oa.minAgeHours} h): reclaimable ${oa.remove.length} item(s) (${gb(oa.reclaimableBytes)}), keeping ${oa.keep.length}`);
    for (const c of oa.remove) L.push(row(c.bytes, c.kind, c.path, c.reason));
    if (oa.result) {
      L.push(`OpenARK-accept applied: removed ${oa.result.removed.length}, ${gb(oa.result.expectedBytes)} measured before delete, free space grew ${gb(oa.result.freedBytes)}; ${oa.result.failed.length} left alone`);
      for (const f of oa.result.failed) L.push(row(f.bytes, f.kind, f.path, f.reason));
    }
  }
  if (r.applied) {
    const a = r.applied;
    L.push(`Applied: deleted ${a.deleted.length} path(s), ${gb(a.expectedBytes)} measured before delete, free space grew ${gb(a.freedBytes)}; ${a.failed.length} left alone`);
    for (const f of a.failed) L.push(row(f.bytes, f.kind, f.path, f.reason));
  } else if (r.candidates.length || r.releases?.remove.length || r.unpacked?.candidates.length || r.captures?.remove.length || r.worktrees?.candidates.length || r.mbx?.remove.length || r.openarkAccept?.remove.length) L.push("Dry run: nothing was deleted. Re-run with --apply to reap the reclaimable paths (each is re-checked first).");
  return L.join("\n");
}

// ---------- CLI ----------

if (import.meta.main) {
  let o: Opts;
  try {
    o = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`disk-hygiene: ${(e as Error).message}`);
    process.exit(2);
  }
  // Keep .runs/ (cli-kit state) out of the scanned trees and project homes, and our own cwd out of every candidate.
  const state = path.join(os.tmpdir(), `disk-hygiene-${os.userInfo().username}`);
  try {
    (await import("node:fs")).mkdirSync(state, { recursive: true });
    process.chdir(state);
  } catch {}
  await main(
    "disk-hygiene",
    async () => {
      const snap = await step("snapshot running processes and systemd units", () => snapshotProcs());
      const ctx = o.roots.length
        ? await step(`scan ${o.roots.length} root(s)`, () => scan(o, snap))
        : { cutoffMs: (o.now ?? Date.now()) - o.minAgeDays * DAY, now: o.now ?? Date.now(), sizes: !!o.sizes, snap, candidates: [], skipped: [], protected: [], roots: [] };
      const targeted = !!(o.pruneReleases || o.pruneUnpacked || o.pruneCaptures || o.pruneWorktrees || o.pruneMbx || o.pruneAccept);
      const caches = o.noCaches || (!o.roots.length && targeted) ? [] : await step("read kache/sccache/pool/agent storage state", () => cacheReport(undefined, !!o.sizes));
      let applied: Applied | undefined;
      if (o.apply && ctx.candidates.length) {
        applied = await step(`re-check and delete ${ctx.candidates.length} path(s)`, () => applyCandidates(ctx.candidates, o));
        await verify("every deleted path is gone", () => applied!.deleted.every((d) => !existsSync(d.path)) || "a deleted path is still on disk");
        await verify("every candidate was deleted or left alone with a reason", () => applied!.deleted.length + applied!.failed.length === ctx.candidates.length);
      }
      let worktrees: Report["worktrees"];
      if (o.pruneWorktrees) {
        const now = o.now ?? Date.now();
        const plan = await step("plan settled/ghost worktree pruning", () =>
          planWorktreePrune(undefined, { now, minAgeHours: o.worktreeAgeHours, snap, sizes: !!o.sizes }),
        );
        worktrees = { ...plan };
        if (o.apply && plan.candidates.length) {
          worktrees.result = await step(`remove ${plan.candidates.length} settled/ghost worktree(s)`, () =>
            applyWorktreePrune(plan, { apply: true, now, snap }),
          );
          await verify("every removed worktree is gone", () => worktrees!.result!.deleted.every((d) => !existsSync(d.path)) || "a removed worktree is still on disk");
        }
      }
      let mbx: Report["mbx"];
      if (o.pruneMbx || (!o.explicitRoots && !targeted && IS_WIN)) {
        const now = o.now ?? Date.now();
        const plan = await step("plan mbx build cache retention", () =>
          planMbxPrune(undefined, { now, minAgeHours: o.mbxAgeHours, budgetBytes: o.mbxBudgetGb * GB, snap }),
        );
        if (o.pruneMbx || plan.totalCacheBytes > 0) {
          mbx = { ...plan };
          if (o.apply && o.pruneMbx && plan.remove.length) {
            mbx.result = await step(`remove ${plan.remove.length} stale mbx cache entry(s)`, () =>
              applyMbxPrune(plan, { apply: true, snap }),
            );
            await verify("every removed mbx entry is gone", () => mbx!.result!.removed.every((d) => !existsSync(d.path)) || "a removed mbx entry is still on disk");
          }
        }
      }
      let openarkAccept: Report["openarkAccept"];
      if (o.pruneAccept || (!o.explicitRoots && !targeted && IS_WIN)) {
        const now = o.now ?? Date.now();
        const plan = await step("plan OpenARK-accept rig retention", () =>
          planOpenArkAcceptPrune(undefined, { now, minAgeHours: o.acceptAgeHours, snap }),
        );
        if (o.pruneAccept || plan.remove.length > 0 || plan.keep.length > 0) {
          openarkAccept = { ...plan };
          if (o.apply && o.pruneAccept && plan.remove.length) {
            openarkAccept.result = await step(`remove ${plan.remove.length} stale OpenARK-accept item(s)`, () =>
              applyOpenArkAcceptPrune(plan, { apply: true, snap }),
            );
            await verify("every removed OpenARK-accept item is gone", () => openarkAccept!.result!.removed.every((d) => !existsSync(d.path)) || "a removed OpenARK-accept item is still on disk");
          }
        }
      }
      let releases: Report["releases"];
      if (o.pruneReleases || (!o.explicitRoots && !targeted && IS_WIN)) {
        const plan = await step("plan release retention (CustomT3)", () => planReleasePrune({ keep: o.keepReleases, snap }));
        releases = { keep: plan.keep, remove: plan.remove };
        if (o.apply && o.pruneReleases && plan.remove.length) {
          releases.result = await step(`remove ${plan.remove.length} old release(s)`, () => applyReleasePrune(plan, { apply: true }));
          await verify("every removed release is gone", () => releases!.result!.removed.every((d) => !existsSync(d.path)) || "a removed release is still on disk");
        }
      }
      let unpacked: Report["unpacked"];
      if (o.pruneUnpacked || (!o.explicitRoots && !targeted && IS_WIN)) {
        const now = o.now ?? Date.now();
        const items = await step("find stale unpacked perf-loop frames", () => planUnpackedFrames(undefined, { now, minAgeHours: o.unpackAgeHours }));
        unpacked = { candidates: items };
        if (o.apply && o.pruneUnpacked && items.length) {
          unpacked.result = await step(`remove ${items.length} unpacked frame(s)`, () => applyUnpackedFrames(items, { apply: true, now, minAgeHours: o.unpackAgeHours }));
        }
      }
      let captures: Report["captures"];
      if (o.pruneCaptures || (!o.explicitRoots && !targeted && IS_WIN)) {
        const now = o.now ?? Date.now();
        const sessionsRoot = path.join(os.homedir(), ".openark", "perf-loop", "sessions");
        const plan = await step("plan raw perf-loop capture retention (.rdc)", () =>
          planRawCaptures(sessionsRoot, { now, keepNewest: o.keepCaptures, minAgeHours: o.captureAgeHours, snap }),
        );
        captures = { ...plan };
        if (o.apply && o.pruneCaptures && plan.remove.length) {
          captures.result = await step(`remove ${plan.remove.length} stale raw capture(s)`, () =>
            applyRawCaptures(plan.remove, { apply: true, now, keepNewest: o.keepCaptures, minAgeHours: o.captureAgeHours, sessionsRoot, snap }),
          );
          await verify("every removed raw capture is gone", () => captures!.result!.removed.every((d) => !existsSync(d.path)) || "a removed capture is still on disk");
        }
      }
      const r = buildReport(o, ctx, caches, applied);
      if (worktrees) r.worktrees = worktrees;
      if (mbx) r.mbx = mbx;
      if (openarkAccept) r.openarkAccept = openarkAccept;
      if (releases) r.releases = releases;
      if (unpacked) r.unpacked = unpacked;
      if (captures) r.captures = captures;
      process.stdout.write(`${o.json ? JSON.stringify(r, null, 2) : formatReport(r)}\n`);
    },
    { report: !o.apply },
  );
}
