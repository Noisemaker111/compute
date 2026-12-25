// Tests for the deterministic code-level OS normalizer and explicit OS capability table (os-abstraction.mjs).
import "./test-env.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { commandLine } from "./remote.mjs";
import { classifyOsCapability, isPortableExe, normalizeForLinux, stripPortableExe } from "./os-abstraction.mjs";

test("a literal percent-delimited argument does not pin a portable program to Windows", () => {
  assert.equal(classifyOsCapability(commandLine(["node", "print.js", "%PATH%"])).scope, "os-agnostic");
  assert.equal(classifyOsCapability("echo %PATH%").scope, "windows-only");
});

test("explicit OS capability table: OS-agnostic tools route to Linux; tiny Windows-only allowlist stays on Windows", () => {
  for (const cmd of [
    "bun test tools/foo.test.ts",
    "bun.exe test tools\\foo.test.ts",
    "node.exe --test tools/compute.test.mjs",
    "cargo.exe check --manifest-path crates/a/Cargo.toml",
    "cargo build --target x86_64-pc-windows-gnu",
    "cargo test -p ark-world",
    "CI=1 npx tsc --noEmit",
    "vitest run test/a.test.ts",
    "pytest -q",
    "git.exe status",
    "rg foo src",
    "cargo +1.99.1 xwin build --target x86_64-pc-windows-msvc --release",
  ]) {
    const c = classifyOsCapability(cmd);
    assert.equal(c.scope, "os-agnostic", `${cmd} -> ${JSON.stringify(c)}`);
  }

  for (const cmd of [
    "ShooterGame.exe -nullrhi",
    "msbuild Solution.sln /p:Configuration=Release",
    "cargo build --target x86_64-pc-windows-msvc",
    "powershell -NoProfile -Command Get-CimInstance Win32_Process",
    "pwsh -c 'Get-ItemProperty HKCU:\\Software\\Test'",
    "Get-Process node",
    "window-guard --check",
    "browse open https://example.com",
    "pc-probe.exe cpu",
    "taskkill /PID 1234 /F",
    "cmd /c build.cmd",
    "./scripts/setup.ps1",
    "Add-Type -TypeDefinition '[DllImport(\"user32.dll\")]'",
  ]) {
    const c = classifyOsCapability(cmd);
    assert.equal(c.scope, "windows-only", `${cmd} -> ${JSON.stringify(c)}`);
    assert.ok(c.reason, `${cmd} must explain why it is windows-only`);
  }
});

test("normalizeForLinux translates PowerShell $env, portable .exe/.cmd, repo-relative backslashes, and preserves output pipelines", () => {
  assert.equal(normalizeForLinux('$env:CI="1"; bun.exe test tools\\compute-pool\\live.test.mjs | Select-Object -Last 20').cmd, "CI=1 bun test tools/compute-pool/live.test.mjs | Select-Object -Last 20");
  assert.equal(normalizeForLinux('$env:RUST_BACKTRACE=1; $env:RUST_LOG="debug warn"; cargo.exe test --manifest-path=crates\\foo\\Cargo.toml 2>&1 | Tee-Object out.log | tail -n 50').cmd, "RUST_BACKTRACE=1 RUST_LOG='debug warn' cargo test --manifest-path=crates/foo/Cargo.toml 2>&1 | Tee-Object out.log | tail -n 50");
  assert.equal(normalizeForLinux("node.exe --test tools\\compute.test.mjs && git.exe status | head -20").cmd, "node --test tools/compute.test.mjs && git status | head -20");
  assert.equal(normalizeForLinux("npm.cmd test 2>&1 | select -first 10").cmd, "npm test 2>&1 | select -first 10");
  assert.equal(normalizeForLinux("cargo.exe build --release 2>&1 | grep error").cmd, "cargo build --release 2>&1 | grep error", "keeps real content filters like grep");
});

test("normalizeForLinux never corrupts regexes, inline code, Windows drive paths, or non-portable Windows binaries", () => {
  assert.equal(normalizeForLinux("node -e 'console.log(\"a\\\\b\")'").cmd, "node -e 'console.log(\"a\\\\b\")'");
  assert.equal(normalizeForLinux("bun test -t 'foo\\\\bar'").cmd, "bun test -t 'foo\\\\bar'");
  assert.equal(normalizeForLinux("rg foo\\\\bar src").cmd, "rg foo\\\\bar src");
  assert.equal(normalizeForLinux("ShooterGame.exe -log").cmd, "ShooterGame.exe -log");
  assert.equal(normalizeForLinux("cat C:\\Users\\dev\\file.txt").cmd, "cat C:\\Users\\dev\\file.txt"); // public-leak: ok
  assert.equal(normalizeForLinux('$env:PATH = "$env:PATH;C:\\bin"; bun test').cmd, '$env:PATH = "$env:PATH;C:\\bin"; bun test', "does not mangle dynamic $env expressions");
  for (const line of [
    "printf 'a\\nb\\n' 2>&1 | tee out.log | tail -1",
    "node -e 'console.log(\"a > NUL b | head -20\")'",
    "node -e 'console.log(1)' -- 'a > $null b'",
    "node -e 'console.log(1)' -- 'it'\\''s' 'a > NUL b'",
  ]) assert.equal(normalizeForLinux(line).cmd, line);
  assert.equal(isPortableExe("bun.exe"), true);
  assert.equal(isPortableExe("ShooterGame.exe"), false);
  assert.equal(stripPortableExe("cargo.exe"), "cargo");
  assert.equal(stripPortableExe("ShooterGame.exe"), "ShooterGame.exe");
});

test("normalizeForLinux is idempotent and runs well under 1 ms per call", () => {
  const sample = '$env:CI="1"; bun.exe test tools\\a\\b.test.ts 2>&1 | Select-Object -Last 30';
  const once = normalizeForLinux(sample);
  const twice = normalizeForLinux(once.cmd);
  assert.equal(twice.cmd, once.cmd);
  assert.deepEqual(twice.changes, []);
  const t0 = performance.now();
  for (let i = 0; i < 1000; i++) normalizeForLinux(sample);
  const perCallMs = (performance.now() - t0) / 1000;
  assert.ok(perCallMs < 1, `expected <1 ms/call, got ${perCallMs.toFixed(3)} ms`);
});
