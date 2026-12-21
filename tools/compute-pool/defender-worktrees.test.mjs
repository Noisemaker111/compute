import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkExclusions, isWorktreeRoot, outsideWhy, strayWorktrees, worktreeRoots } from "./defender-worktrees.mjs";
import { findWorktrees, finished, keepWhy, offTrunkCommits, summarize } from "./worktree-life.mjs";

test("worktree-life: --reap clears only landed, clean, file-free worktrees whose T3 threads are all archived and quiet", () => {
  const H = 3_600_000;
  const root = "C:\\Users\\me\\.t3\\worktrees\\Projects\\t3-abc";
  const w = (o = {}) => ({ path: `${root}\\game`, branch: "t3/abc", error: null, onTrunk: true, offTrunk: 0, changes: 0, ignored: "", ...o });
  const done = [{ path: `${root}\\tools`, branch: "t3/abc", archived: true, quietMs: 5 * H }]; // thread bound to a sibling repo in the task folder
  assert.equal(keepWhy(w(), done), null);
  assert.match(keepWhy(w({ onTrunk: false, offTrunk: 2 }), done), /2 commit\(s\) not on trunk/);
  assert.match(keepWhy(w({ changes: 3 }), done), /3 uncommitted/);
  assert.match(keepWhy(w({ ignored: "target/" }), done), /holds ignored target\//);
  assert.match(keepWhy(w({ ignored: null }), done), /unknown/);
  assert.match(keepWhy(w({ changes: null }), done), /unknown/);
  assert.match(keepWhy(w({ onTrunk: null, offTrunk: null }), done), /trunk unknown/);
  assert.match(keepWhy(w(), null), /unreadable/, "no T3 state: keep everything");
  // Settled, snoozed or parked (anything not archived) keeps it: the 2026-12-21 cleanup removed 92 settled threads' checkouts.
  assert.match(keepWhy(w(), [{ ...done[0], archived: false }]), /not archived/);
  assert.match(keepWhy(w(), [...done, { path: `${root}\\game`, archived: false, quietMs: 9 * H }]), /not archived/);
  assert.match(keepWhy(w(), [{ ...done[0], quietMs: 0.5 * H }]), /under an hour/);
  assert.match(keepWhy(w(), []), /no T3 thread owns it/, "helpers and ad-hoc worktrees stay");
  // A per-repo worktree is not a task folder: another thread's sibling worktree does not own it.
  const solo = { ...w(), path: "C:\\Users\\me\\.t3\\worktrees\\game\\t3-1" };
  assert.match(keepWhy(solo, [{ path: "C:\\Users\\me\\.t3\\worktrees\\game\\t3-2", archived: true, quietMs: 9 * H }]), /no T3 thread owns it/);
});

test("worktree-life: --reap never selects a parked branch, by the worktree's branch or its thread's", () => {
  const parked = "hq/reload-smooth hq/middle-click t3/tame-phone hq/ko-panel-icons hq/weapon-wheel-equipped hq/chat-prompts hq/wireless-power hq/shrink-gate hq/use-other-inv-fix hq/ettin-page hq/next-move-dialogue next-move-learning hq/check-green pre-push-trunk-only t3/e9967b0a t3/remote-first-placement hq/background-waits hq/idle-session-restart hq/cross-project-delegate hq/land-cross-project t3/fcafd6d8 t3/168f23db hq/old-habits".split(" ");
  const protect = new Set(parked);
  const root = "C:\\Users\\me\\.t3\\worktrees\\Projects\\t3-p";
  for (const b of parked) {
    const clean = { path: `${root}\\game`, branch: b, error: null, onTrunk: true, offTrunk: 0, changes: 0, ignored: "" };
    const archived = [{ path: `${root}\\game`, branch: b, archived: true, quietMs: 1e9 }];
    assert.match(keepWhy(clean, archived, undefined, protect) ?? "SELECTED", /protected/, b);
    assert.match(keepWhy({ ...clean, branch: null }, archived, undefined, protect) ?? "SELECTED", /protected/, `${b} via its thread`);
  }
});

const HOME = "C:\\Users\\me";
const ENV = { USERPROFILE: HOME };

test("defender: worktree roots pass, everything else fails", () => {
  const ok = checkExclusions({ ExclusionPath: [`${HOME}\\.t3\\worktrees`, `${HOME}\\Projects\\game\\.claude\\worktrees`, "%USERPROFILE%\\.t3\\worktrees\\*"] }, HOME, ENV);
  assert.deepEqual(ok.bad, []);
  assert.ok(ok.ok);
  const cases = [
    `${HOME}\\Projects`, // a main checkout's parent
    `${HOME}\\Projects\\game`, // a main checkout
    `${HOME}\\Downloads`,
    `${HOME}\\.t3`, // wider than the root
    "C:\\Program Files (x86)\\Steam\\steamapps\\common\\SomeGame",
    `${HOME}\\.t3\\work*`, // wildcard that could match other folders
    `${HOME}\\.t3\\worktrees*`,
    "C:\\Users\\*\\.t3\\worktrees",
    "%NOPE%\\.t3\\worktrees",
    `${HOME}\\Projects\\game\\.claude`, // the .claude dir, not its worktrees
    // 2026-12-21 live miss: PowerShell 5.1 joined the root list into one entry; it excludes nothing real and must not pass.
    `${HOME}\\.t3\\worktrees ${HOME}\\app\\.claude\\worktrees ${HOME}\\Projects\\game\\.claude\\worktrees`,
  ];
  for (const p of cases) assert.ok(outsideWhy(p, HOME, ENV), `should fail: ${p}`);
  const v = checkExclusions({ ExclusionPath: [`${HOME}\\.t3\\worktrees`, `${HOME}\\Downloads`], ExclusionProcess: ["cargo.exe"], ExclusionExtension: [".rs"] }, HOME, ENV);
  assert.equal(v.ok, false);
  assert.equal(v.bad.length, 3);
  assert.match(v.bad.join("\n"), /Downloads[\s\S]*cargo\.exe[\s\S]*\.rs/);
});

test("defender: an unreadable list (no admin) is not a pass", () => {
  const v = checkExclusions({ ExclusionPath: ["N/A: Must be and administrator to view exclusions"] }, HOME, ENV);
  assert.equal(v.ok, false);
  assert.deepEqual(v.paths, []);
});

test("defender: root shapes are exact", () => {
  assert.ok(isWorktreeRoot(`${HOME}\\.T3\\WorkTrees\\`, HOME));
  assert.ok(isWorktreeRoot("D:\\src\\repo\\.claude\\worktrees", HOME));
  assert.ok(!isWorktreeRoot("C:\\Users\\other\\.t3\\worktrees", HOME)); // public-leak: ok
  assert.ok(!isWorktreeRoot("C:\\.claude\\worktrees\\x", HOME));
});

test("defender: roots found on disk are ~/.t3/worktrees and <repo>/.claude/worktrees only", () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "dw-home-"));
  try {
    for (const d of [".t3/worktrees/p/a", "Projects/game/.claude/worktrees/x", "Projects/plain/src", "tool/.claude/worktrees", "Downloads"]) mkdirSync(path.join(home, d), { recursive: true });
    const roots = worktreeRoots(home).map((r) => path.relative(home, r).replace(/\\/g, "/")).sort();
    assert.deepEqual(roots, [".t3/worktrees", "Projects/game/.claude/worktrees", "tool/.claude/worktrees"]);
    if (process.platform === "win32") for (const r of worktreeRoots(home)) assert.equal(outsideWhy(r, home, {}), null);
    assert.deepEqual(strayWorktrees([path.join(home, ".t3/worktrees/p/a"), path.join(home, "Projects/game-wt")], worktreeRoots(home)), [path.join(home, "Projects/game-wt")]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("defender: the elevated script refuses any path that is not a worktree root", () => {
  const ps1 = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "compute", "defender-worktrees.ps1"), "utf8");
  assert.match(ps1, /refused \+= \$q; continue/);
  assert.match(ps1, /Test-Path -LiteralPath \$q -PathType Container/, "only existing folders are added");
  assert.match(ps1, /foreach \(\$x in \$raw\)/, "JSON arrays are enumerated, never cast to one string");
  assert.match(ps1, /\[\^\*\?:\]\+/, "a root path holds no second drive letter");
  assert.doesNotMatch(ps1, /ExclusionProcess\s+\$|ExclusionExtension\s+\$|Set-MpPreference/, "it adds path exclusions only");
});

test("worktree-life: finds linked worktrees, counts commits off trunk, summarizes", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wl-"));
  try {
    mkdirSync(path.join(root, "p", "a"), { recursive: true });
    writeFileSync(path.join(root, "p", "a", ".git"), "gitdir: x");
    mkdirSync(path.join(root, "main", ".git"), { recursive: true });
    mkdirSync(path.join(root, "p", "a", "nested"), { recursive: true });
    writeFileSync(path.join(root, "p", "a", "nested", ".git"), "gitdir: y");
    assert.deepEqual(findWorktrees(root), [path.join(root, "p", "a")]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  assert.equal(offTrunkCommits("- abc one\n+ def two\n+ 123 three"), 2);
  assert.equal(offTrunkCommits(""), 0);
  const ws = [
    { ageDays: 5, onTrunk: true, changes: 0, ignored: "target/", lastCommitDays: 4, offTrunk: 0 },
    { ageDays: 1, onTrunk: false, changes: 0, ignored: "", lastCommitDays: 1, offTrunk: 3 },
    { ageDays: 2, onTrunk: true, changes: 2, ignored: "", lastCommitDays: 2, offTrunk: 0 },
  ];
  assert.deepEqual(ws.map(finished), [true, false, false]);
  const s = summarize(ws);
  assert.equal(s.finished, 1);
  assert.equal(s.finishedWithIgnored, 1);
  assert.equal(s.offTrunk, 1);
  assert.equal(s.localChanges, 1);
  assert.equal(s.ageMaxDays, 5);
});
