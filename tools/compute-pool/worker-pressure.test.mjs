import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { workerCaches } from "./clean.mjs";

test("worker pressure only expires idle runner builds, preserving recordings and checkouts", { skip: process.platform !== "linux" }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "worker-pressure-"));
  try {
    const age = new Date(Date.now() - 7200000);
    const build = (name, extra) => {
      const dir = path.join(home, name, "target");
      fs.mkdirSync(dir, { recursive: true });
      for (const f of [".rustc_info.json", ...(extra ? [extra] : [])]) {
        fs.writeFileSync(path.join(dir, f), "");
        fs.utimesSync(path.join(dir, f), age, age);
      }
      fs.utimesSync(dir, age, age);
      return dir;
    };
    const idle = build("door/.cache/app/1");
    const saved = build("door/.cache/app/2", "save.ark");
    const queue = build(".queue/app");
    const busy = build("door/.cache/app/3");
    fs.writeFileSync(path.join(busy, "fresh"), "");
    const run = (pct, apply) => workerCaches(home, apply, () => {}, () => pct);
    await run(85, true);
    await run(97, false);
    assert.ok(fs.existsSync(idle));
    await run(97, true);
    assert.ok(!fs.existsSync(idle));
    for (const kept of [saved, queue, busy]) assert.ok(fs.existsSync(kept));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
