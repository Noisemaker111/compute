// Proof for compute's event-driven supervisor (supervise.mjs + win-supervise.exe): real processes, real OS events, no mocks.
// Each test measures the event latency it claims; Windows-only cases (Job Object, crash reporter, --detach) skip elsewhere.
// @ts-ignore plain .mjs module
import "./test-env.mjs";
import { afterAll, describe, expect } from "bun:test";
import { partTest } from "./fixtures/part-bun-test.ts";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { issueFor, issueLogWarm, issuesLedgerPath, mayResolve, programOf, recordRun, recordRunAsync, whereCommand } from "./issue-log.mjs";
import { commandLine, MarkerStream } from "./remote.mjs";
import { ensureWinSupervise, acctToCost, cgroupAcct, EXIT, Liveness, LinuxTree, linuxScopeCommand, OutputSieve, prestartWinSupervise, quoteWinArg, SpinDetector, startLines, supervise, tryDirectExec } from "./supervise.mjs";
import { premise } from "../premise.mjs";
import { nativeExe } from "../native.mjs";
// What each gated test needs from the machine (premise.mjs): where it does not hold, the test is reported not run.
const onWindows = premise("os=windows", import.meta.url);
const onLinux = premise("os=linux", import.meta.url);
const onSystemd = premise("os=linux,systemd-user", import.meta.url);
// A detached grandchild is caught by a Job Object on Windows and only by a systemd user scope on Linux: where neither
// exists, the ghost tests could not show what they claim (they used to return early and pass).
const catchesGrandchildren = premise(process.platform === "win32" ? "os=windows" : "os=linux,systemd-user", import.meta.url);

// Split in two (supervise-1of2.test.ts, supervise-2of2.test.ts) so the door runs the halves side by side.
const test = partTest(import.meta.url);

const IS_WIN = process.platform === "win32";
const NODE = (Bun.which("node") ?? "node").replace(/\\/g, "/"); // child workloads run on real Node (its idle loop is truly flat)
const tmp = mkdtempSync(path.join(os.tmpdir(), "supervise-test-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const js = (code: string) => `"${NODE}" -e ${JSON.stringify(code).replace(/\$/g, "\\$")}`;

test("Linux supervisor launches inside the fluid pool slice with no CPU cap on that slice (RAM only)", () => {
  const limits = { cores: null, ramGb: null, slice: "compute-pool.slice", ioWeight: 10 };
  const cmd = ["node", "-v"];
  // Each job's own memory ceiling, so a runaway is OOM-killed alone.
  const cage = ["-p", "MemoryMax=16G", "-p", "MemorySwapMax=0", "-p", "OOMPolicy=kill"];
  const r = linuxScopeCommand("compute-sup-test", cmd, limits, true);
  expect(r.cgroup.replace(/\\/g, "/")).toEndWith("/compute.slice/compute-pool.slice/compute-sup-test.scope");
  expect(r.setup).toEqual([
    ["--user", "start", "compute-pool.slice"],
    ["--user", "set-property", "--runtime", "compute-pool.slice", "CPUQuota=", "CPUWeight=", "MemoryMax=infinity", "IOWeight=10"],
  ]);
  expect(r.argv).toEqual([
    "systemd-run", "--user", "--scope", "--quiet", "--collect", "--unit=compute-sup-test",
    "--slice=compute-pool.slice", ...cage, "--", ...cmd,
  ]);
  const noIo = linuxScopeCommand("compute-sup-test", cmd, limits);
  expect(noIo.setup[1]).toEqual(r.setup[1].slice(0, -1));
  expect(noIo.argv).toEqual(r.argv);
  const capped = linuxScopeCommand("compute-sup-test", cmd, { ...limits, cores: 4, ramGb: 12 });
  // An owner's core slider limits admission (the lease), never the slice: no CPU cap is set.
  expect(capped.setup[1]).toEqual(["--user", "set-property", "--runtime", "compute-pool.slice", "CPUQuota=", "CPUWeight=", "MemoryMax=12G"]);
  expect(capped.argv).toEqual(r.argv);
  // No limits still names the slice (systemd's default app.slice), so the scope's cgroup path is known before it exists.
  const plain = linuxScopeCommand("compute-sup-test", cmd, null);
  expect(plain.setup).toEqual([]);
  expect(plain.argv).toEqual([...r.argv.slice(0, 6), "--slice=app.slice", ...cage, "--", ...cmd]);
  expect(plain.cgroup.replace(/\\/g, "/")).toEndWith("/app.slice/compute-sup-test.scope");
});
/** Whether `pid` still runs. A zombie does not: a killed grandchild is reparented to init (PID 1), which reaps it on its
 * own time, and until then signal 0 still answers. Under load init lagged past supervise's return and the ghost tests
 * failed on dead processes (a VPS, load 25 on 12 cores: `Z`, ppid 1). */
const alive = (pid: number) => {
  if (IS_WIN) return !/No tasks/i.test(spawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/NH"], { encoding: "utf8" }).stdout);
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform !== "linux") return true;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return !/^[ZX]/.test(stat.slice(stat.lastIndexOf(")") + 2));
  } catch {
    return false; // reaped between the signal and the read
  }
};

onLinux.gate(test)("a zombie waiting on its reaper is not alive, though signal 0 still answers for it", async () => {
  // The child exits 0.3 s after its parent execs into sleep, which never waits: a zombie for as long as the sleep runs.
  // A child that exited at once (`true &`) was reaped by dash before the exec in 30 of 300 runs on the door runner, and
  // the poll for its zombie spun until bun killed it at 50 s (2026-12-21: the after-land Bun stage's failures, and a
  // landing). The child alone holds stderr (the exec'd sleep closes its own), so stderr's end is the child's exit.
  const p = Bun.spawn(["sh", "-c", "sleep 0.3 & echo $!; exec sleep 30 2>&-"], { stdout: "pipe", stderr: "pipe" });
  try {
    const reader = p.stdout.getReader();
    const pid = Number(new TextDecoder().decode((await reader.read()).value).trim());
    reader.releaseLock();
    const state = () => {
      try {
        const s = readFileSync(`/proc/${pid}/stat`, "utf8");
        return s.slice(s.lastIndexOf(")") + 2, s.lastIndexOf(")") + 3);
      } catch {
        return "gone";
      }
    };
    await new Response(p.stderr).text();
    // The kernel closes an exiting process's files a moment before it marks it a zombie: read again across that gap.
    let seen = state();
    for (let i = 0; seen !== "Z" && seen !== "gone" && i < 10_000; i++) seen = state();
    expect(seen).toBe("Z");
    expect(() => process.kill(pid, 0)).not.toThrow();
    expect(alive(pid)).toBe(false);
  } finally {
    p.kill();
  }
});
/** Runs supervise and keeps the stamped line each child prints (`<TAG> <Date.now()>`), so latency is event -> return. */
async function run(opts: Record<string, unknown>) {
  const stamps: Record<string, number> = {};
  const events: any[] = [];
  const lines: string[] = [];
  const grab = (l: string) => {
    lines.push(l);
    const m = /^([A-Z]+) (\d{13})/.exec(l);
    if (m) stamps[m[1]] = Number(m[2]);
  };
  const r: any = await supervise({ cwd: tmp, out: grab, err: grab, onEvent: (e: any) => events.push(e), ...opts });
  return { ...r, stamps, events, lines, doneAt: Date.now() };
}

onLinux.gate(test)("a matching line delivered after stop cannot change the local exit", async () => {
  for (const flag of ["untilLog", "failOn"]) {
    const ac = new AbortController();
    const lines: string[] = [];
    const r = await run({
      // One write, so the matching line is already in the pipe when stop kills the job. bash's printf writes per line,
      // and under load the kill landed between its two writes: the line was never sent, not delivered late.
      cmd: js("process.stdout.write('stop here\\nmatching line\\n')"),
      signal: ac.signal,
      [flag]: "matching line",
      out: (line: string) => {
        lines.push(line);
        if (line === "stop here") ac.abort();
      },
    });
    expect(lines).toContain("matching line");
    expect(r.code).toBe(130);
  }
});

onLinux.gate(test)("Linux reports the signal that killed the root", async () => {
  for (const [signal, code] of [["SEGV", 139], ["ABRT", 134], ["INT", 130], ["KILL", 137]]) {
    const r = await run({ cmd: `ulimit -c 0; kill -${signal} $$` });
    expect(r.rootExit).toBe(code);
    expect(r.code).toBe(code);
  }
});

premise("bash", import.meta.url).gate(test)("supervised pipelines retain the producer's exit and the filter's output", async () => {
  for (const code of [17, 0]) {
    const r = await run({ cmd: `{ echo first; echo second; exit ${code}; } | tail -n 1` });
    expect(r.lines).toEqual(["second"]);
    expect(r.code).toBe(code);
  }
});

describe("tree exit is an OS event", () => {
  onWindows.gate(test)("a detached `start /b ping` grandchild never holds the pipe: return before it ends, 0 survivors, Normal priority", async () => {
    const totals: number[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await run({ cmdline: 'cmd.exe /d /c "start /b ping -n 30 127.0.0.1 & echo hi"' });
      totals.push(r.ms);
      expect(r.code).toBe(0);
      expect(r.reason).toBe("exit");
      expect(r.lines).toContain("hi");
      const ping = r.procs.find((p: any) => /^ping\.exe$/i.test(p.name));
      expect(ping).toBeTruthy(); // the grandchild really started inside the job
      expect(alive(ping.pid)).toBe(false); // alive_after_teardown = 0
      expect(r.survivors).toBe(0);
      expect(r.pipeHeld).toBe(false);
      expect(r.events.find((e: any) => e.t === "started").priority).toBe(32); // NORMAL_PRIORITY_CLASS, never throttled
    }
    console.log(`detached-grandchild run totals: ${totals.map((t) => t.toFixed(0)).join(", ")} ms (ping would have held the pipe ~29 s)`);
    // The event, not a budget: every run returned while ping (30 echoes, ~29 s) still held its copy of the pipe; a run
    // that waited on the pipe would last as long as ping. The totals above are the speed (~100 ms on an idle PC).
    expect(Math.max(...totals)).toBeLessThan(29_000);
  });

  catchesGrandchildren.gate(test)("a grandchild left in the background dies with its root (0 survivors)", async () => {
    // The root spawns a detached grandchild that shares its stdout (Windows: DETACHED_PROCESS; Linux: setsid, so it leaves
    // the process group and only the cgroup scope catches it), prints its pid and exits at once.
    const r = await run({ cmd: js("const c=require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{detached:true,stdio:'inherit'});console.log('PIDS '+c.pid);c.unref()") });
    expect(r.code).toBe(0);
    expect(r.ms).toBeLessThan(30_000); // the event: back before the grandchild's 30 s sleep ends, which would have held the pipe
    const pid = Number(r.lines.find((l: string) => l.startsWith("PIDS"))?.split(" ")[1]);
    expect(pid).toBeGreaterThan(0);
    expect(r.survivors).toBe(0);
    expect(alive(pid)).toBe(false);
    console.log(`background grandchild (pid ${pid}) gone with its root: total ${r.ms.toFixed(0)} ms, teardown ${r.teardownMs?.toFixed(2)} ms, ${r.platform}`);
  });

  // Zero ghosts on every way a job ends: the root exits 0, the root fails, the caller cancels while the root still runs.
  // Each root leaves a detached grandchild (Linux: setsid, outside the process group) and a plain child behind.
  const ghostRoot = (end: string) =>
    js(`const cp=require('child_process');const o={detached:true,stdio:'inherit'};const a=cp.spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],o);const b=cp.spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{stdio:'inherit'});console.log('PIDS '+a.pid+' '+b.pid);a.unref();b.unref();${end}`);
  for (const [name, end, code] of [["exit 0", "process.exitCode=0", 0], ["failure (exit 3)", "process.exitCode=3", 3], ["cancel", "setTimeout(()=>{},30000)", EXIT.stopped]] as const) {
    catchesGrandchildren.gate(test)(`zero ghosts after ${name}: the whole tree is gone when supervise returns`, async () => {
      const ac = new AbortController();
      let line = "";
      const r = await run({ cmd: ghostRoot(end), signal: ac.signal, out: (l: string) => l.startsWith("PIDS") && ((line = l), name === "cancel" && ac.abort()) });
      expect(r.code).toBe(code);
      const pids = line.split(" ").slice(1).map(Number);
      expect(pids.length).toBe(2);
      for (const pid of pids) expect(alive(pid)).toBe(false);
      expect(r.survivors).toBe(0);
      console.log(`zero ghosts after ${name}: ${pids.length} leftover processes gone, total ${r.ms.toFixed(0)} ms, phases ${JSON.stringify(r.phases)}`);
    });
  }

  onSystemd.gate(test)("Linux: the scope's cgroup path is known before it exists and matches where systemd puts the job", async () => {
    const r = await run({ cmd: "cat /proc/self/cgroup" });
    expect(r.platform).toBe("linux-cgroup"); // its premise says the user scope exists: a missing one is a failure
    const line = r.lines.find((l: string) => l.startsWith("0::"))!;
    const scope = /\/(compute-sup-[^/]+)\.scope$/.exec(line)![1];
    expect(path.join("/sys/fs/cgroup", line.slice(3))).toBe(linuxScopeCommand(scope, ["true"], null).cgroup);
  });
});

describe("the job's real cost is the kernel's whole-tree accounting", () => {
  catchesGrandchildren.gate(test)("CPU of a child that exited before the root, the process count and peak memory all reach the result", async () => {
    // Two children each burn ~600 ms of CPU; one ends long before the root, so only accounting that keeps exited
    // processes (Job Object totals, cgroup cpu.stat) can see both. The root holds 150 MB at once.
    // CPU time, not wall time: a 600 ms wall-clock spin gets less CPU than that on a loaded PC.
    const burn = "const t=process.cpuUsage();for(;;){for(let i=0;i<1e6;i++);if(process.cpuUsage(t).user>=600000)break}";
    const r = await run({
      cmd: js(`const cp=require('child_process');cp.execFileSync(process.execPath,['-e','${burn}']);const c=cp.spawn(process.execPath,['-e','${burn}']);const b=Buffer.alloc(150*2**20,1);c.on('exit',()=>console.log('B '+b[9]))`),
    });
    expect(r.code).toBe(0);
    const a = r.acct;
    expect(a).toBeTruthy();
    // Windows: the Job Object's exact totals. Linux: the scope's counters at its last sample, at most 250 ms short.
    expect(a.userS + a.kernelS).toBeGreaterThan(IS_WIN ? 1.0 : 0.9);
    expect(a.procs).toBeGreaterThanOrEqual(3);
    if (a.peakRamMb != null) expect(a.peakRamMb).toBeGreaterThan(140);
    if (IS_WIN) expect(a.peakRamMb).not.toBeNull();
    console.log(`whole-tree cost: user ${a.userS.toFixed(2)} s, kernel ${a.kernelS.toFixed(2)} s, ${a.procs} processes, peak ${a.peakRamMb?.toFixed(0)} MB, wall ${(r.ms / 1000).toFixed(2)} s`);
  }, 30_000); // three Node starts in a row; a busy Windows desktop takes seconds per process start

  onLinux.gate(test)("a tree that has emptied keeps its last CPU and I/O totals, so a sample after the root's exit never reads 0", async () => {
    // A process group of one: Node writes 1 MiB, says so, and exits when its stdin closes. Once it is reaped nothing of
    // the tree is left to read; before the fix that sample reported I/O 0 B and CPU 0 ms.
    const f = path.join(tmp, "tree-io.bin");
    const code = `require('fs').writeFileSync(${JSON.stringify(f)},Buffer.alloc(2**20,1));console.log('written');process.stdin.on('end',()=>process.exit(0));process.stdin.resume()`;
    const child = spawn(NODE, ["-e", code], { detached: true, stdio: ["pipe", "pipe", "ignore"] });
    await new Promise((r) => child.stdout!.once("data", r));
    const tree = new LinuxTree(child.pid!, null);
    const live = tree.stat();
    expect(live.active).toBe(1);
    expect(live.io).toBeGreaterThanOrEqual(2 ** 20);
    child.stdin!.end();
    await new Promise((r) => child.once("exit", r));
    const gone = tree.stat();
    expect(gone.active).toBe(0);
    expect(gone.io).toBe(live.io);
    expect(gone.cpuMs).toBe(live.cpuMs);
  });

  test("cgroupAcct reads a scope's cpu.stat, memory.peak and io.stat in the Job Object's units; acctToCost makes ledger units", () => {
    const cg = mkdtempSync(path.join(tmp, "cg-"));
    writeFileSync(path.join(cg, "cpu.stat"), "usage_usec 3500000\nuser_usec 3000000\nsystem_usec 500000\nnr_periods 0\n");
    writeFileSync(path.join(cg, "memory.peak"), String(512 * 2 ** 20) + "\n");
    writeFileSync(path.join(cg, "io.stat"), `259:0 rbytes=${2 ** 20} wbytes=${3 * 2 ** 20} rios=1 wios=2\n8:0 rbytes=${2 ** 20} wbytes=0 rios=1 wios=0\n`);
    const raw = cgroupAcct(cg);
    expect(raw).toEqual({ user: 30_000_000, kernel: 5_000_000, peakMem: 512 * 2 ** 20, read: 2 * 2 ** 20, write: 3 * 2 ** 20 });
    expect(acctToCost(raw, 4)).toEqual({ userS: 3, kernelS: 0.5, procs: 4, peakRamMb: 512, ioReadMb: 2, ioWriteMb: 3 });
    expect(acctToCost({ user: 1e7, kernel: 0, procs: 2, peakMem: null, read: 0, write: 0 }, 9).procs).toBe(2); // the job's own count wins
    expect(cgroupAcct(path.join(cg, "gone"))).toBeNull();
    expect(acctToCost(null)).toBeNull();
  });
});

describe("--stall is deadlock detection only", () => {
  // The three wall-clock cases (a quiet CPU burn, a quiet disk writer, a true deadlock) are in supervise-stall.perf.test.ts.
  test("the stall clock: any one of CPU, I/O or output moving resets it", () => {
    const l = new Liveness(1000, 0);
    expect(l.sample({ cpuMs: 0, io: 0 }, 0)).toBeNull();
    expect(l.sample({ cpuMs: 0, io: 0 }, 900)).toBeNull();
    expect(l.sample({ cpuMs: 16, io: 0 }, 1500)).toBeNull(); // CPU moved
    expect(l.sample({ cpuMs: 16, io: 9 }, 2400)).toBeNull(); // I/O moved
    l.output(5);
    expect(l.sample({ cpuMs: 16, io: 9 }, 3300)).toBeNull(); // output moved
    expect(l.sample({ cpuMs: 16, io: 9 }, 4000)).toBeNull();
    expect(l.sample({ cpuMs: 16, io: 9 }, 4300)?.flatMs).toBe(1000);
  });
});

describe("--until-* and --fail-on fire on the event", () => {
  // Each job prints LATER on its own clock seconds after its event. Firing on the event means the job was torn down
  // before LATER: on a loaded PC the job and the supervisor slow down together, so that order holds where a 150 ms
  // budget did not, and a poll or a wait for exit would still print LATER. The lag is logged as the speed.
  const later = (ms: number) => `setTimeout(()=>console.log('LATER '+Date.now()),${ms});`;
  const tornDownFirst = (r: any) => expect(r.lines.some((l: string) => l.startsWith("LATER"))).toBe(false);
  /** A free port below the kernel's ephemeral range, so no connect() anywhere on the box takes it as its source port.
   * Random ports in 47000-48999 sat inside that range, and on a busy box 11% of them were held by TIME_WAIT
   * connections (a VPS: 28k TIME_WAIT, the whole range), so the job's server died on EADDRINUSE before its event. */
  const quietPort = async () => {
    const low = process.platform === "linux" ? Number(readFileSync("/proc/sys/net/ipv4/ip_local_port_range", "utf8").trim().split(/\s+/)[0]) : 49152;
    const top = Math.min(32000, low);
    for (;;) {
      const port = top - 12000 + Math.floor(Math.random() * 12000);
      const free = await new Promise<boolean>((resolve) => {
        const srv = net.createServer().once("error", () => resolve(false));
        srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)));
      });
      if (free) return port;
    }
  };
  test("--until-log returns exit 0 on the line and tears the server down before its next line", async () => {
    const r = await run({ cmd: js(`setTimeout(()=>console.log('READY '+Date.now()),300);${later(3300)}setTimeout(()=>{},30000)`), untilLog: /^READY/ });
    expect(r.code).toBe(0);
    expect(r.reason).toBe("until-log");
    const lag = r.doneAt - r.stamps.READY;
    console.log(`--until-log: fired and torn down ${lag} ms after the line`);
    expect(lag).toBeGreaterThanOrEqual(0);
    tornDownFirst(r);
    expect(r.survivors).toBe(0);
  });

  test("--until-port returns exit 0 on the listen, before the server's next line", async () => {
    const port = await quietPort();
    const r = await run({ cmd: js(`setTimeout(()=>require('net').createServer().listen(${port},'127.0.0.1',()=>{console.log('LISTEN '+Date.now());${later(3000)}}),400)`), untilPort: port });
    expect(r.code).toBe(0);
    expect(r.reason).toBe("until-port");
    const lag = r.doneAt - r.stamps.LISTEN;
    console.log(`--until-port: fired and torn down ${lag} ms after listen`);
    tornDownFirst(r);
  });

  test("--until-http waits through 503s and returns exit 0 on the first 200, before the server's next line", async () => {
    const port = await quietPort();
    const server = `const t0=Date.now();let ok=0;require('http').createServer((q,s)=>{if(Date.now()-t0<900){s.statusCode=503;return s.end('warming')}if(!ok){ok=Date.now();console.log('OK '+ok);${later(3000)}}s.end('up')}).listen(${port},'127.0.0.1')`;
    const r = await run({ cmd: js(server), untilHttp: `http://127.0.0.1:${port}/health` });
    expect(r.code).toBe(0);
    expect(r.reason).toBe("until-http");
    const lag = r.doneAt - r.stamps.OK;
    console.log(`--until-http: fired and torn down ${lag} ms after the first 200`);
    tornDownFirst(r);
  });

  test("--fail-on tears the job down on the error line, before its next line, exit 1 with the line", async () => {
    const r = await run({ cmd: js(`console.log('warming up');setTimeout(()=>console.error('FATAL '+Date.now()+' device lost'),300);${later(3300)}setTimeout(()=>{},30000)`), failOn: /FATAL/ });
    expect(r.code).toBe(EXIT.failOn);
    expect(r.reason).toBe("fail-on");
    expect(r.detail).toContain("device lost");
    const lag = r.doneAt - r.stamps.FATAL;
    console.log(`--fail-on: torn down ${lag} ms after the line`);
    tornDownFirst(r);
    expect(r.survivors).toBe(0);
  });

  test("exiting before the --until-log line is exit 126, not a silent pass", async () => {
    const r = await run({ cmd: "echo nothing to see", untilLog: /READY/ });
    expect(r.code).toBe(EXIT.beforeEvent);
    expect(r.reason).toBe("exited-before-event");
  });

  test("an abort signal (Ctrl-C) ends the tree with 130", async () => {
    const ac = new AbortController();
    const p = run({ cmd: js(`console.log('UP '+Date.now());${later(3000)}setTimeout(()=>{},30000)`), signal: ac.signal, out: (l: string) => l.startsWith("UP") && ac.abort() });
    const r = await p;
    expect(r.code).toBe(EXIT.stopped);
    tornDownFirst(r);
  });
});

describe("Windows crash reporters and --detach", () => {
  onWindows.gate(test)("a crash reporter starting inside the job fails fast with exit 125 and its name", async () => {
    const fake = path.join(tmp, "CrashReportClient.exe");
    copyFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe"), fake);
    const r = await run({ cmdline: `cmd.exe /d /c "${fake}" /d /c ping -n 30 127.0.0.1` });
    expect(r.code).toBe(EXIT.crash);
    expect(r.reason).toBe("crash-reporter");
    expect(r.detail).toMatch(/CrashReportClient\.exe/);
    expect(r.ms).toBeLessThan(29_000); // the event: torn down at the reporter's start, not when its 30 pings (~29 s) end
    expect(r.survivors).toBe(0);
  });

  onWindows.gate(test)("--detach returns at the event and leaves the job running, its output going to the log", async () => {
    const log = path.join(tmp, "detached.log");
    const r = await run({ cmd: js("console.log('READY '+Date.now());setTimeout(()=>console.log('AFTER the caller left'),400)"), untilLog: /^READY/, detach: log });
    expect(r.code).toBe(0);
    expect(r.detached?.log).toBe(log);
    // The event: the log file changes once the still-running job prints its next line.
    await new Promise<void>((resolve) => {
      const has = () => existsSync(log) && readFileSync(log, "utf8").includes("AFTER the caller left");
      if (has()) return resolve();
      const w = watch(tmp, () => has() && (w.close(), resolve()));
    });
  });
});

describe("win-supervise started during placement", () => {
  onWindows.gate(test)("a prestarted supervisor runs the job it is handed with that job's env and cwd, and starts it faster than a fresh one", async () => {
    const outs: string[] = [];
    const env = { ...process.env, COMPUTE_JOB_ID: "cj-pre" };
    const pre = prestartWinSupervise({ cwd: tmp });
    // Placement time: the supervisor's own start happens now, not inside supervise().
    await new Promise((r) => setTimeout(r, 150));
    const r = await supervise({ cmd: "echo $COMPUTE_JOB_ID; pwd -W", cwd: tmp, env, out: (l: string) => outs.push(l), prestart: pre });
    expect(r.code).toBe(0);
    expect(outs[0]).toBe("cj-pre");
    expect(path.resolve(outs[1])).toBe(path.resolve(tmp));
    expect(r.survivors).toBe(0);
    const cold = await supervise({ cmd: "true", cwd: tmp, env, out: () => {} });
    expect(r.phases.started).toBeLessThan(cold.phases.started);
    // A handle is used once; a second job spawns its own.
    expect(pre!.take()).toBeNull();
  });

  onWindows.gate(test)("a prestarted supervisor the job never reached runs nothing and exits on its own", async () => {
    const pre = prestartWinSupervise({ cwd: tmp })!;
    const child = pre.take()!;
    const lines: string[] = [];
    child.stdout!.on("data", (c) => lines.push(String(c)));
    const code = await new Promise<number | null>((resolve) => {
      child.on("close", resolve);
      child.stdin!.end();
    });
    expect(code).toBe(0);
    expect(lines.join("")).toMatch(/"reason":"not-started"/);
    expect(startLines({ cmdline: "x", cwd: "C:\\w", env: { A: "1", B: "2" }, baseEnv: { A: "1" } })).toBe(
      `env ${Buffer.from("B=2").toString("base64")}\ncwd ${Buffer.from("C:\\w").toString("base64")}\nstart ${Buffer.from("x").toString("base64")}\n`,
    );
  });
});

describe("remote stall feed and the issue ledger", () => {
  test("STAT markers are read even after a partial job line, and never shown as output", () => {
    const lines: string[] = [];
    const stats: any[] = [];
    const ms = new MarkerStream("abc", { onLine: (l: string) => lines.push(l), onStat: (s: any) => stats.push(s) });
    ms.push(Buffer.from("building...__CW_abc_STAT 120 4096\n__CW_abc_STAT 130 8192\ndone\n"));
    expect(stats).toEqual([{ cpuMs: 120, io: 4096 }, { cpuMs: 130, io: 8192 }]);
    expect(lines).toEqual(["building...", "done"]);
  });

  test("quoteWinArg round-trips through the Windows command line", () => {
    expect(quoteWinArg("plain")).toBe("plain");
    expect(quoteWinArg('a "b" c')).toBe('"a \\"b\\" c"');
    expect(quoteWinArg("C:\\dir with space\\")).toBe('"C:\\dir with space\\\\"');
  });

  test("a supervised failure writes one canonical IssueRecord; ISSUES_OFF=1 and exit 0 write nothing", () => {
    const ledger = path.join(tmp, "issues.jsonl");
    const prev = { l: process.env.ISSUES_LEDGER, o: process.env.ISSUES_OFF };
    process.env.ISSUES_LEDGER = ledger;
    try {
      process.env.ISSUES_OFF = "1";
      expect(recordRun({ cmd: "bun test", cwd: tmp, code: 124, reason: "stall", detail: "flat" }).skipped).toBe("ISSUES_OFF=1");
      expect(existsSync(ledger)).toBe(false);
      delete process.env.ISSUES_OFF;
      expect(recordRun({ cmd: "bun test", cwd: tmp, code: 0 }).skipped).toBeTruthy();
      expect(recordRun({ cmd: "bun test", cwd: tmp, code: 130, reason: "stopped" }).skipped).toBeTruthy();
      expect(existsSync(ledger)).toBe(false);
      const r: any = recordRun({ cmd: "bun test", cwd: tmp, code: 124, reason: "stall", detail: "no progress for 1.5 s", place: "pc", tail: ["last line"] });
      const rows = readFileSync(ledger, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(rows.length).toBe(1);
      const row = rows[0];
      for (const k of ["id", "fp", "kind", "status", "repo", "where", "how", "why", "repro", "firstSeen", "lastSeen", "count"]) expect(row[k]).toBeDefined();
      expect(row.id).toMatch(/^iss-[0-9a-f]{8}$/);
      expect(row).toMatchObject({ kind: "cmd", status: "open", count: 1, why: "stalled: CPU, I/O and output all flat (deadlock)" });
      expect(row.how).toContain("exit 124 on pc: no progress");
      expect(r.logged.id).toBe(row.id);
      expect(issueFor({ cmd: "x", cwd: tmp, code: 125, reason: "crash-reporter" })?.kind).toBe("crash");
      // The same command passing later closes its issue.
      expect(recordRun({ cmd: "bun test", cwd: tmp, code: 0 }).resolved).toBe(1);
      expect(JSON.parse(readFileSync(ledger, "utf8").trim()).status).toBe("fixed");
    } finally {
      process.env.ISSUES_LEDGER = prev.l;
      if (prev.l === undefined) delete process.env.ISSUES_LEDGER;
      if (prev.o === undefined) delete process.env.ISSUES_OFF;
      else process.env.ISSUES_OFF = prev.o;
    }
  });

  test("recordRunAsync writes the same rows; a warm Bun child answers once and a cancelled one writes nothing", async () => {
    const ledger = path.join(tmp, "issues-async.jsonl");
    const prev = { l: process.env.ISSUES_LEDGER, o: process.env.ISSUES_OFF };
    process.env.ISSUES_LEDGER = ledger;
    delete process.env.ISSUES_OFF;
    try {
      const cancelled = issueLogWarm()!;
      cancelled.cancel();
      expect(cancelled.used).toBe(true);
      expect((await recordRunAsync({ cmd: "bun test", cwd: tmp, code: 0 })).skipped).toBe("nothing open");
      expect(existsSync(ledger)).toBe(false);
      const warm = issueLogWarm()!;
      const r: any = await recordRunAsync({ cmd: "bun test", cwd: tmp, code: 2, place: "pc", tail: ["boom"] }, { warm });
      expect(warm.used).toBe(true);
      expect(r.logged.id).toMatch(/^iss-[0-9a-f]{8}$/);
      const row = JSON.parse(readFileSync(ledger, "utf8").trim());
      expect(row).toMatchObject({ id: r.logged.id, kind: "cmd", status: "open", why: "the command exited non-zero" });
      expect(mayResolve("bun test --watch")).toBe(true);
      expect(mayResolve("cargo build")).toBe(false);
      // The used warm child is not reused: a pass goes cold and still closes the issue.
      expect((await recordRunAsync({ cmd: "bun test", cwd: tmp, code: 0 }, { warm })).resolved).toBe(1);
      expect(JSON.parse(readFileSync(ledger, "utf8").trim().split("\n").pop()!).status).toBe("fixed");
      expect((await recordRunAsync({ cmd: "bun test", cwd: tmp, code: 2 }, { dryRun: true })).skipped).toBe("dry run");
    } finally {
      process.env.ISSUES_LEDGER = prev.l;
      if (prev.l === undefined) delete process.env.ISSUES_LEDGER;
      if (prev.o !== undefined) process.env.ISSUES_OFF = prev.o;
    }
  });

  test("a pass starts Bun only when an open issue's command has the same program; the ledger stays inside COMPUTE_STATE_DIR", () => {
    const ledger = path.join(tmp, "issues-programs.jsonl");
    const issue = (where: string, status = "open") => JSON.stringify({ id: "iss-x", kind: "cmd", status, where, how: "echo cargo bun node pytest" });
    writeFileSync(ledger, [issue("compute run › WINE_BIN=; echo WINE= (cwd /x)"), issue("compute run › CI=1 cargo test --lib (cwd /x (y))"), issue("compute run › sh -c 'pytest -x' (cwd /x)"), issue("compute run › node --test a.mjs (cwd /x)", "fixed"), "not json"].join("\n"));
    // The old check matched the program's name anywhere in the file (here: every `how`), so every pass started Bun.
    expect(mayResolve("echo hi", ledger)).toBe(false);
    expect(mayResolve("node --test b.mjs", ledger)).toBe(false); // that issue is fixed
    expect(mayResolve("bun test", ledger)).toBe(false);
    expect(mayResolve("cargo build", ledger)).toBe(true);
    expect(mayResolve("RUST_LOG=x /usr/bin/cargo.exe test", ledger)).toBe(true);
    expect(mayResolve("python3 -m pytest", ledger)).toBe(false);
    expect(mayResolve("bash -lc 'pytest tests'", ledger)).toBe(true);
    expect(programOf("py -3 x.py")).toBe("python");
    expect(whereCommand("compute run › cargo test (cwd C:\\a (b))")).toBe("cargo test");
    expect(whereCommand("other › x")).toBeNull();
    // COMPUTE_STATE_DIR (tests, dogfood, probes) keeps the issue ledger inside it; ISSUES_LEDGER still wins.
    expect(issuesLedgerPath({ COMPUTE_STATE_DIR: tmp })).toBe(path.join(path.resolve(tmp), "issues.jsonl"));
    expect(issuesLedgerPath({ COMPUTE_STATE_DIR: tmp, ISSUES_LEDGER: ledger })).toBe(ledger);
    expect(issuesLedgerPath({ COMPUTE_STATE_DIR: " " })).toBe(path.join(os.homedir(), ".compute-issues.jsonl"));
  });

  test("end to end: `compute --here --fail-on` exits 1, tears down and logs the issue", () => {
    const home = mkdtempSync(path.join(tmp, "home-"));
    const ledger = path.join(home, "issues.jsonl");
    const cli = path.join(import.meta.dir, "..", "compute.mjs");
    // COMPUTE_VERBOSE: a non-terminal caller is quiet by default and this test reads the pool's own fail-on line.
    const env = { ...process.env, USERPROFILE: home, HOME: home, ISSUES_LEDGER: ledger, ISSUES_OFF: "", COMPUTE_VERBOSE: "1" };
    const r = spawnSync("node", ["--import", new URL("./fixtures/idle-workstation.mjs", import.meta.url).href, cli, "--here", "--fail-on", "BOOM", "--", `echo starting; echo BOOM; ${js("setTimeout(()=>{},30000)")}`], { env, encoding: "utf8", cwd: tmp });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("fail-on: --fail-on /BOOM/ matched: BOOM");
    expect(r.stderr).toMatch(/issue iss-[0-9a-f]{8} logged/);
    const row = JSON.parse(readFileSync(ledger, "utf8").trim());
    expect(row.why).toBe("an error line matched --fail-on");
    expect(row.repro).toContain("--fail-on BOOM");
  });
});

describe("native Rust supervisor: direct-exec, spin-loop + deadlock stack traces, and output sieving", () => {
  test("tryDirectExec resolves simple executables without a shell and declines shell syntax/builtins/opt-out", () => {
    expect(tryDirectExec("echo hi")).toBeNull();
    expect(tryDirectExec("node -v | head -n 1")).toBeNull();
    expect(tryDirectExec("node -v && node -v")).toBeNull();
    expect(tryDirectExec("Get-ChildItem")).toBeNull();
    expect(tryDirectExec(`${NODE} -v`, { env: { ...process.env, COMPUTE_DIRECT_EXEC: "0" } })).toBeNull();
    const hit = tryDirectExec(`FOO=bar "${NODE}" -e "process.exit(0)"`);
    expect(hit).toBeTruthy();
    expect(hit!.direct).toBe(true);
    expect(hit!.envOverrides).toEqual({ FOO: "bar" });
  });

  test("direct execution reverses the CLI's quoting even with paired apostrophes", async () => {
    const args = ["it's Sam's", "a'b'c", "A&B", "$HOME", "", "C:\\two words\\", "*.mjs", "--help"];
    const cmd = commandLine([NODE, "-e", "console.log(JSON.stringify(process.argv.slice(1)))", "--", ...args]);
    expect(tryDirectExec(cmd)?.args.slice(3)).toEqual(args);
    const r = await run({ cmd });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.lines[0])).toEqual(args);
  });

  test("direct-exec fast path preserves exact child exit codes without a shell", async () => {
    const r = await run({ cmd: `EXIT_VAL=42 "${NODE}" -e "console.log('DIRECT ' + process.env.EXIT_VAL); process.exit(42)"` });
    expect(r.directExec).toBe(true);
    expect(r.code).toBe(42);
    expect(r.lines).toContain("DIRECT 42");
    const optedOut = await run({ cmd: `"${NODE}" -e "process.exit(7)"`, directExec: false });
    expect(optedOut.directExec).toBe(false);
    expect(optedOut.code).toBe(7);
  });

  test("SpinDetector catches silent high-CPU loops and resets on output", () => {
    const s = new SpinDetector(1000, 80, 0);
    expect(s.sample({ cpuMs: 0 }, 0)).toBeNull();
    expect(s.sample({ cpuMs: 500 }, 500)).toBeNull();
    s.output(4); // output resets spin streak
    expect(s.sample({ cpuMs: 1000 }, 1000)).toBeNull();
    expect(s.sample({ cpuMs: 1500 }, 1500)).toBeNull();
    const hit = s.sample({ cpuMs: 2000 }, 2000);
    expect(hit).toBeTruthy();
    expect(hit!.streakMs).toBe(1000);
  });

  test("silent 100%-CPU spin-loop with --spin triggers exit 124, captures live stack trace before teardown, and leaves 0 survivors", async () => {
    const r = await run({ cmd: js("for(;;){}"), spin: 0.9, spinCpuPct: 40, statMs: 100 });
    expect(r.code).toBe(EXIT.stall);
    expect(r.reason).toBe("spin-loop");
    expect(r.survivors).toBe(0);
    expect(r.stack).toBeTruthy();
    expect(r.stackHuman).toContain("[compute-supervise] stack pid=");
    console.log(`spin-loop caught in ${r.firedMs?.toFixed(0)} ms with live stack (${r.stack?.threads?.length ?? 0} threads)`);
  });

  test("deadlock with --stall attaches live stack trace before teardown", async () => {
    const r = await run({ cmd: js("setTimeout(()=>{},30000)"), stall: 1.0, statMs: 100 });
    expect(r.code).toBe(EXIT.stall);
    expect(r.reason).toBe("stall");
    expect(r.survivors).toBe(0);
    expect(r.stack).toBeTruthy();
    expect(r.stackHuman).toContain("[compute-supervise] stack pid=");
  });

  test("OutputSieve & supervise({ sift: true }) collapse huge noisy output to <=2 KB with raw log and exact exit code", async () => {
    const r = await run({
      cmd: js("for(let i=0;i<3000;i++){if(i===1500){console.error('\\x1b[31merror[E0308]: boom\\x1b[0m');console.error('error[E0308]: boom');console.log('FAIL suite > test')}else console.log('noise '+i)}process.exitCode=3"),
      sift: true,
    });
    expect(r.code).toBe(3);
    expect(r.siftSummary).toBeTruthy();
    expect(Buffer.byteLength(r.siftSummary)).toBeLessThanOrEqual(2048);
    expect(r.siftSummary).toContain("exit 3 |");
    expect(r.siftSummary).toContain("error[E0308]: boom");
    expect(r.siftSummary).toContain("FAIL suite > test");
    expect(r.siftSummary).toContain("2 unique");
    expect(r.siftLog && existsSync(r.siftLog)).toBe(true);
    expect(readFileSync(r.siftLog, "utf8").length).toBeGreaterThan(25_000);
    rmSync(r.siftLog, { force: true });
    // Unit check on OutputSieve directly
    const sv = new OutputSieve({ maxErrors: 2, tail: 2 });
    sv.pushLine("line1");
    sv.pushLine("line2");
    sv.pushLine("line3");
    const sum = sv.summary(9, 12);
    expect(sum).toContain("exit 9 | 12 ms");
    expect(sum).toContain("line2\nline3");
    rmSync(sv.logPath, { force: true });
  });
});

premise("os=windows,cmd:python", import.meta.url).gate(test)("session guard hides new background consoles across runtimes and preserves interactive ones", () => {
  const built = ensureWinSupervise();
  if (!built.ok) throw new Error(built.error);
  const result = spawnSync(built.exe, [
    "run", "--", Bun.which("python")!, path.join(import.meta.dir, "fixtures", "console-guard.py"), nativeExe("pc-probe"),
  ], { windowsHide: true, encoding: "utf8", timeout: 20000 });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("existing and newly requested consoles preserved");
}, 25000);

premise("os=windows,windowless-console", import.meta.url).gate(test)("detached Bun shares a windowless console with cmd, PowerShell and Git", () => {
  const built = ensureWinSupervise();
  if (!built.ok) throw new Error(built.error);
  const preload = path.resolve(import.meta.dir, "../compute/bun-console.mjs").replaceAll("\\", "/");
  const result = spawnSync(built.exe, [
    "run", "--", process.execPath, path.join(import.meta.dir, "fixtures", "bun-console.mjs"),
  ], {
    windowsHide: true, encoding: "utf8", timeout: 20000,
    env: { ...process.env, BUN_OPTIONS: "--preload=" + preload, COMPUTE_BUN_CONSOLE: "verify" },
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("windowless");
}, 25000);

onWindows.gate(test)("guard preserves the desktop bootstrap and control pipes", () => {
  const built = ensureWinSupervise();
  if (!built.ok) throw new Error(built.error);
  const result = spawnSync(NODE, [
    path.join(import.meta.dir, "fixtures", "desktop-pipes.mjs"),
    built.exe,
  ], { windowsHide: true, encoding: "utf8", timeout: 20000 });
  expect(result.status, result.stderr).toBe(0);
}, 25000);
