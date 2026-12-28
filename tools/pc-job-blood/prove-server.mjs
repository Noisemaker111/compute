// Proves the server's half of pc-job on Linux: this script stands where the PC's ssh does, at the other end of
// `pc-job link`. Usage: node prove-server.mjs <pc-job>
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const exe = path.resolve(process.argv[2]);
const HOME = mkdtempSync(path.join(os.tmpdir(), "pc-job-"));
const socket = path.join(HOME, ".cache/pc-job/link");
const start = (...args) => {
  const p = spawn(exe, args, { env: { HOME } });
  p.stdin.on("error", () => {});
  p.out = p.err = "";
  p.frames = [];
  p.done = once(p, "close").then(([code, signal]) => ({ code: code ?? signal, out: p.out, err: p.err.trim() }));
  p.stderr.on("data", (d) => (p.err += d));
  return p;
};
const caller = (...args) => {
  const p = start(...args);
  p.stdout.on("data", (d) => (p.out += d));
  return p;
};
const link = async () => {
  const p = start("link");
  let held = Buffer.alloc(0);
  p.stdout.on("data", (d) => {
    held = Buffer.concat([held, d]);
    while (held.length >= 5 && held.length >= 5 + held.readUInt32LE(1)) {
      const end = 5 + held.readUInt32LE(1);
      p.frames.push([String.fromCharCode(held[0]), held.subarray(5, end).toString()]);
      held = held.subarray(end);
      p.emit("frame");
    }
  });
  while (!existsSync(socket)) await sleep(5);
  return p;
};
const next = async (l, kind) => {
  for (;;) {
    while (l.frames.length) {
      const f = l.frames.shift();
      if (f[0] === kind) return f[1];
    }
    await once(l, "frame", { signal: AbortSignal.timeout(5000) });
  }
};
const say = (l, kind, text) => {
  const b = Buffer.from(text), h = Buffer.alloc(5);
  h.write(kind);
  h.writeUInt32LE(b.length, 1);
  l.stdin.write(Buffer.concat([h, b]));
};

let l = await link();
assert.equal(statSync(path.dirname(socket)).mode & 0o777, 0o700, "only this user can reach the socket");
let c = caller("cmd", "/c", "echo a b");
assert.equal(await next(l, "J"), "cmd\0/c\0echo a b");
assert.deepEqual(await caller("x").done, { code: 69, out: "", err: "pc-job: the PC is running another job" });
c.stdin.write("typed");
assert.equal(await next(l, "I"), "typed");
say(l, "O", "done");
say(l, "X", "7");
assert.deepEqual(await c.done, { code: 7, out: "done", err: "" });
console.log("ok: output and exit code come back; a second job is refused at once");

c = caller("y");
await next(l, "J");
say(l, "R", "Jon is playing");
assert.deepEqual(await c.done, { code: 75, out: "", err: "pc-job: Jon is playing" });
c = caller("y");
await next(l, "J");
say(l, "X", "3221225477");
assert.equal((await c.done).code, 1);
console.log("ok: Jon is playing is exit 75; a Windows crash code is not 0; the link takes the next job");

c = caller("z");
await next(l, "J");
c.kill("SIGKILL");
await l.done;
assert.equal((await caller("z").done).code, 69);
console.log("ok: a caller that dies ends the link; without a link the PC is not connected");

const old = await link();
l = start("link");
await old.done;
await sleep(200);
l.kill();
await l.done;
l = await link();
c = caller("w");
await next(l, "J");
l.stdin.end();
assert.deepEqual(await c.done, { code: 69, out: "", err: "pc-job: lost the PC; the job is stopped there" });
console.log("ok: a newer link takes over; a lost PC is told to the caller");
rmSync(HOME, { recursive: true, force: true });
