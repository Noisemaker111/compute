import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkExclusions, isWorktreeRoot, outsideWhy, strayWorktrees, worktreeRoots } from "./defender-worktrees.mjs";
import { findGhostWorktrees, findWorktrees, finished, isGhostWorktreeDir, isRegenerableIgnored, keepWhy, offTrunkCommits, summarize } from "./worktree-life.mjs";

test("worktree-life: --reap clears landed clean worktrees whose T3 threads are archived, settled (>24h), or stale orphans, while keeping active/fresh/non-regenerable ones", () => {
  const H = 3_600_000;
  const root = "C:\\Users\\me\\.t3\\worktrees\\Projects\\t3-abc";
  const w = (o = {}) => ({ path: `${root}\\game`, branch: "t3/abc", ageDays: 0.5, error: null, onTrunk: true, offTrunk: 0, changes: 0, ignored: "", ...o });
  const done = [{ path: `${root}\\tools`, branch: "t3/abc", archived: true, quietMs: 5 * H }]; // thread bound to a sibling repo in the task folder
  assert.equal(keepWhy(w(), done), null);
  // Regenerable build/dep ignored dirs (target/, dist/, node_modules/) do not block reaping; real ignored files do.
  assert.equal(keepWhy(w({ ignored: "target/" }), done), null);
  assert.equal(keepWhy(w({ ignored: "ark-render/target/" }), done), null);
  assert.match(keepWhy(w({ ignored: ".env.local" }), done), /holds ignored \.env\.local/);
  assert.match(keepWhy(w({ onTrunk: false, offTrunk: 2 }), done), /2 commit\(s\) not on trunk/);
  assert.match(keepWhy(w({ changes: 3 }), done), /3 uncommitted/);
  assert.match(keepWhy(w({ ignored: null }), done), /unknown/);
  assert.match(keepWhy(w({ changes: null }), done), /unknown/);
  assert.match(keepWhy(w({ onTrunk: null, offTrunk: null }), done), /trunk unknown/);
  assert.match(keepWhy(w(), null), /unreadable/, "no T3 state: keep everything");
  // Active (unarchived, unsettled), snoozed, pinned, or recently settled (<24h) threads keep their worktree.
  assert.match(keepWhy(w(), [{ ...done[0], archived: false }]), /not archived or settled/);
  assert.match(keepWhy(w(), [...done, { path: `${root}\\game`, archived: false, quietMs: 9 * H }]), /not archived or settled/);
  assert.match(keepWhy(w(), [{ ...done[0], archived: false, settled: true, quietMs: 12 * H, settledMs: 12 * H }]), /settled under 24 h/);
  assert.match(keepWhy(w(), [{ ...done[0], archived: false, settled: true, snoozed: true, quietMs: 48 * H, settledMs: 48 * H }]), /not archived or settled/);
  assert.match(keepWhy(w(), [{ ...done[0], archived: false, settled: true, pinned: true, quietMs: 48 * H, settledMs: 48 * H }]), /not archived or settled/);
  // Settled and quiet >= 24h clears!
  assert.equal(keepWhy(w(), [{ ...done[0], archived: false, settled: true, quietMs: 30 * H, settledMs: 30 * H }]), null);
  assert.match(keepWhy(w(), [{ ...done[0], quietMs: 0.5 * H }]), /under an hour/);
  // Fresh unowned helper worktree stays; stale (>=3d) orphan under ~/.t3/worktrees clears.
  assert.match(keepWhy(w({ ageDays: 0.5 }), []), /no T3 thread owns it/, "fresh helpers stay");
  assert.equal(keepWhy(w({ ageDays: 4 }), []), null, "stale orphan under ~/.t3/worktrees clears");
  // A per-repo worktree is not a task folder: another thread's sibling worktree does not own it.
  const solo = { ...w({ ageDays: 0.5 }), path: "C:\\Users\\me\\.t3\\worktrees\\game\\t3-1" };
  assert.match(keepWhy(solo, [{ path: "C:\\Users\\me\\.t3\\worktrees\\game\\t3-2", archived: true, quietMs: 9 * H }]), /no T3 thread owns it/);
});

test("worktree-life: detects detached ghost worktree shells and regenerable ignored paths without flagging real scratch folders", () => {
  assert.equal(isRegenerableIgnored("node_modules/"), true);
  assert.equal(isRegenerableIgnored("ark-render/target/"), true);
  assert.equal(isRegenerableIgnored("apps/web/dist/"), true);
  assert.equal(isRegenerableIgnored("tsconfig.tsbuildinfo"), true);
  assert.equal(isRegenerableIgnored(".env"), false);
  assert.equal(isRegenerableIgnored("models/weights.gguf"), false);

  const tmp = mkdtempSync(path.join(os.tmpdir(), "wl-ghost-"));
  try {
    // Ghost 1: detached OpenARK-style shell (no .git, only node_modules + ark-render/target)
    mkdirSync(path.join(tmp, "t3-ghost-1", "node_modules", "pkg"), { recursive: true });
    writeFileSync(path.join(tmp, "t3-ghost-1", "node_modules", "pkg", "index.js"), "x");
    mkdirSync(path.join(tmp, "t3-ghost-1", "ark-render", "target"), { recursive: true });
    writeFileSync(path.join(tmp, "t3-ghost-1", "ark-render", "target", "a.rlib"), "x");
    // Ghost 2: aborted .removing-* dir
    mkdirSync(path.join(tmp, "t3-abc.removing-tAc2gn"), { recursive: true });
    writeFileSync(path.join(tmp, "t3-abc.removing-tAc2gn", "README.md"), "x");
    // Non-ghost 1: real scratch folder with files
    mkdirSync(path.join(tmp, "ettin-page-shots"), { recursive: true });
    writeFileSync(path.join(tmp, "ettin-page-shots", "shot.png"), "png");
    // Non-ghost 2: real linked worktree (has .git file)
    mkdirSync(path.join(tmp, "t3-live", "node_modules"), { recursive: true });
    writeFileSync(path.join(tmp, "t3-live", ".git"), "gitdir: x");

    assert.equal(isGhostWorktreeDir(path.join(tmp, "t3-ghost-1")), true);
    assert.equal(isGhostWorktreeDir(path.join(tmp, "t3-abc.removing-tAc2gn")), true);
    assert.equal(isGhostWorktreeDir(path.join(tmp, "ettin-page-shots")), false);
    assert.equal(isGhostWorktreeDir(path.join(tmp, "t3-live")), false);
    assert.deepEqual(findGhostWorktrees(tmp).map((p) => path.basename(p)).sort(), ["t3-abc.removing-tAc2gn", "t3-ghost-1"]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("worktree-life: --reap never selects a parked branch, by the worktree's branch or its thread's", () => {
  const parked = "hq/reload-smooth hq/middle-click t3/tame-phone hq/ko-panel-icons hq/weapon-wheel-equipped hq/chat-prompts hq/wireless-power hq/shrink-gate hq/use-other-inv-fix hq/next-move-dialogue next-move-learning hq/check-green pre-push-trunk-only t3/e9967b0a t3/remote-first-placement hq/background-waits hq/idle-session-restart hq/cross-project-delegate hq/land-cross-project t3/fcafd6d8 t3/168f23db hq/old-habits".split(" ");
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
    { ageDays: 5, onTrunk: true, changes: 0, ignored: ".env.local", lastCommitDays: 4, offTrunk: 0 },
    { ageDays: 3, onTrunk: true, changes: 0, ignored: "target/", lastCommitDays: 3, offTrunk: 0 },
    { ageDays: 1, onTrunk: false, changes: 0, ignored: "", lastCommitDays: 1, offTrunk: 3 },
    { ageDays: 2, onTrunk: true, changes: 2, ignored: "", lastCommitDays: 2, offTrunk: 0 },
  ];
  assert.deepEqual(ws.map(finished), [true, true, false, false]);
  const s = summarize(ws);
  assert.equal(s.finished, 2);
  assert.equal(s.finishedWithIgnored, 1);
  assert.equal(s.offTrunk, 1);
  assert.equal(s.localChanges, 1);
  assert.equal(s.ageMaxDays, 5);
});
