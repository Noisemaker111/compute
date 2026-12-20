// Use real Node/libuv pipes on both sides, as Electron does for its backend.
import { spawn } from "node:child_process";
import { Socket } from "node:net";
import { once } from "node:events";
import { strict as assert } from "node:assert";

if (process.argv[2] === "backend") {
  const input = new Socket({ fd: 3, readable: true, writable: false });
  const control = new Socket({ fd: 4, readable: false, writable: true });
  let data = "";
  for await (const chunk of input) data += chunk;
  control.end("ready " + data);
} else {
  const guard = spawn(process.argv[2], [
    "guard", "--passthrough-stdio", "--cmdline",
    '"' + process.execPath + '" "' + process.argv[1] + '" backend',
  ], { windowsHide: true, stdio: ["pipe", "ignore", "inherit", "pipe", "pipe"] });
  const exit = once(guard, "exit");
  const timeout = setTimeout(() => guard.kill(), 15000);
  try {
    guard.stdio[3].end("bootstrap");
    let result = "";
    for await (const chunk of guard.stdio[4]) result += chunk;
    assert.equal((await exit)[0], 0);
    assert.equal(result, "ready bootstrap");
  } finally {
    clearTimeout(timeout);
    if (guard.exitCode === null) guard.kill();
  }
}
