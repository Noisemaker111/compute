// Differential test of workspace.mjs's gitSnapshot / packFor against the implementation it replaced (kept below as the
// oracle, unchanged but for imports): generated repos, every returned field, the tar entries, and the exact git object
// set packFor sends. Also holds the git process budget (gitStarts), the reason the rewrite exists.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { gitSnapshot, gitStarts, parseLsFilesEol, parseLsFilesStage, parseLsTree, parseStatusZ, tarEntries, workspaceRoot } from "./workspace.mjs";
import { workspaceInputs } from "./workspace-inputs.mjs";
import { premise } from "../premise.mjs";
// What each gated test needs from the machine (premise.mjs): where it does not hold, the test is reported not run.
const on_os_linux = premise("os=linux", import.meta.url);

// ---- the oracle: gitSnapshot and packFor as of e9819c9, sequential execFileSync calls ----

function oldGit(cwd, args, input) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "buffer",
    maxBuffer: 2 ** 31,
    windowsHide: true,
    input: input == null ? undefined : Buffer.from(input),
    stdio: [input == null ? "ignore" : "pipe", "pipe", "ignore"],
  });
}
function oldGitTry(cwd, args) {
  try {
    return oldGit(cwd, args).toString("utf8").trim();
  } catch {
    return "";
  }
}
function oldPackFiles(root, files) {
  const entries = [];
  let bytes = 0;
  for (const f of files) {
    const abs = path.join(root, f.path);
    let data = readFileSync(abs);
    if (f.crlfToLf && data.includes(13)) data = Buffer.from(data.toString("latin1").replace(/\r\n/g, "\n"), "latin1");
    bytes += data.length;
    entries.push({ path: f.path, data, exec: f.exec, mtime: statSync(abs).mtimeMs / 1000 });
  }
  return { files: entries.length, bytes, tgz: gzipSync(tarEntries(entries), { level: 6 }) };
}
function oldRepoKey(root, origin) {
  const commonDir = path.resolve(root, oldGitTry(root, ["rev-parse", "--git-common-dir"]) || ".git");
  const name = (origin || (path.basename(commonDir) === ".git" ? path.dirname(commonDir) : root)).replace(/\.git$/, "").split(/[\\/:]/).filter(Boolean).pop() || "repo";
  const id = origin ? origin.replace(/^[a-z+]+:\/\/([^@/]*@)?/i, "").replace(/^[^@/]*@/, "").replace(/\.git$/, "").replace(":", "/").toLowerCase() : `${os.hostname()}:${commonDir}`;
  return `${name.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 40)}-${createHash("sha256").update(id).digest("hex").slice(0, 12)}`;
}
function oldGitSnapshot(cwd) {
  const { root, rel, git: isGit } = workspaceRoot(cwd);
  if (!isGit) return null;
  const head = oldGitTry(root, ["rev-parse", "--verify", "-q", "HEAD^{commit}"]);
  if (!/^[0-9a-f]{40,64}$/.test(head)) return null;
  try {
    if (/filter=lfs/.test(readFileSync(path.join(root, ".gitattributes"), "utf8"))) return null;
  } catch {}
  const origin = oldGitTry(root, ["config", "--get", "remote.origin.url"]).replace(/^([a-z+]+:\/\/)[^@/]*@/i, "$1");
  const dirty = parseStatusZ(oldGit(root, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignore-submodules=all"]));
  const changed = [];
  const deleted = [];
  if (dirty.length) {
    const eol = new Map(parseLsFilesEol(oldGit(root, ["ls-files", "-z", "--eol", "--cached", "--others", "--exclude-standard"])).map((f) => [f.path, f.crlfToLf]));
    const exec = parseLsFilesStage(oldGit(root, ["ls-files", "-z", "-s"]));
    for (const p of dirty) {
      let st = null;
      try {
        st = statSync(path.join(root, p));
      } catch {}
      if (!st) deleted.push(p);
      else if (st.isFile()) changed.push({ path: p, crlfToLf: eol.get(p) ?? false, exec: exec.get(p) ?? false });
    }
  }
  const packs = new Map();
  const treeOf = (rev) => {
    const objs = parseLsTree(oldGit(root, ["ls-tree", "-r", "-t", "-z", rev]));
    objs.set(oldGitTry(root, ["rev-parse", `${rev}^{tree}`]), "");
    return objs;
  };
  return {
    root,
    rel,
    git: true,
    head,
    branch: oldGitTry(root, ["symbolic-ref", "-q", "--short", "HEAD"]),
    origin,
    key: oldRepoKey(root, origin),
    user: { name: oldGitTry(root, ["config", "user.name"]), email: oldGitTry(root, ["config", "user.email"]) },
    deleted,
    ...oldPackFiles(root, changed),
    packFor(tips = []) {
      const known = tips.filter((t) => /^[0-9a-f]{40,64}$/.test(t));
      const have = known.length
        ? oldGit(root, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], `${known.join("\n")}\n`)
            .toString("utf8")
            .split("\n")
            .filter((l) => / commit$/.test(l))
            .map((l) => l.split(" ")[0])
        : [];
      const cacheKey = have.sort().join(",");
      if (!packs.has(cacheKey)) {
        const want = treeOf(head);
        for (const t of have) for (const id of treeOf(t).keys()) want.delete(id);
        const lines = [head, ...[...want].map(([id, p]) => (p ? `${id} ${p}` : id))];
        packs.set(cacheKey, { objects: lines.length, pack: oldGit(root, ["pack-objects", "--stdout", "-q", "--window=0"], `${lines.join("\n")}\n`) });
      }
      return packs.get(cacheKey);
    },
  };
}

// ---- helpers ----

const tmp = (tag) => mkdtempSync(path.join(os.tmpdir(), `ws-diff-${tag}-`));
const sh = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
function put(dir, files) {
  for (const [p, body] of Object.entries(files)) {
    mkdirSync(path.join(dir, path.dirname(p)), { recursive: true });
    writeFileSync(path.join(dir, p), body);
  }
}
function repo(files, { branch = "main", commit = true } = {}) {
  const dir = tmp("repo");
  execFileSync("git", ["init", "-q", "-b", branch, dir]);
  sh(dir, "config", "user.name", "Test Person");
  sh(dir, "config", "user.email", "t@example.com");
  sh(dir, "config", "core.autocrlf", "false");
  put(dir, files);
  if (commit) {
    sh(dir, "add", "-A");
    sh(dir, "commit", "-qm", "base");
  }
  return dir;
}
const commitAll = (dir, msg) => (sh(dir, "add", "-A"), sh(dir, "commit", "-qm", msg), sh(dir, "rev-parse", "HEAD"));

/** The tar's entries as { path, bytes (hex sha of the data), mode }. */
function tarList(tgz) {
  const buf = gunzipSync(tgz);
  const out = [];
  let paxPath = null;
  for (let off = 0; off + 512 <= buf.length; ) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const name = h.subarray(0, 100).toString("utf8").replace(/\0.*$/s, "");
    const size = parseInt(h.subarray(124, 136).toString("ascii"), 8);
    const mode = parseInt(h.subarray(100, 108).toString("ascii"), 8);
    const type = String.fromCharCode(h[156]);
    const data = buf.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") {
      paxPath = /\d+ path=(.*)\n/s.exec(data.toString("utf8"))?.[1] ?? null;
      continue;
    }
    out.push({ path: paxPath ?? name, bytes: createHash("sha1").update(data).digest("hex"), size, mode });
    paxPath = null;
  }
  return out;
}

/** Every returned field but the functions and the gzip bytes, plus the tar's entries. */
function view(ws) {
  if (!ws) return ws;
  const { packFor, name, tgz, ...rest } = ws;
  return { ...rest, tar: tarList(tgz) };
}

/** Object ids in a pack, read back by git itself. */
function packIds(pack, anyRepo) {
  const dir = tmp("pack");
  try {
    const f = path.join(dir, "p.pack");
    writeFileSync(f, pack);
    sh(anyRepo, "index-pack", f);
    const idx = readFileSync(path.join(dir, "p.idx"));
    return execFileSync("git", ["-C", anyRepo, "show-index"], { input: idx, encoding: "utf8" })
      .split("\n")
      .filter(Boolean)
      .map((l) => l.split(" ")[1])
      .sort();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Old and new agree on every field; returns the new snapshot. */
async function same(cwd, why) {
  const before = oldGitSnapshot(cwd);
  const after = await gitSnapshot(cwd);
  assert.deepEqual(view(after), view(before), why);
  return after;
}

const dirs = [];
const track = (d) => (dirs.push(d), d);
test.after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

// ---- snapshot fields ----

test("clean tree, subdirectory cwd, detached HEAD, branch without upstream", async () => {
  const dir = track(repo({ "a.txt": "a\n", "src/deep/b.txt": "b\n" }, { branch: "feat/no-upstream" }));
  const ws = await same(dir, "clean");
  assert.equal(ws.branch, "feat/no-upstream");
  assert.equal(ws.files, 0);
  assert.equal((await same(path.join(dir, "src", "deep"), "subdirectory")).rel, "src/deep");
  sh(dir, "checkout", "-q", "--detach");
  assert.equal((await same(dir, "detached")).branch, "");
});

test("modified, staged-new, untracked, deleted, executable and spaced/glob-named files", async () => {
  // Glob characters in a dirty path must be taken literally by ls-files (Windows forbids "*" in a file name).
  const glob = process.platform === "win32" ? {} : { "star*.txt": "*\n" };
  const dir = track(repo({ "mod.txt": "m\n", "gone.txt": "g\n", "run.sh": "#!/bin/sh\necho 1\n", "keep/x.txt": "x\n", "a b.txt": "s\n", "br[a].txt": "[\n", ...glob }));
  chmodSync(path.join(dir, "run.sh"), 0o755); // POSIX (core.filemode): `add -A` takes the mode from disk
  sh(dir, "update-index", "--chmod=+x", "run.sh"); // Windows: only the index holds it
  commitAll(dir, "exec");
  put(dir, { "mod.txt": "changed\n", "run.sh": "#!/bin/sh\necho 2\n", "staged.sh": "#!/bin/sh\n", "untracked/u.txt": "u\n", "a b.txt": "s2\n", "br[a].txt": "[2\n", "starX.txt": "not star\n", "bra.txt": "not br\n", ...(glob["star*.txt"] ? { "star*.txt": "*2\n" } : {}) });
  sh(dir, "add", "staged.sh");
  sh(dir, "update-index", "--chmod=+x", "staged.sh");
  rmSync(path.join(dir, "gone.txt"));
  const ws = await same(dir, "dirty");
  assert.deepEqual(ws.deleted, ["gone.txt"]);
  const modes = Object.fromEntries(tarList(ws.tgz).map((e) => [e.path, e.mode]));
  assert.equal(modes["run.sh"], 0o755);
  assert.equal(modes["staged.sh"], 0o755);
  assert.equal(modes["mod.txt"], 0o644);
});

test("CRLF files under core.autocrlf go as LF; eol=crlf and binary files keep their bytes", async () => {
  const dir = track(repo({ ".gitattributes": "*.bat eol=crlf\n*.bin -text\n", "lf.txt": "one\ntwo\n", "w.bat": "echo\r\n", "x.bin": "a\r\nb" }));
  sh(dir, "config", "core.autocrlf", "true");
  put(dir, { "lf.txt": "one\r\ntwo\r\nthree\r\n", "w.bat": "echo 2\r\n", "x.bin": "a\r\nc", "new.txt": "n\r\n" });
  const ws = await same(dir, "crlf");
  const sizes = Object.fromEntries(tarList(ws.tgz).map((e) => [e.path, e.size]));
  assert.equal(sizes["lf.txt"], "one\ntwo\nthree\n".length);
  assert.equal(sizes["w.bat"], "echo 2\r\n".length);
});

test("a linked worktree, a nested repo, long and non-ASCII paths, a file turned into a directory", async () => {
  const dir = track(repo({ "a.txt": "a\n", "swap": "file\n" }));
  const long = `${"d".repeat(60)}/${"e".repeat(60)}/file-${"f".repeat(30)}.txt`;
  put(dir, { [long]: "long\n", "naïve/日本語 ✓.txt": "u\n", "😀.txt": "e\n" });
  const nested = path.join(dir, "nested");
  mkdirSync(nested);
  execFileSync("git", ["init", "-q", nested]);
  put(nested, { "inner.txt": "inner\n" });
  rmSync(path.join(dir, "swap"));
  put(dir, { "swap/child.txt": "c\n" });
  const ws = await same(dir, "paths");
  assert.ok(tarList(ws.tgz).some((e) => e.path === long));
  assert.ok(!tarList(ws.tgz).some((e) => e.path.startsWith("nested/")));
  const wt = path.join(track(tmp("wt")), "linked");
  sh(dir, "worktree", "add", "-q", "-b", "wt-branch", wt);
  put(wt, { "a.txt": "in the worktree\n" });
  const w = await same(path.join(wt), "linked worktree");
  assert.equal(w.branch, "wt-branch");
  assert.equal(w.key, (await gitSnapshot(dir)).key, "every worktree of a repo shares one store");
});

test("no commit, lfs, outside git: null from both", async () => {
  assert.equal(await same(track(repo({ "a.txt": "a\n" }, { commit: false })), "no commit"), null);
  assert.equal(await same(track(repo({ ".gitattributes": "*.psd filter=lfs diff=lfs merge=lfs -text\n", "a.txt": "a\n" })), "lfs"), null);
  const plain = track(tmp("plain"));
  writeFileSync(path.join(plain, "x.txt"), "x");
  assert.equal(await same(plain, "not a repo"), null);
});

test("origin credentials are stripped; config includes and the last value win", async () => {
  const dir = track(repo({ "a.txt": "a\n" }));
  sh(dir, "remote", "add", "origin", "https://user:secret@example.com/Org/Thing.git");
  const inc = path.join(track(tmp("inc")), "extra.cfg");
  writeFileSync(inc, "[user]\n\temail = included@example.com\n");
  sh(dir, "config", "include.path", inc);
  sh(dir, "config", "--add", "user.name", "Second Name");
  const ws = await same(dir, "config");
  assert.equal(ws.origin, "https://example.com/Org/Thing.git");
  assert.equal(ws.user.name, "Second Name");
  assert.equal(ws.user.email, "included@example.com");
});

test("a merge conflict keeps porcelain v1's path order", async () => {
  const dir = track(repo({ "a.txt": "base\n", "m.txt": "base\n", "z.txt": "z\n" }));
  sh(dir, "checkout", "-q", "-b", "other");
  put(dir, { "m.txt": "other\n" });
  commitAll(dir, "other");
  sh(dir, "checkout", "-q", "main");
  put(dir, { "m.txt": "main\n" });
  commitAll(dir, "main");
  try {
    sh(dir, "merge", "-q", "other");
  } catch {}
  put(dir, { "a.txt": "edited\n", "z.txt": "edited\n", "new.txt": "n\n" });
  const ws = await same(dir, "conflict");
  assert.deepEqual(tarList(ws.tgz).map((e) => e.path), ["a.txt", "m.txt", "z.txt", "new.txt"]);
});

test("more dirty paths than one command line holds: the whole-tree listing answers the same", async () => {
  const dir = track(repo({ "a.txt": "a\n" }));
  const files = {};
  for (let i = 0; i < 400; i++) files[`many/${String(i).padStart(4, "0")}-${"x".repeat(60)}.txt`] = `${i}\n`;
  put(dir, files);
  const ws = await same(dir, "many");
  assert.equal(ws.files, 400);
});

test("a branch name a tag shadows: the new code names the branch, the old one said heads/<name>", async () => {
  // symbolic-ref --short disambiguates against tags ("heads/x"); the remote then made refs/heads/heads/x. status's
  // branch.head is the plain name, which is what the remote's `git symbolic-ref HEAD refs/heads/$BR` needs.
  const dir = track(repo({ "a.txt": "a\n" }, { branch: "x" }));
  sh(dir, "tag", "x");
  const before = oldGitSnapshot(dir);
  const after = await gitSnapshot(dir);
  assert.equal(after.branch, "x");
  assert.equal(before.branch, "heads/x");
  assert.deepEqual({ ...view(after), branch: null }, { ...view(before), branch: null });
});

// ---- packFor: the exact object set ----

test("packFor sends the same objects as before for 0, 1 and many tips, diverged and ancestor-only cases", async () => {
  const dir = track(repo({ "a.txt": "a1\n", "b.txt": "b1\n", "dir/c.txt": "c1\n", "dir/sub/d.txt": "d1\n", "shared.txt": "needed\n" }));
  const c1 = sh(dir, "rev-parse", "HEAD");
  // A tip whose parent (c1) holds shared.txt's blob but the tip itself does not: HEAD still needs it sent.
  sh(dir, "checkout", "-q", "-b", "side");
  rmSync(path.join(dir, "shared.txt"));
  put(dir, { "b.txt": "b-side\n", "dir/c.txt": "c-side\n" });
  const side = commitAll(dir, "side");
  put(dir, { "side2.txt": "s2\n" });
  const side2 = commitAll(dir, "side2");
  sh(dir, "checkout", "-q", "main");
  put(dir, { "a.txt": "a2\n" });
  const c2 = commitAll(dir, "c2");
  put(dir, { "dir/sub/d.txt": "d2\n", "e.txt": "e\n", "b.txt": "b-side\n" });
  const c3 = commitAll(dir, "c3");
  const tree1 = sh(dir, "rev-parse", "HEAD~1^{tree}");
  const blob = sh(dir, "rev-parse", "HEAD:a.txt");
  const missing = "0123456789abcdef0123456789abcdef01234567";
  const before = oldGitSnapshot(dir);
  const after = await gitSnapshot(dir);
  const cases = {
    none: [],
    parent: [c2],
    root: [c1],
    diverged: [side],
    "ancestor holds the blob": [side2],
    head: [c3],
    "several with junk": [side2, c2, missing, blob, tree1, "not-hex"],
    eight: [c1, c2, side, side2, missing, blob, tree1, c1],
  };
  const sharedBlob = sh(dir, "rev-parse", `${c1}:shared.txt`);
  for (const [name, tips] of Object.entries(cases)) {
    const o = before.packFor(tips);
    const n = after.packFor(tips);
    const ids = packIds(n.pack, dir);
    assert.deepEqual(ids, packIds(o.pack, dir), name);
    assert.equal(n.objects, o.objects, name);
    assert.equal(n.objects, ids.length, name);
    assert.ok(ids.includes(c3), `${name}: HEAD's commit`);
    if (name === "ancestor holds the blob") assert.ok(ids.includes(sharedBlob), "a blob only the tip's parent has still goes");
  }
  assert.equal(after.packFor([c3]).objects, 1, "a tip with HEAD's own tree leaves only the commit");

  // The commits a command names go too; words that name none are left alone.
  sh(dir, "update-ref", "refs/remotes/origin/side", side2);
  const naming = await gitSnapshot(dir);
  assert.deepEqual(naming.name(`score --against origin/side ${c2} dir/c.txt deadbeef origin/none`), [{ ref: "refs/remotes/origin/side", sha: side2 }, { ref: null, sha: c2 }]);
  const sent = packIds(naming.packFor([c1]).pack, dir);
  for (const id of [c3, side2, c2, sh(dir, "rev-parse", `${side2}:side2.txt`), blob]) assert.ok(sent.includes(id), `${id} is sent`);
});

// ---- the git process budget ----

test("git process starts: a clean snapshot 3, a dirty one 4, packFor 2 however many tips", async () => {
  const dir = track(repo({ "a.txt": "a\n", "b.txt": "b\n" }));
  const tips = [];
  for (let i = 0; i < 8; i++) {
    put(dir, { "a.txt": `a${i}\n` });
    tips.push(commitAll(dir, `c${i}`));
  }
  put(dir, { "b.txt": "head\n" });
  commitAll(dir, "head");
  let n = gitStarts();
  const ws = await gitSnapshot(dir);
  assert.equal(gitStarts() - n, 3, "clean snapshot");
  n = gitStarts();
  ws.packFor(tips);
  assert.equal(gitStarts() - n, 2, "packFor with 8 tips");
  put(dir, { "a.txt": "dirty\n", "new.txt": "n\n" });
  n = gitStarts();
  await gitSnapshot(dir);
  assert.equal(gitStarts() - n, 4, "dirty snapshot");
  n = gitStarts();
  await gitSnapshot(track(tmp("plain")));
  assert.ok(gitStarts() - n <= 3, "outside git");
});

on_os_linux.gate(test)("on POSIX, a file whose exec bit changed in the working tree matches the old answer", async () => {
  const dir = track(repo({ "s.sh": "#!/bin/sh\n" }));
  chmodSync(path.join(dir, "s.sh"), 0o755);
  await same(dir, "chmod");
});
test("large ignored inputs use the content cache and private inputs stay on the caller", async () => {
  const dir = track(repo({ ".gitignore": ".scratch/\n.env\n" }));
  const src = path.join(dir, ".scratch", "input.bin");
  mkdirSync(path.dirname(src));
  const data = Buffer.alloc(5 * 1024 ** 2, 42);
  writeFileSync(src, data);
  writeFileSync(path.join(dir, ".env"), "fixture");
  const ws = await gitSnapshot(dir);
  const result = await workspaceInputs(ws, dir, "node app.mjs .scratch/input.bin .env", { cache: true });
  const sha256 = createHash("sha256").update(data).digest("hex");
  assert.deepEqual([...result.files.values()], [{ sha256, src, size: data.length }]);
  assert.deepEqual(result.links, [{ sha256, path: path.basename(dir) + "/.scratch/input.bin" }]);
  assert.equal(result.tgz, null);
});
