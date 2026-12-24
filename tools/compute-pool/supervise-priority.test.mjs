// A background job on Windows: below-normal CPU and low I/O for the whole tree (kernel read-back), and nothing survives a cancel.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { winJobLimits } from "./host-guard.mjs";
import { premise } from "../premise.mjs";
import { supervise } from "./supervise.mjs";

const onWindows = premise("os=windows", import.meta.url);

// The grandchild prints its own priority class and I/O priority as Windows reports them, then waits to be killed.
const PROBE = `
Add-Type -Namespace W -Name N -MemberDefinition '[DllImport("ntdll.dll")] public static extern int NtQueryInformationProcess(System.IntPtr h, int cls, out int v, int len, out int got);'
$p = Get-Process -Id $PID; $v = -1; $g = 0
[void][W.N]::NtQueryInformationProcess($p.Handle, 33, [ref]$v, 4, [ref]$g)
[Console]::Out.WriteLine("PROBE $PID $($p.PriorityClass) $v"); [Console]::Out.Flush()
Start-Sleep -Seconds 60
`;

onWindows.gate(test)("a background job's grandchildren run below-normal with low I/O, and a cancel leaves none", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "bg-job-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const probe = Buffer.from(PROBE, "utf16le").toString("base64");
  const ac = new AbortController();
  const events = [];
  let seen = null;
  const r = await supervise({
    cmdline: `cmd.exe /d /s /c "powershell -NoProfile -EncodedCommand ${probe}"`,
    cwd: dir,
    winLimits: winJobLimits({ env: {}, background: true }),
    signal: ac.signal,
    onEvent: (ev) => events.push(ev),
    out: (line) => {
      const m = /^PROBE (\d+) (\w+) (-?\d+)/.exec(line);
      if (!m) return;
      seen = { pid: Number(m[1]), priority: m[2], io: Number(m[3]) };
      ac.abort();
    },
  });
  const started = events.find((e) => e.t === "started");
  assert.equal(started.priority, 0x4000, "root: BELOW_NORMAL_PRIORITY_CLASS");
  assert.equal(started.ioPrio, 1, "root: IoPriorityLow");
  assert.equal(started.cpuPct, 100, "no CPU cap");
  assert.deepEqual([seen?.priority, seen?.io], ["BelowNormal", 1], "grandchild inherits both");
  assert.equal(r.survivors, 0);
  assert.throws(() => process.kill(seen.pid, 0), "the grandchild is gone");
});
