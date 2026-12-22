// Job sandbox tests: the Linux scope/overlay command builders, the no-priority-throttling rule, and (on Windows) a real
// worker-exec.exe Job Object run proving a detached `start /b` child is gone when the job ends. Live Linux proof:
// `bun worker-agent/sandbox-proof.ts` on a Linux worker host.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { premise } from "../../tools/premise.mjs";
// @ts-expect-error plain-JS worker module, no types
import * as W from "./compute-worker.mjs";

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const CSC = path.join(process.env.WINDIR || "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");

describe("no priority throttling (rejected fix #1: never choke work by priority; route it off the PC instead)", () => {
  it("neither the worker nor worker-exec lowers priority or nices jobs", () => {
    const sources = { "compute-worker.mjs": readFileSync(path.join(here, "compute-worker.mjs"), "utf8"), "worker-exec.cs": readFileSync(path.join(here, "worker-exec.cs"), "utf8") };
    const banned = /BELOW_NORMAL_PRIORITY_CLASS\s*=|PriorityClass\s*=|PRIORITY_BELOW_NORMAL|LimitFlags[^;]*JOB_OBJECT_LIMIT_PRIORITY_CLASS|["']nice["']|["']-n["'],\s*["']\d+["']|renice|ionice/;
    for (const [file, src] of Object.entries(sources)) {
      const hit = src.split("\n").find((l) => banned.test(l));
      expect(hit, `${file} throttles job priority; see ~/.agents/skills/take-a-step-back/references/rejected-fixes.md #1`).toBeUndefined();
    }
  });
});

describe("Linux job sandbox command builders", () => {
  it("runs a job in its own transient systemd scope killed as one control group, bound to the worker's service", () => {
    const unit = W.scopeUnit("job/42 x");
    expect(unit).toMatch(/^cw-[0-9a-f]{8}-job-job_42_x\.scope$/);
    const [file, args] = W.linuxJobArgv({ unit, cmd: "make -j && echo ok", cpuQuotaPct: 1200.4, memMaxMb: 4096, systemd: true, bindTo: "compute-worker.service" });
    expect(file).toBe("systemd-run");
    expect(args.slice(0, 5)).toEqual(["--user", "--scope", "--quiet", "--collect", `--unit=${unit}`]);
    const props = args.filter((_: string, i: number) => args[i - 1] === "-p");
    expect(props).toEqual(["KillMode=control-group", "TimeoutStopSec=5s", "BindsTo=compute-worker.service", "After=compute-worker.service", "CPUQuota=1200%", "MemoryHigh=75%", "MemoryMax=4096M", "IOWeight=50"]);
    expect(args.slice(-6)).toEqual(["--", "bash", "-o", "pipefail", "-lc", "make -j && echo ok"]);
  });

  it("a machine that is all the fleet's (100%) gets no CPUQuota and no thread cap; a donor's smaller share is its quota", () => {
    expect(W.linuxCpuQuotaFor(100, 12)).toBeNull();
    expect(W.linuxCpuQuotaFor(50, 12)).toBe(600);
    const [, args] = W.linuxJobArgv({ unit: "u.scope", cmd: "true", cpuQuotaPct: W.linuxCpuQuotaFor(100, 12), memMaxMb: 512, systemd: true });
    expect(args.join(" ")).not.toMatch(/CPUQuota/);
    const src = readFileSync(new URL("./compute-worker.mjs", import.meta.url), "utf8");
    expect(src).not.toMatch(/Math\.min\(cpuPct, 70\)|env\[k\] = parCap|CARGO_BUILD_JOBS/);
  });

  it("without a worker service or systemd it does not invent a binding, and never wraps the job in nice", () => {
    const [, scoped] = W.linuxJobArgv({ unit: "u.scope", cmd: "true", cpuQuotaPct: 50, memMaxMb: 10, systemd: true });
    expect(scoped.join(" ")).not.toMatch(/BindsTo|nice/);
    expect(scoped).toContain("MemoryMax=64M");
    expect(W.linuxJobArgv({ unit: "u.scope", cmd: "true", cpuQuotaPct: 50, memMaxMb: 512, systemd: false })).toEqual(["bash", ["-o", "pipefail", "-lc", "true"]]);
  });

  it("omits undelegated cgroup controllers (e.g. a VPS without io) and passes explicit --working-directory when cwd is set", () => {
    const [, args] = W.linuxJobArgv({
      unit: "u.scope",
      cmd: "cargo test",
      cpuQuotaPct: 600,
      memMaxMb: 8192,
      systemd: true,
      cwd: "/srv/work/job1",
      controllers: new Set(["cpu", "memory", "pids"]),
    });
    expect(args).toContain("--working-directory=/srv/work/job1");
    const props = args.filter((_: string, i: number) => args[i - 1] === "-p");
    expect(props).toContain("CPUQuota=600%");
    expect(props).toContain("MemoryMax=8192M");
    expect(props.some((p: string) => p.startsWith("IOWeight="))).toBe(false);
  });

  it("mounts the shared store read-only under a per-job upper dir and unmounts it (lazily if busy)", () => {
    const p = { lower: "/srv/w/.compute-worker/store/repo", upper: "/srv/w/.compute-worker/work/j/upper", work: "/srv/w/.compute-worker/work/j/work", merged: "/srv/w/.compute-worker/work/j/merged" };
    const opts = `lowerdir=${p.lower},upperdir=${p.upper},workdir=${p.work}`;
    expect(W.overlayMountArgv("kernel", p)).toEqual(["mount", ["-t", "overlay", "overlay", "-o", opts, p.merged]]);
    expect(W.overlayMountArgv("fuse", p)).toEqual(["fuse-overlayfs", ["-o", opts, p.merged]]);
    expect(W.overlayUnmountArgv("kernel", p.merged)).toEqual(["umount", [p.merged]]);
    expect(W.overlayUnmountArgv("kernel", p.merged, true)).toEqual(["umount", ["-l", p.merged]]);
    const [fuseUmount, fuseArgs] = W.overlayUnmountArgv("fuse", p.merged, true);
    expect(fuseUmount).toMatch(/^fusermount3?$/);
    expect(fuseArgs).toEqual(["-u", "-z", p.merged]);
  });

  it("refuses paths that would split overlay's option string", () => {
    const p = { lower: "/a,upperdir=/etc", upper: "/u", work: "/w", merged: "/m" };
    expect(() => W.overlayMountArgv("fuse", p)).toThrow(/unsafe path/);
    expect(() => W.overlayMountArgv("kernel", { ...p, lower: "/a:/b" })).toThrow(/unsafe path/);
  });

  it("refuses heavy pool jobs (cw-*-job-* scopes) on a runner serving doors", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const dir = mkdtempSync(path.join(os.tmpdir(), "cw-door-seats-"));
    try {
      // No seats file: not a door runner.
      expect(W.doorRunnerJobBlock({ doorRunnerDir: dir, env: {} })).toBeNull();
      // Default seats written by door.mjs (`0 3-11 3`): doors only, refuse pool jobs before spawning any scope.
      writeFileSync(path.join(dir, "seats"), "0 3-11 3\n");
      const block = W.doorRunnerJobBlock({ doorRunnerDir: dir, env: {} });
      expect(block?.reason).toMatch(/door runner.*doors only/i);
      // Explicit override lets jobs run when asked.
      expect(W.doorRunnerJobBlock({ doorRunnerDir: dir, env: { COMPUTE_JOBS_ON_DOOR_RUNNER: "1" } })).toBeNull();
      // Even with job seats offered (> 0), refuse while a door seat lock is active.
      writeFileSync(path.join(dir, "seats"), "3 3-11 3\n");
      expect(W.doorRunnerJobBlock({ doorRunnerDir: dir, env: {} })).toBeNull();
      mkdirSync(path.join(dir, "1.lock"));
      writeFileSync(path.join(dir, "1.lock", "pid"), String(process.pid));
      expect(W.doorRunnerJobBlock({ doorRunnerDir: dir, env: {}, isAlive: () => true })?.reason).toMatch(/door seat/i);
      expect(W.doorRunnerJobBlock({ doorRunnerDir: dir, env: {}, isAlive: () => false })).toBeNull();
      // runJob itself returns exit 75 (yielded) and never spawns a scope.
      writeFileSync(path.join(dir, "seats"), "0 3-11 3\n");
      const sent: Array<Record<string, unknown>> = [];
      const fakeWs = { readyState: 1, OPEN: 1, send: (s: string) => sent.push(JSON.parse(s)) };
      await W.runJob({ jobId: "job-blocked", kind: "cpu", cmd: "echo should-not-run" }, fakeWs, null, null, { doorRunnerDir: dir });
      expect(sent.find((m) => m.type === "job_exit")).toMatchObject({ jobId: "job-blocked", code: W.EXIT_PREEMPTED, yielded: true });
      expect(String(sent.find((m) => m.type === "job_error")?.message ?? "")).toMatch(/door runner/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function pingsAlive(count: number): number[] {
  const out = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-Command", `Get-CimInstance Win32_Process -Filter "Name='PING.EXE'" | Where-Object { $_.CommandLine -match ' -n ${count} ' } | ForEach-Object { $_.ProcessId }`],
    { encoding: "utf8", windowsHide: true },
  );
  return out.split(/\r?\n/).map((s) => Number(s.trim())).filter((n) => n > 0);
}

// Job Objects, AppContainers and csc.exe are Windows (premise.mjs reports this not run elsewhere).
premise("os=windows", import.meta.url).gate(describe)("worker-exec.exe Job Object (Windows)", () => {
  it("the cmd.exe fallback forwards quoted code and arguments exactly once", async () => {
    const { windowsCommandLine } = await import("../../tools/compute-pool/supervise.mjs" as string);
    const words = ["A&B", "two words", "", "a|b", "C:\\a b\\", "it's"];
    const cmd = windowsCommandLine([process.execPath, "-e", "console.log(JSON.stringify(process.argv.slice(1)))", "--", ...words]);
    const { args, windowsVerbatimArguments } = W.windowsShell(cmd);
    const r = spawnSync("cmd.exe", args, { windowsVerbatimArguments, encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual(words);
  });

  it("ends a detached `start /b` child with the job (0 survivors), runs at Normal priority, passes the exit code through", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "worker-exec-test-"));
    const ghostCount = 31000 + (process.pid % 900); // a ping that would run ~8.6 h if it survived
    try {
      const exe = path.join(dir, "worker-exec.exe");
      execFileSync(CSC, ["/nologo", "/optimize+", "/target:exe", "/platform:x64", `/out:${exe}`, path.join(here, "worker-exec.cs")], { windowsHide: true, stdio: "ignore" });

      // Negative control: the same `start /b` without the job outlives its cmd.exe, so the check below can see a ghost.
      spawnSync("cmd.exe", ["/d", "/s", "/c", `start /b ping -n ${ghostCount + 1} 127.0.0.1 >nul`], { windowsHide: true, stdio: "ignore" });
      const control = pingsAlive(ghostCount + 1);
      for (const pid of control) spawnSync("taskkill", ["/pid", String(pid), "/f"], { windowsHide: true, stdio: "ignore" });
      expect(control.length, "negative control: an unjobbed start /b child should survive").toBe(1);

      const cmd = `start /b ping -n ${ghostCount} 127.0.0.1 >nul & powershell -NoProfile -Command "[Console]::Out.Write('priority=' + (Get-Process -Id $PID).PriorityClass)" & exit 7`;
      const t0 = performance.now();
      // Test timeouts in this file are hang backstops only: every wait inside ends on an event (exit, line, port, file), and pass/fail comes from those events, never from the clock.
      const r = spawnSync(exe, ["--cpu-pct", "100", "--ram-mb", "1024", "--report", "--cwd", dir, "--", cmd], { encoding: "utf8", windowsHide: true, timeout: 60_000 });
      const ms = performance.now() - t0;
      expect(r.stdout).toContain("priority=Normal");
      expect(r.status).toBe(7);
      const report = /job processes=(\d+) alive_after_teardown=(\d+) teardown_ms=([\d.]+)/.exec(r.stderr);
      expect(report, r.stderr).not.toBeNull();
      expect(Number(report![1])).toBeGreaterThanOrEqual(3); // cmd, ping, powershell
      expect(Number(report![2])).toBe(0);
      expect(pingsAlive(ghostCount)).toEqual([]);
      expect(ms).toBeLessThan(30_000); // returned when cmd.exe did, not when the 8.6 h ping would have
    } finally {
      for (const pid of pingsAlive(ghostCount)) spawnSync("taskkill", ["/pid", String(pid), "/f"], { windowsHide: true, stdio: "ignore" });
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);
});
