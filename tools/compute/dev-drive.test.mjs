// setup-dev-drive.ps1: the dry run and the exclusion list. The real setup is exercised on a disposable Windows machine.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { premise } from "../premise.mjs";

const PS1 = path.join(path.dirname(fileURLToPath(import.meta.url)), "setup-dev-drive.ps1");
const onWindows = premise("os=windows", import.meta.url);
const run = (...args) => spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", PS1, ...args], { encoding: "utf8" });

test("Defender exclusions are the dev build and cache folders only", () => {
  const src = readFileSync(PS1, "utf8");
  assert.match(src, /\$excluded = @\('Projects', '\.cache', '\.door', 'AppData\\Local\\OpenARK-accept', '\.t3\\worktrees'\)/);
  assert.equal(src.match(/Add-MpPreference/g).length, 1, "one place adds exclusions, from $excluded");
  assert.doesNotMatch(src, /ExclusionProcess|ExclusionExtension|Downloads\\|Desktop\\/);
  assert.match(src, /^[\x00-\x7f]*$/, "Windows PowerShell 5.1 reads this without a BOM: ASCII only");
});

onWindows.gate(test)("-DryRun lists the plan and needs no admin; a letter or size out of range is refused", () => {
  const r = run("-DryRun", "-Migrate", "-ProfileDir", "D:\\profiles\\someone");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  for (const s of ["C:\\DevDrive.vhdx", "300 GB", "D:\\profiles\\someone\\.t3\\worktrees", "DevDrive-Mount"]) assert.ok(r.stdout.includes(s), s);
  assert.notEqual(run("-DryRun", "-Letter", "C").status, 0);
  assert.notEqual(run("-DryRun", "-SizeGB", "900").status, 0);
});
