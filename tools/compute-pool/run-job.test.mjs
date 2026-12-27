import "./test-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { premise } from "../premise.mjs";
import { statePath } from "./state-dir.mjs";

const onWindows = premise("os=windows,cmd:pwsh", import.meta.url);
onWindows.gate(test)("profile install is idempotent and uninstall preserves existing content", () => {
  const profile = statePath("profile.ps1");
  const script = path.resolve(import.meta.dirname, "../compute/run-job.ps1");
  const original = "# existing profile\r\n";
  writeFileSync(profile, original);
  const run = (action) => execFileSync("pwsh", ["-NonInteractive", "-NoProfile", "-File", script, action, "-ProfilePath", profile], { windowsHide: true });
  run("-Install");
  run("-Install");
  const installed = readFileSync(profile, "utf8");
  assert.ok(installed.startsWith(original));
  assert.equal(installed.match(/# compute-run-job/g)?.length, 1);
  run("-Uninstall");
  assert.equal(readFileSync(profile, "utf8"), original);
});
