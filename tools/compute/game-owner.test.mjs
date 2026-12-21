// Jon's games are Jon's: a game a launcher (Steam) started is never agent work, even when an agent is further up the tree.
// 2026-12-21: Jon's own Steam game (fullscreen, so not a visible window to the probe) was labelled "PC agent game tests"
// and worked around as agent load. Ownership comes from ancestry now, never window visibility.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { premise } from "../premise.mjs";
import { nativeExe } from "../native.mjs";

premise("os=windows", import.meta.url).gate(test)("a Steam-launched game classifies as Jon's game, never an agent game test", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "game-owner-"));
  const sys = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  const steam = path.join(dir, "steam.exe");
  const game = path.join(dir, "ROB RUN.exe");
  copyFileSync(path.join(sys, "cmd.exe"), steam);
  copyFileSync(path.join(sys, "PING.EXE"), game);
  // steam.exe (a copy of cmd) starts the game, like Steam's launcher; this test may itself run under an agent CLI.
  const launcher = spawn(steam, ["/d", "/c", `"${game}" -n 30 127.0.0.1 >nul`], { windowsHide: true, stdio: "ignore", windowsVerbatimArguments: true });
  try {
    let snap = null;
    let mine = null;
    for (let i = 0; i < 40 && !mine; i++) {
      snap = JSON.parse(execFileSync(nativeExe("pc-probe"), ["--smooth-ms", "0"], { encoding: "utf8", windowsHide: true }));
      mine = [...snap.games, ...snap.agentGames].find((g) => g.name === "ROB RUN" && g.pid !== undefined && !snap.__seen?.has?.(g.pid) && isChildOf(g.pid, launcher.pid));
    }
    assert.ok(mine, "the probe saw the Steam-launched game");
    assert.ok(snap.games.some((g) => g.pid === mine.pid), "listed among Jon's games");
    assert.ok(!snap.agentGames.some((g) => g.pid === mine.pid), "never listed as an agent game test");
  } finally {
    try {
      execFileSync("taskkill", ["/T", "/F", "/PID", String(launcher.pid)], { stdio: "ignore" });
    } catch {}
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

function isChildOf(pid, parent) {
  const out = execFileSync("powershell.exe", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").ParentProcessId`], { encoding: "utf8", windowsHide: true });
  return Number(out.trim()) === parent;
}
