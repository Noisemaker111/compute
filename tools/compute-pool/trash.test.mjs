// removeTree against the real reaper: built by nativeExe on Windows, by `blood build` elsewhere when Blood is here.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, watch, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { premise } from "../premise.mjs";
import { removeTree, trashReaper } from "./trash.mjs";

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "trash-reaper-blood");
const win = process.platform === "win32";
// Windows builds the reaper on first use (nativeExe); elsewhere the tests build it with Blood.
const built = premise(win ? "os=windows" : "cmd:blood", import.meta.url);
const onWindows = premise("os=windows", import.meta.url);

function reaper(dir) {
  if (win) return trashReaper({});
  const exe = path.join(dir, "trash-reaper");
  const r = spawnSync("blood", ["build", "--release", "-o", exe], { cwd: SRC, encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return exe;
}

built.gate(test)("a tree with a junction inside is tossed and drained; what the junction points at survives", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "trash-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const exe = reaper(dir);
  const keep = path.join(dir, "keep");
  const victim = path.join(dir, "victim");
  mkdirSync(path.join(keep, "deep"), { recursive: true });
  writeFileSync(path.join(keep, "deep", "precious.txt"), "x");
  // Past MAX_PATH on Windows, with a read-only file at the bottom.
  const deep = path.join(victim, ...Array.from({ length: 12 }, (_, i) => `segment-number-${i}-padding`));
  mkdirSync(deep, { recursive: true });
  writeFileSync(path.join(deep, "read-only.txt"), "x", { mode: 0o444 });
  symlinkSync(keep, path.join(victim, "junction"), "junction");
  process.env.TRASH_REAPER_DIR = path.join(dir, ".trash");
  t.after(() => delete process.env.TRASH_REAPER_DIR);
  removeTree(victim, { exe });
  assert.ok(!existsSync(victim));
  assert.deepEqual(readdirSync(path.join(dir, ".trash")), []);
  assert.ok(existsSync(path.join(keep, "deep", "precious.txt")), "the junction's target was not touched");

  // Tossing the junction itself removes the link only.
  symlinkSync(keep, path.join(dir, "shortcut"), "junction");
  removeTree(path.join(dir, "shortcut"), { exe });
  assert.ok(existsSync(path.join(keep, "deep", "precious.txt")));

  // A trash folder that is itself a junction is refused, and its target survives.
  mkdirSync(path.join(dir, "other"));
  symlinkSync(keep, path.join(dir, "other", ".trash"), "junction");
  const refused = spawnSync(exe, ["drain", "--trash", path.join(dir, "other", ".trash")], { encoding: "utf8" });
  assert.ok(existsSync(path.join(keep, "deep", "precious.txt")), refused.stdout + refused.stderr);
});

built.gate(test)("a toss succeeds while a drain is busy in the same trash, and that drain takes it too", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "trash-busy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const exe = reaper(dir);
  const trash = path.join(dir, ".trash");
  for (const name of ["big", "second"]) {
    mkdirSync(path.join(dir, name));
    for (let i = 0; i < (name === "big" ? 400 : 1); i++) writeFileSync(path.join(dir, name, `f${i}`), "x");
  }
  const toss = (name) => spawnSync(exe, ["toss", "--no-drain", "--trash", trash, path.join(dir, name)], { encoding: "utf8" });
  assert.equal(toss("big").status, 0);
  const [entry] = readdirSync(trash);
  const watcher = watch(path.join(trash, entry));
  const deleting = new Promise((resolve) => watcher.once("change", resolve).once("error", resolve));
  // Paced slowly enough to still be running (about 2 s of pauses) when the second toss arrives.
  const drain = spawn(exe, ["drain", "--trash", trash, "--burst", "1", "--pause-ms", "5"], { stdio: "ignore" });
  const done = new Promise((resolve) => drain.once("exit", resolve));
  await deleting;
  watcher.close();
  const second = toss("second");
  assert.equal(second.status, 0, second.stderr);
  assert.equal(drain.exitCode, null, "the drain was still running");
  assert.equal(await done, 0);
  assert.deepEqual(readdirSync(trash), []);
});

built.gate(test)("toss refuses the home folder", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "trash-home-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const exe = reaper(dir);
  const r = spawnSync(exe, ["toss", "--no-drain", os.homedir()], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /refused/);
});

// Only the garbage delete runs in the background: agent jobs stay Normal (supervise-priority.test.mjs).
onWindows.gate(test)("drain deletes at background CPU and very low I/O priority", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "trash-prio-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const exe = reaper(dir);
  const trash = path.join(dir, ".trash");
  mkdirSync(path.join(dir, "junk"));
  writeFileSync(path.join(dir, "junk", "f"), "x");
  assert.equal(spawnSync(exe, ["toss", "--no-drain", "--trash", trash, path.join(dir, "junk")]).status, 0);
  const r = spawnSync(exe, ["drain", "--trash", trash], { encoding: "utf8" });
  assert.match(r.stdout, /background=true ioPriority=0/, r.stdout + r.stderr);
});
