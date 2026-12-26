// Workspace snapshot for `compute run`: the caller's exact tree (uncommitted and untracked files included, ignored files left out), as git HEAD plus a tar.gz of what differs from it.
//
// In a git repo with a commit, gitSnapshot() sends HEAD as git objects and only the files that differ from HEAD
// (modified, added, untracked) as a tar, plus the list of deleted ones. The remote keeps a per-repo object store, so
// a repeat run ships only the changed files, and the job dir is a real shallow checkout: `git rev-parse HEAD`,
// `git branch --show-current`, `git status` and `git diff` answer as they would here. Without a commit, outside git,
// or with git-lfs (whose pointers would check out instead of the files), snapshotWorkspace() packs every file.
// For that full snapshot the file list is `git ls-files --cached --others --exclude-standard` from the repo root, so build
// output, node_modules and anything else .gitignore names never travel. Files checked out with CRLF by
// core.autocrlf go as LF, as git itself would commit them, so shell scripts run on Linux. Outside a repo the
// folder is walked, skipping the usual heavy folders. The tar is written here (ustar plus pax long names) so
// every OS packs the same bytes.
//
// Each git process start costs 35 to 45 ms on Windows, so a clean snapshot is three git calls run at once (rev-parse,
// status, config), a dirty one adds one ls-files over just the dirty paths, and packFor is one rev-list plus one
// pack-objects. gitStarts() counts them so a test holds that budget.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";

export const SKIP_DIRS = new Set([
  ".git", "node_modules", ".venv", "venv", "__pycache__", "target", "dist", "build", ".next", ".turbo", ".cache", ".gradle", ".wrangler",
]);

let starts = 0;
/** How many git processes this module has started; a test holds the per-snapshot budget with it. */
export const gitStarts = () => starts;

function git(cwd, args, input) {
  starts++;
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "buffer",
    maxBuffer: 2 ** 31,
    windowsHide: true,
    input: input == null ? undefined : Buffer.from(input),
    stdio: [input == null ? "ignore" : "pipe", "pipe", "ignore"],
  });
}

/** git without blocking: resolves stdout as a Buffer, rejects on a non-zero exit. */
function gitAsync(cwd, args) {
  starts++;
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-C", cwd, ...args], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    const chunks = [];
    child.stdout.on("data", (c) => chunks.push(c));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`git ${args.join(" ").slice(0, 80)} exited ${code}`))));
  });
}

/** Where the snapshot is rooted and where the command runs inside it. */
export function workspaceRoot(cwd) {
  try {
    const top = git(cwd, ["rev-parse", "--show-toplevel"]).toString("utf8").trim();
    if (top) {
      const root = path.resolve(top);
      return { root, rel: path.relative(root, path.resolve(cwd)).split(path.sep).join("/"), git: true };
    }
  } catch {}
  return { root: path.resolve(cwd), rel: "", git: false };
}

/** Parse `git ls-files -z --eol` output into [{ path, crlfToLf }]. */
export function parseLsFilesEol(buf) {
  const out = [];
  for (const rec of buf.toString("utf8").split("\0")) {
    if (!rec) continue;
    const tab = rec.indexOf("\t");
    if (tab < 0) continue;
    const info = rec.slice(0, tab);
    const p = rec.slice(tab + 1);
    const w = /w\/(\S*)/.exec(info)?.[1] ?? "";
    const attr = /attr\/(.*)$/.exec(info)?.[1] ?? "";
    // git converts CRLF back to LF on commit unless the file is binary or asks for CRLF.
    out.push({ path: p, crlfToLf: w === "crlf" && !/eol=crlf|-text/.test(attr) });
  }
  return out;
}

/** Parse `git ls-files -z -s` into a map of path -> executable bit. */
export function parseLsFilesStage(buf) {
  const exec = new Map();
  for (const rec of buf.toString("utf8").split("\0")) {
    const m = /^(\d{6}) [0-9a-f]+ \d\t(.*)$/s.exec(rec);
    if (m) exec.set(m[2], m[1] === "100755");
  }
  return exec;
}

function walk(root, rel = "", out = []) {
  for (const ent of readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const p = rel ? `${rel}/${ent.name}` : ent.name;
    if (ent.isDirectory()) {
      if (!SKIP_DIRS.has(ent.name)) walk(root, p, out);
    } else if (ent.isFile()) {
      out.push({ path: p, crlfToLf: false });
    }
  }
  return out;
}

/** Every file the job should see: [{ path, crlfToLf, exec }], paths relative to root with forward slashes. */
export function listWorkspace(root, isGit) {
  if (!isGit) return walk(root).map((f) => ({ ...f, exec: false }));
  const files = parseLsFilesEol(git(root, ["ls-files", "-z", "--eol", "--cached", "--others", "--exclude-standard"]));
  const exec = parseLsFilesStage(git(root, ["ls-files", "-z", "-s"]));
  const seen = new Set();
  const out = [];
  for (const f of files) {
    if (seen.has(f.path)) continue;
    seen.add(f.path);
    let st;
    try {
      st = statSync(path.join(root, f.path));
    } catch {
      continue; // tracked but deleted in the working tree: the job must not see it either
    }
    if (!st.isFile()) continue; // submodule gitlinks
    out.push({ ...f, exec: exec.get(f.path) ?? false });
  }
  return out;
}

export function ignoredWorkspacePaths(root, paths) {
  if (!paths.length) return new Set();
  let out;
  try {
    out = git(root, ["check-ignore", "-z", "--stdin"], paths.join("\0") + "\0");
  } catch (e) {
    if (e.status !== 1) throw e;
    out = e.stdout;
  }
  return new Set(out.toString("utf8").split("\0").filter(Boolean));
}

/** Avoid statting a large sibling checkout just to find out it exceeds the overlay budget. */
export function siblingWorkspaceFiles(root, maxFiles) {
  const names = git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  if (names.toString("utf8").split("\0", maxFiles + 2).length > maxFiles + 1) return null;
  return parseLsFilesStageEol(git(root, ["ls-files", "-z", "-s", "--eol", "--cached", "--others", "--exclude-standard"]));
}

function octal(n, width) {
  return n.toString(8).padStart(width - 1, "0") + "\0";
}

function header(name, size, mode, mtime, type = "0") {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, "utf8");
  h.write(octal(mode, 8), 100, 8, "ascii");
  h.write(octal(0, 8), 108, 8, "ascii");
  h.write(octal(0, 8), 116, 8, "ascii");
  h.write(octal(size, 12), 124, 12, "ascii");
  h.write(octal(mtime, 12), 136, 12, "ascii");
  h.fill(0x20, 148, 156);
  h.write(type, 156, 1, "ascii");
  h.write("ustar\0", 257, 6, "ascii");
  h.write("00", 263, 2, "ascii");
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  return h;
}

function pad(len) {
  const r = len % 512;
  return r ? Buffer.alloc(512 - r) : Buffer.alloc(0);
}

function paxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body) + 1;
  while (String(len).length + Buffer.byteLength(body) !== len) len = String(len).length + Buffer.byteLength(body);
  return `${len}${body}`;
}

/** A tar archive of entries [{ path, data: Buffer, exec, mtime }]. */
export function tarEntries(entries) {
  const parts = [];
  for (const e of entries) {
    const mtime = Math.floor(e.mtime ?? Date.now() / 1000);
    let name = e.path;
    if (Buffer.byteLength(name) > 99) {
      const rec = Buffer.from(paxRecord("path", e.path), "utf8");
      parts.push(header("PaxHeader", rec.length, 0o644, mtime, "x"), rec, pad(rec.length));
      name = Buffer.from(e.path, "utf8").subarray(0, 99).toString("utf8").replace(/�$/, "");
    }
    parts.push(header(name, e.data.length, e.exec ? 0o755 : 0o644, mtime), e.data, pad(e.data.length));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

function packFiles(root, files, prefix = "", supplemental = []) {
  const entries = [...supplemental];
  let bytes = supplemental.reduce((n, entry) => n + entry.data.length, 0);
  const vanished = [];
  for (const f of files) {
    const abs = path.join(root, f.path);
    let data;
    let mtime;
    try {
      data = readFileSync(abs);
      mtime = statSync(abs).mtimeMs / 1000;
    } catch (e) {
      // Listed, then deleted before it was read (a build's temp file): it is not in the tree any more, so not in the snapshot.
      if (e?.code !== "ENOENT") throw e;
      vanished.push(f.path);
      continue;
    }
    if (f.crlfToLf && data.includes(13)) data = Buffer.from(data.toString("latin1").replace(/\r\n/g, "\n"), "latin1");
    bytes += data.length;
    entries.push({ path: prefix + f.path, data, exec: f.exec, mtime });
  }
  return { files: entries.length, bytes, vanished, tgz: gzipSync(tarEntries(entries), { level: 6 }) };
}

/** Snapshot the caller's whole tree: { root, rel, files, bytes (raw), tgz (Buffer) }. */
export function snapshotWorkspace(cwd, { workspace = workspaceRoot(cwd), inputs = null } = {}) {
  const { root, rel, git: isGit } = workspace;
  const prefix = inputs?.entries.length ? inputs.rootName + "/" : "";
  const files = listWorkspace(root, isGit);
  const supplemental = inputs?.entries ?? [];
  const replaced = new Set(supplemental.map((entry) => entry.path));
  return { root, rel, git: isGit, head: null, remoteRel: prefix + rel, ...packFiles(root, files.filter((f) => !replaced.has(prefix + f.path)), prefix, supplemental) };
}

/** Paths in `git status --porcelain=v1 -z --no-renames` output: everything that differs from HEAD, untracked included. */
export function parseStatusZ(buf) {
  const out = new Set();
  for (const rec of buf.toString("utf8").split("\0")) {
    if (rec.length < 4 || rec[2] !== " ") continue;
    const p = rec.slice(3);
    if (!p.endsWith("/")) out.add(p); // a nested repo shows as "dir/": its files are not ours to send
  }
  return [...out];
}

/**
 * Parse `git status --porcelain=v2 --branch -z --no-renames` into { head, branch, dirty }: head is null without a
 * commit, branch "" when detached. dirty lists what differs from HEAD in porcelain v1's order (tracked changes,
 * unmerged ones among them, sorted by path bytes, then untracked), so it equals parseStatusZ of the same tree.
 */
export function parseStatusV2(buf) {
  let head = null;
  let branch = "";
  const tracked = [];
  const untracked = [];
  const recs = buf.toString("utf8").split("\0");
  for (let i = 0; i < recs.length; i++) {
    const rec = recs[i];
    let p = null;
    if (rec.startsWith("# branch.oid ")) {
      const oid = rec.slice(13);
      head = /^[0-9a-f]{40,64}$/.test(oid) ? oid : null; // "(initial)": no commit yet
    } else if (rec.startsWith("# branch.head ")) {
      const b = rec.slice(14);
      branch = b === "(detached)" ? "" : b;
    } else if (rec.startsWith("1 ")) p = afterFields(rec, 8);
    else if (rec.startsWith("2 ")) {
      p = afterFields(rec, 9);
      i++; // the rename's original path (only if renames were ever on)
    } else if (rec.startsWith("u ")) p = afterFields(rec, 10);
    else if (rec.startsWith("? ")) {
      if (!rec.endsWith("/")) untracked.push(rec.slice(2)); // a nested repo shows as "dir/": its files are not ours to send
      continue;
    }
    if (p != null && !p.endsWith("/")) tracked.push(p);
  }
  tracked.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return { head, branch, dirty: [...new Set([...tracked, ...untracked])] };
}

/** The rest of a space-separated record after its first n fields (a path may hold spaces). */
function afterFields(rec, n) {
  let at = -1;
  for (let k = 0; k < n; k++) {
    at = rec.indexOf(" ", at + 1);
    if (at < 0) return null;
  }
  return rec.slice(at + 1);
}

/** Parse `git config -z --get-regexp` into a map of key -> value; the last value wins, as `git config --get` answers. */
export function parseConfigZ(buf) {
  const out = new Map();
  for (const rec of buf.toString("utf8").split("\0")) {
    if (!rec) continue;
    const nl = rec.indexOf("\n");
    out.set(nl < 0 ? rec : rec.slice(0, nl), nl < 0 ? "" : rec.slice(nl + 1).trim());
  }
  return out;
}

/**
 * Parse `git ls-files -z -s --eol --cached --others` (index entries carry "<mode> <oid> <stage>\t" before the eol
 * columns, untracked ones do not) into a map of path -> { crlfToLf, exec }; a later entry for a path wins.
 */
export function parseLsFilesStageEol(buf) {
  const out = new Map();
  for (const rec of buf.toString("utf8").split("\0")) {
    const m = /^(\d{6}) [0-9a-f]+ \d\t/.exec(rec);
    const [f] = parseLsFilesEol(Buffer.from(m ? rec.slice(m[0].length) : rec));
    if (f) out.set(f.path, { crlfToLf: f.crlfToLf, exec: m ? m[1] === "100755" : false });
  }
  return out;
}

/** Parse `git ls-tree -r -t -z` into a map of object id -> path for every tree and blob (submodule commits left out). */
export function parseLsTree(buf) {
  const objs = new Map();
  for (const rec of buf.toString("utf8").split("\0")) {
    const m = /^\d{6} (tree|blob) ([0-9a-f]+)\t(.*)$/s.exec(rec);
    if (m) objs.set(m[2], m[3]);
  }
  return objs;
}

/** Stable name for the remote's object store of this repo: shared by every clone and worktree of one origin. */
export function repoKey(root, origin, gitCommonDir) {
  const commonDir = path.resolve(root, gitCommonDir || ".git");
  const name = (origin || (path.basename(commonDir) === ".git" ? path.dirname(commonDir) : root)).replace(/\.git$/, "").split(/[\\/:]/).filter(Boolean).pop() || "repo";
  const id = origin ? origin.replace(/^[a-z+]+:\/\/([^@/]*@)?/i, "").replace(/^[^@/]*@/, "").replace(/\.git$/, "").replace(":", "/").toLowerCase() : `${os.hostname()}:${commonDir}`;
  return `${name.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 40)}-${createHash("sha256").update(id).digest("hex").slice(0, 12)}`;
}

// Pathspec bytes ls-files may take on its command line (Windows caps one at 32767 characters); past this the whole
// tree is listed instead, which answers the same for every dirty path.
const PATHSPEC_ARG_BUDGET = 24000;

/**
 * HEAD plus the files that differ from it, or null when the full snapshot must be used.
 * Resolves { root, rel, git: true, head, branch, origin, key, user, deleted, files, bytes, tgz, packFor(tips) }.
 * name(cmd) finds the other commits a command names (`--against origin/main`, a hash), which packFor then sends too.
 * packFor(tips) is a git pack of HEAD's commit, trees and blobs minus every tree and blob in the tree of each tip the
 * local repo knows: the remote's store holds those tips' trees, not their parents.
 */
export async function gitSnapshot(cwd) {
  const none = () => null;
  const [where, status, config] = await Promise.all([
    gitAsync(cwd, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"]).catch(none),
    gitAsync(cwd, ["status", "--porcelain=v2", "--branch", "-z", "--no-renames", "--untracked-files=all", "--ignore-submodules=all"]).catch((e) => e),
    gitAsync(cwd, ["config", "-z", "--get-regexp", "^(remote\\.origin\\.url|user\\.name|user\\.email)$"]).catch(none), // exit 1: none set
  ]);
  const [top, commonDir] = where ? where.toString("utf8").split("\n") : [];
  if (!top) return null; // not in a work tree
  const root = path.resolve(top);
  const rel = path.relative(root, path.resolve(cwd)).split(path.sep).join("/");
  if (status instanceof Error) throw status;
  const { head, branch, dirty } = parseStatusV2(status);
  if (!head) return null;
  try {
    if (/filter=lfs/.test(readFileSync(path.join(root, ".gitattributes"), "utf8"))) return null;
  } catch {}
  const cfg = config ? parseConfigZ(config) : new Map();
  const origin = (cfg.get("remote.origin.url") ?? "").replace(/^([a-z+]+:\/\/)[^@/]*@/i, "$1"); // never ship credentials
  const changed = [];
  const deleted = [];
  if (dirty.length) {
    // Only the dirty paths, taken literally: ls-files says the same of each one as it does listing the whole tree.
    const narrow = dirty.reduce((n, p) => n + Buffer.byteLength(p) + 3, 0) <= PATHSPEC_ARG_BUDGET;
    const info = parseLsFilesStageEol(
      await gitAsync(root, ["--literal-pathspecs", "ls-files", "-z", "-s", "--eol", "--cached", "--others", "--exclude-standard", ...(narrow ? ["--", ...dirty] : [])]),
    );
    for (const p of dirty) {
      let st = null;
      try {
        st = statSync(path.join(root, p));
      } catch {}
      if (!st) deleted.push(p);
      else if (st.isFile()) changed.push({ path: p, crlfToLf: info.get(p)?.crlfToLf ?? false, exec: info.get(p)?.exec ?? false });
    }
  }
  const { vanished, ...pack } = packFiles(root, changed);
  deleted.push(...vanished);
  const packs = new Map();
  let named = [];
  return {
    root,
    rel,
    git: true,
    head,
    branch,
    origin,
    key: repoKey(root, origin, commonDir),
    user: { name: cfg.get("user.name") ?? "", email: cfg.get("user.email") ?? "" },
    deleted,
    ...pack,
    /** [{ ref, sha }]: `ref` is null for a bare hash. Words that are no commit here are not listed. */
    name(cmd) {
      const words = [...new Set(String(cmd).match(/[\w.-]+(?:\/[\w.-]+)+|\b[0-9a-f]{7,40}\b/g) ?? [])].slice(0, 40);
      const asked = words.map((w) => (w.includes("/") ? `refs/remotes/${w}` : w));
      const found = asked.length ? git(root, ["cat-file", "--batch-check=%(objecttype) %(objectname)"], `${asked.map((a) => `${a}^{commit}`).join("\n")}\n`).toString("utf8").split("\n") : [];
      named = asked.map((a, i) => ({ ref: a.startsWith("refs/") ? a : null, sha: /^commit ([0-9a-f]{40,64})$/.exec(found[i] ?? "")?.[1] })).filter((n) => n.sha);
      return named;
    },
    packFor(tips = []) {
      const known = [...new Set(tips.filter((t) => /^[0-9a-f]{40,64}$/.test(t)))].sort();
      const cacheKey = known.join(",");
      if (!packs.has(cacheKey)) {
        // HEAD alone (--max-count=1: its parents are not on the remote), minus each tip's whole tree, never its history.
        // A tip this repo lacks is skipped (--ignore-missing), as is one that is not a commit (^{commit} fails).
        const lacks = known.map((t) => `^${t}^{commit}^{tree}`);
        const list = Buffer.concat([...new Set([head, ...named.map((n) => n.sha)])].map((c) =>
          git(root, ["rev-list", "--objects", "--max-count=1", "--ignore-missing", "--stdin"], `${[c, ...lacks].join("\n")}\n`)));
        const objects = list.toString("utf8").split("\n").filter(Boolean).length;
        // --window=0: no delta search, so packing never loads the local PC; stored deltas are still reused.
        packs.set(cacheKey, { objects, pack: git(root, ["pack-objects", "--stdout", "-q", "--window=0"], list) });
      }
      return packs.get(cacheKey);
    },
  };
}
