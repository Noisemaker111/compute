// Proof for pc-sandbox on real Windows: Job Object containment (Lock 2: detached grandchild, Normal priority, hot caps, 0 survivors), the restricted-token wall (Lock 1: no reading the owner's process memory or personal files), and a real `t3 serve` booting behind both. Run: bun test tools/pc-sandbox/pc-sandbox.test.ts
// Never touches the live pc-sandbox: the supervisor is compiled to a temp exe (the live daemon holds the default one open),
// every server uses a temp base dir and a free port, and every wall is ephemeral (its ACEs are revoked at teardown).
// Lock 1 (user, compute-agent) is proven here up to what needs no admin (plan, DPAPI credential, fail-closed supervisor,
// the agent-side shim, Secondary Logon reachability); the live as-the-agent proof is `pc-sandbox prove-user-wall`.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  AGENT_USER,
  DEFAULTS,
  Daemon,
  FLUID_GAME_FLOOR_PCT,
  FluidController,
  SmoothnessProbe,
  T3_CMD,
  type Supervisor,
  type SupervisorEvent,
  agentDenyList,
  agentUserPlan,
  assertSandboxBaseDir,
  buildProbe,
  runSetupScript,
  stepFluidCpuPct,
  userCapable,
  clampLimits,
  ensureSandboxSettings,
  hubToLocal,
  localToHub,
  quoteArg,
  stageSandbox,
  startSupervisor,
  t3AppDir,
  t3ReadDirs,
  isT3ServerProcess,
  t3Launcher,
  t3ServeCommandLine,
  t3ServeEnv,
  brokerGameName,
  cleanCpuModel,
  computePerCoreUtil,
  coreUtilChanged,
  CpuTempProbe,
  detectHostSpecs,
  parseHostSpecs,
  detectSandboxCapabilities,
  formatSmbiosRam,
  GameProbe,
  GpuProbe,
  HUB_KEEPALIVE_MS,
  HUB_TELEMETRY_MS,
  hubHardware,
  hubSample,
  parseNvidiaSmiLine,
  parsePcProbeSmooth,
  parseThermalZoneKelvin,
  waitForPort,
  waitForT3Ready,
  wallAllowlist,
  wallDenyList,
  wallName,
  type Tick,
  type WallSpec,
} from "./pc-sandbox.ts";
import { premise } from "../premise.mjs";

const HERE = import.meta.dir;
const HOME = os.homedir();
const ERROR_ACCESS_DENIED = 5;
const WINDOWS = process.platform === "win32";
// Job Objects, restricted tokens and the real supervisor exist only on Windows (premise.mjs reports these not run elsewhere).
const onWindows = premise("os=windows", import.meta.url);
// Test timeouts in this file are hang backstops only: every wait inside ends on an event (exit, line, port, file), and pass/fail comes from those events, never from the clock. waitForPort/waitForT3Ready also end at once when the process dies (their alive()).
const tmpDirs: string[] = [];
function tmp(prefix: string) {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

// The native-API probe (probe.cs, shared with `pc-sandbox prove-user-wall`) runs inside and outside the walls.
// Every line it prints is `<op> ok...`, `<op> <stage>_err=<win32>` or `<op>=<value>`.

/** Independent of the supervisor: is this PID alive according to tasklist? */
function alive(pid: number): boolean {
  const r = spawnSync("tasklist.exe", ["/FI", `PID eq ${pid}`, "/NH", "/FO", "CSV"], { encoding: "utf8", windowsHide: true });
  return r.stdout.includes(`"${pid}"`);
}

/** Independent of the supervisor: the scheduler priority class Windows reports for this PID. */
function priorityClass(pid: number): string {
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid}).PriorityClass`], { encoding: "utf8", windowsHide: true });
  return r.stdout.trim();
}

/** Every live process whose command line mentions `needle` (used to prove nothing from a temp base dir survived). */
function processesMentioning(needle: string): string[] {
  const r = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:PCS_NEEDLE) -and $_.ProcessId -ne $PID } | ForEach-Object { \"$($_.ProcessId) $($_.Name)\" }"],
    { encoding: "utf8", windowsHide: true, env: { ...process.env, PCS_NEEDLE: needle } },
  );
  return r.stdout.split(/\r?\n/).filter(Boolean);
}

function icacls(p: string): string {
  return execFileSync("icacls.exe", [p], { encoding: "utf8", windowsHide: true });
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
}

let EXE = "";
let PROBE = "";
let TOOLS = "";
let target: ChildProcess | null = null;
const wallNames: string[] = [];
function testWall(spec: Omit<WallSpec, "name" | "ephemeral">): WallSpec {
  const name = `compute.pc-sandbox.test.${process.pid}.${wallNames.length}`;
  wallNames.push(name);
  return { name, ephemeral: true, ...spec };
}

/** Runs `commandLine` in the supervisor (optionally walled) to completion; returns its output lines and exit event. */
async function runIn(commandLine: string, o: { cwd: string; wall?: WallSpec }) {
  const log = path.join(o.cwd, `run-${Date.now()}-${Math.random().toString(36).slice(2)}.log`);
  const sup = startSupervisor({ exe: EXE, commandLine, limits: { cpuPct: 100, ramMb: 1024 }, cwd: o.cwd, log, intervalMs: 500, wall: o.wall });
  const exit = (await sup.exitEvent)!;
  await sup.exited;
  const lines = readFileSync(log, "utf8").split(/\r?\n/).filter(Boolean);
  rmSync(log, { force: true });
  return { lines, exit, wall: sup.last.wall };
}

beforeAll(() => {
  if (!WINDOWS) return;
  const root = tmp("pcs-bin-");
  EXE = path.join(root, "pc-sandbox-supervisor.exe");
  const b = spawnSync("cmd.exe", ["/d", "/c", path.join(HERE, "build.cmd"), EXE], { encoding: "utf8", windowsHide: true });
  if (b.status !== 0) throw new Error(`build.cmd failed:\n${b.stdout}${b.stderr}`);
  expect(existsSync(EXE)).toBe(true);
  // The skip-if-up-to-date guard: a second build is a no-op that leaves the exe untouched.
  const before = statSync(EXE).mtimeMs;
  expect(spawnSync("cmd.exe", ["/d", "/c", path.join(HERE, "build.cmd"), EXE], { windowsHide: true }).status).toBe(0);
  expect(statSync(EXE).mtimeMs).toBe(before);

  TOOLS = path.join(root, "tools");
  mkdirSync(TOOLS);
  PROBE = buildProbe(path.join(TOOLS, "probe.exe"));
  writeFileSync(path.join(TOOLS, "tool-data.txt"), "tool-data");
  // A Medium-integrity sibling the wall will try to read: the owner's own process, like a game client would be.
  const sibling = path.join(root, "sibling.exe");
  copyFileSync(PROBE, sibling);
  target = spawn(sibling, ["sleep", "300000"], { windowsHide: true, stdio: "ignore" });
}, 60_000);

afterAll(async () => {
  if (target && target.exitCode === null) {
    const gone = new Promise((r) => target!.once("exit", r));
    target.kill();
    await gone;
  }
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

describe("pure helpers", () => {
  test("caps clamp to the kernel's ranges", () => {
    expect(clampLimits({ cpuPct: 1, ramMb: 10 }, { cpuPct: 50, ramMb: 4096 })).toEqual({ cpuPct: 5, ramMb: 256 });
    expect(clampLimits({ cpuPct: 250 }, { cpuPct: 50, ramMb: 4096 })).toEqual({ cpuPct: 100, ramMb: 4096 });
  });
  test("hub sliders map to the stricter CPU cap and back", () => {
    expect(hubToLocal({ enabled: true, maxCores: 8, maxCpuPct: 90, maxRamGb: 16 }, 16)).toEqual({ cpuPct: 50, ramMb: 16384 });
    expect(localToHub({ cpuPct: 40, ramMb: 24576 }, 16, false)).toEqual({ enabled: true, maxCores: 16, maxCpuPct: 40, maxRamGb: 24 });
  });
  test("never runs on the owner's main T3 home", () => {
    expect(() => assertSandboxBaseDir(path.join(HOME, ".t3"))).toThrow();
    expect(() => assertSandboxBaseDir(path.join(HOME, ".t3", "userdata"))).toThrow();
    expect(() => assertSandboxBaseDir(path.join(HOME, ".t3-pc-sandbox"))).not.toThrow();
  });
  test("argument quoting survives spaces and quotes", () => {
    expect(quoteArg("C:\\a b\\t3.cmd")).toBe('"C:\\a b\\t3.cmd"');
    expect(quoteArg("plain")).toBe("plain");
  });
  test("ensureSandboxSettings enables linkedEnvironmentsEnabled while preserving existing settings", () => {
    const d = tmp("pcs-settings-");
    const file = ensureSandboxSettings(d, "");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ linkedEnvironmentsEnabled: true });
    writeFileSync(file, JSON.stringify({ theme: "dark" }));
    ensureSandboxSettings(d, "");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ theme: "dark", linkedEnvironmentsEnabled: true });
  });
  onWindows.gate(test)("wall allowlist: dev trees RW, tools RO, never the profile root, personal folders or the owner's main T3 home", () => {
    const home = "C:\\Users\\someone"; // public-leak: ok
    const base = path.join(home, ".t3-pc-sandbox");
    const pathEnv = [
      path.join(home, "Documents", "bin"),
      path.join(home, ".t3", "bin"),
      path.join(home, "AppData", "Local", "Google", "Chrome", "Application"),
      path.join(home, "AppData", "Local", "Microsoft", "WinGet", "Packages", "Oven-sh.Bun_x", "bun-windows-x64"),
      path.join(home, "AppData", "Local", "Google", "Cloud SDK", "google-cloud-sdk", "bin"),
      path.join(home, "AppData", "Roaming", "npm"),
      path.join(home, ".cargo", "bin"),
      path.join(home, "bin"),
      home,
      path.join(home, "AppData", "Local"),
      "C:\\Windows\\system32",
    ].join(";");
    const a = wallAllowlist(base, { home, pathEnv });
    expect(a.rw).toContain(base);
    expect(a.rw).toContain(path.join(home, "Projects"));
    expect(a.temp).toBe(path.join(base, "tmp"));
    expect(a.ro).toEqual([
      path.join(home, "AppData", "Local", "Programs", "t3code"),
      path.join(home, ".ssh"),
      path.join(home, ".gitconfig"),
      path.join(home, "AppData", "Roaming", "GitHub CLI"),
      path.join(home, "AppData", "Local", "Microsoft", "WinGet", "Packages"),
      path.join(home, "AppData", "Local", "Google", "Cloud SDK", "google-cloud-sdk"),
      path.join(home, "AppData", "Roaming", "npm"),
      path.join(home, "bin"),
    ]);
    const all = [...a.rw, ...a.ro].map((p) => p.toLowerCase());
    for (const d of [home, ...wallDenyList(home)]) expect(all).not.toContain(d.toLowerCase());
    for (const p of all) for (const d of wallDenyList(home)) expect(p.startsWith(d.toLowerCase() + "\\")).toBe(false);
    expect(wallName(base)).toBe(wallName(base.toUpperCase()));
    expect(wallName(base)).not.toBe(wallName(base + "2"));
  });
  onWindows.gate(test)("the server is launched from the T3 app itself, so the wall never needs the owner's main ~/.t3", () => {
    const l = t3Launcher();
    expect(l, `could not read ${T3_CMD}`).not.toBeNull();
    expect(existsSync(l!.exe)).toBe(true);
    const line = t3ServeCommandLine({ host: "127.0.0.1", port: 1, baseDir: "C:\\b" });
    expect(line.startsWith(quoteArg(l!.exe))).toBe(true);
    expect(line.toLowerCase()).not.toContain("\\.t3\\");
    expect(path.dirname(l!.exe)).toBe(t3AppDir());
  });
});

onWindows.gate(describe)("Job Object containment (Lock 2)", () => {
  test(
    "detached grandchild is seen, runs at Normal priority, caps change live, kill leaves 0 survivors",
    async () => {
      // `start /b` detaches a ping whose parent cmd exits at once: an orphan the job must still own.
      const sup = startSupervisor({
        exe: EXE,
        commandLine: 'cmd /c "start /b ping -n 30 127.0.0.1 >NUL" & ping -n 60 127.0.0.1 >NUL',
        limits: { cpuPct: 50, ramMb: 2048 },
        intervalMs: 250,
      });
      const rootPid = await sup.rootPid;
      const orphanTick = await sup.next("tick", (t) => {
        const live = new Set(t.procs.map((p) => p.pid));
        const pings = t.procs.filter((p) => p.name.toUpperCase() === "PING.EXE");
        return pings.length >= 2 && pings.some((p) => !live.has(p.ppid));
      });
      const pings = orphanTick.procs.filter((p) => p.name.toUpperCase() === "PING.EXE");
      const orphan = pings.find((p) => !orphanTick.procs.some((q) => q.pid === p.ppid))!;
      const pids = orphanTick.procs.map((p) => p.pid);
      expect(pids).toContain(rootPid);
      expect(orphanTick.limits).toEqual({ cpuPct: 50, ramMb: 2048 });

      // Priority: Normal according to the supervisor and, independently, according to Windows.
      expect(orphanTick.procs.every((p) => p.prio === "Normal")).toBe(true);
      const orphanPrio = priorityClass(orphan.pid);
      expect(orphanPrio).toBe("Normal");
      expect(priorityClass(rootPid)).toBe("Normal");

      // Hot caps: applied by the kernel without restarting anything.
      const ack = sup.next("limits");
      sup.send({ cmd: "limits", cpuPct: 30, ramMb: 1024 });
      const lim = await ack;
      expect(lim).toMatchObject({ ok: true, cpuPct: 30, ramMb: 1024 });
      const after = await sup.next("tick", (t) => t.limits.cpuPct === 30);
      expect(after.limits).toEqual({ cpuPct: 30, ramMb: 1024 });
      for (const p of pings) expect(after.procs.some((q) => q.pid === p.pid)).toBe(true);

      // Kill: TerminateJobObject, timed, then every PID it ever held must be gone.
      const exitP = sup.exitEvent;
      sup.send({ cmd: "kill" });
      const exit = (await exitP)!;
      await sup.exited;
      console.log(`[proof] grandchild test: seen=${exit.seen} teardownMs=${exit.teardownMs} survivors=${exit.survivors} orphanPid=${orphan.pid} orphanPrio=${orphanPrio} pids=${pids.join(",")}`);
      expect(exit.reason).toBe("killed");
      expect(exit.survivors).toBe(0);
      expect(exit.seen).toBeGreaterThanOrEqual(3);
      expect(exit.teardownMs).toBeGreaterThanOrEqual(0);
      // survivors 0 is the event: the supervisor stops waiting at JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO, so an empty job
      // proves the kill landed; a 1 s budget on top only measured how loaded the PC was. teardownMs is logged above.
      for (const pid of pids) expect(alive(pid)).toBe(false);
    },
    60_000,
  );
});

onWindows.gate(describe)("security wall (Lock 1)", () => {
  test(
    "anti-map-hack: OpenProcess(PROCESS_VM_READ) on the owner's process is ERROR_ACCESS_DENIED inside the wall, works without it",
    async () => {
      const job = tmp("pcs-wall-mem-");
      const pid = target!.pid!;
      const open = await runIn(`"${PROBE}" vmread ${pid}`, { cwd: job });
      expect(open.lines).toEqual(["vmread ok=MZ"]); // control: the probe really reads another process's memory
      expect(open.wall).toBeNull();

      const walled = await runIn(`"${PROBE}" vmread ${pid}`, { cwd: job, wall: testWall({ rw: [job], ro: [TOOLS] }) });
      console.log(`[proof] map-hack: unwalled=${open.lines[0]} walled=${walled.lines[0]} wall=${JSON.stringify(walled.wall)}`);
      expect(walled.lines).toEqual([`vmread open_err=${ERROR_ACCESS_DENIED}`]);
      expect(walled.wall?.kind).toBe("restricted-token");
      expect(walled.exit.wallCleanup).toBe("removed");
      expect(walled.exit.survivors).toBe(0);
    },
    60_000,
  );

  test(
    "anti-file-snoop: outside the allowlist is ERROR_ACCESS_DENIED (canary, Documents, profile root, ~/.t3); --rw read/write; --ro read-only",
    async () => {
      const job = tmp("pcs-wall-files-");
      const canary = path.join(tmp("pcs-canary-"), "canary.txt"); // in the owner's %TEMP%, outside every allowlisted dir
      writeFileSync(canary, "owner-secret");
      const P = `"${PROBE}"`;
      const snoop = [
        `${P} read "${canary}"`,
        `${P} write "${canary}" tampered`,
        `${P} list "${path.join(HOME, "Documents")}"`,
        `${P} list "${HOME}"`,
        `${P} list "${path.join(HOME, ".t3")}"`,
        `${P} read "${path.join(HOME, ".t3", "userdata", "settings.json")}"`,
      ].join(" & ");
      const open = await runIn(snoop, { cwd: job });
      expect(open.lines[0]).toBe("read ok=owner-secret"); // control: the probe really reads it unwalled
      expect(open.lines[2]).toMatch(/^list ok=/);
      expect(open.lines[4]).toMatch(/^list ok=/);
      writeFileSync(canary, "owner-secret");

      const wall = testWall({ rw: [job], ro: [TOOLS] });
      const inside = [
        `${P} write "${path.join(job, "made.txt")}" job-data`,
        `${P} read "${path.join(job, "made.txt")}"`,
        `${P} read "${path.join(TOOLS, "tool-data.txt")}"`,
        `${P} write "${path.join(TOOLS, "x.txt")}" y`,
        `${P} priority`,
        `${P} env TEMP`,
      ].join(" & ");
      const walled = await runIn(`${snoop} & ${inside}`, { cwd: job, wall });
      console.log(`[proof] file wall: ${walled.lines.join(" | ")}`);
      expect(walled.lines).toEqual([
        `read io_err=${ERROR_ACCESS_DENIED}`,
        `write io_err=${ERROR_ACCESS_DENIED}`,
        `list io_err=${ERROR_ACCESS_DENIED}`,
        `list io_err=${ERROR_ACCESS_DENIED}`,
        `list io_err=${ERROR_ACCESS_DENIED}`,
        `read io_err=${ERROR_ACCESS_DENIED}`,
        "write ok",
        "read ok=job-data",
        "read ok=tool-data", // --ro is readable (and the probe ran from it: execute works)
        `write io_err=${ERROR_ACCESS_DENIED}`, // --ro is not writable
        "priority=0x20", // NORMAL_PRIORITY_CLASS inside the wall
        `env TEMP=${path.join(job, ".wall-temp")}`, // a private TEMP, not the owner's
      ]);
      expect(readFileSync(canary, "utf8")).toBe("owner-secret");
      expect(existsSync(path.join(TOOLS, "x.txt"))).toBe(false);
      expect(walled.exit.wallCleanup).toBe("removed");
      // Ephemeral: every ACE for the wall SID is gone again (dir and its ancestors inside the profile).
      const sid = walled.wall!.sid;
      for (const d of [job, TOOLS, path.dirname(TOOLS), os.tmpdir(), path.join(HOME, "AppData", "Local"), path.join(HOME, "AppData")]) expect(icacls(d)).not.toContain(sid);
    },
    60_000,
  );
});

onWindows.gate(describe)("known limit of the restricted-token wall (why --wall is opt-in)", () => {
  test(
    "Node spawns with piped stdio fail with EPERM behind the wall (libuv's pipe client open is ERROR_ACCESS_DENIED); ignore/inherit work",
    async () => {
      const job = tmp("pcs-wall-pipes-");
      writeFileSync(
        path.join(job, "sp.js"),
        `const cp=require("child_process");for(const s of ["ignore","pipe"]){const r=cp.spawnSync("C:\\\\Windows\\\\System32\\\\whoami.exe",[],{stdio:s});console.log("spawn "+s+" "+(r.error?r.error.code:"ok"))}`,
      );
      const node = process.platform === "win32" ? execFileSync("where.exe", ["node"], { encoding: "utf8", windowsHide: true }).split(/\r?\n/)[0].trim() : "node";
      const cmd = `"${node}" sp.js`;
      const open = await runIn(cmd, { cwd: job });
      const walled = await runIn(cmd, { cwd: job, wall: testWall({ rw: [job], ro: [path.dirname(node)] }) });
      console.log(`[proof] pipes: unwalled=${open.lines.join(",")} walled=${walled.lines.join(",")}`);
      expect(open.lines).toEqual(["spawn ignore ok", "spawn pipe ok"]);
      // If this ever reads "spawn pipe ok", the blocker is gone and --wall can become the default.
      expect(walled.lines).toEqual(["spawn ignore ok", "spawn pipe EPERM"]);
      expect(walled.exit.wallCleanup).toBe("removed");
    },
    120_000,
  );
});

onWindows.gate(describe)("named wall reuse", () => {
  test(
    "a second boot finds every ACE already in place and grants nothing; the profile root never gets one",
    async () => {
      const job = tmp("pcs-wall-warm-");
      const tree = path.join(job, "tree");
      for (let i = 0; i < 200; i++) mkdirSync(path.join(tree, `d${i}`), { recursive: true });
      for (let i = 0; i < 200; i++) writeFileSync(path.join(tree, `d${i}`, "f.txt"), "x");
      const name = `compute.pc-sandbox.test.${process.pid}.warm`;
      const spec = { name, rw: [job], ro: [TOOLS] };
      const cold = await runIn(`"${PROBE}" read "${path.join(tree, "d7", "f.txt")}"`, { cwd: job, wall: spec });
      const warm = await runIn(`"${PROBE}" read "${path.join(tree, "d7", "f.txt")}"`, { cwd: job, wall: spec });
      const sid = cold.wall!.sid;
      const homeAcl = icacls(HOME);
      const appDataAcl = icacls(path.join(HOME, "AppData"));
      // Ephemeral run with the same name: the cleanup that revokes the named wall's ACEs.
      const clean = await runIn(`"${PROBE}" priority`, { cwd: job, wall: { ...spec, ephemeral: true } });
      console.log(`[proof] warm boot: cold=${JSON.stringify(cold.wall)} warm=${JSON.stringify(warm.wall)} cleanup=${clean.exit.wallCleanup}`);
      expect(cold.lines).toEqual(["read ok=x"]);
      expect(warm.lines).toEqual(["read ok=x"]);
      expect(cold.exit.wallCleanup).toBe("kept");
      expect(warm.wall!.sid).toBe(sid);
      expect(cold.wall!.granted).toBe(3); // temp, --rw, --ro
      expect(warm.wall!.granted).toBe(0);
      expect(warm.wall!.skipped).toBe(3);
      expect(homeAcl).not.toContain(sid); // stat-only ACEs stop below the profile root
      expect(appDataAcl).toContain(sid); // ...and sit on the parents inside it (read attributes only)
      expect(clean.exit.wallCleanup).toBe("removed");
      for (const d of [job, tree, path.join(tree, "d7"), TOOLS, path.join(HOME, "AppData")]) expect(icacls(d)).not.toContain(sid);
    },
    60_000,
  );
});

onWindows.gate(describe)("real t3 serve inside Lock 1 + Lock 2", () => {
  test(
    "boots on a free port behind the wall, answers /api/auth/session from the host, runs restricted at Normal priority, leaves 0 processes and 0 ACEs",
    async () => {
      expect(existsSync(T3_CMD)).toBe(true);
      const baseDir = tmp("pcs-t3-");
      const port = await freePort();
      const t0 = performance.now();
      const wall = testWall({ rw: [baseDir], ro: t3ReadDirs(), temp: path.join(baseDir, "tmp") });
      const sup = startSupervisor({
        exe: EXE,
        commandLine: t3ServeCommandLine({ host: "127.0.0.1", port, baseDir }),
        limits: { cpuPct: 100, ramMb: 8192 },
        cwd: baseDir,
        log: path.join(baseDir, "serve.log"),
        env: t3ServeEnv(baseDir),
        intervalMs: 500,
        wall,
      });
      await sup.rootPid;
      const w = sup.last.wall!;
      expect(w.kind).toBe("restricted-token");
      let running = true;
      void sup.exited.then(() => (running = false));
      let ready: Awaited<ReturnType<typeof waitForT3Ready>>;
      try {
        ready = await waitForT3Ready("127.0.0.1", port, () => running, 120_000);
      } catch (e) {
        throw new Error(`${(e as Error).message}\n${existsSync(path.join(baseDir, "serve.log")) ? readFileSync(path.join(baseDir, "serve.log"), "utf8").slice(-3000) : ""}`);
      }
      // The host (the owner's Medium-integrity side) reaches the walled server over plain loopback.
      const health = await fetch(`http://127.0.0.1:${port}/api/auth/session`, { signal: AbortSignal.timeout(10_000) });
      const healthBody = await health.text();
      expect(health.status).toBe(200);
      expect(typeof JSON.parse(healthBody).authenticated).toBe("boolean");
      const res = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(10_000) });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html.toLowerCase()).toContain("<!doctype html>");
      const entry = path.join(path.dirname(t3Launcher()!.script), "client", "index.html");
      if (existsSync(entry)) expect(html).toBe(readFileSync(entry, "utf8"));

      const t: Tick = await sup.next("tick", (x) => x.procs.some(isT3ServerProcess));
      const names = t.procs.map((p) => `${p.pid}:${p.name}:${p.prio}`);
      const pids = t.procs.map((p) => p.pid);
      const server = t.procs.find(isT3ServerProcess)!;
      expect(t.procs.every((p) => p.prio === "Normal")).toBe(true);
      expect(priorityClass(server.pid)).toBe("Normal");
      // Independently of the supervisor: Windows says the real server process runs with a restricted token.
      const tok = execFileSync(PROBE, ["restricted", String(server.pid)], { encoding: "utf8", windowsHide: true }).trim();
      expect(tok).toBe("restricted=True");
      const written = readdirSync(baseDir);
      expect(written.filter((f) => f !== "serve.log" && f !== "tmp").length).toBeGreaterThan(0);

      const exitP = sup.exitEvent;
      sup.send({ cmd: "kill" });
      const exit = (await exitP)!;
      await sup.exited;
      const leftovers = processesMentioning(baseDir);
      console.log(
        `[proof] walled t3 serve: port=${port} portMs=${Math.round(ready.portMs)} readyMs=${Math.round(ready.readyMs)} health=${health.status} ${healthBody.slice(0, 80)} token=${tok} procs=[${names.join(" ")}] wall=${JSON.stringify(w)} teardownMs=${exit.teardownMs} seen=${exit.seen} survivors=${exit.survivors} wallCleanup=${exit.wallCleanup} leftoversByCmdline=${leftovers.length} totalMs=${Math.round(performance.now() - t0)}`,
      );
      expect(exit.reason).toBe("killed");
      expect(exit.survivors).toBe(0); // the event (job empty); teardownMs, logged above, was a 5 ms budget that load broke
      expect(exit.wallCleanup).toBe("removed");
      expect(leftovers).toEqual([]);
      for (const pid of pids) expect(alive(pid)).toBe(false);
      expect(await new Promise((r) => net.connect({ host: "127.0.0.1", port }).once("connect", () => r(true)).once("error", () => r(false)))).toBe(false);
      for (const d of [t3AppDir(), path.dirname(t3AppDir()), path.join(HOME, "AppData", "Local"), path.join(HOME, "AppData")]) expect(icacls(d)).not.toContain(w.sid);
    },
    180_000,
  );
});

onWindows.gate(describe)("pc-sandbox CLI", () => {
  test(
    "foreground daemon with --wall: status, live limits, stop with 0 survivors and the wall removed",
    async () => {
      const dir = tmp("pcs-cli-");
      const stateFile = path.join(dir, "state.json");
      const baseDir = path.join(dir, "base");
      const port = await freePort();
      // The default wall would grant ACEs on the owner's real dev trees (~/Projects, ...); a test points it at temp dirs instead.
      const wall = testWall({ rw: [baseDir], ro: t3ReadDirs() });
      // This check sets manual limits. Never consult the workstation’s live game session.
      const env = { ...process.env, PC_SANDBOX_NO_GPU_PROBE: "1", PC_SANDBOX_STATE: stateFile, PC_SANDBOX_SUPERVISOR_EXE: EXE, PC_SANDBOX_WALL_SPEC: JSON.stringify(wall) };
      const cli = (args: string[]) => {
        const r = spawnSync(process.execPath, [path.join(HERE, "pc-sandbox.ts"), ...args], { encoding: "utf8", env, windowsHide: true });
        return { code: r.status, out: r.stdout, err: r.stderr };
      };
      mkdirSync(baseDir, { recursive: true });
      const daemon = spawn(process.execPath, [path.join(HERE, "pc-sandbox.ts"), "start", "--foreground", "--no-hub", "--wall", "--port", String(port), "--base-dir", baseDir, "--cpu-pct", "80", "--ram-mb", "8192"], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      let out = "";
      daemon.stdout.on("data", (d) => (out += d));
      daemon.stderr.on("data", (d) => (out += d));
      const daemonExit = new Promise<number>((r) => daemon.once("close", (c) => r(c ?? 1)));
      let up = true;
      void daemonExit.then(() => (up = false));
      try {
        await waitForPort("127.0.0.1", port, () => up, 120_000);
        // The daemon marks itself ready right after the port opens; wait for that line rather than sleeping.
        await new Promise<void>((resolve, reject) => {
          const check = () => (out.includes("T3 server ready") ? resolve() : up ? setTimeout(check, 100) : reject(new Error(out)));
          check();
        });

        const st = JSON.parse(cli(["status", "--json"]).out);
        expect(st.running).toBe(true);
        expect(st.baseDir).toBe(baseDir);
        expect(st.limits).toEqual({ cpuPct: 80, ramMb: 8192 });
        expect(st.fluid).toEqual({ mode: "manual", ceilingCpuPct: 80, effectiveCpuPct: 80, reason: "manual ceiling" });
        expect(st.hub.enabled).toBe(false);
        expect(st.wall.kind).toBe("restricted-token");
        expect(st.wall.name).toBe(wall.name);
        expect(cli(["status"]).out).toContain(`wall: on (restricted-token, SID ${st.wall.sid})`);
        // The real server process, independently of the daemon: restricted token, Normal priority.
        const server = st.procs.find(isT3ServerProcess);
        expect(execFileSync(PROBE, ["restricted", String(server.pid)], { encoding: "utf8", windowsHide: true }).trim()).toBe("restricted=True");
        expect(priorityClass(server.pid)).toBe("Normal");

        const lim = cli(["limits", "--cpu-pct", "40", "--ram-mb", "6144"]);
        expect(lim.code).toBe(0);
        expect(lim.out).toContain("applied live");
        const st2 = JSON.parse(cli(["status", "--json"]).out);
        expect(st2.limits).toEqual({ cpuPct: 40, ramMb: 6144 });
        expect(st2.fluid).toEqual({ mode: "manual", ceilingCpuPct: 40, effectiveCpuPct: 40, reason: "manual ceiling" });
        expect(st2.rootPid).toBe(st.rootPid);

        const stop = cli(["stop"]);
        expect(stop.code).toBe(0);
        expect(stop.out).toMatch(/0 survivors/);
        expect(await daemonExit).toBe(0);
        console.log(`[proof] CLI: ${stop.out.trim()}`);
        expect(processesMentioning(baseDir)).toEqual([]);
        expect(cli(["status"]).out).toContain("stopped");
        expect(JSON.parse(readFileSync(stateFile, "utf8")).lastExit.wallCleanup).toBe("removed");
        expect(icacls(t3AppDir())).not.toContain(st.wall.sid);
      } finally {
        if (up) {
          if (cli(["stop"]).code !== 0) daemon.kill();
          await daemonExit;
        }
      }
    },
    180_000,
  );
});

onWindows.gate(describe)("Lock 1 (user): compute-agent", () => {
  const nobody = `pcs-nouser-${process.pid}`; // never created: every check here runs without admin and changes no account
  const selftest = (file: string, user: string) =>
    spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(HERE, "setup-agent-user.ps1"), "-Action", "cred-selftest", "-CredFile", file, "-User", user, "-Json"], { encoding: "utf8", windowsHide: true });

  test("plan: dev trees RW, tools RO, links into its own profile; never ~/.compute-fleet, ~/.t3, Documents, Desktop, Chrome or Discord", () => {
    const home = "C:\\Users\\someone"; // public-leak: ok
    const h = (...p: string[]) => path.join(home, ...p);
    const base = h(".t3-pc-sandbox");
    const pathEnv = [h(".local", "bin"), h(".local", "pwsh7"), h(".cargo", "bin"), h(".t3", "bin"), h(".compute-fleet", "bin"), h("Documents", "tools"), h("AppData", "Local", "Microsoft", "WinGet", "Packages", "x", "bin"), "C:\\Windows\\system32"].join(";");
    const plan = agentUserPlan(base, { home, pathEnv });
    const rw = plan.grants.filter((g) => g.access === "rw").map((g) => g.path);
    const ro = plan.grants.filter((g) => g.access === "ro").map((g) => g.path);
    expect(plan.user).toBe(AGENT_USER);
    expect(rw).toEqual([base, h("Projects"), h(".claude"), h(".claude.json"), h(".codex"), h(".agents")]);
    expect(ro).toEqual([
      h("AppData", "Local", "Programs", "t3code"),
      h(".ssh"),
      h(".gitconfig"),
      h(".config"),
      h("AppData", "Roaming", "GitHub CLI"),
      h(".rustup"),
      h(".local", "bin"), // not all of ~/.local: ~/.local\share holds other tools' logins
      h(".local", "pwsh7"),
      h(".cargo"),
      h("AppData", "Local", "Microsoft", "WinGet", "Packages"),
    ]);
    expect(plan.deny).toEqual(agentDenyList(home));
    for (const d of ["Documents", "Desktop", "Downloads", ".t3", ".compute-fleet", path.join("AppData", "Local", "Google", "Chrome"), path.join("AppData", "Roaming", "discord")]) expect(plan.deny).toContain(h(d));
    // No grant is, contains, or sits inside anything denied; the profile root is never granted.
    const low = (p: string) => path.resolve(p).toLowerCase();
    const inside = (p: string, d: string) => low(p) === low(d) || low(p).startsWith(low(d) + "\\");
    for (const g of plan.grants) {
      expect(low(g.path)).not.toBe(low(home));
      for (const d of plan.deny) expect(inside(g.path, d) || inside(d, g.path)).toBe(false);
    }
    // Stat-only parents sit strictly between the profile root and a grant, and are never a denied folder.
    for (const s of plan.statOnly) {
      expect(inside(s, home) && low(s) !== low(home)).toBe(true);
      expect(plan.grants.some((g) => inside(g.path, s))).toBe(true);
      expect(plan.deny.some((d) => inside(s, d))).toBe(false);
    }
    expect(plan.statOnly).toContain(h("AppData"));
    // Every link target is itself granted.
    for (const l of plan.links) expect(plan.grants.some((g) => inside(l.target, g.path))).toBe(true);
    expect(plan.credFile).toBe(h(".compute-fleet", "pc-sandbox-user.dpapi"));
    expect(plan.profileDir).toBe("C:\\Users\\compute-agent"); // public-leak: ok
    expect(plan.rights).toEqual(["SeBatchLogonRight"]);
  });

  test(
    "setup script: dry run reports plan + state without admin; --apply/--remove refuse without elevation and change nothing",
    () => {
      const plan = agentUserPlan(tmp("pcs-plan-"), { user: nobody });
      const dry = runSetupScript(plan, "plan", { json: true });
      expect(dry.status).toBe(0);
      const r = JSON.parse(dry.stdout);
      expect(r.action).toBe("plan");
      expect(r.state.exists).toBe(false);
      expect(["Running", "Stopped"]).toContain(r.seclogon.status);
      const granted = r.steps.filter((s: { do: string }) => /^grant (rw|ro)$/.test(s.do)).map((s: { target: string }) => s.target);
      expect(granted.length).toBeGreaterThan(3);
      for (const t of granted) expect(plan.grants.map((g) => g.path)).toContain(t);
      const touched = r.steps.filter((s: { do: string }) => /^(grant|link)/.test(s.do)).map((s: { target: string }) => s.target.split(" -> ").pop()!.toLowerCase());
      for (const t of touched) for (const d of plan.deny) expect(t === d.toLowerCase() || t.startsWith(d.toLowerCase() + "\\")).toBe(false);
      expect(r.steps.filter((s: { do: string }) => s.do === "verify no ACE for the agent").map((s: { target: string }) => s.target)).toEqual(plan.deny);
      for (const action of ["apply", "remove"] as const) {
        const run = runSetupScript(plan, action, { json: true, elevate: false });
        expect(run.status).toBe(2);
        const out = JSON.parse(run.stdout);
        expect(out.ok).toBe(false);
        expect(out.note).toContain(`setup-user --${action}`);
      }
      const still = spawnSync("powershell.exe", ["-NoProfile", "-Command", `[bool](Get-LocalUser -Name '${nobody}' -ErrorAction SilentlyContinue)`], { encoding: "utf8", windowsHide: true });
      expect(still.stdout.trim()).toBe("False");
      console.log(`[proof] setup-user dry run: ${granted.length} grants, ${r.steps.length} steps, seclogon ${r.seclogon.status}/${r.seclogon.startType}; apply/remove without admin -> exit 2`);
    },
    60_000,
  );

  test(
    "DPAPI credential: setup's writer and the supervisor's reader round-trip; no plaintext on disk or stdout; foreign or tampered files fail",
    () => {
      const dir = tmp("pcs-cred-");
      const file = path.join(dir, "agent.dpapi");
      const w = selftest(file, nobody);
      expect(w.status).toBe(0);
      const wrote = JSON.parse(w.stdout);
      expect(wrote.chars).toBe(32);
      expect(w.stdout).not.toContain("password");
      const read = spawnSync(EXE, ["--check-cred", "--cred-file", file, "--user", nobody], { encoding: "utf8", windowsHide: true });
      expect(read.status).toBe(0);
      const got = JSON.parse(read.stdout);
      expect(got).toEqual({ type: "cred", ok: true, user: nobody, chars: 32, sha256: wrote.sha256 });
      // On disk: an opaque DPAPI blob that the owner and SYSTEM alone can open.
      const blob = readFileSync(file);
      for (const needle of [nobody, "password", "user"]) {
        expect(blob.includes(Buffer.from(needle, "utf8"))).toBe(false);
        expect(blob.includes(Buffer.from(needle, "utf16le"))).toBe(false);
      }
      const acl = icacls(file);
      expect(acl).toContain(os.userInfo().username);
      expect(acl).not.toMatch(/Users:|Everyone:|Administrators:/);
      const wrong = spawnSync(EXE, ["--check-cred", "--cred-file", file, "--user", "someone-else"], { encoding: "utf8", windowsHide: true });
      expect(wrong.status).toBe(6);
      expect(JSON.parse(wrong.stdout)).toMatchObject({ type: "cred", ok: false });
      const bad = path.join(dir, "tampered.dpapi");
      const t = Buffer.from(blob);
      t[t.length - 5] ^= 0xff;
      writeFileSync(bad, t);
      const tam = spawnSync(EXE, ["--check-cred", "--cred-file", bad], { encoding: "utf8", windowsHide: true });
      expect(tam.status).toBe(6);
      expect(JSON.parse(tam.stdout).err).toContain("cannot decrypt");
      console.log(`[proof] DPAPI: ${blob.length}-byte blob, round-trip sha256 ${got.sha256} == ${wrote.sha256}, wrong user -> 6, tampered -> 6`);
    },
    60_000,
  );

  test(
    "supervisor --user fails closed (missing pairing, missing/foreign credential, unknown account, --wall mix); nothing runs as the owner instead",
    () => {
      const dir = tmp("pcs-failclosed-");
      const marker = path.join(dir, "ran.txt");
      const cred = path.join(dir, "nobody.dpapi");
      expect(selftest(cred, nobody).status).toBe(0);
      const cmd = `echo ran> "${marker}"`;
      const cases: [string[], number, RegExp][] = [
        [["--user", nobody], 2, /go together/],
        [["--user", nobody, "--cred-file", path.join(dir, "missing.dpapi")], 6, /is missing/],
        [["--user", "someone-else", "--cred-file", cred], 6, /is for pcs-nouser/],
        [["--user", nobody, "--cred-file", cred], 6, /no local account named/],
        [["--user", nobody, "--cred-file", cred, "--wall"], 2, /pick one/],
      ];
      for (const [flags, code, msg] of cases) {
        const r = spawnSync(EXE, ["--cpu-pct", "100", "--ram-mb", "512", "--cwd", dir, ...flags, "--", cmd], { encoding: "utf8", windowsHide: true, input: "" });
        expect(r.status).toBe(code);
        expect(r.stderr).toMatch(msg);
        if (code === 6) expect(r.stderr).toContain(`refusing to run as ${os.userInfo().username} instead`);
        expect(r.stdout).not.toContain('"started"');
      }
      expect(existsSync(marker)).toBe(false);
      // The TS side refuses an exe that predates --user (it would ignore the flag and run as the owner).
      expect(userCapable(EXE)).toBe(true);
      expect(userCapable(PROBE)).toBe(false);
    },
    60_000,
  );

  test(
    "agent-side shim: grants the supervisor's SID on its own and its children's DACLs, keeps their stdout in the log, passes the exit code",
    async () => {
      const job = tmp("pcs-shim-");
      const sid = "S-1-5-21-1-2-3-4567"; // made up: it only shows up if the shim put it there
      const inner = `${quoteArg(PROBE)} dacl & ${quoteArg(PROBE)} priority & ${quoteArg(PROBE)} exit 3`;
      const r = await runIn(`${quoteArg(EXE)} --shim --grant-sid ${sid} -- ${quoteArg(inner)}`, { cwd: job });
      console.log(`[proof] shim: ${r.lines.join(" | ")} rootExit=${r.exit.rootExit} survivors=${r.exit.survivors}`);
      expect(r.lines[0]).toMatch(/^dacl=D:/);
      expect(r.lines[0]).toContain(`;;;${sid})`);
      expect(r.lines[1]).toBe("priority=0x20");
      expect(r.exit.reason).toBe("root-exit");
      expect(r.exit.rootExit).toBe(3);
      expect(r.exit.survivors).toBe(0);
      // Control: without the shim the same probe's DACL does not name that SID.
      const plain = await runIn(`${quoteArg(PROBE)} dacl`, { cwd: job });
      expect(plain.lines[0]).toMatch(/^dacl=D:/);
      expect(plain.lines[0]).not.toContain(sid);
    },
    60_000,
  );

  test("Secondary Logon (the --user launch path) answers a non-admin CreateProcessWithLogonW on this PC", () => {
    const before = spawnSync("powershell.exe", ["-NoProfile", "-Command", '$s = Get-Service seclogon; "$($s.Status)/$($s.StartType)"'], { encoding: "utf8", windowsHide: true }).stdout.trim();
    const r = execFileSync(PROBE, ["logon", nobody], { encoding: "utf8", windowsHide: true }).trim();
    const after = spawnSync("powershell.exe", ["-NoProfile", "-Command", "(Get-Service seclogon).Status"], { encoding: "utf8", windowsHide: true }).stdout.trim();
    console.log(`[proof] seclogon before=${before} CreateProcessWithLogonW(${nobody})=${r} after=${after}`);
    // 1326 ERROR_LOGON_FAILURE: the service took the call and rejected the unknown account (1058 would mean it is disabled).
    expect(r).toBe("logon err=1326");
    expect(after).toBe("Running");
    expect(before).not.toMatch(/Disabled/);
  }, 60_000);

  test("CLI: setup-user dry run exits 0; prove-user-wall before setup says to run setup-user --apply", () => {
    const env = { ...process.env, PC_SANDBOX_STATE: path.join(tmp("pcs-cli-user-"), "state.json"), PC_SANDBOX_CRED_FILE: path.join(os.tmpdir(), `pcs-no-cred-${process.pid}.dpapi`) };
    const dry = spawnSync(process.execPath, [path.join(HERE, "pc-sandbox.ts"), "setup-user", "--json"], { encoding: "utf8", env, windowsHide: true });
    expect(dry.status).toBe(0);
    expect(JSON.parse(dry.stdout).action).toBe("plan");
    const prove = spawnSync(process.execPath, [path.join(HERE, "pc-sandbox.ts"), "prove-user-wall"], { encoding: "utf8", env, windowsHide: true });
    expect(prove.status).toBe(1);
    expect(prove.stderr).toContain("setup-user --apply");
  }, 60_000);
});

describe("hub telemetry: real GPU, CPU temp and the owner's game on the sandbox card", () => {
  /** A stand-in for `nvidia-smi --loop-ms` that prints the given lines (or fails to spawn). */
  function fakeSpawn(lines: string[] | "enoent") {
    const calls: string[][] = [];
    const fn = ((_exe: string, args: string[]) => {
      calls.push(args);
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; kill: () => void };
      child.stdout = new EventEmitter();
      child.kill = () => child.emit("exit", null, "SIGTERM");
      queueMicrotask(() => {
        if (lines === "enoent") child.emit("error", Object.assign(new Error("spawn nvidia-smi ENOENT"), { code: "ENOENT" }));
        // Arrives split mid-line, the way a pipe delivers it.
        else for (const l of lines) for (const part of [l.slice(0, 7), `${l.slice(7)}\r\n`]) child.stdout.emit("data", Buffer.from(part));
      });
      return child;
    }) as unknown as typeof spawn;
    return { fn, calls };
  }

  test("parses nvidia-smi CSV lines, including [N/A] temperatures, and rejects junk", () => {
    expect(parseNvidiaSmiLine("NVIDIA GeForce RTX 3070, 2, 990, 8192, 41")).toEqual({ name: "NVIDIA GeForce RTX 3070", utilPct: 2, vramUsedMb: 990, vramTotalMb: 8192, tempC: 41 });
    expect(parseNvidiaSmiLine("Tesla T4, 100, 15000, 15360, [N/A]")?.tempC).toBeNull();
    expect(parseNvidiaSmiLine("NVIDIA-SMI has failed because it couldn't communicate with the NVIDIA driver.")).toBeNull();
    expect(parseNvidiaSmiLine("")).toBeNull();
  });

  test("GpuProbe streams one long-lived nvidia-smi and keeps the latest sample; no nvidia-smi disables it quietly", async () => {
    const prev = process.env.PC_SANDBOX_NO_GPU_PROBE;
    delete process.env.PC_SANDBOX_NO_GPU_PROBE;
    try {
      const ok = fakeSpawn(["NVIDIA GeForce RTX 3070, 5, 1000, 8192, 40", "NVIDIA GeForce RTX 3070, 63, 4096, 8192, 66"]);
      const probe = new GpuProbe({ spawnFn: ok.fn, intervalMs: 6000 });
      probe.start();
      probe.start(); // idempotent: still one process
      expect((await probe.first(1500))?.name).toBe("NVIDIA GeForce RTX 3070");
      await new Promise((r) => setTimeout(r, 5));
      expect(probe.latest).toEqual({ name: "NVIDIA GeForce RTX 3070", utilPct: 63, vramUsedMb: 4096, vramTotalMb: 8192, tempC: 66 });
      expect(ok.calls).toHaveLength(1);
      expect(ok.calls[0]).toContain("--loop-ms=6000");
      expect(ok.calls[0]).toContain("--format=csv,noheader,nounits");
      probe.stop();

      // Default interval is 1 Hz (--loop-ms=1000) to match 1 Hz hub telemetry
      const fast = fakeSpawn(["NVIDIA GeForce RTX 3070, 12, 1200, 8192, 42"]);
      const defaultProbe = new GpuProbe({ spawnFn: fast.fn });
      defaultProbe.start();
      await defaultProbe.first(1500);
      expect(fast.calls[0]).toContain("--loop-ms=1000");
      defaultProbe.stop();
      expect(HUB_TELEMETRY_MS).toBe(1000);
      expect(HUB_KEEPALIVE_MS).toBe(15_000);

      const none = new GpuProbe({ spawnFn: fakeSpawn("enoent").fn });
      none.start();
      const t0 = Date.now();
      expect(await none.first(1500)).toBeNull();
      expect(Date.now() - t0).toBeLessThan(1500); // the event: answered at the spawn error, not when first()'s 1.5 s wait ran out
      expect(none.disabled).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.PC_SANDBOX_NO_GPU_PROBE;
      else process.env.PC_SANDBOX_NO_GPU_PROBE = prev;
    }
  });

  test("PC_SANDBOX_NO_GPU_PROBE=1 turns every probe off without spawning anything", async () => {
    const prev = process.env.PC_SANDBOX_NO_GPU_PROBE;
    process.env.PC_SANDBOX_NO_GPU_PROBE = "1";
    try {
      const s = fakeSpawn(["NVIDIA GeForce RTX 3070, 5, 1000, 8192, 40"]);
      const probe = new GpuProbe({ spawnFn: s.fn });
      probe.start();
      expect(await probe.first(1500)).toBeNull();
      expect(s.calls).toHaveLength(0);
      let reads = 0;
      const temp = new CpuTempProbe({ read: async () => (reads++, "318") });
      temp.poke();
      expect(reads).toBe(0);
      const sample = parseNvidiaSmiLine("NVIDIA GeForce RTX 3070, 5, 1000, 8192, 40");
      const capabilities = await detectSandboxCapabilities(Promise.resolve(sample));
      expect(capabilities).toMatchObject({
        os: process.platform === "win32" ? "windows" : process.platform,
        gpuApis: [], gpuSoftware: false, crossTargets: expect.any(Array),
      });
    } finally {
      if (prev === undefined) delete process.env.PC_SANDBOX_NO_GPU_PROBE;
      else process.env.PC_SANDBOX_NO_GPU_PROBE = prev;
    }
  });

  test("CPU temp is read at most every 30 s and switches itself off on a board without a thermal zone", async () => {
    const prev = process.env.PC_SANDBOX_NO_GPU_PROBE;
    delete process.env.PC_SANDBOX_NO_GPU_PROBE;
    try {
      expect(parseThermalZoneKelvin("318.15\r\n")).toBe(45);
      expect(parseThermalZoneKelvin("")).toBeNull();
      let reads = 0;
      const temp = new CpuTempProbe({ read: async () => (reads++, "318.15") });
      temp.poke(1_000_000);
      temp.poke(1_010_000);
      await new Promise((r) => setTimeout(r, 5));
      expect(reads).toBe(1);
      expect(temp.latest).toBe(45);
      temp.poke(1_031_000);
      await new Promise((r) => setTimeout(r, 5));
      expect(reads).toBe(2);

      let emptyReads = 0;
      const none = new CpuTempProbe({ read: async () => (emptyReads++, "") });
      none.poke(1_000_000);
      await new Promise((r) => setTimeout(r, 5));
      none.poke(2_000_000);
      expect(emptyReads).toBe(1);
      expect(none.disabled).toBe(true);
      expect(none.latest).toBeNull();
    } finally {
      if (prev === undefined) delete process.env.PC_SANDBOX_NO_GPU_PROBE;
      else process.env.PC_SANDBOX_NO_GPU_PROBE = prev;
    }
  });

  test("the owner's game comes from the GPU broker's /status, and a missing broker means no game", async () => {
    expect(brokerGameName({ ownerGame: [{ pid: 1, name: "ArkAscended.exe" }] })).toBe("ArkAscended");
    expect(brokerGameName({ ownerGame: null })).toBeNull();
    expect(brokerGameName(null)).toBeNull();
    const prev = process.env.PC_SANDBOX_NO_GPU_PROBE;
    delete process.env.PC_SANDBOX_NO_GPU_PROBE;
    try {
      const g = new GameProbe({ url: "http://broker.test/status", fetchFn: (async () => new Response(JSON.stringify({ ownerGame: [{ name: "FortniteClient-Win64-Shipping.exe" }] }))) as unknown as typeof fetch });
      g.poke(1);
      await new Promise((r) => setTimeout(r, 5));
      expect(g.latest).toBe("FortniteClient-Win64-Shipping");
      const down = new GameProbe({ url: "http://broker.test/status", fetchFn: (async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch });
      down.poke(1);
      await new Promise((r) => setTimeout(r, 5));
      expect(down.latest).toBeNull();
    } finally {
      if (prev === undefined) delete process.env.PC_SANDBOX_NO_GPU_PROBE;
      else process.env.PC_SANDBOX_NO_GPU_PROBE = prev;
    }
  });

  test("the hello hardware and every wire sample carry the real GPU, VRAM, temps, hardware names and game", async () => {
    const gpu = parseNvidiaSmiLine("NVIDIA GeForce RTX 3070, 37, 3072, 8192, 58")!;
    const hw = hubHardware(1863, gpu, {
      cpuModel: "AMD Ryzen 9 5900X",
      physicalCores: 12,
      ramModel: "DDR4-3200",
      diskModel: "WD Green SN350 2TB",
    });
    expect(hw).toMatchObject({
      gpuName: "NVIDIA GeForce RTX 3070",
      vramTotalGb: 8,
      diskTotalGb: 1863,
      cpuModel: "AMD Ryzen 9 5900X",
      physicalCores: 12,
      ramModel: "DDR4-3200",
      diskModel: "WD Green SN350 2TB",
    });
    const hwDefault = hubHardware(1863, null);
    expect(hwDefault).toMatchObject({ gpuName: null, vramTotalGb: 0 });
    expect(typeof hwDefault.cpuModel).toBe("string");
    expect((hwDefault.cpuModel ?? "").length).toBeGreaterThan(0);

    // Pure helpers match compute-fleet/shared/types.ts
    const shared = await import("../../compute-fleet/shared/types.ts");
    for (const raw of ["AMD Ryzen 9 5900X 12-Core Processor", "Intel(R) Core(TM) i9-13900K CPU @ 3.00GHz"]) {
      expect(cleanCpuModel(raw)).toBe(shared.cleanCpuModel(raw));
    }
    const prev = [{ times: { user: 0, nice: 0, sys: 0, idle: 100, irq: 0 } }, { times: { user: 0, nice: 0, sys: 0, idle: 100, irq: 0 } }];
    const next = [{ times: { user: 50, nice: 0, sys: 0, idle: 150, irq: 0 } }, { times: { user: 0, nice: 0, sys: 0, idle: 200, irq: 0 } }];
    expect(computePerCoreUtil(prev, next)).toEqual([50, 0]);
    expect(computePerCoreUtil(prev, next)).toEqual(shared.computePerCoreUtil(prev, next));
    expect(coreUtilChanged([10, 20], [12, 20], 3)).toBe(false);
    expect(coreUtilChanged([10, 20], [13, 20], 3)).toBe(true);
    expect(formatSmbiosRam(26, 3200)).toBe("DDR4-3200");
    expect(formatSmbiosRam(34, 5600)).toBe("DDR5-5600");
    expect(formatSmbiosRam(26, 3200, true)).toBe("DDR4-3200 ECC");

    // detectHostSpecs respects PC_SANDBOX_NO_GPU_PROBE=1 (0 spawns, still fills cpuModel)
    const prevFlag = process.env.PC_SANDBOX_NO_GPU_PROBE;
    process.env.PC_SANDBOX_NO_GPU_PROBE = "1";
    try {
      const fast = await detectHostSpecs("C");
      expect(typeof fast.cpuModel).toBe("string");
      expect(fast.physicalCores).toBeNull();
    } finally {
      if (prevFlag === undefined) delete process.env.PC_SANDBOX_NO_GPU_PROBE;
      else process.env.PC_SANDBOX_NO_GPU_PROBE = prevFlag;
    }

    // An old pc-probe.exe without `specs` prints its snapshot: that is not specs, so the PowerShell fallback answers.
    expect(parseHostSpecs('{"games":[],"heavy":[]}', "x")).toBeNull();
    expect(parseHostSpecs('{"physicalCores":12,"memType":26,"memSpeed":3200,"memEcc":false,"diskModel":"WD  Green"}', "x")).toEqual({ cpuModel: "x", physicalCores: 12, ramModel: "DDR4-3200", diskModel: "WD Green" });

    const s = hubSample({ cpuPct: 12.4, commitMb: 2048 }, { gpu, cpuTempC: 47, activeGame: "ArkAscended" }, 65536, 500);
    expect(s).toMatchObject({ cpuPct: 12, gpuUtilPct: 37, vramUsedMb: 3072, gpuTempC: 58, cpuTempC: 47, activeGame: "ArkAscended", ramFreeMb: 63488 });
    expect(hubSample(null, { gpu: null, cpuTempC: null, activeGame: null }, 65536, 500)).toMatchObject({ gpuUtilPct: 0, vramUsedMb: 0, gpuTempC: null, cpuTempC: null, activeGame: null });

    // Round-trips through the fleet's binary wire exactly as the hub decodes it.
    const wire = await import("../../compute-fleet/shared/telemetry-wire.ts");
    const frame = wire.decodeWireFrame(new wire.TelemetryDeltaEncoder().encode(0, s)!);
    expect(frame?.tag).toBe(wire.FRAME_TELEMETRY_DELTA);
    const merged = wire.applyTelemetryDelta(null, frame as Parameters<typeof wire.applyTelemetryDelta>[1]);
    expect(merged).toMatchObject({ gpuUtilPct: 37, vramUsedMb: 3072, gpuTempC: 58, cpuTempC: 47 });

    // CoreUtilDeltaEncoder emits compact binary FRAME_CORE_UTIL frames (< 15 B sparse deltas)
    const coreEnc = new wire.CoreUtilDeltaEncoder();
    coreEnc.seed([5, 5, 5, 5, 5, 5, 5, 5]);
    const coreFrameBytes = coreEnc.encode(0, [5, 42, 5, 5, 78, 5, 5, 5]);
    expect(coreFrameBytes).not.toBeNull();
    expect(coreFrameBytes!.length).toBeLessThan(15);
    const coreDecoded = wire.decodeWireFrame(coreFrameBytes!);
    expect(coreDecoded?.tag).toBe(wire.FRAME_CORE_UTIL);
  });

  // Was an `if (win32)` inside the test above, so elsewhere it passed without reading anything; and the PowerShell it
  // timed out at 4.5 s under load (null cores). Now native (pc-probe specs) and its own test, run where it can be.
  premise("os=windows", import.meta.url).gate(test)("real PC (read-only): detectHostSpecs reads physical cores, RAM and disk natively", async () => {
    const real = await detectHostSpecs("C");
    expect((real.cpuModel ?? "").length).toBeGreaterThan(0);
    expect(real.physicalCores!).toBeGreaterThan(0);
    expect(real.physicalCores!).toBeLessThanOrEqual(os.cpus().length);
    expect(real.ramModel).toMatch(/^DDR\d/);
    expect((real.diskModel ?? "").length).toBeGreaterThan(0);
  });

  premise("gpu", import.meta.url).gate(test)("real PC (read-only): the GPU probe reads the actual card, its VRAM and its temperature", async () => {
    const probe = new GpuProbe({ intervalMs: 1000 });
    probe.start();
    try {
      const s = await probe.first(5000);
      console.log(`[proof] nvidia-smi stream: ${JSON.stringify(s)}`);
      expect(s?.name).toMatch(/NVIDIA/);
      expect(s!.vramTotalMb).toBeGreaterThan(1000);
      expect(s!.tempC).toBeGreaterThan(15);
      expect(s!.tempC).toBeLessThan(100);
    } finally {
      probe.stop();
    }
  }, 15_000);
});

describe("fluid smoothness control (FluidController + SmoothnessProbe)", () => {
  test("idle/smooth PC runs unconstrained at 100% (zero static 50% cap)", () => {
    expect(DEFAULTS.cpuPct).toBe(100);
    const fc = new FluidController();
    expect(fc.state()).toEqual({ mode: "fluid", ceilingCpuPct: 100, effectiveCpuPct: 100, reason: "smooth" });
    expect(fc.step({ wakeP99Ms: 0.9, framesDropped: 0, dwmDropped: 0, sandboxCpuPct: 3 })).toEqual({
      mode: "fluid",
      ceilingCpuPct: 100,
      effectiveCpuPct: 100,
      reason: "smooth",
    });
    expect(fc.step({ wakeP99Ms: 3.9, framesDropped: 1, dwmDropped: 0, sandboxCpuPct: 85 })).toEqual({
      mode: "fluid",
      ceilingCpuPct: 100,
      effectiveCpuPct: 100,
      reason: "smooth",
    });
  });

  test("desktop stutter while sandbox is busy steps down multiplicatively and smooth checks restore back to 100%", () => {
    const fc = new FluidController(100);

    // Trigger 1: wake p99 >= 4 ms while busy -> 100 * 0.65 = 65
    const s1 = fc.step({ wakeP99Ms: 6, framesDropped: 0, dwmDropped: 0, sandboxCpuPct: 60 });
    expect(s1.effectiveCpuPct).toBe(65);
    expect(s1.ceilingCpuPct).toBe(100);
    expect(s1.mode).toBe("fluid");
    expect(s1.reason).toContain("wake p99");

    // Trigger 2: framesDropped >= 2 while busy -> round(65 * 0.65) = 42
    const s2 = fc.step({ wakeP99Ms: 1.2, framesDropped: 3, dwmDropped: 0, sandboxCpuPct: 60 });
    expect(s2.effectiveCpuPct).toBe(42);
    expect(s2.ceilingCpuPct).toBe(100);
    expect(s2.reason).toContain("3 frames dropped");

    // Trigger 3: dwmDropped > 0 while busy -> round(42 * 0.65) = 27
    const s3 = fc.step({ wakeP99Ms: 1.0, framesDropped: 0, dwmDropped: 2, sandboxCpuPct: 60 });
    expect(s3.effectiveCpuPct).toBe(27);
    expect(s3.ceilingCpuPct).toBe(100);
    expect(s3.reason).toContain("2 dwm dropped");

    // Continued stutter floors at 20% and stays there
    const s4 = fc.step({ wakeP99Ms: 7, sandboxCpuPct: 60 });
    expect(s4.effectiveCpuPct).toBe(20);
    expect(fc.step({ wakeP99Ms: 7, sandboxCpuPct: 60 }).effectiveCpuPct).toBe(20);

    // Consecutive smooth checks step back up smoothly (+15% each) to 100%
    const recovery: number[] = [];
    for (let i = 0; i < 6; i++) {
      recovery.push(fc.step({ wakeP99Ms: 0.8, framesDropped: 0, dwmDropped: 0, sandboxCpuPct: 10 }).effectiveCpuPct);
    }
    expect(recovery).toEqual([35, 50, 65, 80, 95, 100]);
    expect(fc.state()).toEqual({ mode: "fluid", ceilingCpuPct: 100, effectiveCpuPct: 100, reason: "smooth" });
  });

  test("stutter while sandbox is idle (sandboxCpuPct < 15) does NOT falsely clamp the sandbox", () => {
    const fc = new FluidController(100);
    expect(fc.step({ wakeP99Ms: 9, framesDropped: 5, dwmDropped: 3, sandboxCpuPct: 2 })).toEqual({
      mode: "fluid",
      ceilingCpuPct: 100,
      effectiveCpuPct: 100,
      reason: "smooth",
    });
    expect(FluidController.step(100, 100, { wakeP99Ms: 6, sandboxCpuPct: 14.9 }).effectiveCpuPct).toBe(100);
    // Once sandbox is actively busy (>= 15%), the same stutter does step down.
    expect(FluidController.step(100, 100, { wakeP99Ms: 6, sandboxCpuPct: 15 }).effectiveCpuPct).toBe(65);
    // If already stepped down, idle stutter holds steady without dropping further or prematurely ramping up.
    const held = FluidController.step(42, 100, { wakeP99Ms: 6, sandboxCpuPct: 2 });
    expect(held.effectiveCpuPct).toBe(42);
    expect(held.reason).toContain("holding");
  });

  test("active the owner game steps down to 15% without suspending/freezing and restores once game exits", () => {
    const fc = new FluidController(100);
    const gaming = fc.step({ activeGame: "ArkAscended", sandboxCpuPct: 5 });
    expect(gaming).toEqual({
      mode: "fluid",
      ceilingCpuPct: 100,
      effectiveCpuPct: FLUID_GAME_FLOOR_PCT,
      reason: "game active (ArkAscended)",
    });
    expect(gaming.effectiveCpuPct).toBe(15);

    // Explicit opt-out via autoPauseOnGame: false leaves ceiling unconstrained on smooth checks
    expect(stepFluidCpuPct(100, 100, { activeGame: "ArkAscended", autoPauseOnGame: false, sandboxCpuPct: 5 }).effectiveCpuPct).toBe(100);

    // Once game exits, smoothly recovers +15% per clear check back to 100%
    const recovery: number[] = [];
    for (let i = 0; i < 6; i++) {
      recovery.push(fc.step({ activeGame: null, wakeP99Ms: 0.7, framesDropped: 0, dwmDropped: 0, sandboxCpuPct: 5 }).effectiveCpuPct);
    }
    expect(recovery).toEqual([30, 45, 60, 75, 90, 100]);
    expect(fc.state()).toEqual({ mode: "fluid", ceilingCpuPct: 100, effectiveCpuPct: 100, reason: "smooth" });
  });

  test("explicit manual slider (manualCeilingCpuPct: 60) is respected as the upper ceiling", () => {
    const fc = new FluidController(60);
    expect(fc.state()).toEqual({ mode: "manual", ceilingCpuPct: 60, effectiveCpuPct: 60, reason: "manual ceiling" });

    // Smooth check never exceeds 60%
    expect(fc.step({ wakeP99Ms: 0.5, framesDropped: 0, dwmDropped: 0, sandboxCpuPct: 5 })).toEqual({
      mode: "manual",
      ceilingCpuPct: 60,
      effectiveCpuPct: 60,
      reason: "manual ceiling",
    });

    // Stutter while busy backs off from 60 -> 39, keeping ceiling at 60
    const down = fc.step({ wakeP99Ms: 6, sandboxCpuPct: 50 });
    expect(down.effectiveCpuPct).toBe(39);
    expect(down.ceilingCpuPct).toBe(60);
    expect(down.mode).toBe("manual");

    // Recovery stops cleanly at manual ceiling 60 (39 -> 54 -> 60)
    expect(fc.step({ wakeP99Ms: 0.8, framesDropped: 0, dwmDropped: 0, sandboxCpuPct: 5 }).effectiveCpuPct).toBe(54);
    expect(fc.step({ wakeP99Ms: 0.8, framesDropped: 0, dwmDropped: 0, sandboxCpuPct: 5 })).toEqual({
      mode: "manual",
      ceilingCpuPct: 60,
      effectiveCpuPct: 60,
      reason: "manual ceiling",
    });

    // Manual ceiling below game floor (10%) is never exceeded by an active game
    expect(FluidController.step(10, 10, { activeGame: "ArkAscended" }).effectiveCpuPct).toBe(10);

    // Dragging slider back to 100 restores fluid mode
    fc.setCeiling(100, { resetEffective: true });
    expect(fc.state()).toEqual({ mode: "fluid", ceilingCpuPct: 100, effectiveCpuPct: 100, reason: "smooth" });
  });

  test("PC_SANDBOX_NO_SMOOTH_PROBE=1 spawns zero probes even when busy or stepped down", async () => {
    const prev = process.env.PC_SANDBOX_NO_SMOOTH_PROBE;
    process.env.PC_SANDBOX_NO_SMOOTH_PROBE = "1";
    try {
      let spawns = 0;
      const probe = new SmoothnessProbe({
        exe: "pc-probe.exe",
        everyMs: 0,
        run: async () => {
          spawns++;
          return JSON.stringify({ smooth: { wake: { p99: 8 }, frames: { ok: true, dropped: 3 }, dwm: { live: true, dropped: 1 } } });
        },
      });
      expect(probe.disabled).toBe(true);
      expect(await probe.sample({ sandboxCpuPct: 80, effectiveCpuPct: 100, ceilingCpuPct: 100, now: 10_000 })).toBeNull();
      expect(await probe.sample({ sandboxCpuPct: 5, effectiveCpuPct: 40, ceilingCpuPct: 100, now: 20_000 })).toBeNull();
      expect(spawns).toBe(0);
    } finally {
      if (prev === undefined) delete process.env.PC_SANDBOX_NO_SMOOTH_PROBE;
      else process.env.PC_SANDBOX_NO_SMOOTH_PROBE = prev;
    }
  });

  test("SmoothnessProbe spawns 0 probes when idle at ceiling, probes when busy or stepped down, and parses pc-probe JSON", async () => {
    const prev = process.env.PC_SANDBOX_NO_SMOOTH_PROBE;
    delete process.env.PC_SANDBOX_NO_SMOOTH_PROBE;
    try {
      // Parser checks: ignores frozen Windows 11 DWM counters (live: false) and unavailable frames (ok: false)
      expect(
        parsePcProbeSmooth(
          JSON.stringify({
            smooth: {
              wake: { p99: 6.4 },
              frames: { ok: true, dropped: 3 },
              dwm: { live: false, dropped: 99 },
            },
          }),
          1000,
        ),
      ).toEqual({ wakeP99Ms: 6.4, framesDropped: 3, dwmDropped: 0, at: 1000 });
      expect(
        parsePcProbeSmooth(
          JSON.stringify({
            smooth: {
              wake: { p99: 1.1 },
              frames: { ok: false, dropped: 10 },
              dwm: { live: true, dropped: 2 },
            },
          }),
          2000,
        ),
      ).toEqual({ wakeP99Ms: 1.1, framesDropped: 0, dwmDropped: 2, at: 2000 });
      expect(parsePcProbeSmooth("not-json")).toBeNull();

      const calls: { exe: string; args: string[] }[] = [];
      const probe = new SmoothnessProbe({
        exe: "C:\\fake\\pc-probe.exe",
        everyMs: 4000,
        windowMs: 250,
        run: async (exe, args) => {
          calls.push({ exe, args });
          return JSON.stringify({
            smooth: {
              wake: { p99: 5.2 },
              frames: { ok: true, dropped: 2 },
              dwm: { live: true, dropped: 1 },
            },
          });
        },
      });

      // Idle at full ceiling -> ZERO spawns
      expect(await probe.sample({ sandboxCpuPct: 4, effectiveCpuPct: 100, ceilingCpuPct: 100, now: 10_000 })).toBeNull();
      expect(calls).toHaveLength(0);

      // Busy (>= 15%) -> spawns pc-probe.exe --smooth-ms 250
      const s1 = await probe.sample({ sandboxCpuPct: 55, effectiveCpuPct: 100, ceilingCpuPct: 100, now: 10_000 });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toEqual({ exe: "C:\\fake\\pc-probe.exe", args: ["--smooth-ms", "250"] });
      expect(s1).toEqual({ wakeP99Ms: 5.2, framesDropped: 2, dwmDropped: 1, at: 10_000 });

      // Throttled within everyMs -> no second spawn
      expect(await probe.sample({ sandboxCpuPct: 55, effectiveCpuPct: 65, ceilingCpuPct: 100, now: 12_000 })).toBeNull();
      expect(calls).toHaveLength(1);

      // Idle while still stepped down (< ceiling) after everyMs -> spawns to verify smoothness for recovery
      const s2 = await probe.sample({ sandboxCpuPct: 2, effectiveCpuPct: 65, ceilingCpuPct: 100, now: 15_000 });
      expect(calls).toHaveLength(2);
      expect(s2?.wakeP99Ms).toBe(5.2);

      // Telemetry wire carries real smoothness readings when present
      const wireSample = hubSample({ cpuPct: 55, commitMb: 2048 }, { gpu: null, cpuTempC: null, activeGame: null, smooth: s2 }, 65536, 500);
      expect(wireSample.frameDrops).toBe(3); // 2 frames + 1 dwm
      expect(wireSample.wakeP99TenthsMs).toBe(52);

      // Returning to idle at ceiling clears latest without spawning
      expect(await probe.sample({ sandboxCpuPct: 2, effectiveCpuPct: 100, ceilingCpuPct: 100, now: 20_000 })).toBeNull();
      expect(calls).toHaveLength(2);
      expect(probe.latest).toBeNull();
    } finally {
      if (prev === undefined) delete process.env.PC_SANDBOX_NO_SMOOTH_PROBE;
      else process.env.PC_SANDBOX_NO_SMOOTH_PROBE = prev;
    }
  });

  test("Daemon.fluidTick adjusts kernel CPU cap dynamically without overwriting manualCeilingCpuPct or suspending processes", async () => {
    const prevSmooth = process.env.PC_SANDBOX_NO_SMOOTH_PROBE;
    const prevGpu = process.env.PC_SANDBOX_NO_GPU_PROBE;
    delete process.env.PC_SANDBOX_NO_SMOOTH_PROBE;
    process.env.PC_SANDBOX_NO_GPU_PROBE = "1"; // prevent GameProbe from hitting live broker
    try {
      const dir = tmp("pcs-fluid-daemon-");
      const stateFile = path.join(dir, "state.json");
      const daemon = new Daemon(
        { host: "127.0.0.1", port: 3999, baseDir: path.join(dir, "base"), limits: { cpuPct: 100, ramMb: 16384 }, noHub: true, noWall: true },
        stateFile,
      );

      const sent: Record<string, unknown>[] = [];
      const events = new EventTarget();
      const tick: Tick = {
        type: "tick",
        t: 0,
        active: 2,
        total: 2,
        cpuPct: 3,
        commitMb: 512,
        wsMb: 512,
        peakMb: 512,
        limits: { cpuPct: 100, ramMb: 16384 },
        suspended: false,
        procs: [],
      };
      const fakeSup: Supervisor = {
        pid: 1234,
        rootPid: Promise.resolve(5678),
        events,
        last: { tick, wall: null, user: null },
        exited: new Promise(() => {}),
        exitEvent: new Promise(() => {}),
        send(cmd) {
          sent.push(cmd);
          if (cmd.cmd === "limits") {
            const ev: SupervisorEvent = { type: "limits", ok: true, cpuPct: Number(cmd.cpuPct), ramMb: Number(cmd.ramMb), err: 0 };
            tick.limits = { cpuPct: ev.cpuPct, ramMb: ev.ramMb };
            queueMicrotask(() => events.dispatchEvent(Object.assign(new Event("limits"), { data: ev })));
          }
        },
        next(type) {
          return new Promise((resolve) => {
            const on = (e: Event) => {
              events.removeEventListener(type, on);
              resolve((e as Event & { data: SupervisorEvent }).data as never);
            };
            events.addEventListener(type, on);
          });
        },
      };
      daemon.sup = fakeSup;

      let probeSpawns = 0;
      let nextSmoothPayload = JSON.stringify({ smooth: { wake: { p99: 0.8 }, frames: { ok: true, dropped: 0 }, dwm: { live: false, dropped: 0 } } });
      daemon.smooth = new SmoothnessProbe({
        exe: "pc-probe.exe",
        everyMs: 1000,
        run: async () => {
          probeSpawns++;
          return nextSmoothPayload;
        },
      });

      // 1. Idle at 100% -> zero probe spawns, zero limit commands
      await daemon.fluidTick(10_000);
      expect(probeSpawns).toBe(0);
      expect(sent).toHaveLength(0);
      expect(daemon.statusJson().fluid).toEqual({ mode: "fluid", ceilingCpuPct: 100, effectiveCpuPct: 100, reason: "smooth" });

      // 2. Busy + desktop stutter -> steps down kernel cap to 65%, keeps the owner's ceiling (state.limits.cpuPct) at 100%
      tick.cpuPct = 60;
      nextSmoothPayload = JSON.stringify({ smooth: { wake: { p99: 6.2 }, frames: { ok: true, dropped: 0 }, dwm: { live: false, dropped: 0 } } });
      await daemon.fluidTick(20_000);
      expect(probeSpawns).toBe(1);
      expect(sent).toEqual([{ cmd: "limits", cpuPct: 65, ramMb: 16384 }]);
      expect(daemon.state.limits.cpuPct).toBe(100);
      expect(daemon.statusJson().fluid).toEqual({ mode: "fluid", ceilingCpuPct: 100, effectiveCpuPct: 65, reason: "backoff (wake p99 6.2 ms)" });

      // 3. the owner launches a game -> steps down to 15% without suspending, spawns 0 pc-probe calls while gaming
      daemon.game.latest = "ArkAscended";
      await daemon.fluidTick(30_000);
      expect(probeSpawns).toBe(1);
      expect(sent.at(-1)).toEqual({ cmd: "limits", cpuPct: 15, ramMb: 16384 });
      expect(sent.some((c) => c.cmd === "suspend")).toBe(false);
      expect(daemon.state.limits.cpuPct).toBe(100);
      expect(daemon.statusJson().fluid).toEqual({ mode: "fluid", ceilingCpuPct: 100, effectiveCpuPct: 15, reason: "game active (ArkAscended)" });

      // 4. Game exits & desktop smooth -> steps back up smoothly (15 -> 30)
      daemon.game.latest = null;
      tick.cpuPct = 5;
      nextSmoothPayload = JSON.stringify({ smooth: { wake: { p99: 0.7 }, frames: { ok: true, dropped: 0 }, dwm: { live: false, dropped: 0 } } });
      await daemon.fluidTick(40_000);
      expect(probeSpawns).toBe(2);
      expect(sent.at(-1)).toEqual({ cmd: "limits", cpuPct: 30, ramMb: 16384 });
      expect(daemon.statusJson().fluid.effectiveCpuPct).toBe(30);
      expect(daemon.statusJson().fluid.ceilingCpuPct).toBe(100);

      // 5. Explicit manual slider (60%) becomes ceiling & applies live
      await daemon.applyLimits({ cpuPct: 60 }, { fromHub: true });
      expect(daemon.state.limits.cpuPct).toBe(60);
      expect(daemon.statusJson().fluid).toEqual({ mode: "manual", ceilingCpuPct: 60, effectiveCpuPct: 60, reason: "manual ceiling" });
      expect(sent.at(-1)).toEqual({ cmd: "limits", cpuPct: 60, ramMb: 16384 });
    } finally {
      if (prevSmooth === undefined) delete process.env.PC_SANDBOX_NO_SMOOTH_PROBE;
      else process.env.PC_SANDBOX_NO_SMOOTH_PROBE = prevSmooth;
      if (prevGpu === undefined) delete process.env.PC_SANDBOX_NO_GPU_PROBE;
      else process.env.PC_SANDBOX_NO_GPU_PROBE = prevGpu;
    }
  });
});

test("T3 readiness rejects the SPA, a 503 and unrelated JSON before accepting the session API", async () => {
  const paths: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      paths.push(new URL(req.url).pathname);
      if (paths.length === 1) return new Response("<html>loading</html>");
      if (paths.length === 2) return Response.json({ authenticated: false }, { status: 503 });
      if (paths.length === 3) return Response.json({ ok: true });
      return Response.json({ authenticated: false });
    },
  });
  try {
    await waitForT3Ready("127.0.0.1", server.port!, () => true, 5000);
    expect(paths).toEqual(Array(4).fill("/api/auth/session"));
  } finally { server.stop(true); }
});

onWindows.gate(test)("the staged logon daemon can load its native guard and worker probe without the checkout", () => {
  const dir = tmp("sandbox-stage-");
  const entry = stageSandbox(dir);
  const check = `import {detectSandboxCapabilities} from "./tools/pc-sandbox/pc-sandbox.ts";
    import {nativeExe} from "./tools/native.mjs";
    if (!nativeExe("win-supervise").startsWith(process.cwd())) throw Error("unstaged guard");
    await detectSandboxCapabilities(Promise.resolve(null));`;
  expect(existsSync(entry)).toBe(true);
  execFileSync(process.execPath, ["-e", check], { cwd: dir, windowsHide: true });
});
