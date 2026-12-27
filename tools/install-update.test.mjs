// install.sh updating an existing install after the repository's history was rewritten (2026-12-21): a plain
// `git pull --ff-only` fails there, so every install cloned before the rewrite stopped updating.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { premise } from "./premise.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd, ...a) => execFileSync("git", ["-c", "init.defaultBranch=main", ...a], { cwd, env, encoding: "utf8" }).trim();
const shot = (work, text, msg) => {
  mkdirSync(path.join(work, "tools"), { recursive: true });
  writeFileSync(path.join(work, "tools", "compute.mjs"), text);
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", msg);
  return git(work, "rev-parse", "HEAD");
};

// install.sh is the Linux and macOS installer (install.ps1 is Windows'), run by a real bash.
const onUnix = premise(process.platform === "darwin" ? "os=darwin,bash" : "os=linux,bash", import.meta.url);

onUnix.gate(test)("an install cloned before a history rewrite follows the rewrite and keeps its old tip on a branch", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "install-update-"));
  try {
    const bare = path.join(root, "remote.git"), work = path.join(root, "work"), dir = path.join(root, "install"), bin = path.join(root, "bin");
    git(root, "init", "-q", "--bare", bare);
    git(root, "init", "-q", work);
    const old = shot(work, "// old\n", "before");
    git(work, "push", "-q", bare, "main");
    const install = () => spawnSync("bash", [path.join(repoRoot, "install.sh"), "--repo", `file://${bare}`, "--dir", dir, "--bin-dir", bin, "--no-path"], { env, encoding: "utf8" });
    assert.equal(install().status, 0);
    assert.equal(git(dir, "rev-parse", "HEAD"), old);
    // the rewrite: a history that shares nothing with the old one
    git(work, "checkout", "-q", "--orphan", "rewritten");
    const nu = shot(work, "// rewritten\n", "after");
    git(work, "push", "-q", "--force", bare, "rewritten:main");
    const r = install();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(git(dir, "rev-parse", "HEAD"), nu);
    const kept = git(dir, "for-each-ref", "--format=%(objectname)", "refs/heads/pre-update-*");
    assert.equal(kept, old);
    // local changes are never thrown away: the update stops instead
    git(work, "checkout", "-q", "--orphan", "again");
    shot(work, "// again\n", "again");
    git(work, "push", "-q", "--force", bare, "again:main");
    writeFileSync(path.join(dir, "tools", "compute.mjs"), "// edited by hand\n");
    assert.notEqual(install().status, 0);
    assert.equal(git(dir, "rev-parse", "HEAD"), nu);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A T3 box gets only ~/.local from its server, never the checkout compute was installed from.
onUnix.gate(test)("the installed compute runs from a home that holds nothing but .local", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "install-selfcontained-"));
  try {
    const host = path.join(root, "host"), box = path.join(root, "box"), bin = path.join(host, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    // an older launcher that links elsewhere is replaced, not written through
    writeFileSync(path.join(bin, "compute-cli"), "old\n");
    symlinkSync("compute-cli", path.join(bin, "compute"));
    const r = spawnSync("bash", [path.join(repoRoot, "install.sh"), "--from", repoRoot, "--no-path"], { env: { ...env, HOME: host }, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(path.join(bin, "compute-cli"), "utf8"), "old\n");
    cpSync(path.join(host, ".local"), path.join(box, ".local"), { recursive: true, verbatimSymlinks: true });
    rmSync(host, { recursive: true, force: true });
    const run = spawnSync(path.join(box, ".local", "bin", "compute"), ["--here", "--", "echo", "ran"], { cwd: box, env: { PATH: process.env.PATH, HOME: box }, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /ran/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Both installers, each on its own system.
test("installing into a folder that holds someone's files changes nothing in it", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "install-taken-"));
  try {
    const dir = path.join(root, "mine");
    mkdirSync(path.join(dir, "docs"), { recursive: true });
    writeFileSync(path.join(dir, "docs", "notes.txt"), "mine");
    const from = path.join(root, "from");
    mkdirSync(path.join(from, "tools"), { recursive: true });
    writeFileSync(path.join(from, "tools", "compute.mjs"), "// compute\n");
    const bin = path.join(root, "bin");
    const r = process.platform === "win32"
      ? spawnSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(repoRoot, "install.ps1"), "-From", from, "-Dir", dir, "-BinDir", bin, "-NoPath"], { encoding: "utf8" })
      : spawnSync("bash", [path.join(repoRoot, "install.sh"), "--from", from, "--dir", dir, "--bin-dir", bin, "--no-path"], { env, encoding: "utf8" });
    assert.ok(existsSync(path.join(dir, "docs", "notes.txt")), r.stdout + r.stderr);
    assert.notEqual(r.status, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
