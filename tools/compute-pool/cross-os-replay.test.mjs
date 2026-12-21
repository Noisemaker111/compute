// Replay of real 48 h cross-OS & exit-127 failures from decisions.jsonl, plus GuardPolicy normalizerMode ("off"|"log-only"|"active") and pinnedLocal proofs.
import "./test-env.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { nonRetryable127, parseRunArgs, retryPlan } from "../compute.mjs";
import { normalizeRemoteShellCmd } from "./remote.mjs";
import {
  collectGuardMetrics,
  defaultGuardPolicy,
  dialsForHost,
  isPinnedLocal,
  normalizerMode,
  readGuardPolicy,
  writeGuardPolicy,
} from "./host-guard.mjs";
import { classifyOsCapability, normalizeForLinux } from "./os-abstraction.mjs";

test("replayed 48 h exit-127 failures stop on try #1 instead of burning 4 clouds", () => {
  const cases = [
    {
      name: "quoted command with spaces ('echo ok' --dry-run)",
      cmd: "'echo ok' --dry-run",
      stderr: "bash: line 1: echo ok: command not found\n",
    },
    {
      name: "leading-space escaped command (\\ mount)",
      cmd: "bash -c 'BIN=x; \\ mount --mods-dir foo'",
      stderr: "bash: line 1:  mount: command not found\n",
    },
    {
      name: "env -i wiping PATH",
      cmd: 'env -i HOME=/tmp PATH=/tmp bash -c "command -v cargo"',
      stderr: "env: ‘bash’: No such file or directory\n",
    },
    {
      name: "missing relative script in workspace (bash job/run.sh)",
      cmd: "bash job/run.sh server ShooterGameServer.exe",
      stderr: "bash: job/run.sh: No such file or directory\n",
    },
    {
      name: "missing .runs script",
      cmd: "bash .runs/front-probe.sh",
      stderr: "bash: .runs/front-probe.sh: No such file or directory\n",
    },
    {
      name: "PowerShell Get-Date cmdlet leaked to Linux",
      cmd: "Get-Date -Format o",
      stderr: "/usr/bin/bash: line 1: Get-Date: command not found\n",
    },
    {
      name: "PowerShell Test-NetConnection cmdlet leaked to Linux",
      cmd: "Test-NetConnection -ComputerName 127.0.0.1 -Port 32430",
      stderr: "/usr/bin/bash: line 1: Test-NetConnection: command not found\n",
    },
  ];
  for (const tc of cases) {
    assert.ok(nonRetryable127(tc.stderr, tc.cmd), `${tc.name} must be classified non-retryable`);
    const plan = retryPlan({ code: 127, tried: "boat:bx_1", stderr: tc.stderr }, { cmdParts: [tc.cmd] });
    assert.equal(plan, null, `${tc.name} must NOT retry on another cloud`);
  }
  // Control: a genuine single-token missing cloud tool STILL retries on the next place.
  assert.equal(nonRetryable127("bash: line 1: ghidra: command not found\n", "ghidra --version"), null);
  const realMissing = retryPlan({ code: 127, tried: "boat:bx_1", stderr: "bash: line 1: ghidra: command not found\n" }, { cmdParts: ["ghidra --version"] });
  assert.deepEqual(realMissing?.exclude, ["boat:bx_1"]);
});

test("fail-closed Windows classification catches PowerShell cmdlets, batch vars, and .ps1/.bat scripts before Linux", () => {
  for (const cmd of [
    "Get-Date -Format o",
    "Test-NetConnection -ComputerName 127.0.0.1 -Port 32430 -WarningAction SilentlyContinue",
    "Get-NetTCPConnection -LocalPort 8080",
    "Start-Sleep -Seconds 2",
    "Get-Content foo.log -Tail 10",
    "Select-String -Path foo.txt -Pattern bar",
    "Get-ChildItem src | ConvertTo-Json",
    "Test-Path C:\\foo",
    "Write-Host hello",
    "cmd /c dir %USERPROFILE%",
    "scripts/deploy.ps1",
    "tools/build.bat",
  ]) {
    const cap = classifyOsCapability(cmd);
    assert.equal(cap.scope, "windows-only", `expected "${cmd}" to fail closed as windows-only, got ${JSON.stringify(cap)}`);
  }
  // Portable commands still classify as os-agnostic.
  assert.equal(classifyOsCapability("cargo test --workspace").scope, "os-agnostic");
  assert.equal(classifyOsCapability("bun test tools/compute-pool/hook.test.ts").scope, "os-agnostic");
});

test("GuardPolicy defaults to normalizerMode=active, persists custom hand dials, and enforces pinnedLocal", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "guard-policy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "guard-policy.json");

  const def = readGuardPolicy(file);
  assert.equal(def.normalizerMode, "active");
  assert.equal(normalizerMode(def, {}), "active");

  const custom = writeGuardPolicy({
    ...defaultGuardPolicy(),
    normalizerMode: "off",
    hosts: {
      ...defaultGuardPolicy().hosts,
      pc: { cpuCapPct: 80, ramCapPct: 70, spillCpuPct: 75, spillRamPct: 80, threadCapPct: 75 },
    },
    pinnedLocal: ["cargo check --bin win-gui"],
  }, file);
  const back = readGuardPolicy(file);
  assert.equal(back.normalizerMode, "off");
  assert.deepEqual(dialsForHost("pc", back), custom.hosts.pc);
  assert.equal(isPinnedLocal("cargo check --bin win-gui --release", back), true);
  assert.equal(isPinnedLocal("cargo test --workspace", back), false);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).normalizerMode, "off");

  // Metrics collector handles empty state dir cleanly.
  const m = collectGuardMetrics({ dir });
  assert.equal(m.totalJobs, 0);
  assert.equal(m.envFailCount, 0);
});

test("remote shell upgrades sh -c with pipefail/[[ to bash -c and parseRunArgs explains --artifact -> --out", () => {
  assert.equal(
    normalizeRemoteShellCmd("cw_pf=0\nsh -c 'set -euo pipefail; cargo test'"),
    "cw_pf=0\nbash -c 'set -euo pipefail; cargo test'",
  );
  assert.equal(
    normalizeRemoteShellCmd("sh -c 'echo plain'"),
    "sh -c 'echo plain'",
  );
  assert.throws(
    () => parseRunArgs(["--artifact", "target/release/app", "--", "cargo", "build"]),
    /use --out <glob>/,
  );
});

test("invisible OS abstraction: classifies linux-only commands and remaps host paths/venvs/null-dev without os=linux tags", () => {
  for (const cmd of ["flock /tmp/a true", "ldd ./target/release/server", "readelf -h app", "cat /proc/cpuinfo", "systemctl --user status foo"]) {
    assert.equal(classifyOsCapability(cmd).scope, "linux-only", `expected linux-only for: ${cmd}`);
  }
  const repoRoot = "C:\\Users\\owner\\Projects\\demo"; // public-leak: ok
  const r1 = normalizeForLinux(
    `cargo.exe test --manifest-path=${repoRoot}\\crates\\server\\Cargo.toml 2>NUL`,
    { cwd: repoRoot, repoRoot, homeDir: "C:\\Users\\owner" }, // public-leak: ok
  );
  assert.equal(r1.cmd, "cargo test --manifest-path=crates/server/Cargo.toml 2>/dev/null");
  const r2 = normalizeForLinux(
    ".venv\\Scripts\\python.exe -m pytest tests\\unit.py",
    { cwd: repoRoot, repoRoot, homeDir: "C:\\Users\\owner" }, // public-leak: ok
  );
  assert.equal(r2.cmd, ".venv/bin/python -m pytest tests/unit.py");
  const r3 = normalizeForLinux(
    "python.exe $env:USERPROFILE\\.tools\\check.py > $null",
    { cwd: repoRoot, repoRoot, homeDir: "C:\\Users\\owner" }, // public-leak: ok
  );
  assert.equal(r3.cmd, "python $HOME/.tools/check.py >/dev/null");
});
