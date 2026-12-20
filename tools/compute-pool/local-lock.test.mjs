// Cross-process locks and slots (local-lock.mjs): another process holds, this one waits on the release itself, and a
// holder killed with no handler frees its lock at once.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { localLock, lockEndpoint, tryLocalLock, tryLocalSlot } from "./local-lock.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const state = mkdtempSync(path.join(os.tmpdir(), "local-lock-"));
process.env.COMPUTE_STATE_DIR = state;
test.after(() => rmSync(state, { recursive: true, force: true }));

/** A child process that takes `name` and says "held" once it has it; it holds until killed or told "release". */
function holder(name) {
  const code = `import { localLock } from ${JSON.stringify(pathToFileURL(path.join(HERE, "local-lock.mjs")).href)};
const l = await localLock(${JSON.stringify(name)});
process.stdout.write("held\\n");
process.stdin.on("data", () => { l.release(); process.stdout.write("released\\n"); });
process.stdin.resume();`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, COMPUTE_STATE_DIR: state }, stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  const lines = [];
  const waiters = [];
  child.stdout.on("data", (d) => {
    for (const l of String(d).split("\n").filter(Boolean)) {
      lines.push(l);
      for (const w of waiters.splice(0)) w();
    }
  });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  // A child that dies before saying the word fails the test instead of hanging it.
  const said = (word) => new Promise((resolve, reject) => {
    const check = () => (lines.includes(word) ? resolve() : waiters.push(check));
    check();
    exited.then((c) => !lines.includes(word) && reject(new Error(`holder exited ${c} before saying ${word}`)));
  });
  return { child, said, exited };
}

test("a lock another process holds is refused at once and taken the moment that process lets go", async () => {
  const h = holder("budget");
  await h.said("held");
  assert.equal(await tryLocalLock("budget"), null, "a second holder was let in");
  let waited = false;
  const mine = localLock("budget", { onWait: () => (waited = true) });
  h.child.stdin.write("go\n");
  await h.said("released");
  const lock = await mine;
  assert.equal(waited, true, "the wait was announced");
  assert.equal(await tryLocalLock("budget"), null, "this process holds it now");
  lock.release();
  const again = await tryLocalLock("budget");
  assert.ok(again, "released means free");
  again.release();
  h.child.kill();
  await h.exited;
});

test("a holder killed with no handler (SIGKILL) frees its lock: the waiter wakes on the dead holder's closed connection", async () => {
  const h = holder("killed");
  await h.said("held");
  const mine = localLock("killed");
  h.child.kill("SIGKILL");
  await h.exited;
  const lock = await mine;
  assert.ok(lock);
  lock.release();
});

test("slots: as many holders as slots, the next is refused, and a released slot is taken again", async () => {
  const taken = [];
  for (let i = 0; i < 3; i++) taken.push(await tryLocalSlot("pc-slot", 3));
  assert.deepEqual(taken.map((t) => t?.slot), [0, 1, 2]);
  assert.equal(await tryLocalSlot("pc-slot", 3), null, "a fourth job got a three-slot PC");
  taken[1].release();
  const back = await tryLocalSlot("pc-slot", 3);
  assert.equal(back?.slot, 1);
  for (const t of [taken[0], back, taken[2]]) t.release();
  assert.equal(await tryLocalSlot("pc-slot", 0), null, "zero slots take nothing");
});

test("lock names are scoped to the state dir, so a test's locks never meet the machine's own", () => {
  const a = lockEndpoint("gcp-budget");
  process.env.COMPUTE_STATE_DIR = path.join(state, "other");
  const b = lockEndpoint("gcp-budget");
  process.env.COMPUTE_STATE_DIR = state;
  assert.notEqual(a, b);
  assert.match(lockEndpoint("x", { platform: "win32" }), /^\\\\\.\\pipe\\compute-lock-[0-9a-f]{24}$/);
  assert.match(lockEndpoint("x", { platform: "linux" }), /^\0compute-lock-[0-9a-f]{24}$/);
});
