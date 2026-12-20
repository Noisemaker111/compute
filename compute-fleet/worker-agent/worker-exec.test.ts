// worker-exec.exe --wall proofs on real Windows (Lock 1 AppContainer + Lock 2 Job Object): a probe inside the wall cannot
// OpenProcess/ReadProcessMemory the owner's processes or touch files outside --cwd, while the same probe outside the wall
// can; a detached grandchild dies with the job at Normal priority; no AppContainer profile, ACE or temp folder is left.
// Runs under vitest (`bun run test`) and `bun test worker-agent/worker-exec.test.ts`.
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { premise } from "../../tools/premise.mjs";
// Test timeouts in this file are hang backstops only: every wait inside ends on an event (exit, line, port, file), and pass/fail comes from those events, never from the clock.

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const CSC = path.join(process.env.WINDIR || "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
const MAPPINGS = "HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppContainer\\Mappings";
const ERROR_ACCESS_DENIED = 5;

// One tiny native-API probe, run both inside and outside the wall. Every line it prints is `<op> ok...` or `<op> <stage>_err=<win32>`.
const PROBE_CS = String.raw`
using System; using System.IO; using System.Runtime.InteropServices; using System.Threading;
static class Probe {
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, IntPtr n, out IntPtr read);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern IntPtr GetModuleHandleW(string m);
  [DllImport("kernel32.dll")] static extern uint GetPriorityClass(IntPtr h);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  static int Win32(Exception e) { return Marshal.GetHRForException(e) & 0xFFFF; }
  static int Main(string[] a) {
    switch (a[0]) {
      case "vmread": {
        // kernel32 sits at the same base in every process this boot, so a real cross-process read returns its "MZ" header.
        IntPtr h = OpenProcess(0x0010 /* PROCESS_VM_READ */, false, int.Parse(a[1]));
        if (h == IntPtr.Zero) { Console.WriteLine("vmread open_err=" + Marshal.GetLastWin32Error()); return 0; }
        var buf = new byte[2]; IntPtr n;
        if (ReadProcessMemory(h, GetModuleHandleW("kernel32.dll"), buf, (IntPtr)2, out n)) Console.WriteLine("vmread ok=" + (char)buf[0] + (char)buf[1]);
        else Console.WriteLine("vmread read_err=" + Marshal.GetLastWin32Error());
        return 0; }
      case "read": try { Console.WriteLine("read ok=" + File.ReadAllText(a[1]).Trim()); } catch (Exception e) { Console.WriteLine("read io_err=" + Win32(e)); } return 0;
      case "write": try { File.WriteAllText(a[1], a[2]); Console.WriteLine("write ok"); } catch (Exception e) { Console.WriteLine("write io_err=" + Win32(e)); } return 0;
      case "list": try { Console.WriteLine("list ok=" + Directory.GetFileSystemEntries(a[1]).Length); } catch (Exception e) { Console.WriteLine("list io_err=" + Win32(e)); } return 0;
      case "alloc": try { var b = new byte[int.Parse(a[1]) * 1048576]; for (int i = 0; i < b.Length; i += 4096) b[i] = 1; Console.WriteLine("alloc ok"); } catch (OutOfMemoryException) { Console.WriteLine("alloc oom"); } return 0;
      case "priority": Console.WriteLine("priority=0x" + GetPriorityClass(GetCurrentProcess()).ToString("X")); return 0;
      case "sleep": Thread.Sleep(int.Parse(a[1])); return 0;
    }
    return 2;
  }
}`;

type Run = { stdout: string; stderr: string; status: number | null; ms: number };
type Wall = { profile: string; sid: string; cleanup: string };

function csc(src: string, out: string) {
  execFileSync(CSC, ["/nologo", "/optimize+", "/target:exe", "/platform:x64", `/out:${out}`, src], { windowsHide: true, stdio: "ignore" });
}

function wallLine(stderr: string): Wall | null {
  const m = /wall profile=(\S+) sid=(S-1-15-2-[\d-]+) cleanup=(.*)/.exec(stderr);
  return m ? { profile: m[1], sid: m[2], cleanup: m[3].trim() } : null;
}

function teardown(stderr: string) {
  const m = /job processes=(\d+) alive_after_teardown=(\d+) teardown_ms=([\d.]+)/.exec(stderr);
  return m ? { processes: Number(m[1]), alive: Number(m[2]), ms: Number(m[3]) } : null;
}

function wallProfilesOf(pid: number): string[] {
  const r = spawnSync("reg.exe", ["query", MAPPINGS, "/s", "/f", `compute.wall.${pid}.`, "/d"], { encoding: "utf8", windowsHide: true });
  return [...new Set([...(r.stdout ?? "").matchAll(/compute\.wall\.\d+\.[0-9a-f]+/g)].map((m) => m[0]))]; // Moniker and DisplayName both hold it
}

function processesWithArg(exeName: string, marker: string): number[] {
  const out = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-Command", `Get-CimInstance Win32_Process -Filter "Name='${exeName}'" | Where-Object { $_.CommandLine -match '${marker}' } | ForEach-Object { $_.ProcessId }`],
    { encoding: "utf8", windowsHide: true },
  );
  return out.split(/\r?\n/).map((s) => Number(s.trim())).filter((n) => n > 0);
}

// Job Objects, AppContainers and csc.exe are Windows (premise.mjs reports this not run elsewhere).
// The owner's desktop: an AppContainer process cannot open the private desktop compute's job supervisor gives a job
// (an agent running the check), so every walled .NET probe died in user32's DLL init (0x8007045A) and printed nothing.
// In use worker-exec runs under the worker the owner starts with Compute-Give, on the owner's desktop.
premise("os=windows,owner-desktop", import.meta.url).gate(describe)("worker-exec.exe --wall (AppContainer + Job Object, Windows)", () => {
  let root = "";
  let exe = "";
  let probeSrc = "";
  let job = "";
  let tools = "";
  let canary = "";
  let target: ChildProcess | null = null;
  const sleepers: string[] = [];

  function run(args: string[], cmd: string, timeout = 60_000): Run {
    const t0 = performance.now();
    const r = spawnSync(exe, [...args, "--", cmd], { encoding: "utf8", windowsHide: true, timeout });
    return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", status: r.status, ms: performance.now() - t0 };
  }
  const base = (ramMb = 1024) => ["--cpu-pct", "100", "--ram-mb", String(ramMb), "--report", "--cwd", job];
  const probe = () => path.join(job, "probe.exe");

  beforeAll(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "worker-exec-wall-"));
    exe = path.join(root, "worker-exec.exe");
    csc(path.join(here, "worker-exec.cs"), exe);
    probeSrc = path.join(root, "probe.cs");
    writeFileSync(probeSrc, PROBE_CS);
    job = path.join(root, "job");
    tools = path.join(root, "tools");
    mkdirSync(job);
    mkdirSync(tools);
    csc(probeSrc, probe());
    copyFileSync(probe(), path.join(tools, "probe.exe"));
    canary = path.join(root, "canary.txt"); // in the owner's %TEMP%, outside --cwd
    writeFileSync(canary, "owner-secret");
    // A Medium-integrity sibling the job will try to read: the owner's own process, like a game client would be.
    target = spawn(path.join(tools, "probe.exe"), ["sleep", "120000"], { windowsHide: true, stdio: "ignore" });
  }, 60_000);

  afterAll(() => {
    target?.kill();
    for (const marker of sleepers) for (const pid of processesWithArg("probe.exe", marker)) spawnSync("taskkill", ["/pid", String(pid), "/f"], { windowsHide: true, stdio: "ignore" });
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("anti-map-hack: OpenProcess(PROCESS_VM_READ) on the owner's process is ERROR_ACCESS_DENIED inside the wall, works outside", () => {
    const pid = target!.pid!;
    const open = run(base(), `"${probe()}" vmread ${pid}`);
    expect(open.stdout, open.stderr).toContain("vmread ok=MZ"); // control: the probe really reads another process's memory

    const walled = run(["--wall", ...base()], `"${probe()}" vmread ${pid}`);
    expect(walled.stdout, walled.stderr).toContain(`vmread open_err=${ERROR_ACCESS_DENIED}`);
    expect(walled.stdout).not.toContain("vmread ok");
    expect(wallLine(walled.stderr)?.cleanup).toBe("ok");
  }, 90_000);

  it("anti-file-snoop: files outside --cwd are ERROR_ACCESS_DENIED for read and write; --cwd is read/write; --ro is read+execute only", () => {
    const outside = (p: string) => `"${p}" read "${canary}" & "${p}" write "${canary}" tampered & "${p}" list "%USERPROFILE%\\Documents" & "${p}" list "%USERPROFILE%"`;
    const inside = `"${probe()}" write "${path.join(job, "made.txt")}" job-data & "${probe()}" read "${path.join(job, "made.txt")}"`;

    const open = run(base(), `${outside(probe())}`);
    expect(open.stdout, open.stderr).toContain("read ok=owner-secret"); // control: the probe really reads it unwalled
    writeFileSync(canary, "owner-secret");

    const toolProbe = path.join(tools, "probe.exe");
    const walled = run(["--wall", "--ro", tools, ...base()], `${outside(probe())} & ${inside} & "${toolProbe}" priority & "${toolProbe}" write "${path.join(tools, "x.txt")}" y`);
    const lines = walled.stdout.split(/\r?\n/).filter(Boolean);
    expect(lines, walled.stderr).toEqual([
      `read io_err=${ERROR_ACCESS_DENIED}`,
      `write io_err=${ERROR_ACCESS_DENIED}`,
      `list io_err=${ERROR_ACCESS_DENIED}`,
      `list io_err=${ERROR_ACCESS_DENIED}`,
      "write ok",
      "read ok=job-data",
      "priority=0x20", // ran from the --ro dir (execute allowed) at NORMAL_PRIORITY_CLASS
      `write io_err=${ERROR_ACCESS_DENIED}`, // --ro is not writable
    ]);
    expect(readFileSync(canary, "utf8")).toBe("owner-secret");
    expect(existsSync(path.join(tools, "x.txt"))).toBe(false);
    expect(wallLine(walled.stderr)?.cleanup).toBe("ok");
  }, 90_000);

  it("zero ghosts inside the wall: a detached grandchild dies with the job, Normal priority, hard RAM cap holds, nothing left behind", () => {
    const marker = String(600_000 + (process.pid % 90_000)); // a sleeper that would run ~10 min if it survived
    sleepers.push(marker);
    const cmd = `start /b ping -n 30 127.0.0.1 >nul & start /b "" "${probe()}" sleep ${marker} & "${probe()}" priority & "${probe()}" alloc 400 & "${probe()}" sleep 1500 & exit 7`;
    const r = run(["--wall", ...base(256)], cmd);

    expect(r.status, r.stderr).toBe(7);
    expect(r.stdout).toContain("priority=0x20");
    expect(r.stdout).toContain("alloc oom"); // 400 MB inside a 256 MB job cap
    const t = teardown(r.stderr);
    expect(t, r.stderr).not.toBeNull();
    expect(t!.processes).toBeGreaterThanOrEqual(5); // cmd, ping, sleeper, priority probe, alloc probe (+ final sleep)
    expect(t!.alive).toBe(0);
    // alive 0 above is the event (the job emptied); its teardown ms was a 5 ms budget that a loaded PC broke.
    expect(processesWithArg("probe.exe", marker)).toEqual([]);
    expect(r.ms).toBeLessThan(29_000); // the event: back before the detached ping (30 echoes, ~29 s) would have let go

    const w = wallLine(r.stderr);
    expect(w, r.stderr).not.toBeNull();
    expect(w!.cleanup).toBe("ok");
    const acDir = path.join(process.env.LOCALAPPDATA!, "Packages", w!.profile);
    expect(existsSync(acDir), `${acDir} (container profile + its Temp) should be deleted`).toBe(false);
    expect(spawnSync("reg.exe", ["query", `${MAPPINGS}\\${w!.sid}`], { windowsHide: true }).status).not.toBe(0);
    const acl = execFileSync("icacls.exe", [job], { encoding: "utf8", windowsHide: true });
    expect(acl).not.toContain(w!.sid);
    expect(acl).not.toContain("S-1-15-2-");
    console.log(`[worker-exec --wall] teardown_ms=${t!.ms} processes=${t!.processes} total_run_ms=${r.ms.toFixed(0)}`);
  }, 90_000);

  it("a wall left by a killed worker-exec is swept by the next --wall run", async () => {
    // The job prints "inside" once cmd.exe runs in the container, i.e. after the profile exists.
    const victim = spawn(exe, ["--wall", ...base(), "--", `echo inside& "${probe()}" sleep 60000`], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const pid = victim.pid!;
    const exited = new Promise((res) => victim.once("exit", res));
    let profiles: string[] = [];
    try {
      await new Promise<void>((res, rej) => {
        let out = "";
        victim.stdout!.on("data", (d) => { out += d; if (out.includes("inside")) res(); });
        victim.once("exit", (code) => rej(new Error(`worker-exec exited ${code} before the job ran`)));
      });
      profiles = wallProfilesOf(pid);
      expect(profiles.length, "the killed worker-exec's profile should exist while it runs").toBe(1);
    } finally {
      spawnSync("taskkill", ["/pid", String(pid), "/f"], { windowsHide: true, stdio: "ignore" }); // kill-on-close takes the job with it
      await exited;
    }
    expect(wallProfilesOf(pid)).toEqual(profiles); // finally{} never ran: the profile leaked

    const next = run(["--wall", ...base()], "exit 0");
    expect(next.status, next.stderr).toBe(0);
    expect(wallProfilesOf(pid)).toEqual([]);
    expect(existsSync(path.join(process.env.LOCALAPPDATA!, "Packages", profiles[0]))).toBe(false);
  }, 90_000);
});
