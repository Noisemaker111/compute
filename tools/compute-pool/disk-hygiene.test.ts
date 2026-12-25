// Tests for disk-hygiene: flag parsing, the candidate and protected-name rules, and real temp-dir fixtures (git remotes, linked worktrees,
// live processes) proving each safety invariant: in-use skipped, dirty and unpushed skipped, fresh skipped, protected never entered, and
// only clean stale build output, job dirs, build copies and settled worktrees deleted by --apply.
// @ts-ignore plain .mjs module
import "./test-env.mjs";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, lstatSync, lutimesSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { agentStorageReport, applyCandidates, applyMbxPrune, applyOpenArkAcceptPrune, applyRawCaptures, applyReleasePrune, applyUnpackedFrames, applyWorktreePrune, buildReport, CAPTURE_ACTIVE_GUARD_HOURS, formatReport, inUse, isGhostWorktreeDir, isInside, isPackageStore, type Item, parseArgs, planMbxPrune, planOpenArkAcceptPrune, planRawCaptures, planReleasePrune, planUnpackedFrames, planWorktreePrune, poolCacheReport, protectedWhy, repoState, scan, snapshotProcs } from "./disk-hygiene.ts";
import { premise } from "../premise.mjs";
// @ts-ignore plain .mjs module
import { removeWorktree, settledWorktrees } from "./clean.mjs";
// Test timeouts in this file are hang backstops only: every wait inside ends on an event (exit, line, port, file), and pass/fail comes from those events, never from the clock.

const IS_WIN = process.platform === "win32";
const DAY = 86_400_000;

describe("parseArgs", () => {
  test("dry run by default, 3 days, explicit roots resolved", () => {
    const o = parseArgs(["some/dir"]);
    expect(o).toMatchObject({ apply: false, json: false, minAgeDays: 3 });
    expect(o.roots).toEqual([path.resolve("some/dir")]);
    expect(parseArgs(["--dry-run", "x"]).apply).toBe(false);
  });
  test("refuses ages under a day, keep under 2, capture/accept age under 6h, unknown flags and --apply with --dry-run", () => {
    expect(() => parseArgs(["--min-age-days", "0"])).toThrow(/>= 1/);
    expect(() => parseArgs(["--min-age-days", "abc"])).toThrow();
    expect(() => parseArgs(["--keep", "1"])).toThrow(/>= 2/);
    expect(() => parseArgs(["--keep-captures", "0"])).toThrow(/>= 1/);
    expect(() => parseArgs(["--unpack-age-hours", "0.1"])).toThrow(/>= 0.25/);
    expect(() => parseArgs(["--capture-age-hours", "5.9"])).toThrow(/>= 6/);
    expect(() => parseArgs(["--worktree-age-hours", "0.5"])).toThrow(/>= 1/);
    expect(() => parseArgs(["--mbx-age-hours", "0"])).toThrow(/>= 1/);
    expect(() => parseArgs(["--mbx-budget-gb", "0"])).toThrow(/>= 1/);
    expect(() => parseArgs(["--accept-age-hours", "5"])).toThrow(/>= 6/);
    expect(() => parseArgs(["--force"])).toThrow(/unknown flag/);
    expect(() => parseArgs(["--apply", "--dry-run"])).toThrow(/pick one/);
  });
});

describe("rules", () => {
  test("protected names: weights, saves, toolchains, servers, CAS, releases, cache stores", () => {
    expect(protectedWhy("q.gguf", "/x", false)).toMatch(/weights/);
    expect(protectedWhy("m.SAFETENSORS", "/x", false)).toMatch(/weights/);
    expect(protectedWhy("ark-cas-v1.bin", "/srv/ark/cache", false)).toMatch(/CAS/);
    expect(protectedWhy("ark-cas-v1.bin", "/srv/ark/other", false)).toBeNull();
    expect(protectedWhy("Saved", "/srv/ark/ShooterGame", true)).toMatch(/saves/);
    expect(protectedWhy("Saved", "/srv/ark/Other", true)).toBeNull();
    for (const d of ["calib", "vault", "models", "server", "backups", ".rustup", ".cargo", "releases", "kache", "sccache"]) expect(protectedWhy(d, "/x", true)).not.toBeNull();
    expect(protectedWhy("target", "/x", true)).toBeNull();
    expect(protectedWhy("server", "/x", false)).toBeNull();
  });
  test("package-install trees are recognised and never entered", () => {
    expect(isPackageStore("/p/node_modules", new Set(["vite"]))).toBe(true);
    expect(isPackageStore("/srv/ark/panel-web-nm", new Set([".bin", "vite"]))).toBe(true);
    expect(isPackageStore("/h/.bun/install/cache", new Set(["@babel", "vite@6"]))).toBe(true);
    expect(isPackageStore("/p/.venv", new Set(["pyvenv.cfg", "lib"]))).toBe(true);
    expect(isPackageStore("/h/.gradle", new Set(["caches"]))).toBe(true);
    expect(isPackageStore("/p", new Set(["package.json", "src", "dist"]))).toBe(false);
  });
  test("inUse: a cwd in the project blocks its build output; a command line naming the path blocks it", () => {
    const base = { cwds: [] as string[], held: [] as { pid: number; path: string; how: string }[], cmdlines: [] as { pid: number; cmd: string }[], units: [] as string[], checked: 1, unreadable: 0, method: "" };
    const it = { path: path.resolve("/w/proj/target"), kind: "target" as const };
    expect(inUse(it, base)).toBeNull();
    expect(inUse(it, { ...base, cwds: [path.resolve("/w/proj/src")] })).toMatch(/works in/);
    expect(inUse(it, { ...base, cwds: [path.resolve("/w/other")] })).toBeNull();
    expect(inUse(it, { ...base, held: [{ pid: 7, path: path.resolve("/w/proj/target/debug/app"), how: "exe" }] })).toMatch(/pid 7/);
    expect(inUse(it, { ...base, cmdlines: [{ pid: 9, cmd: `cargo build --target-dir ${path.resolve("/w/proj/target")} -j4` }] })).toMatch(/pid 9/);
    expect(inUse(it, { ...base, cmdlines: [{ pid: 9, cmd: `ls ${path.resolve("/w/proj/target2")}` }] })).toBeNull();
    expect(inUse(it, { ...base, units: [path.resolve("/w/proj/target/release/srv")] })).toMatch(/systemd/);
  });
});

// ---------- real filesystem fixtures ----------

let root = "";
const kids: ChildProcess[] = [];
const P = (...p: string[]) => path.join(root, ...p);
const file = (p: string, body = "x".repeat(4096)) => {
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, body);
};
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd: string, ...a: string[]) => {
  const r = spawnSync("git", a, { cwd, env: gitEnv, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
  return r.stdout;
};
/** Sets every file and dir under p (not following links) to `days` ago, deepest first so dir mtimes stick. */
const age = (p: string, days: number) => {
  const t = new Date(Date.now() - days * DAY);
  const walk = (q: string) => {
    const st = lstatSync(q);
    if (st.isSymbolicLink()) return lutimesSync(q, t, t);
    if (st.isDirectory()) for (const n of readdirSync(q)) walk(path.join(q, n));
    utimesSync(q, t, t);
  };
  walk(p);
};
const byPath = (items: Item[], p: string) => items.find((i) => path.resolve(i.path) === path.resolve(p));
const holdCwd = (cwd: string) => {
  const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e6)"], { cwd, stdio: "ignore" });
  kids.push(c);
  return c;
};

beforeAll(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "disk-hygiene-"));
  // Non-git projects.
  file(P("rust-old", "Cargo.toml"), "[package]");
  file(P("rust-old", "target", "debug", "app.exe"));
  file(P("rust-old", "target", "CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55");
  file(P("rust-fresh", "Cargo.toml"), "[package]");
  file(P("rust-fresh", "target", "debug", "app.exe"));
  file(P("rust-weights", "Cargo.toml"), "[package]");
  file(P("rust-weights", "target", "model.gguf"));
  file(P("web", "package.json"), "{}");
  file(P("web", "dist", "index.js"));
  file(P("web", ".next", "cache", "a.bin"));
  file(P("web", ".turbo", "log.txt"));
  file(P("plain", "build", "notes.md"), "source, not output");
  // Package payload that looks like build output: a renamed node_modules copy, bun's install cache, a pip venv.
  file(P("web-nm", ".bin", "vite"), "#!");
  file(P("web-nm", "vite", "package.json"), "{}");
  file(P("web-nm", "vite", "dist", "index.js"), "pkg");
  file(P(".bun", "install", "cache", "@x", "y@1", "package.json"), "{}");
  file(P(".bun", "install", "cache", "@x", "y@1", "dist", "y.js"), "pkg");
  file(P("py", ".venv", "pyvenv.cfg"), "home=");
  file(P("py", ".venv", "lib", "pkg", "pyproject.toml"), "");
  file(P("py", ".venv", "lib", "pkg", "build", "mod.py"), "pkg");
  file(P("held", "Cargo.toml"), "[package]");
  file(P("held", "target", "debug", "app.exe"));
  // Protected trees, each hiding a would-be candidate.
  for (const d of [["vault"], ["models"], ["calib"], ["server"], ["backups"], [".rustup"], [".cargo"], ["releases", "v6"], ["ShooterGame", "Saved"], ["kache"]]) {
    file(P(...d, "proj", "Cargo.toml"), "[package]");
    file(P(...d, "proj", "target", "big.bin"));
  }
  file(P("cache", "ark-cas-v1.bin"));
  // Build copies and pool job dirs.
  file(P("srv", "dev-build-wt-0001", "target", "debug", "x.rlib"));
  file(P("srv", "dev-build-wt-0002", "target", "debug", "x.rlib"));
  file(P("srv", "dev-build-wt-0002", "server", "keep.txt"));
  file(P("srv", "dev-build-wt-git", ".git", "HEAD"), "ref: refs/heads/main\n");
  file(P("srv", "dev-build", "target", "debug", "x.rlib"));
  file(P("srv", "dev-build", "target", "CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55");
  file(P("srv", "dev-build", "untagged", "target", "x.bin")); // no marker, no CACHEDIR.TAG: not provably cargo output
  file(P(".compute-worker", "work", "job-old", "out.txt"));
  file(P(".compute-worker", "work", "job-new", "out.txt"));
  file(P(".compute-worker", "work", "job-held", "sub", "out.txt"));
  // A link inside build output pointing at a file outside it: deleting the output must leave the outside file alone.
  file(P("outside-keep", "precious.txt"), "do not delete");
  symlinkSync(P("outside-keep"), P("rust-old", "target", "link-out"), IS_WIN ? "junction" : "dir");

  // Git: a bare remote, a clean pushed main checkout, a dirty one, and linked worktrees in every state.
  git(root, "init", "-q", "--bare", "-b", "main", "remote.git");
  git(root, "clone", "-q", P("remote.git"), "repo");
  file(P("repo", ".gitignore"), "target/\nnode_modules/\n*.weights\n");
  file(P("repo", "src", "models", "Foo.java"), "class Foo {} // tracked source in a dir named models/");
  file(P("repo", "Cargo.toml"), P("web-nm", "vite", "dist", "index.js"), P(".bun", "install", "cache", "@x", "y@1", "dist", "y.js"), P("py", ".venv", "lib", "pkg", "build", "mod.py"), "[package]");
  file(P("repo", "build", "tracked.txt"), "tracked on purpose");
  git(P("repo"), "add", "-A");
  git(P("repo"), "commit", "-qm", "init");
  git(P("repo"), "push", "-q", "origin", "main");
  file(P("repo", "target", "debug", "app.exe"));
  for (const wt of ["wt-settled", "wt-dirty", "wt-unpushed", "wt-fresh", "wt-assets"]) {
    git(P("repo"), "worktree", "add", "-q", "-b", wt, P("wts", wt));
    git(P("wts", wt), "push", "-q", "origin", wt);
    file(P("wts", wt, "target", "debug", "app.exe"));
  }
  file(P("wts", "wt-dirty", "untracked.txt"), "unsaved work");
  file(P("wts", "wt-settled", "node_modules", "pw", "server", "index.js")); // ignored package code named server/: not a game server
  file(P("wts", "wt-assets", "src", "models", "big.weights")); // ignored file in a protected-named dir: a real local asset
  file(P("wts", "wt-unpushed", "new.rs"), "fn main() {}");
  git(P("wts", "wt-unpushed"), "add", "-A");
  git(P("wts", "wt-unpushed"), "commit", "-qm", "local only");
  git(root, "clone", "-q", P("remote.git"), "dirty-repo");
  file(P("dirty-repo", "target", "debug", "app.exe"));
  file(P("dirty-repo", "Cargo.toml"), "[package] # edited, not committed");

  age(root, 10);
  // Fresh: modified just now.
  file(P("rust-fresh", "target", "debug", "app.exe"));
  file(P(".compute-worker", "work", "job-new", "out.txt"));
  file(P("wts", "wt-fresh", "src.rs"), "x");
  git(P("wts", "wt-fresh"), "add", "-A");
  git(P("wts", "wt-fresh"), "commit", "-qm", "fresh");
  git(P("wts", "wt-fresh"), "push", "-q", "origin", "wt-fresh");
  age(P("wts", "wt-fresh", "target"), 10);
}, 60_000);

afterAll(() => {
  for (const k of kids) k.kill();
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

describe("scan + apply on real fixtures", () => {
  test("classifies every fixture, then --apply deletes only the safe ones", async () => {
    // A live process holding `held/` (its project) must block held/target: Linux sees the cwd, Windows sees the command line.
    const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e6)", P("held", "target")], { cwd: P("held"), stdio: "ignore" });
    kids.push(holder);
    const lateHolder = holdCwd(P(".compute-worker", "work", "job-held", "sub"));
    await new Promise((r) => setTimeout(r, 300)); // let both processes register with the OS before the snapshot
    const o = parseArgs(["--min-age-days", "3", root]);
    const snap = snapshotProcs();
    // job-held's holder is hidden from this snapshot to prove the apply-time re-check catches a process that appeared after the scan.
    const ctx = scan(o, { ...snap, cwds: snap.cwds.filter((c) => !isInside(c, P(".compute-worker"))), cmdlines: snap.cmdlines.filter((c) => c.pid !== lateHolder.pid), held: snap.held.filter((h) => h.pid !== lateHolder.pid) });
    const cand = (p: string) => byPath(ctx.candidates, p);
    const skip = (p: string) => byPath(ctx.skipped, p);

    // Reclaimed: clean stale build output, job dirs, build copies, a settled worktree, ignored target/ in a clean pushed repo.
    for (const p of [P("rust-old", "target"), P("web", "dist"), P("web", ".next", "cache"), P("web", ".turbo"), P("srv", "dev-build-wt-0001"), P(".compute-worker", "work", "job-old"), P(".compute-worker", "work", "job-held"), P("wts", "wt-settled"), P("repo", "target"), P("wts", "wt-fresh", "target"), P("srv", "dev-build", "target")])
      expect(cand(p), `${p}: ${byPath(ctx.skipped, p)?.reason}`).toBeDefined();
    expect(cand(P("wts", "wt-settled"))!.kind).toBe("worktree");
    expect(skip(P("wts", "wt-assets"))?.reason).toMatch(/model weights: .*models.*holds untracked big\.weights/);
    expect(cand(P("wts", "wt-assets", "target"))).toBeDefined();
    expect(cand(P("rust-old", "target"))!.bytes).toBeGreaterThan(0);

    // Invariant 1: in use.
    expect(skip(P("held", "target"))?.reason).toMatch(IS_WIN ? /command line/ : /works in|holds|command line/);
    // Invariant 2: dirty / untracked / unpushed.
    expect(skip(P("wts", "wt-dirty", "target"))?.reason).toMatch(/uncommitted/);
    expect(skip(P("wts", "wt-unpushed", "target"))?.reason).toMatch(/unpushed/);
    expect(skip(P("dirty-repo", "target"))?.reason).toMatch(/uncommitted/);
    expect(skip(P("dirty-repo", "target"))?.measured).toBe(false); // git blocked it before any walk (--sizes would measure it)
    expect(cand(P("wts", "wt-dirty")) ?? cand(P("wts", "wt-unpushed"))).toBeUndefined();
    // Invariant 3: modified within min age.
    expect(skip(P("rust-fresh", "target"))?.reason).toMatch(/modified/);
    expect(skip(P(".compute-worker", "work", "job-new"))?.reason).toMatch(/modified/);
    expect(skip(P("wts", "wt-fresh"))?.reason).toMatch(/modified/);
    // Invariant 4: protected contents and protected trees.
    expect(skip(P("rust-weights", "target"))?.reason).toMatch(/protected model weights/);
    expect(skip(P("srv", "dev-build-wt-0002"))?.reason).toMatch(/protected live game server/);
    expect(skip(P("repo", "build"))?.reason).toMatch(/tracked/);
    const prot = ctx.protected.map((p) => path.resolve(p.path));
    for (const d of ["vault", "models", "calib", "server", "backups", ".rustup", ".cargo", "releases", path.join("ShooterGame", "Saved"), "kache"]) expect(prot).toContain(P(d));
    const all = [...ctx.candidates, ...ctx.skipped].map((i) => path.resolve(i.path));
    for (const d of ["vault", "models", "calib", "server", "backups", ".rustup", ".cargo", "releases", "ShooterGame", "kache"]) expect(all.some((p) => isInside(p, P(d)))).toBe(false);
    // Not candidates at all: plain source build/, a dev-build copy that has .git, the root itself.
    expect(byPath([...ctx.candidates, ...ctx.skipped], P("plain", "build"))).toBeUndefined();
    for (const p of [P("web-nm", "vite", "dist"), P(".bun", "install", "cache", "@x", "y@1", "dist"), P("py", ".venv", "lib", "pkg", "build")])
      expect(byPath([...ctx.candidates, ...ctx.skipped], p)).toBeUndefined();
    expect(byPath([...ctx.candidates, ...ctx.skipped], P("srv", "dev-build-wt-git"))).toBeUndefined();
    expect(byPath([...ctx.candidates, ...ctx.skipped], P("srv", "dev-build", "untagged", "target"))).toBeUndefined();

    const report = formatReport(buildReport(o, ctx, []));
    expect(report).toMatch(/Reclaimable: .* GB in 12 path/);
    expect(report).toMatch(/Dry run: nothing was deleted/);
    // The dry run deleted nothing.
    for (const c of ctx.candidates) expect(existsSync(c.path)).toBe(true);

    // --apply: the late holder must make job-held fail; everything else goes, outside files and protected trees stay.
    const res = applyCandidates(ctx.candidates, { ...o, apply: true });
    const failed = res.failed.map((f) => path.resolve(f.path));
    expect(failed).toEqual([P(".compute-worker", "work", "job-held")]);
    expect(res.failed[0].reason).toMatch(/in use|works in|holds/);
    expect(existsSync(P(".compute-worker", "work", "job-held", "sub", "out.txt"))).toBe(true);
    expect(res.deleted.length).toBe(11);
    for (const d of res.deleted) expect(existsSync(d.path), d.path).toBe(false);
    expect(res.expectedBytes).toBeGreaterThan(0);
    expect(readdirSync(root).some((n) => n.includes(".disk-hygiene-"))).toBe(false);
    // The settled worktree was removed through git (metadata pruned), its branch is still on the remote.
    expect(git(P("repo"), "worktree", "list")).not.toContain("wt-settled");
    expect(git(P("repo"), "ls-remote", "origin", "wt-settled")).toContain("refs/heads/wt-settled");
    // Everything that must survive did.
    for (const p of [P("outside-keep", "precious.txt"), P("rust-fresh", "target", "debug", "app.exe"), P("rust-weights", "target", "model.gguf"), P("held", "target", "debug", "app.exe"), P("wts", "wt-dirty", "untracked.txt"), P("wts", "wt-unpushed", "new.rs"), P("dirty-repo", "target", "debug", "app.exe"), P("repo", "build", "tracked.txt"), P("srv", "dev-build-wt-0002", "server", "keep.txt"), P("cache", "ark-cas-v1.bin"), P("vault", "proj", "target", "big.bin"), P("releases", "v6", "proj", "target", "big.bin"), P("ShooterGame", "Saved", "proj", "target", "big.bin"), P("kache", "proj", "target", "big.bin"), P(".compute-worker", "work", "job-new", "out.txt"), P("plain", "build", "notes.md"), P("repo", "Cargo.toml"), P("wts", "wt-assets", "src", "models", "big.weights")])
      expect(existsSync(p), p).toBe(true);
  }, 60_000);

  test("apply re-checks: a path written after the scan is left alone", () => {
    file(P("late", "Cargo.toml"), "[package]");
    file(P("late", "target", "a.bin"));
    age(P("late"), 10);
    const o = parseArgs(["--min-age-days", "3", P("late")]);
    const snap = { cwds: [], held: [], cmdlines: [], units: [], checked: 0, unreadable: 0, method: "test" };
    const ctx = scan(o, snap);
    expect(ctx.candidates.map((c) => path.resolve(c.path))).toEqual([P("late", "target")]);
    file(P("late", "target", "b.bin"));
    const res = applyCandidates(ctx.candidates, { ...o, apply: true }, snap);
    expect(res.deleted.length).toBe(0);
    expect(res.failed[0].reason).toMatch(/changed since scan: modified/);
    expect(existsSync(P("late", "target", "a.bin"))).toBe(true);
  });

  test("regression: sibling file sorting before '/' (Target.java before target/) never hides tracked files inside target/", () => {
    const bare = P("bare-prefix.git");
    git(root, "init", "--bare", bare);
    const repo = P("prefix-repo");
    git(root, "init", repo);
    git(repo, "config", "user.email", "t@t");
    git(repo, "config", "user.name", "t");
    file(path.join(repo, "tools", "cli", "Target.java"), "class Target {}");
    file(path.join(repo, "tools", "cli", "target", "TargetFabric.java"), "class TargetFabric {}");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "init");
    git(repo, "remote", "add", "origin", bare);
    git(repo, "push", "-u", "origin", "HEAD");
    age(repo, 10);

    const o = parseArgs(["--min-age-days", "3", repo]);
    const snap = { cwds: [], held: [], cmdlines: [], units: [], checked: 0, unreadable: 0, method: "test" };
    const ctx = scan(o, snap);
    expect(ctx.candidates).toEqual([]);
    const skipped = byPath(ctx.skipped, path.join(repo, "tools", "cli", "target"));
    expect(skipped?.reason).toMatch(/tracked by git/);
  });

  test("compute-pool wt/ accounting: poolCacheReport tallies slots/repos/busy/clean & stores; explicit wt/ scan reaps only stale clean unlocked slots", () => {
    const pool = P("pool-cache");
    const wt = path.join(pool, "wt");
    // Repo A: slot 0 stale & clean (reclaimable), slot 1 busy (must skip), slot 2 fresh & clean (must skip)
    file(path.join(wt, "repo-a-1234", "0", "src", "lib.rs"), "a".repeat(8192));
    file(path.join(wt, "repo-a-1234", "0.state"), "clean deadbeef\n");
    file(path.join(wt, "repo-a-1234", "0.gitconfig"), "[core]\n");
    file(path.join(wt, "repo-a-1234", "0.lock"), "");
    file(path.join(wt, "repo-a-1234", "1", "src", "lib.rs"), "b".repeat(4096));
    file(path.join(wt, "repo-a-1234", "1.state"), "busy cj-live1\n");
    file(path.join(wt, "repo-a-1234", "1.lock"), "");
    file(path.join(wt, "repo-a-1234", "2", "src", "lib.rs"), "c".repeat(4096));
    file(path.join(wt, "repo-a-1234", "2.state"), "clean cafebabe\n");
    // Shared pool stores
    file(path.join(pool, "cargo-target", "repo-a", "debug", "app.rlib"), "d".repeat(16384));
    file(path.join(pool, "deps", "abc123", "pkg.js"), "e".repeat(4096));
    age(path.join(wt, "repo-a-1234", "0"), 10);
    age(path.join(wt, "repo-a-1234", "1"), 10);

    const caches = poolCacheReport(pool);
    const wtRow = caches.find((c) => c.name === "compute-pool wt/");
    const storeRow = caches.find((c) => c.name === "compute-pool store");
    expect(wtRow).toBeDefined();
    expect(wtRow!.bytes).toBeGreaterThanOrEqual(16384);
    expect(wtRow!.gc).toContain("3 slot(s) across 1 repo(s) (1 busy, 2 clean");
    expect(wtRow!.gc).toContain("repo-a-1234");
    expect(storeRow).toBeDefined();
    expect(storeRow!.gc).toContain("cargo-target");
    expect(storeRow!.gc).toContain("deps");

    // Explicit scan of wt/: slot 0 is a reclaimable wt-slot; slot 1 (busy) and slot 2 (fresh) are skipped.
    const snap = { cwds: [], held: [], cmdlines: [], units: [], checked: 0, unreadable: 0, method: "test" };
    const o = parseArgs(["--min-age-days", "3", wt]);
    const ctx = scan(o, snap);
    expect(ctx.candidates.map((c) => [c.kind, path.basename(c.path)])).toEqual([["wt-slot", "0"]]);
    expect(byPath(ctx.skipped, path.join(wt, "repo-a-1234", "1"))?.reason).toMatch(/not clean/);
    expect(byPath(ctx.skipped, path.join(wt, "repo-a-1234", "2"))?.reason).toMatch(/modified/);

    // Lock held by a process also blocks slot 0 even if clean and stale.
    const lockedSnap = { ...snap, held: [{ pid: 42, path: path.join(wt, "repo-a-1234", "0.lock"), how: "open file" }] };
    const lockedCtx = scan(o, lockedSnap);
    expect(lockedCtx.candidates).toEqual([]);
    expect(byPath(lockedCtx.skipped, path.join(wt, "repo-a-1234", "0"))?.reason).toMatch(/pid 42/);

    // --apply removes slot 0 and its .state/.gitconfig sidecars, preserving slot 1 & 2.
    const res = applyCandidates(ctx.candidates, { ...o, apply: true }, snap);
    expect(res.deleted.length).toBe(1);
    expect(existsSync(path.join(wt, "repo-a-1234", "0"))).toBe(false);
    expect(existsSync(path.join(wt, "repo-a-1234", "0.state"))).toBe(false);
    expect(existsSync(path.join(wt, "repo-a-1234", "0.gitconfig"))).toBe(false);
    expect(existsSync(path.join(wt, "repo-a-1234", "1", "src", "lib.rs"))).toBe(true);
    expect(existsSync(path.join(wt, "repo-a-1234", "2", "src", "lib.rs"))).toBe(true);
  });
});

describe("release retention and unpacked perf-loop frames", () => {
  test("keeps newest 2, live launcher, running process, and transitive runtime.txt targets; unlinks junctions without touching target", () => {
    const base = mkdtempSync(path.join(os.tmpdir(), "disk-hygiene-rel-"));
    try {
      const ct3 = path.join(base, "CustomT3", "releases");
      const sharedNm = path.join(base, "t3code-nm");
      file(path.join(sharedNm, "pkg.txt"), "keep-me-forever");
      const mkCt3 = (name: string, opts: { rt?: string; exe?: string; linkNm?: boolean } = {}) => {
        const d = path.join(ct3, name);
        file(path.join(d, "app.js"), "x".repeat(1024));
        if (opts.exe) file(path.join(d, "Custom T3.exe"), opts.exe);
        if (opts.rt) file(path.join(d, "runtime.txt"), path.join(ct3, opts.rt, "runtime"));
        if (opts.linkNm) symlinkSync(sharedNm, path.join(d, "node_modules"), IS_WIN ? "junction" : "dir");
        return d;
      };
      mkCt3("20261222-030000", { rt: "20261218-150000", exe: "live-bytes", linkNm: true }); // newest 1 + live
      mkCt3("20261222-020000", { rt: "20261218-150000", linkNm: true }); // newest 2 (rollback)
      const oldProc = mkCt3("20261220-010000", { linkNm: true }); // running proc keeps it
      const oldDead = mkCt3("20261219-010000", { linkNm: true }); // must remove, junction target must survive
      mkCt3("20261218-150000", { linkNm: true }); // shared runtime target of newest 1+2
      file(path.join(ct3, "20261218-150000", "runtime", "electron.exe"), "bin");
      const desktopExe = path.join(base, "T3 Code.exe");
      file(desktopExe, "live-bytes");

      const plan = planReleasePrune({
        ct3Root: ct3,
        keep: 2,
        desktopExe,
        procText: oldProc.toLowerCase(),
      });
      const keptNames = plan.keep.map((k) => path.basename(k.path)).sort();
      const remNames = plan.remove.map((r) => path.basename(r.path)).sort();
      expect(keptNames).toEqual([
        "20261218-150000",
        "20261220-010000",
        "20261222-020000",
        "20261222-030000",
      ]);
      expect(remNames).toEqual(["20261219-010000"]);

      const res = applyReleasePrune(plan, { apply: true });
      expect(res.removed.length).toBe(1);
      expect(res.failed).toEqual([]);
      expect(existsSync(oldDead)).toBe(false);
      expect(existsSync(path.join(sharedNm, "pkg.txt"))).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("unpacked perf-loop frames: selects only stale .zip/.zip.xml with sibling .rdc; never touches .rdc, fresh files, or orphans", () => {
    const sess = mkdtempSync(path.join(os.tmpdir(), "disk-hygiene-rdc-"));
    try {
      const now = Date.now();
      const oldMs = new Date(now - 5 * 3_600_000);
      const s1 = path.join(sess, "hd-fon");
      const rdc = path.join(s1, "home.rdc");
      const zipOld = path.join(s1, "home.zip");
      const xmlOld = path.join(s1, "home.zip.xml");
      const zipFresh = path.join(s1, "jungle.zip");
      const rdcFresh = path.join(s1, "jungle.rdc");
      const zipOrphan = path.join(s1, "orphan.zip");
      file(rdc, "raw-capture");
      file(zipOld, "unpacked-zip");
      file(xmlOld, "unpacked-xml");
      file(rdcFresh, "raw-capture-2");
      file(zipFresh, "fresh-zip");
      file(zipOrphan, "no-rdc-beside-me");
      for (const p of [rdc, zipOld, xmlOld, zipOrphan]) utimesSync(p, oldMs, oldMs);

      const items = planUnpackedFrames(sess, { now, minAgeHours: 2 });
      expect(items.map((i) => path.basename(i.path)).sort()).toEqual(["home.zip", "home.zip.xml"]);
      const res = applyUnpackedFrames(items, { apply: true, now, minAgeHours: 2 });
      expect(res.removed.length).toBe(2);
      expect(res.failed).toEqual([]);
      for (const keep of [rdc, rdcFresh, zipFresh, zipOrphan]) expect(existsSync(keep), keep).toBe(true);
      for (const gone of [zipOld, xmlOld]) expect(existsSync(gone), gone).toBe(false);
    } finally {
      rmSync(sess, { recursive: true, force: true });
    }
  });

  test("raw perf-loop captures: keeps newest N capture sessions, window age, and hard 6h guard; prunes only .rdc from stale excess sessions", () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "disk-hygiene-cap-"));
    const sess = path.join(home, ".openark", "perf-loop", "sessions");
    try {
      const now = Date.now();
      const setAgeH = (p: string, h: number) => {
        const t = new Date(now - h * 3_600_000);
        utimesSync(p, t, t);
      };
      const mkSess = (name: string, ageH: number, rdcNames: string[], extraAgeH?: number) => {
        const d = path.join(sess, name);
        file(path.join(d, "summary.json"), "{}");
        setAgeH(path.join(d, "summary.json"), extraAgeH ?? ageH);
        for (const n of rdcNames) {
          const p = path.join(d, n);
          file(p, "r".repeat(2048));
          setAgeH(p, ageH);
        }
        setAgeH(d, extraAgeH ?? ageH);
        return d;
      };

      // Metrics-only fresh sessions must NOT consume keepNewest capture-session slots.
      for (let i = 0; i < 4; i++) mkSess(`metrics-${i}`, 0.5 + i * 0.1, []);
      // Active session: .rdc is 72h old, but summary.json was touched 2h ago -> hard 6h guard protects it.
      const activeMixed = mkSess("active-mixed", 72, ["frame.rdc"], 2);
      // Capture sessions within 48h (10h, 20h, 30h) -> kept under default 48h, newest 2 also kept.
      const s10 = mkSess("cap-10h", 10, ["a.rdc"]);
      const s30 = mkSess("cap-30h", 30, ["b.rdc"]);
      // Stale capture sessions (>48h) beyond newest 2 capture sessions (active-mixed + cap-10h).
      const s60 = mkSess("cap-60h", 60, ["c1.rdc", "c2.rdc"]);
      const s80 = mkSess("cap-80h", 80, ["d.rdc"]);
      // Held by a process -> skipped even though stale and outside newest 2.
      const s90 = mkSess("cap-90h-held", 90, ["e.rdc"]);

      const snap = {
        cwds: [], held: [], units: [], checked: 1, unreadable: 0, method: "test",
        cmdlines: [{ pid: 77, cmd: `renderdoccmd convert ${path.join(s90, "e.rdc")}` }],
      };

      // Default 48h, keepNewest=2: active-mixed (2h) + cap-10h (10h) are newest 2; cap-30h is within 48h;
      // cap-90h-held is in use; only cap-60h (2 files) and cap-80h (1 file) are reclaimable.
      const plan48 = planRawCaptures(sess, { now, keepNewest: 2, minAgeHours: 48, snap });
      expect(plan48.remove.map((i) => path.basename(i.path)).sort()).toEqual(["c1.rdc", "c2.rdc", "d.rdc"]);
      expect(plan48.reclaimableBytes).toBe(3 * 2048);
      expect(plan48.totalRdcBytes).toBe(7 * 2048);
      expect(plan48.keep.find((k) => k.name === "active-mixed")?.keepReasons?.join(", ")).toMatch(/6 h guard/);
      expect(plan48.keep.find((k) => k.name === "cap-30h")?.keepReasons?.join(", ")).toMatch(/48 h/);
      expect(plan48.keep.find((k) => k.name === "cap-90h-held")?.keepReasons?.join(", ")).toMatch(/in use/);

      // Emergency 24h mode: cap-30h becomes eligible too; active-mixed stays protected even if caller asks for 1h.
      const plan24 = planRawCaptures(sess, { now, keepNewest: 2, minAgeHours: 24, snap });
      expect(plan24.remove.map((i) => path.basename(i.path)).sort()).toEqual(["b.rdc", "c1.rdc", "c2.rdc", "d.rdc"]);
      const planFloor = planRawCaptures(sess, { now, keepNewest: 1, minAgeHours: 1, activeGuardHours: 0, snap });
      expect(planFloor.activeGuardHours).toBe(CAPTURE_ACTIVE_GUARD_HOURS);
      expect(planFloor.minAgeHours).toBe(CAPTURE_ACTIVE_GUARD_HOURS);
      expect(planFloor.remove.some((i) => isInside(i.path, activeMixed))).toBe(false);

      // Dry-run applies nothing.
      const dry = applyRawCaptures(plan48.remove, { apply: false, now, keepNewest: 2, minAgeHours: 48, sessionsRoot: sess, snap });
      expect(dry.removed).toEqual([]);
      expect(existsSync(path.join(s60, "c1.rdc"))).toBe(true);

      // Real apply removes both c1.rdc & c2.rdc in cap-60h (despite dir mtime bump after deleting c1.rdc)
      // and d.rdc in cap-80h, while preserving summary.json and every kept/held session.
      const res = applyRawCaptures(plan48.remove, { apply: true, now, keepNewest: 2, minAgeHours: 48, sessionsRoot: sess, snap });
      expect(res.removed.map((i) => path.basename(i.path)).sort()).toEqual(["c1.rdc", "c2.rdc", "d.rdc"]);
      expect(res.failed).toEqual([]);
      for (const gone of [path.join(s60, "c1.rdc"), path.join(s60, "c2.rdc"), path.join(s80, "d.rdc")]) {
        expect(existsSync(gone), gone).toBe(false);
      }
      for (const keep of [
        path.join(s60, "summary.json"),
        path.join(s80, "summary.json"),
        path.join(activeMixed, "frame.rdc"),
        path.join(s10, "a.rdc"),
        path.join(s30, "b.rdc"),
        path.join(s90, "e.rdc"),
      ]) {
        expect(existsSync(keep), keep).toBe(true);
      }

      // Apply-time re-check refuses a file whose session was touched after scan.
      const late = mkSess("cap-late", 70, ["late.rdc"]);
      const latePlan = planRawCaptures(sess, { now, keepNewest: 2, minAgeHours: 48, snap });
      const lateItem = latePlan.remove.find((i) => path.basename(i.path) === "late.rdc")!;
      expect(lateItem).toBeDefined();
      file(path.join(late, "alive.log"), "perf-loop still writing");
      const lateRes = applyRawCaptures([lateItem], { apply: true, now, keepNewest: 2, minAgeHours: 48, sessionsRoot: sess, snap });
      expect(lateRes.removed).toEqual([]);
      expect(lateRes.failed[0].reason).toMatch(/modified|eligible|active/);
      expect(existsSync(lateItem.path)).toBe(true);

      // agentStorageReport surfaces raw .rdc totals, reclaimable amount, bloat flag, and --prune-captures guidance.
      const reportRows = agentStorageReport("", home, false, now, 1024);
      const perfRow = reportRows.find((r) => r.name === "perf-loop sessions");
      expect(perfRow).toBeDefined();
      expect(perfRow!.gc).toMatch(/\.rdc captures in \d+ session\(s\)/);
      expect(perfRow!.gc).toMatch(/RAW \.rdc BLOAT/);
      expect(perfRow!.gc).toMatch(/--prune-captures/);
      const rep = buildReport(parseArgs(["--prune-captures"]), { cutoffMs: now, now, sizes: false, snap, candidates: [], skipped: [], protected: [], roots: [] }, reportRows);
      rep.captures = { ...plan48, totalRdcBytes: 12 * 2 ** 30 };
      expect(formatReport(rep)).toMatch(/Raw perf-loop captures \(\.rdc\): 12\.00 GB.*RAW \.rdc BLOAT/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("worktree, mbx, and OpenARK-accept targeted retention", () => {
  test("worktree prune: recognizes patch-equivalent door landings, reaps settled (>24h) and ghost shells, keeps active/fresh/protected/dirty", () => {
    const base = mkdtempSync(path.join(os.tmpdir(), "disk-hygiene-wt-"));
    try {
      const bare = path.join(base, "remote.git");
      const mainRepo = path.join(base, "repo");
      const wtRoot = path.join(base, "worktrees", "repo");
      git(base, "init", "-q", "--bare", "-b", "main", bare);
      git(base, "clone", "-q", bare, mainRepo);
      file(path.join(mainRepo, ".gitignore"), "target/\nnode_modules/\ndata/\n");
      file(path.join(mainRepo, "a.txt"), "v1\n");
      git(mainRepo, "add", "-A");
      git(mainRepo, "commit", "-qm", "init");
      git(mainRepo, "push", "-q", "origin", "main");

      // wt-rebased: unpushed branch whose commit was cherry-picked onto origin/main (door rebase landing!). The others are clean on
      // trunk: wt-active has an active thread, wt-protected's branch is in the protect set, wt-fresh-settled was settled 2h ago
      // (<24h), and wt-database holds a just-written database in an ignored folder.
      const wRebased = path.join(wtRoot, "wt-rebased");
      const wActive = path.join(wtRoot, "wt-active");
      const wProt = path.join(wtRoot, "wt-protected");
      const wFresh = path.join(wtRoot, "wt-fresh-settled");
      const wData = path.join(wtRoot, "wt-database");
      for (const [br, dir] of [["t3/rebased", wRebased], ["t3/active", wActive], ["hq/parked", wProt], ["t3/fresh", wFresh], ["t3/data", wData]]) {
        git(mainRepo, "worktree", "add", "-q", "-b", br, dir);
        file(path.join(dir, "node_modules", "pkg", "index.js"), "x".repeat(2048));
      }
      file(path.join(wData, "data", "deep", "app.sqlite"), "d");
      // Make a commit on wt-rebased, then land a patch-equivalent commit on origin/main (different SHA, local branch NOT pushed!)
      file(path.join(wRebased, "feat.txt"), "hello\n");
      git(wRebased, "add", "-A");
      git(wRebased, "commit", "-qm", "feat");
      file(path.join(mainRepo, "other.txt"), "trunk moved\n");
      git(mainRepo, "add", "-A");
      git(mainRepo, "commit", "-qm", "trunk moved");
      file(path.join(mainRepo, "feat.txt"), "hello\n");
      git(mainRepo, "add", "-A");
      git(mainRepo, "commit", "-qm", "feat (rebased by door)");
      git(mainRepo, "push", "-q", "origin", "main");
      git(mainRepo, "fetch", "-q", "origin");

      // Patch-equivalent check must clear unpushed!
      const stRebased = repoState(wRebased);
      expect(stRebased.unpushed).toBe(0);
      expect(stRebased.onTrunk).toBe(true);

      // Detached ghost shell (no .git, only node_modules + target) and an aborted .removing-* dir
      const ghost = path.join(wtRoot, "t3-ghost-shell");
      file(path.join(ghost, "node_modules", "x", "a.js"), "g".repeat(1024));
      file(path.join(ghost, "target", "debug", "a.rlib"), "t".repeat(1024));
      const removing = path.join(wtRoot, "t3-dead.removing-abc123");
      file(path.join(removing, "README.md"), "aborted");
      // Non-ghost scratch folder must NOT be flagged
      const scratch = path.join(wtRoot, "ettin-page-shots");
      file(path.join(scratch, "shot.png"), "png");
      expect(isGhostWorktreeDir(ghost)).toBe(true);
      expect(isGhostWorktreeDir(removing)).toBe(true);
      expect(isGhostWorktreeDir(scratch)).toBe(false);

      const now = Date.now();
      const H = 3_600_000;
      const oldDate = new Date(now - 5 * H);
      for (const p of [ghost, removing, wRebased]) utimesSync(p, oldDate, oldDate);

      const threads = [
        { path: wRebased, branch: "t3/rebased", archived: false, settled: true, snoozed: false, pinned: false, quietMs: 30 * H, settledMs: 30 * H },
        { path: wActive, branch: "t3/active", archived: false, settled: false, snoozed: false, pinned: false, quietMs: 50 * H, settledMs: null },
        { path: wProt, branch: "hq/parked", archived: true, settled: true, snoozed: false, pinned: false, quietMs: 50 * H, settledMs: 50 * H },
        { path: wFresh, branch: "t3/fresh", archived: false, settled: true, snoozed: false, pinned: false, quietMs: 2 * H, settledMs: 2 * H },
        { path: wData, branch: "t3/data", archived: false, settled: true, snoozed: false, pinned: false, quietMs: 30 * H, settledMs: 30 * H },
      ];
      const snap = { cwds: [], held: [], cmdlines: [], units: [], checked: 0, unreadable: 0, method: "test" };
      const plan = planWorktreePrune(wtRoot, { now, minAgeHours: 24, snap, threads, protect: new Set(["hq/parked"]) });
      expect(plan.candidates.map((c) => path.basename(c.path)).sort()).toEqual(["t3-dead.removing-abc123", "t3-ghost-shell", "wt-rebased"]);
      expect(plan.skipped.find((s) => path.basename(s.path) === "wt-active")?.reason).toMatch(/active/);
      expect(plan.skipped.find((s) => path.basename(s.path) === "wt-protected")?.reason).toMatch(/protected/);
      expect(plan.skipped.find((s) => path.basename(s.path) === "wt-fresh-settled")?.reason).toMatch(/settled under 24 h/);
      expect(plan.skipped.find((s) => path.basename(s.path) === "wt-database")?.reason).toMatch(/database/);

      const res = applyWorktreePrune(plan, { apply: true, now, snap, threads, protect: new Set(["hq/parked"]) });
      expect([res.deleted.length, res.failed]).toEqual([3, []]);
      for (const gone of [wRebased, ghost, removing]) expect(existsSync(gone), gone).toBe(false);
      for (const keep of [wActive, wProt, wFresh, wData, scratch]) expect(existsSync(keep), keep).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }, 60_000);

  test("mbx prune: preserves bin/shims/fresh entries, skips while cargo runs, reaps stale and over-budget cache units", () => {
    const base = mkdtempSync(path.join(os.tmpdir(), "disk-hygiene-mbx-"));
    try {
      const now = Date.now();
      const H = 3_600_000;
      const setAge = (p: string, h: number) => {
        const t = new Date(now - h * H);
        const walk = (q: string) => {
          const st = lstatSync(q);
          if (st.isDirectory()) for (const n of readdirSync(q)) walk(path.join(q, n));
          utimesSync(q, t, t);
        };
        walk(p);
      };
      file(path.join(base, "bin", "mbx.exe"), "bin");
      file(path.join(base, "shims", "cargo.exe"), "shim");
      file(path.join(base, "targets", "v1", "stale-ws", "debug", "a.rlib"), "a".repeat(4096));
      file(path.join(base, "targets", "v1", "mid-ws", "debug", "b.rlib"), "b".repeat(4096));
      file(path.join(base, "targets", "v1", "fresh-ws", "debug", "c.rlib"), "c".repeat(4096));
      file(path.join(base, "incremental", "old-inc", "s.bin"), "d".repeat(2048));
      setAge(path.join(base, "targets", "v1", "stale-ws"), 72);
      setAge(path.join(base, "targets", "v1", "mid-ws"), 10);
      setAge(path.join(base, "targets", "v1", "fresh-ws"), 0.2);
      setAge(path.join(base, "incremental", "old-inc"), 60);

      // Active cargo process blocks all pruning
      const busySnap = { cwds: [], held: [{ pid: 99, path: "C:\\Users\\me\\.cargo\\bin\\cargo.exe", how: "exe" }], cmdlines: [], units: [], checked: 1, unreadable: 0, method: "test" };
      const blocked = planMbxPrune(base, { now, minAgeHours: 48, budgetBytes: 5000, snap: busySnap });
      expect(blocked.blockedBy).toMatch(/cargo\.exe/);
      expect(blocked.remove).toEqual([]);

      // Idle: stale-ws (72h) and old-inc (60h) exceed 48h TTL; mid-ws (10h) exceeds 5000B budget so evicted oldest-first; fresh-ws (<1h) stays!
      const idleSnap = { cwds: [], held: [], cmdlines: [], units: [], checked: 0, unreadable: 0, method: "test" };
      const plan = planMbxPrune(base, { now, minAgeHours: 48, budgetBytes: 5000, snap: idleSnap });
      expect(plan.remove.map((i) => path.basename(i.path)).sort()).toEqual(["mid-ws", "old-inc", "stale-ws"]);
      expect(plan.keep.map((i) => path.basename(i.path))).toEqual(["fresh-ws"]);

      const res = applyMbxPrune(plan, { apply: true, snap: idleSnap });
      expect(res.removed.length).toBe(3);
      expect(res.failed).toEqual([]);
      expect(existsSync(path.join(base, "bin", "mbx.exe"))).toBe(true);
      expect(existsSync(path.join(base, "shims", "cargo.exe"))).toBe(true);
      expect(existsSync(path.join(base, "targets", "v1", "fresh-ws", "debug", "c.rlib"))).toBe(true);
      expect(existsSync(path.join(base, "targets", "v1", "stale-ws"))).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("OpenARK-accept prune: keeps active lease + shared stream-cache, unlinks junction before deleting idle rig-2, cleans temp/crashes/orphans", () => {
    const base = mkdtempSync(path.join(os.tmpdir(), "disk-hygiene-accept-"));
    try {
      const now = Date.now();
      const H = 3_600_000;
      const setAge = (p: string, h: number) => {
        const t = new Date(now - h * H);
        const walk = (q: string) => {
          const st = lstatSync(q);
          if (st.isSymbolicLink()) return;
          if (st.isDirectory()) for (const n of readdirSync(q)) walk(path.join(q, n));
          utimesSync(q, t, t);
        };
        walk(p);
      };
      const streamCache = path.join(base, "stream-cache");
      file(path.join(streamCache, "ark-stream-l2.bin"), "shared-cache-data");

      // rig-1: idle 12h (kept within 7d), holds stale lease tmp + stale Crashes/
      const rig1 = path.join(base, "rig-1");
      file(path.join(rig1, "rig.json"), "{}");
      const tmpLease = path.join(rig1, "lease.json.1234.9999.tmp");
      file(tmpLease, "tmp");
      const crashes = path.join(rig1, "ARK (Stream)", "ShooterGame", "Saved", "Crashes", "dump.dmp");
      file(crashes, "dump");
      setAge(rig1, 12);

      // rig-2: idle 72h (>48h), expired lease, has junction to stream-cache -> must delete rig-2 WITHOUT harming stream-cache!
      const rig2 = path.join(base, "rig-2");
      file(path.join(rig2, "lease.json"), JSON.stringify({ pid: 99999, expires: new Date(now - 24 * H).toISOString() }));
      file(path.join(rig2, "ARK (Stream)", "ShooterGame", "Binaries", "Win64", "ShooterGame.exe"), "bin");
      symlinkSync(streamCache, path.join(rig2, "ARK (Stream)", "ShooterGame", "Binaries", "Win64", "ark-stream-cache"), IS_WIN ? "junction" : "dir");
      setAge(rig2, 72);

      // orphan slot: idle 5h -> removed
      const orphan = path.join(base, "rig-orphan-copy");
      file(path.join(orphan, "junk.bin"), "junk");
      setAge(orphan, 5);

      const snap = { cwds: [], held: [], cmdlines: [], units: [], checked: 0, unreadable: 0, method: "test" };
      const plan = planOpenArkAcceptPrune(base, { now, minAgeHours: 48, snap });
      const remNames = plan.remove.map((i) => path.basename(i.path)).sort();
      expect(remNames).toEqual(["Crashes", "lease.json.1234.9999.tmp", "rig-2", "rig-orphan-copy"]);

      const res = applyOpenArkAcceptPrune(plan, { apply: true, snap });
      expect(res.removed.length).toBe(4);
      expect(res.failed).toEqual([]);
      expect(existsSync(rig2)).toBe(false);
      expect(existsSync(orphan)).toBe(false);
      expect(existsSync(tmpLease)).toBe(false);
      expect(existsSync(path.join(rig1, "ARK (Stream)", "ShooterGame", "Saved", "Crashes"))).toBe(false);
      // Shared stream-cache MUST survive completely untouched!
      expect(existsSync(path.join(streamCache, "ark-stream-l2.bin"))).toBe(true);
      expect(existsSync(path.join(rig1, "rig.json"))).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("compute clean worktrees", () => {
  test("one and two levels deep are each one worktree; subfolders, clones, active and precious ones stay", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "clean-wt-"));
    try {
      const git = (cwd: string, ...a: string[]) => {
        const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", ...a], { cwd, encoding: "utf8" });
        if (r.status) throw new Error(r.stderr);
      };
      const main = path.join(home, "main");
      file(path.join(main, "apps", "a.txt"), "a");
      file(path.join(main, ".gitignore"), "Saved/\ndata/\nmy models/\nnode_modules/\n");
      for (const a of ["init -q", "add -A", "commit -qm a", "update-ref refs/remotes/origin/main HEAD"]) git(main, ...a.split(" "));
      const root = path.join(home, ".t3", "worktrees");
      const [solo, nested, active, saves, database, model] = ["solo", "proj/nested", "proj/active", "proj/saves", "proj/database", "proj/model"].map((n) => path.join(root, n));
      for (const dir of [solo, nested, active, saves, database, model]) git(main, "worktree", "add", "-q", "--detach", dir);
      file(path.join(saves, "Saved", "world.ark"), "w");
      // Git reports only the ignored folder's name, so these must be found inside it. A package's own cache does not count.
      file(path.join(database, "data", "deep", "app.sqlite"), "d");
      file(path.join(model, "my models", "a.gguf"), "m");
      file(path.join(nested, "node_modules", ".vite", "cache.db"), "c");
      file(path.join(nested, "data", "log.txt"), "l");
      mkdirSync(path.join(root, "a-clone", ".git"), { recursive: true });
      const states = new Map([solo, nested, active, saves, database, model].map((d) => [IS_WIN ? d.toLowerCase() : d, d !== active] as const));
      const found = await settledWorktrees(home, [], states);
      expect(found.remove.map((t: { dir: string }) => t.dir).sort()).toEqual([nested, solo].sort());
      expect(found.idle).not.toContain(active);
      for (const tree of found.remove) expect(await removeWorktree(tree)).toBe(true);
      expect([solo, nested, active, saves, database, model].map((d) => existsSync(d))).toEqual([false, false, true, true, true, true]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("live process snapshot", () => {
  // Regression: "-.mount" (the root mount unit) made `systemctl show` fail, so every unit path was silently dropped.
  premise("os=linux,cmd:systemctl", import.meta.url).gate(test)("reads the paths of active systemd units", () => {
    const snap = snapshotProcs();
    expect(snap.units.length).toBeGreaterThan(0);
    expect(snap.units.some((u) => u.startsWith("/usr/") || u.startsWith("/lib/") || u.startsWith("/bin/"))).toBe(true);
  });
});
