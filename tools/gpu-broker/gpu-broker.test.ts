// Tests for the RTX 3070 broker: the ancestry classifier on hand-built process tables (both directions), then on real Windows
// with a real `pc-probe watch` and loopback mock tenants: register/persist/boot probe, Tier 1 yield -> run -> PID-exit
// resume, Tier 0 from real processes started inside and outside an agent/lease tree, and `compute run --need rtx3070`'s
// job path end to end. Every broker here runs on port 0 with a temp state file; the live broker and pc-sandbox are never touched.
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentMemory, classify, type Proc } from "./games.ts";
import { buildServeCommand, GpuBroker, PROBE_EXE, ProbeWatcher, resolveNativeBrokerExe, type Watcher, YIELD_SLACK_MS } from "./gpu-broker.ts";
import { premise } from "../premise.mjs";
import net from "node:net";

// Test timeouts in this file are hang backstops only: every wait inside ends on an event (exit, line, port, file), and pass/fail comes from those events, never from the clock. The real-window tests wait on the broker seeing a pid (rescanUntil fails at once if it exits).
setDefaultTimeout(30_000);
// Real Windows with a desktop: games are processes with visible windows, watched by pc-probe (premise.mjs).
const onDesktop = premise("os=windows,display", import.meta.url);
// The owner's game (3B, 8b) is started the way the owner's shell would, through WMI, which puts it on the owner's
// desktop; the broker under test sees only windows on its own. Under compute's job supervisor (an agent running the
// check) that is a private desktop, so those games were never seen and each test spun to bun's 30 s timeout. The live
// broker is started the same way (`compute gpu start`), so in use it shares the owner's desktop.
const onOwnerDesktop = premise("os=windows,display,owner-desktop", import.meta.url);
const REAL = onDesktop.holds;
const tmp = (p: string) => mkdtempSync(path.join(os.tmpdir(), p));

// ---------- pure classifier ----------

const P = (pid: number, ppid: number, name: string, o: Partial<Proc> = {}): Proc => ({ pid, ppid, name, created: pid * 10, visible: false, path: null, ...o });
const ARK = "C:\\Program Files (x86)\\Steam\\steamapps\\common\\ARK Survival Ascended\\ShooterGame\\Binaries\\Win64\\ArkAscended.exe";
const ARK_SERVER = "C:\\Program Files (x86)\\Steam\\steamapps\\common\\ARK Survival Ascended Dedicated Server\\ShooterGame\\Binaries\\Win64\\ArkAscendedServer.exe";
const base = [P(4, 0, "System"), P(100, 90, "explorer.exe", { visible: true, path: "C:\\Windows\\explorer.exe" })];

describe("classify: direction A (an agent, Compute or a lease started it -> not the owner)", () => {
  test("ArkAscended.exe from `bun client-seed/verify-launch.ts` under claude.exe", () => {
    const t = [...base, P(200, 100, "T3 Code (Nightly).exe", { visible: true }), P(210, 200, "claude.exe"), P(220, 210, "bash.exe"), P(230, 220, "bun.exe"), P(240, 230, "ArkAscended.exe", { visible: true, path: ARK })];
    const c = classify(t);
    expect(c.owner).toEqual([]);
    expect(c.agent.map((g) => g.name)).toEqual(["ArkAscended.exe"]);
    expect(c.agent[0].why).toContain("claude.exe");
  });
  test("anything under pc-sandbox's supervisor (even when its daemon was started through WMI)", () => {
    const t = [...base, P(300, 290, "WmiPrvSE.exe"), P(310, 300, "bun.exe"), P(320, 310, "pc-sandbox-supervisor.exe"), P(330, 320, "bun.exe"), P(340, 330, "ArkAscended.exe", { visible: true, path: ARK })];
    expect(classify(t).owner).toEqual([]);
  });
  test("a headless arkascendedserver.exe is never a game, whoever started it", () => {
    const t = [...base, P(400, 100, "ArkAscendedServer.exe", { visible: false, path: ARK_SERVER })];
    const c = classify(t);
    expect(c.owner).toEqual([]);
    expect(c.agent).toEqual([]);
  });
  test("a game under a Tier 1 lease pid, even from the owner's own terminal", () => {
    const t = [...base, P(500, 100, "WindowsTerminal.exe", { visible: true }), P(510, 500, "pwsh.exe"), P(520, 510, "node.exe"), P(530, 520, "bash.exe"), P(540, 530, "ArkAscended.exe", { visible: true, path: ARK })];
    expect(classify(t).owner.map((g) => g.pid)).toEqual([540]); // without the lease it would be the owner's...
    const c = classify(t, { leasePids: new Set([530]) });
    expect(c.owner).toEqual([]); // ...under the lease it is the job's
    expect(c.agent[0].why).toBe("under GPU lease pid 530");
  });
  test("a game whose agent launcher already exited stays the agent's (remembered by pid + creation time)", () => {
    const memory = new AgentMemory();
    const launching = [...base, P(600, 100, "claude.exe"), P(610, 600, "bun.exe"), P(620, 610, "Launcher.exe"), P(630, 620, "Game.exe", { visible: false })];
    expect(classify(launching, { memory }).owner).toEqual([]); // window not up yet: not a game, but its owner is remembered
    const later = [...base, P(600, 100, "claude.exe"), P(630, 620, "Game.exe", { visible: true, path: "D:\\SteamLibrary\\steamapps\\common\\Game\\Game.exe" })];
    expect(classify(later).owner.map((g) => g.pid)).toEqual([630]); // no memory: the broken chain looks like the owner's
    const c = classify(later, { memory });
    expect(c.owner).toEqual([]);
    expect(c.agent[0].why).toContain("claude.exe");
  });
});

describe("classify: direction B (The PC owner started it -> Tier 0)", () => {
  test("ArkAscended.exe launched by Steam", () => {
    const t = [...base, P(700, 100, "steam.exe", { visible: true, path: "C:\\Program Files (x86)\\Steam\\steam.exe" }), P(710, 700, "steamwebhelper.exe", { visible: true, path: "C:\\Program Files (x86)\\Steam\\bin\\cef\\cef.win64\\steamwebhelper.exe" }), P(720, 700, "ArkAscended.exe", { visible: true, path: ARK })];
    const c = classify(t);
    expect(c.owner.map((g) => g.name)).toEqual(["ArkAscended.exe"]); // Steam's own windows are not games
    expect(c.agent).toEqual([]);
  });
  test("a game from an Explorer shortcut on another drive's Steam library, and a known game outside any library", () => {
    const t = [...base, P(800, 100, "Factorio.exe", { visible: true, path: "D:\\Games\\SteamLibrary\\steamapps\\common\\Factorio\\bin\\x64\\Factorio.exe" }), P(810, 100, "cs2.exe", { visible: true, path: "E:\\cs2\\cs2.exe" })];
    expect(classify(t).owner.map((g) => g.pid).sort()).toEqual([800, 810]);
  });
  test("a reused parent PID (parent created after the child) is not ancestry: an agent that took the PID later does not claim the owner's game", () => {
    const t = [...base, P(900, 950, "Game.exe", { visible: true, created: 1000, path: "C:\\XboxGames\\Game\\Content\\Game.exe" }), P(950, 100, "claude.exe", { created: 5000 })];
    expect(classify(t).owner.map((g) => g.pid)).toEqual([900]);
  });
  test("ordinary windows (Chrome, Discord) are not games", () => {
    const t = [...base, P(1000, 100, "chrome.exe", { visible: true, path: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" }), P(1010, 100, "Discord.exe", { visible: true, path: "C:\\Users\\x\\AppData\\Local\\Discord\\app\\Discord.exe" })]; // public-leak: ok
    expect(classify(t)).toEqual({ owner: [], agent: [] });
  });
});

// ---------- real Windows ----------

type Call = { path: string; body: any; t: number };
/** A loopback stand-in for Qwen4's gateway: yield/resume/status at the agreed paths, recording every call with its time. */
function mockTenant(id = "model-server", o: { yieldGate?: Promise<void> } = {}) {
  const calls: Call[] = [];
  let parked = false;
  let resumeStatus = 200;
  const listeners: Array<() => void> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      const body = req.method === "POST" ? await req.json().catch(() => null) : null;
      calls.push({ path: u.pathname, body, t: performance.now() });
      for (const l of listeners.splice(0)) l();
      if (u.pathname === "/internal/compute/yield") {
        if (o.yieldGate) await o.yieldGate; // a slow unload (Qwen4 takes 1.8-4.6 s live)
        parked = true;
      }
      if (u.pathname === "/internal/compute/resume") {
        if (resumeStatus !== 200) return Response.json({ ok: false, error: "VRAM still held" }, { status: resumeStatus });
        parked = false;
      }
      if (u.pathname === "/internal/compute/status") return Response.json({ loaded: !parked, state: parked ? "parked" : "loaded" });
      return Response.json({ ok: true });
    },
  });
  const base = `http://127.0.0.1:${server.port}/internal/compute`;
  const of = (p: string) => calls.filter((c) => c.path === `/internal/compute/${p}`);
  /** Resolves with the n-th call to /internal/compute/<p> once it has arrived (event-driven on each request). */
  const nth = (p: string, n = 1): Promise<Call> =>
    new Promise((resolve) => {
      const check = () => (of(p).length >= n ? resolve(of(p)[n - 1]) : listeners.push(check));
      check();
    });
  return {
    id,
    calls,
    of,
    nth,
    stop: () => server.stop(true),
    setParked: (v: boolean) => (parked = v),
    /** What /resume answers (409 = the card still reads busy to the tenant). */
    setResumeStatus: (v: number) => (resumeStatus = v),
    reg: { id, resource: "pc:gpu", tier: "resident", vramGb: 6.5, yieldUrl: `${base}/yield`, resumeUrl: `${base}/resume`, statusUrl: `${base}/status` },
  };
}

const live: Array<{ stop: () => unknown }> = [];
afterAll(async () => {
  for (const x of live.reverse()) await x.stop();
});

async function startBroker(stateFile: string, o: Partial<ConstructorParameters<typeof GpuBroker>[0]> = {}) {
  const watcher = new ProbeWatcher();
  await watcher.ready;
  // Keep real ancestry, visibility and exit events for the fixture. Other games on the
  // workstation must never acquire a lease in the test broker or delay its resume.
  const onProcs = watcher.onProcs.bind(watcher);
  watcher.onProcs = callback => onProcs((rows, why) => callback(rows.map(row =>
    row.name === "FakeGame.exe" || !row.visible ? row : { ...row, visible: false }
  ), why));
  const b = new GpuBroker({ port: 0, stateFile, logFile: null, watcher, ...o });
  await b.start();
  live.push(b);
  return b;
}
const api = async (b: GpuBroker, method: string, p: string, body?: unknown, headers: Record<string, string> = {}) => {
  const r = await fetch(`${b.url}${p}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as any };
};
/** A real long-lived process to hold a lease (ping sleeps without CPU). */
function sleeper(): ChildProcess {
  const c = spawn("ping", ["-n", "120", "127.0.0.1"], { stdio: "ignore", windowsHide: true });
  live.push({ stop: () => c.kill() });
  return c;
}
const exited = (c: ChildProcess) => new Promise<void>((r) => (c.exitCode !== null || c.signalCode !== null ? r() : c.once("exit", () => r())));

onDesktop.gate(describe)("broker on real Windows", () => {
  test("loopback only: a browser Origin gets 403", async () => {
    const b = await startBroker(path.join(tmp("gb-sec-"), "t.json"));
    expect((await api(b, "GET", "/status", undefined, { origin: "https://evil.example" })).status).toBe(403);
    expect((await api(b, "GET", "/status")).status).toBe(200);
    await b.stop();
  });

  test("1. register persists; a restarted broker probes statusUrl once at boot and recovers the tenant, and resumes one it had parked", async () => {
    const q = mockTenant();
    live.push(q);
    const state = path.join(tmp("gb-persist-"), "gpu-tenants.json");
    const a = await startBroker(state);
    expect((await api(a, "POST", "/tenants/register", q.reg)).status).toBe(200);
    const saved = JSON.parse(readFileSync(state, "utf8"));
    expect(saved.tenants.map((t: any) => [t.id, t.yieldUrl, t.vramGb])).toEqual([["model-server", q.reg.yieldUrl, 6.5]]);
    expect(q.of("status").length).toBe(0); // a live register needs no probe

    // A job takes the card and the broker dies mid-job (tonight's failure: nothing ever resumed Qwen4).
    const job = sleeper();
    expect((await api(a, "POST", "/acquire", { jobId: "j1", label: "bench", pid: job.pid })).status).toBe(200);
    expect(q.of("yield").length).toBe(1);
    await a.stop();
    job.kill();
    await exited(job);
    expect(JSON.parse(readFileSync(state, "utf8")).tenants[0].parked.reason).toBe("job:bench");

    const b = await startBroker(state);
    expect(q.of("status").length).toBe(1); // exactly one boot probe, no polling
    const resumed = await q.nth("resume");
    expect(resumed.body.reason).toBe("card-free");
    expect(resumed.body.previousHolder).toContain("broker-restart");
    const st = (await api(b, "GET", "/status")).body;
    expect(st.tenants.map((t: any) => [t.id, t.reachable, t.parked])).toEqual([["model-server", true, null]]);
    // and nothing polls afterwards
    await api(b, "GET", "/status");
    expect(q.of("status").length).toBe(1);
    expect((await api(b, "DELETE", "/tenants/model-server")).status).toBe(200);
    expect(JSON.parse(readFileSync(state, "utf8")).tenants).toEqual([]);
    await b.stop();
  });

  test("2. Tier 1: yield (urgent:false, summary) -> lease -> the job's pid dies without /release -> resume with previousHolder in < 2 s", async () => {
    const q = mockTenant();
    live.push(q);
    const b = await startBroker(path.join(tmp("gb-t1-"), "t.json"));
    await api(b, "POST", "/tenants/register", q.reg);
    const job = sleeper();
    const t0 = performance.now();
    const r = await api(b, "POST", "/acquire", { jobId: "ark-1", label: "ark-verify-launch", pid: job.pid, summary: "bun client-seed/verify-launch.ts", graceMs: 2000 });
    const grantMs = performance.now() - t0;
    expect(r.status).toBe(200);
    expect(r.body.yielded).toEqual(["model-server"]);
    const y = q.of("yield")[0];
    expect(y.body).toEqual({ reason: "job:ark-verify-launch", summary: "bun client-seed/verify-launch.ts", urgent: false, graceMs: 2000 });
    expect(y.t).toBeLessThan(t0 + grantMs); // the yield answered before the lease was granted
    const st = (await api(b, "GET", "/status")).body;
    expect(st.holder).toMatchObject({ tier: 1, id: "ark-1", label: "ark-verify-launch", pid: job.pid });
    expect(st.parked.map((p: any) => p.id)).toEqual(["model-server"]);

    // A second job is refused while the card is held.
    const other = sleeper();
    const r2 = await api(b, "POST", "/acquire", { jobId: "bench-2", label: "bench", pid: other.pid });
    expect(r2.status).toBe(409);
    expect(r2.body.reason).toBe("held");

    // Crash: kill the job's process; nobody calls /release.
    const tKill = performance.now();
    job.kill();
    const res = await q.nth("resume");
    const exitToResume = res.t - tKill;
    expect(res.body).toEqual({ reason: "card-free", previousHolder: "ark-verify-launch" });
    // The resume rides the watcher's PID-exit event (measured ~7 ms); 2 s stays under the broker's 3 s status-probe tick
    // (STATUS_PROBE_MS), the only other path that could have noticed, so this bound names the mechanism, not a budget.
    expect(exitToResume).toBeLessThan(2000);
    expect((await api(b, "GET", "/status")).body.holder).toBeNull();
    console.log(`[measured] yield->grant ${grantMs.toFixed(1)} ms (broker ${b.metrics.lastYieldToGrantMs} ms), kill->resume ${exitToResume.toFixed(1)} ms (broker exit event->resume answered ${b.metrics.lastExitToResumeMs} ms)`);

    // Normal path: acquire + /release resumes at once too.
    const r3 = await api(b, "POST", "/acquire", { jobId: "bench-2", label: "bench", pid: other.pid });
    expect(r3.status).toBe(200);
    const rel = await api(b, "POST", "/release", { jobId: "bench-2" });
    expect(rel.body).toMatchObject({ ok: true, revoked: null, resumed: ["model-server"] });
    expect(q.of("resume").at(-1)!.body.previousHolder).toBe("bench");
    other.kill();
    await b.stop();
  });

  test("2b. a tenant that will not unload blocks the lease (503) and nothing is left parked", async () => {
    const stuck = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("busy", { status: 503 }) });
    live.push(stuck);
    const ok = mockTenant("other");
    live.push(ok);
    const b = await startBroker(path.join(tmp("gb-stuck-"), "t.json"));
    await api(b, "POST", "/tenants/register", { id: "stuck", yieldUrl: `http://127.0.0.1:${stuck.port}/y`, resumeUrl: `http://127.0.0.1:${stuck.port}/r` });
    await api(b, "POST", "/tenants/register", ok.reg);
    const job = sleeper();
    const r = await api(b, "POST", "/acquire", { jobId: "j", label: "bench", pid: job.pid, graceMs: 0 });
    expect(r.status).toBe(503);
    expect(r.body.tenants.map((t: any) => t.id)).toEqual(["stuck"]);
    expect(ok.of("resume").length).toBe(1); // the one that did unload is put back
    expect((await api(b, "GET", "/status")).body.holder).toBeNull();
    expect(YIELD_SLACK_MS).toBeGreaterThan(0);
    job.kill();
    await b.stop();
  });

  // A stand-in game: a copy of pc-probe.exe in a temp Steam library, opening a visible, minimized, never-activated window.
  const lib = REAL ? tmp("gb-lib-") : "";
  const fakeGame = path.join(lib, "steamapps", "common", "FakeGame", "FakeGame.exe");
  if (REAL) {
    mkdirSync(path.dirname(fakeGame), { recursive: true });
    copyFileSync(PROBE_EXE, fakeGame);
  }
  // A game window lives until the test ends it (endGame), never for a guessed number of ms: a 4 s window raced the
  // rescans that must see it, and under load the window was gone first (3A then spun to bun's 30 s timeout).
  const GAME_MS = 600_000;
  const windowArgs = (ms = GAME_MS) => ["window", "--ms", String(ms), "--title", "FakeGame (gpu-broker test)"];
  /** Ends a fake game (and, for a launcher, the game under it): the game's exit is the event the broker resumes on. */
  function endGame(pid: number) {
    spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
  }
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  // Compute's window-guard (when this PC runs it) hides every window an agent's process shows, the fake game's too, and
  // a hidden window is not a game (games.ts): 3A then never saw its game (guard.jsonl, 2026-12-14). These windows are
  // shown on purpose, minimized and never activated, so the test marks itself the way `window-guard show` does: a file
  // named by its pid in the guard's allow/ folder, removed when the tests end.
  const guardAllow = path.join(process.env.WINDOW_GUARD_DIR ?? path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"), "compute", "window-guard"), "allow");
  if (REAL && existsSync(path.dirname(guardAllow))) {
    mkdirSync(guardAllow, { recursive: true });
    const mark = path.join(guardAllow, String(process.pid));
    writeFileSync(mark, "gpu-broker.test.ts: FakeGame windows");
    live.push({ stop: () => rmSync(mark, { force: true }) });
  }
  /** Starts the fake game the way the owner's shell would: outside this test's process tree (WMI's provider host is its parent). */
  function launchOutsideTree(ms = GAME_MS): number {
    const ps = [
      // WMI starts the console hidden. The probe shows its own minimized game window.
      "$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ShowWindow=[uint16]0}",
      "$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=$env:GB_CMD; ProcessStartupInformation=$si}",
      "if ($r.ReturnValue) { throw ('Win32_Process.Create returned ' + $r.ReturnValue) }",
      "$r.ProcessId",
    ].join("; ");
    const line = [`"${fakeGame}"`, ...windowArgs(ms).map((a) => (a.includes(" ") ? `"${a}"` : a))].join(" ");
    const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", windowsHide: true, env: { ...process.env, GB_CMD: line } });
    const pid = Number(r.stdout.trim());
    if (!pid) throw new Error(`WMI launch failed: ${r.stderr}`);
    live.push({ stop: () => endGame(pid) });
    return pid;
  }
  /**
   * Rescans until `ok` (the test's window is minimized and never takes the foreground, so no foreground event fires for
   * it). `pid` is the process `ok` waits to see: if it is gone first, the wait fails at once with why, instead of spinning.
   */
  async function rescanUntil(b: GpuBroker, ok: () => boolean, pid?: number) {
    while (!ok()) {
      if (pid !== undefined && !alive(pid)) throw new Error(`pid ${pid} exited before the broker saw what the test waits for`);
      await b.rescan();
    }
  }

  test("3A. a real game window started inside a lease's tree (and inside this agent's tree) is NOT the owner playing: 0 urgent yields", async () => {
    const q = mockTenant();
    live.push(q);
    const b = await startBroker(path.join(tmp("gb-t0a-"), "t.json"));
    await api(b, "POST", "/tenants/register", q.reg);
    // The launcher (like `bun client-seed/verify-launch.ts`) holds the lease and starts the game.
    const launcher = spawn(process.execPath, ["-e", `const c = Bun.spawn([${JSON.stringify(fakeGame)}, ...${JSON.stringify(windowArgs())}]); await c.exited;`], { stdio: "ignore", windowsHide: true });
    live.push({ stop: () => endGame(launcher.pid!) });
    expect((await api(b, "POST", "/acquire", { jobId: "ark", label: "ark-verify-launch", pid: launcher.pid })).status).toBe(200);
    await rescanUntil(b, () => b.agentGames.some((g) => g.name === "FakeGame.exe"), launcher.pid);
    const g = b.agentGames.find((x) => x.name === "FakeGame.exe")!;
    expect(g.why).toBe(`under GPU lease pid ${launcher.pid}`);
    expect(b.ownerGames.size).toBe(0);
    expect(q.of("yield").map((c) => c.body.urgent)).toEqual([false]); // only the lease's own polite yield
    endGame(launcher.pid!); // the launch ends: the lease holder exits
    await exited(launcher);
    await q.nth("resume");
    await b.stop();
  });

  onOwnerDesktop.gate(test)("3B. a real game window started outside every agent tree IS the owner playing: urgent yield now, a running Tier 1 job stopped, resume when it exits", async () => {
    const q = mockTenant();
    live.push(q);
    const b = await startBroker(path.join(tmp("gb-t0b-"), "t.json"));
    await api(b, "POST", "/tenants/register", q.reg);

    // (1) Card idle, Qwen4 loaded: the owner's game -> urgent yield; game exits -> resume.
    const tLaunch = performance.now();
    const pid = launchOutsideTree();
    await rescanUntil(b, () => b.ownerGames.has(pid), pid);
    const y = await q.nth("yield");
    expect(y.body).toMatchObject({ reason: "owner:FakeGame.exe", urgent: true, graceMs: 0 });
    expect((await api(b, "GET", "/status")).body.holder).toMatchObject({ tier: 0, id: "owner", label: "FakeGame.exe", pid });
    // While the owner plays, a GPU job is refused.
    const job0 = sleeper();
    const refused = await api(b, "POST", "/acquire", { jobId: "late", label: "bench", pid: job0.pid });
    expect(refused.status).toBe(409);
    expect(refused.body.reason).toBe("owner-game");
    job0.kill();
    endGame(pid); // the owner quits
    const res = await q.nth("resume");
    expect(res.body).toEqual({ reason: "card-free", previousHolder: "owner:FakeGame.exe" });
    await api(b, "GET", "/status"); // lets the broker finish recording the resume answer
    console.log(`[measured] the owner's game seen -> urgent yield answered ${b.metrics.lastUrgentYieldMs} ms; game exit event -> resume answered ${b.metrics.lastExitToResumeMs} ms (launch->resume ${(res.t - tLaunch).toFixed(0)} ms incl. the test's own checks while it ran)`);

    // (2) A Tier 1 job holds the card when the owner starts a game: its process tree is stopped and /release reports why.
    const job = sleeper();
    expect((await api(b, "POST", "/acquire", { jobId: "bench", label: "bench", pid: job.pid })).status).toBe(200);
    const pid2 = launchOutsideTree();
    await rescanUntil(b, () => b.ownerGames.has(pid2), pid2);
    await exited(job); // the broker's taskkill /T ended it
    const rel = await api(b, "POST", "/release", { jobId: "bench" });
    expect(rel.body.revoked).toContain("The PC owner started FakeGame.exe");
    endGame(pid2);
    const res2 = await q.nth("resume", 2);
    expect(res2.body.previousHolder).toBe("owner:FakeGame.exe");
    await b.stop();
  });

  test("4. `compute run --need rtx3070` job path: acquires, yields Qwen4 before the command starts, runs it, resumes Qwen4 when it ends", async () => {
    const q = mockTenant();
    live.push(q);
    const b = await startBroker(path.join(tmp("gb-e2e-"), "t.json"));
    await api(b, "POST", "/tenants/register", q.reg);
    const dir = tmp("gb-e2e-job-");
    const marker = path.join(dir, "started.txt").replace(/\\/g, "/");
    // The job runs in its own Node process, as `compute run` does (runJob from job.mjs with the CLI's gpuBroker: true);
    // only the placement snapshot is fixed (pc:gpu via --here) so it can never be routed to a paid place or the live hub.
    const opts = {
      here: true,
      cmdParts: [`node -e "require('fs').writeFileSync('${marker}', String(Date.now()))"`],
      outs: [],
      sync: false,
      cwd: dir,
      label: "e2e-bench",
      history: false,
      gpuBroker: true,
      gpuBrokerUrl: b.url,
      decisionsFile: path.join(dir, "decisions.jsonl"),
      ledgerFile: path.join(dir, "ledger.jsonl"),
      usageFile: path.join(dir, "usage.jsonl"),
    };
    const snap = { pc: { local: true, activeGames: [], agentGames: [], gpu: { name: "RTX 3070", tempC: 50, vramUsedMb: 800, vramTotalMb: 8192 } } };
    const script = `
      const { runJob } = await import(process.env.GB_JOB);
      const { parseNeed } = await import(process.env.GB_PLACE);
      const lines = [];
      const o = JSON.parse(process.env.GB_OPTS);
      const r = await runJob({ ...o, need: parseNeed("rtx3070"), sink: { out: (l) => lines.push(l), err: (l) => lines.push(l) } }, JSON.parse(process.env.GB_SNAP));
      console.log(JSON.stringify({ code: r.code, place: r.place, lines }));`;
    const url = (p: string) => new URL(`file:///${path.resolve(import.meta.dir, p).replace(/\\/g, "/")}`).href;
    const child = spawn("node", ["--input-type=module", "-e", script], {
      env: { ...process.env, GB_JOB: url("../compute-pool/job.mjs"), GB_PLACE: url("../compute-pool/place.mjs"), GB_OPTS: JSON.stringify(opts), GB_SNAP: JSON.stringify(snap) },
      stdio: ["ignore", "pipe", "inherit"],
      windowsHide: true,
    });
    let out = "";
    child.stdout!.on("data", (c) => (out += c));
    await exited(child);
    const r = JSON.parse(out.trim().split(/\r?\n/).pop()!) as { code: number; place: string; lines: string[] };
    const lines = r.lines;
    if (r.code !== 0) console.log(lines.join("\n"));
    expect(r.code).toBe(0);
    expect(r.place).toBe("pc:gpu");
    const y = q.of("yield")[0];
    expect(y.body).toMatchObject({ reason: "job:e2e-bench", urgent: false });
    const startedAt = Number(readFileSync(path.join(dir, "started.txt"), "utf8"));
    const yieldAt = performance.timeOrigin + y.t;
    expect(yieldAt).toBeLessThan(startedAt); // Qwen4 was told to unload before the command ran
    const res = await q.nth("resume");
    expect(res.body).toEqual({ reason: "card-free", previousHolder: "e2e-bench" });
    expect(performance.timeOrigin + res.t).toBeGreaterThan(startedAt);
    expect(lines.some((l) => /gpu broker: RTX 3070 leased/.test(l))).toBe(true);
    console.log(`[measured] compute run job: ${lines.filter((l) => /gpu broker/.test(l)).map((l) => l.replace(/^.*compute: /, "").trim()).join(" | ")}; command end -> resume at mock ${(performance.timeOrigin + res.t - startedAt).toFixed(0)} ms after the command wrote its marker`);
    expect((await api(b, "GET", "/status")).body.holder).toBeNull();
    await b.stop();
  });

  test("5. a deadlocked GPU job is ended by --stall (exit 124), the card is released and Qwen4 resumes at once", async () => {
    const q = mockTenant();
    live.push(q);
    const b = await startBroker(path.join(tmp("gb-stall-"), "t.json"));
    await api(b, "POST", "/tenants/register", q.reg);
    const dir = tmp("gb-stall-job-");
    const opts = {
      here: true,
      cmdParts: [`node -e "setTimeout(()=>{},60000)"`],
      outs: [],
      sync: false,
      cwd: dir,
      label: "stall-bench",
      history: false,
      gpuBroker: true,
      gpuBrokerUrl: b.url,
      stall: 1.5,
      decisionsFile: path.join(dir, "decisions.jsonl"),
      ledgerFile: path.join(dir, "ledger.jsonl"),
      usageFile: path.join(dir, "usage.jsonl"),
    };
    const snap = { pc: { local: true, activeGames: [], agentGames: [], gpu: { name: "RTX 3070", tempC: 50, vramUsedMb: 800, vramTotalMb: 8192 } } };
    const script = `
      const { runJob } = await import(process.env.GB_JOB);
      const { parseNeed } = await import(process.env.GB_PLACE);
      const lines = [];
      const r = await runJob({ ...JSON.parse(process.env.GB_OPTS), need: parseNeed("rtx3070"), sink: { out: (l) => lines.push(l), err: (l) => lines.push(l) } }, JSON.parse(process.env.GB_SNAP));
      console.log(JSON.stringify({ code: r.code, lines, end: Date.now() }));`;
    const url = (p: string) => new URL(`file:///${path.resolve(import.meta.dir, p).replace(/\\/g, "/")}`).href;
    const t0 = Date.now();
    const child = spawn("node", ["--input-type=module", "-e", script], {
      env: { ...process.env, ISSUES_OFF: "1", GB_JOB: url("../compute-pool/job.mjs"), GB_PLACE: url("../compute-pool/place.mjs"), GB_OPTS: JSON.stringify(opts), GB_SNAP: JSON.stringify(snap) },
      stdio: ["ignore", "pipe", "inherit"],
      windowsHide: true,
    });
    let out = "";
    child.stdout!.on("data", (c) => (out += c));
    await exited(child);
    const r = JSON.parse(out.trim().split(/\r?\n/).pop()!) as { code: number; lines: string[] };
    if (r.code !== 124) console.log(r.lines.join("\n"));
    expect(r.code).toBe(124);
    expect(r.lines.some((l) => /stall: no progress for 1\.\d s/.test(l))).toBe(true);
    expect(r.lines.some((l) => /gpu broker: RTX 3070 released/.test(l))).toBe(true);
    const res = await q.nth("resume");
    expect(res.body).toEqual({ reason: "card-free", previousHolder: "stall-bench" });
    expect(Date.now() - t0).toBeLessThan(15000); // not the 60 s the hung command would have held the card
    expect((await api(b, "GET", "/status")).body.holder).toBeNull();
    await b.stop();
  });

  // ----- regressions Qwen4's Lead caught live on the RTX 3070 (2026-12-09) -----

  test("6. bug 1: the requester exits during the yield -> 410, and the tenant it just yielded is resumed at once (never stranded)", async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const q = mockTenant("model-server", { yieldGate: gate });
    live.push(q);
    const b = await startBroker(path.join(tmp("gb-410-"), "t.json"));
    await api(b, "POST", "/tenants/register", q.reg);
    const job = sleeper();
    const pending = api(b, "POST", "/acquire", { jobId: "ark", label: "ark-verify-launch", pid: job.pid, graceMs: 2000 });
    await q.nth("yield"); // Qwen4 is unloading...
    job.kill(); // ...and the requester dies meanwhile
    await exited(job);
    await rescanUntil(b, () => b.holder === null); // the broker saw the kernel exit event
    const tOpen = performance.now();
    open(); // Qwen4 finishes unloading and answers the yield
    const r = await pending;
    expect(r.status).toBe(410);
    expect(r.body.reason).toBe("holder-exited");
    expect(r.body.resumed).toEqual(["model-server"]);
    // The resume went out before the 410 did.
    expect(q.of("resume").length).toBe(1);
    expect(q.of("resume")[0].body).toEqual({ reason: "card-free", previousHolder: "ark-verify-launch" });
    const st = (await api(b, "GET", "/status")).body;
    expect(st.parked).toEqual([]);
    expect(st.holder).toBeNull();
    console.log(`[measured] bug 1: yield answered -> resume sent ${(q.of("resume")[0].t - tOpen).toFixed(1)} ms`);
    await b.stop();
  });

  test("7. bug 2: a broker restart keeps a running Tier 1 lease (no resume onto a busy card), resumes on the job's exit; a lease whose pid died while down is cleared at boot", async () => {
    const q = mockTenant();
    live.push(q);
    const state = path.join(tmp("gb-holder-"), "gpu-tenants.json");
    const a = await startBroker(state);
    await api(a, "POST", "/tenants/register", q.reg);
    const job = sleeper();
    expect((await api(a, "POST", "/acquire", { jobId: "ark", label: "ArkAscended.exe", pid: job.pid, summary: "ARK client" })).status).toBe(200);
    const saved = JSON.parse(readFileSync(state, "utf8"));
    expect(saved.holder).toMatchObject({ id: "ark", label: "ArkAscended.exe", pid: job.pid, summary: "ARK client", granted: true });
    expect(saved.holder.created).toBeGreaterThan(0); // pid + creation time, so a reused pid is never mistaken for the job
    await a.stop(); // the broker dies; the job keeps running

    const b = await startBroker(state);
    expect((await api(b, "GET", "/status")).body.holder).toMatchObject({ tier: 1, id: "ark", label: "ArkAscended.exe", pid: job.pid, granted: true });
    expect(q.of("resume").length).toBe(0); // not onto a busy card
    // A second job still gets 409 from the restored lease.
    const other = sleeper();
    expect((await api(b, "POST", "/acquire", { jobId: "late", label: "bench", pid: other.pid })).status).toBe(409);
    other.kill();
    const tKill = performance.now();
    job.kill(); // the restored lease's kernel exit watch fires
    const res = await q.nth("resume");
    expect(res.body).toEqual({ reason: "card-free", previousHolder: "ArkAscended.exe" });
    expect(JSON.parse(readFileSync(state, "utf8")).holder).toBeNull();
    console.log(`[measured] bug 2: restored lease, kill -> resume ${(res.t - tKill).toFixed(1)} ms`);

    // The job dies while the broker is down: boot clears the stale lease and resumes Qwen4.
    const job2 = sleeper();
    expect((await api(b, "POST", "/acquire", { jobId: "ark2", label: "ArkAscended.exe", pid: job2.pid })).status).toBe(200);
    await q.nth("yield", 2);
    await b.stop();
    job2.kill();
    await exited(job2);
    const c = await startBroker(state);
    expect(c.holder).toBeNull();
    expect(JSON.parse(readFileSync(state, "utf8")).holder).toBeNull();
    const res2 = await q.nth("resume", 2);
    expect(res2.body.previousHolder).toContain("broker-restart");
    expect((await api(c, "GET", "/status")).body.parked).toEqual([]);
    await c.stop();
  });

  /** A stand-in for the card-free probe (nvidia-smi VRAM in production): settable, counting every look. */
  function fakeCard() {
    let free = false;
    let n = 0;
    const waiters: Array<{ at: number; go: () => void }> = [];
    return {
      probe: async () => {
        n++;
        for (const w of waiters.filter((w) => n >= w.at)) waiters.splice(waiters.indexOf(w), 1), w.go();
        return { free, why: free ? "1.1 GB of 8 GB VRAM in use" : "7.6 GB of 8 GB VRAM in use (foreign holder)" };
      },
      setFree: (v: boolean) => (free = v),
      count: () => n,
      /** Resolves once `k` more probes have run. */
      more: (k: number) => new Promise<void>((go) => waiters.push({ at: n + k, go })),
    };
  }

  test("8. bug 3: resume answered 409 -> resumePending, no retries while the card reads busy, retried the moment it reads free -> 200", async () => {
    const q = mockTenant();
    live.push(q);
    const card = fakeCard();
    const b = await startBroker(path.join(tmp("gb-409-"), "t.json"), { cardProbe: card.probe, resumeRetry: { minMs: 20, maxMs: 40 } });
    await api(b, "POST", "/tenants/register", q.reg);
    const job = sleeper();
    expect((await api(b, "POST", "/acquire", { jobId: "ark", label: "ark", pid: job.pid })).status).toBe(200);
    q.setResumeStatus(409); // the leaving engine is still freeing VRAM
    job.kill();
    await q.nth("resume");
    await card.more(14); // fourteen busy looks...
    expect(q.of("resume").length).toBe(1); // ...and no resume spam
    await q.nth("resume", 2); // the 15th busy look asks Qwen4 anyway (a probe that never reads free cannot strand it)
    expect(card.count()).toBe(15);
    const st = (await api(b, "GET", "/status")).body;
    expect(st.tenants[0]).toMatchObject({ id: "model-server", resumePending: true, lastResumeStatus: 409 });
    expect(st.parked.map((p: any) => [p.id, p.resumePending])).toEqual([["model-server", true]]);
    q.setResumeStatus(200);
    const tFree = performance.now();
    card.setFree(true);
    const res = await q.nth("resume", 3);
    expect(res.body).toEqual({ reason: "card-free", previousHolder: "ark" });
    await b.resumeRetryIdle();
    const st2 = (await api(b, "GET", "/status")).body;
    expect(st2.parked).toEqual([]);
    expect(st2.tenants[0]).toMatchObject({ resumePending: false, parked: null, lastResumeStatus: 200 });
    console.log(`[measured] bug 3: card reads free -> retried resume at mock ${(res.t - tFree).toFixed(1)} ms; ${card.count()} card probes in all`);
    await b.stop();
  });

  onOwnerDesktop.gate(test)("8b. bug 3: a pending resume retry is cancelled cleanly by a new Tier 1 lease and by the owner's game; their end resumes normally", async () => {
    const q = mockTenant();
    live.push(q);
    const card = fakeCard();
    const b = await startBroker(path.join(tmp("gb-409c-"), "t.json"), { cardProbe: card.probe, resumeRetry: { minMs: 20, maxMs: 40 } });
    await api(b, "POST", "/tenants/register", q.reg);
    const job = sleeper();
    await api(b, "POST", "/acquire", { jobId: "a", label: "a", pid: job.pid });
    q.setResumeStatus(409);
    job.kill();
    await q.nth("resume");
    await card.more(2);

    // (1) A new Tier 1 lease: the retry stops; the tenant stays parked (no yield needed), and is not resumed under the lease.
    const job2 = sleeper();
    const r = await api(b, "POST", "/acquire", { jobId: "bench", label: "bench", pid: job2.pid });
    expect(r.status).toBe(200);
    expect(r.body.yielded).toEqual([]);
    await b.resumeRetryIdle();
    card.setFree(true);
    q.setResumeStatus(200);
    const probesAtLease = card.count();
    const st = (await api(b, "GET", "/status")).body;
    expect(st.tenants[0]).toMatchObject({ resumePending: false });
    expect(st.parked.map((p: any) => p.id)).toEqual(["model-server"]);
    expect(q.of("resume").length).toBe(1);
    expect(card.count()).toBe(probesAtLease); // nothing probing under the lease
    expect((await api(b, "POST", "/release", { jobId: "bench" })).body.resumed).toEqual(["model-server"]);
    expect(q.of("resume").at(-1)!.body.previousHolder).toBe("bench");
    job2.kill();

    // (2) the owner's game: same, then its exit resumes.
    const job3 = sleeper();
    await api(b, "POST", "/acquire", { jobId: "c", label: "c", pid: job3.pid });
    card.setFree(false);
    q.setResumeStatus(409);
    const before = q.of("resume").length;
    job3.kill();
    await q.nth("resume", before + 1);
    await card.more(2);
    q.setResumeStatus(200);
    const pid = launchOutsideTree();
    await rescanUntil(b, () => b.ownerGames.has(pid), pid);
    await b.resumeRetryIdle();
    card.setFree(true);
    expect(b.status().tenants[0]).toMatchObject({ resumePending: false });
    expect(q.of("resume").length).toBe(before + 1); // not resumed while the owner plays
    endGame(pid);
    const res = await q.nth("resume", before + 2); // his game exits
    expect(res.body.previousHolder).toBe("owner:FakeGame.exe");
    await b.stop();
  });

  test("9. resumeSettleMs prevents back-to-back GPU job ping-pong and resumes once idle", async () => {
    const q = mockTenant();
    live.push(q);
    const b = await startBroker(path.join(tmp("gb-settle-"), "t.json"), { resumeSettleMs: 120 });
    await api(b, "POST", "/tenants/register", q.reg);
    const job1 = sleeper();
    expect((await api(b, "POST", "/acquire", { jobId: "run1", label: "run1", pid: job1.pid })).status).toBe(200);
    expect(q.of("yield").length).toBe(1);
    expect((await api(b, "POST", "/release", { jobId: "run1" })).body.resumed).toEqual([]);
    job1.kill();
    // Second GPU job arrives inside the settle window: model-server stays parked (0 extra resume/yield cycles).
    const job2 = sleeper();
    const r2 = await api(b, "POST", "/acquire", { jobId: "run2", label: "run2", pid: job2.pid });
    expect(r2.status).toBe(200);
    expect(r2.body.yielded).toEqual([]);
    expect(q.of("resume").length).toBe(0);
    expect(q.of("yield").length).toBe(1);
    await api(b, "POST", "/release", { jobId: "run2" });
    job2.kill();
    // Now card stays free past the settle window -> model-server resumes cleanly once.
    const res = await q.nth("resume", 1);
    expect(res.body.previousHolder).toBe("run2");
    expect(q.of("resume").length).toBe(1);
    await b.stop();
  });

  // Helper: wait until a broker condition becomes true (used only in tests to observe async HTTP enqueue ordering).
  async function until(ok: () => boolean, label: string, maxMs = 5000) {
    const end = performance.now() + maxMs;
    while (!ok()) {
      if (performance.now() > end) throw new Error(`timed out waiting for ${label}`);
      await Bun.sleep(10);
    }
  }

  test("10. FIFO wait queue: strict order, GET /status queueDepth & waiters, non-wait 409 preserved, zero tenant ping-pong", async () => {
    const q = mockTenant();
    live.push(q);
    const b = await startBroker(path.join(tmp("gb-q-fifo-"), "t.json"));
    await api(b, "POST", "/tenants/register", q.reg);
    const jobA = sleeper();
    const jobB = sleeper();
    const jobC = sleeper();
    const jobD = sleeper();
    expect((await api(b, "POST", "/acquire", { jobId: "job-a", label: "job-a", pid: jobA.pid })).status).toBe(200);
    expect(q.of("yield").length).toBe(1);

    const grantedOrder: string[] = [];
    const waitB = api(b, "POST", "/acquire", { jobId: "job-b", label: "dxvk-b", pid: jobB.pid, summary: "wait b", wait: true }).then((r) => {
      grantedOrder.push("job-b");
      return r;
    });
    await until(() => (b.status() as any).queueDepth === 1, "job-b queued");
    const waitC = api(b, "POST", "/acquire", { jobId: "job-c", label: "dxvk-c", pid: jobC.pid, summary: "wait c", wait: true }).then((r) => {
      grantedOrder.push("job-c");
      return r;
    });
    await until(() => (b.status() as any).queueDepth === 2, "job-c queued");

    const st = (await api(b, "GET", "/status")).body;
    expect(st.queueDepth).toBe(2);
    expect(st.waiters.map((w: any) => [w.position, w.jobId, w.label, w.pid, w.summary])).toEqual([
      [1, "job-b", "dxvk-b", jobB.pid, "wait b"],
      [2, "job-c", "dxvk-c", jobC.pid, "wait c"],
    ]);

    // Existing non-wait 409 contract stays unchanged.
    const rD = await api(b, "POST", "/acquire", { jobId: "job-d", label: "no-wait", pid: jobD.pid });
    expect(rD.status).toBe(409);
    expect(rD.body.reason).toBe("held");
    expect(rD.body.holder.id).toBe("job-a");

    // Releasing A hands directly to B without resuming/re-yielding model-server.
    const relA = await api(b, "POST", "/release", { jobId: "job-a" });
    expect(relA.status).toBe(200);
    expect(relA.body.resumed).toEqual([]);
    const resB = await waitB;
    expect(resB.status).toBe(200);
    expect(resB.body.lease.id).toBe("job-b");
    expect(resB.body.yielded).toEqual([]);

    const st2 = (await api(b, "GET", "/status")).body;
    expect(st2.holder.id).toBe("job-b");
    expect(st2.queueDepth).toBe(1);
    expect(st2.waiters.map((w: any) => [w.position, w.jobId])).toEqual([[1, "job-c"]]);

    // Verify `compute gpu status` text output surfaces the queue (async spawn so the test broker's event loop keeps serving).
    const cli = spawn(process.execPath, [path.join(import.meta.dir, "gpu-broker.ts"), "status", "--port", String(new URL(b.url).port)], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let cliOut = "";
    cli.stdout!.on("data", (c) => (cliOut += c));
    await exited(cli);
    expect(cli.exitCode).toBe(0);
    expect(cliOut).toContain("queue (1 waiting)");
    expect(cliOut).toContain("#1 dxvk-c");

    // Releasing B hands directly to C.
    const relB = await api(b, "POST", "/release", { jobId: "job-b" });
    expect(relB.body.resumed).toEqual([]);
    const resC = await waitC;
    expect(resC.status).toBe(200);
    expect(resC.body.lease.id).toBe("job-c");
    expect(grantedOrder).toEqual(["job-b", "job-c"]);
    expect(q.of("yield").length).toBe(1);
    expect(q.of("resume").length).toBe(0);

    // Releasing C empties the queue and resumes model-server once.
    const relC = await api(b, "POST", "/release", { jobId: "job-c" });
    expect(relC.body.resumed).toEqual(["model-server"]);
    const st3 = (await api(b, "GET", "/status")).body;
    expect(st3.queueDepth).toBe(0);
    expect(st3.waiters).toEqual([]);
    expect(q.of("resume").length).toBe(1);
    for (const j of [jobA, jobB, jobC, jobD]) j.kill();
    await b.stop();
  });

  test("10b. FIFO wait queue: holder PID exit without /release wakes queued waiter immediately", async () => {
    const q = mockTenant();
    live.push(q);
    const b = await startBroker(path.join(tmp("gb-q-exit-"), "t.json"));
    await api(b, "POST", "/tenants/register", q.reg);
    const jobA = sleeper();
    const jobB = sleeper();
    expect((await api(b, "POST", "/acquire", { jobId: "job-a", label: "job-a", pid: jobA.pid })).status).toBe(200);
    const waitB = api(b, "POST", "/acquire", { jobId: "job-b", label: "job-b", pid: jobB.pid, wait: true });
    await until(() => (b.status() as any).queueDepth === 1, "job-b queued");

    const tKill = performance.now();
    jobA.kill();
    const resB = await waitB;
    const wakeMs = performance.now() - tKill;
    expect(resB.status).toBe(200);
    expect(resB.body.lease.id).toBe("job-b");
    expect(wakeMs).toBeLessThan(2000);
    expect(q.of("yield").length).toBe(1);
    expect(q.of("resume").length).toBe(0);
    expect((await api(b, "GET", "/status")).body.queueDepth).toBe(0);

    await api(b, "POST", "/release", { jobId: "job-b" });
    await q.nth("resume", 1);
    jobB.kill();
    await b.stop();
  });

  test("10c. FIFO wait queue: waiter HTTP abort, raw socket disconnect, PID exit, and timeoutMs drop cleanly without blocking next waiter", async () => {
    const b = await startBroker(path.join(tmp("gb-q-drop-"), "t.json"));
    const jobA = sleeper();
    const jobB = sleeper();
    const jobC = sleeper();
    const jobD = sleeper();
    const jobE = sleeper();
    const jobF = sleeper();
    expect((await api(b, "POST", "/acquire", { jobId: "job-a", label: "job-a", pid: jobA.pid })).status).toBe(200);

    // Waiter B: AbortController HTTP disconnect
    const acB = new AbortController();
    const waitB = fetch(`${b.url}/acquire`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jobId: "job-b", label: "job-b", pid: jobB.pid, wait: true }),
      signal: acB.signal,
    }).catch((e) => ({ aborted: true, err: e.name }));
    await until(() => (b.status() as any).queueDepth === 1, "B queued");

    // Waiter C: exits its watched PID while waiting
    const waitC = api(b, "POST", "/acquire", { jobId: "job-c", label: "job-c", pid: jobC.pid, wait: true });
    await until(() => (b.status() as any).queueDepth === 2, "C queued");

    // Waiter D: times out via timeoutMs
    const waitD = api(b, "POST", "/acquire", { jobId: "job-d", label: "job-d", pid: jobD.pid, wait: true, timeoutMs: 120 });
    await until(() => (b.status() as any).queueDepth === 3, "D queued");

    // Waiter E: healthy waiter that must still receive the card
    const waitE = api(b, "POST", "/acquire", { jobId: "job-e", label: "job-e", pid: jobE.pid, wait: true });
    await until(() => (b.status() as any).queueDepth === 4, "E queued");

    // Waiter F: raw TCP socket destroyed mid-wait
    const port = Number(new URL(b.url).port);
    const sock = net.connect(port, "127.0.0.1");
    await new Promise<void>((r) => sock.once("connect", () => r()));
    const rawBody = JSON.stringify({ jobId: "job-f", label: "job-f", pid: jobF.pid, wait: true });
    sock.write(`POST /acquire HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(rawBody)}\r\nConnection: close\r\n\r\n${rawBody}`);
    await until(() => (b.status() as any).queueDepth === 5, "F queued");

    acB.abort();
    expect(await waitB).toMatchObject({ aborted: true });
    await until(() => !(b.status() as any).waiters.some((w: any) => w.jobId === "job-b"), "B dropped");

    jobC.kill();
    const resC = await waitC;
    expect(resC.status).toBe(410);
    expect(resC.body.reason).toBe("holder-exited");

    const resD = await waitD;
    expect(resD.status).toBe(408);
    expect(resD.body.reason).toBe("wait-timeout");

    sock.destroy();
    await until(() => !(b.status() as any).waiters.some((w: any) => w.jobId === "job-f"), "F dropped");

    const st = (await api(b, "GET", "/status")).body;
    expect(st.queueDepth).toBe(1);
    expect(st.waiters.map((w: any) => [w.position, w.jobId])).toEqual([[1, "job-e"]]);

    // Release A -> E takes the card cleanly.
    await api(b, "POST", "/release", { jobId: "job-a" });
    const resE = await waitE;
    expect(resE.status).toBe(200);
    expect(resE.body.lease.id).toBe("job-e");
    expect((await api(b, "GET", "/status")).body.queueDepth).toBe(0);

    for (const j of [jobA, jobB, jobC, jobD, jobE, jobF]) j.kill();
    await b.stop();
  });
});

// Deterministic in-memory watcher so Tier-0 preemption and async snap races run anywhere without opening OS windows.
class FakeQueueWatcher implements Watcher {
  private procCbs: Array<(p: Proc[], why: string) => void> = [];
  private exitCbs: Array<(pid: number) => void> = [];
  procs: Proc[] = [
    P(4, 0, "System"),
    P(100, 4, "explorer.exe", { visible: true, path: "C:\\Windows\\explorer.exe" }),
    ...[5001, 5002, 5003, 5004].map((pid) => P(pid, 100, `job-${pid}.exe`)),
  ];
  watched = new Set<number>();
  snapGate: Promise<void> | null = null;
  onSnapStart: (() => void) | null = null;
  onProcs(cb: (p: Proc[], why: string) => void) {
    this.procCbs.push(cb);
  }
  onExit(cb: (pid: number) => void) {
    this.exitCbs.push(cb);
  }
  async snap(): Promise<Proc[]> {
    this.onSnapStart?.();
    if (this.snapGate) await this.snapGate;
    const copy = this.procs.map((p) => ({ ...p }));
    for (const cb of this.procCbs) cb(copy, "snap");
    return copy;
  }
  watch(pid: number) {
    this.watched.add(pid);
  }
  unwatch(pid: number) {
    this.watched.delete(pid);
  }
  close() {
    this.watched.clear();
  }
  startOwnerGame(pid: number, name = "FakeOwner.exe") {
    this.procs.push(P(pid, 100, name, { visible: true, path: `C:\\Steam\\steamapps\\common\\FakeOwner\\${name}` }));
    const copy = this.procs.map((p) => ({ ...p }));
    for (const cb of this.procCbs) cb(copy, "fg");
  }
  exitPid(pid: number) {
    this.procs = this.procs.filter((p) => p.pid !== pid);
    if (this.watched.delete(pid)) for (const cb of this.exitCbs) cb(pid);
  }
}

describe("FIFO wait queue (deterministic watcher)", () => {
  async function startFake(o: Partial<ConstructorParameters<typeof GpuBroker>[0]> = {}) {
    const watcher = new FakeQueueWatcher();
    const killed: number[] = [];
    const b = new GpuBroker({ port: 0, stateFile: path.join(tmp("gb-fq-"), "t.json"), logFile: null, watcher, killTree: (pid) => { killed.push(pid); return true; }, ...o });
    await b.start();
    live.push(b);
    return { b, watcher, killed };
  }
  async function until(ok: () => boolean, label: string, maxMs = 2000) {
    const end = performance.now() + maxMs;
    while (!ok()) {
      if (performance.now() > end) throw new Error(`timed out waiting for ${label}`);
      await Bun.sleep(5);
    }
  }

  test("Tier-0 owner game preempts holder and keeps waiters parked until game exits, then grants FIFO", async () => {
    const q = mockTenant();
    live.push(q);
    const { b, watcher, killed } = await startFake();
    await api(b, "POST", "/tenants/register", q.reg);

    expect((await api(b, "POST", "/acquire", { jobId: "a", label: "a", pid: 5001 })).status).toBe(200);
    const granted: string[] = [];
    const waitB = api(b, "POST", "/acquire", { jobId: "b", label: "b", pid: 5002, wait: true }).then((r) => (granted.push("b"), r));
    await until(() => (b.status() as any).queueDepth === 1, "B queued");

    // Owner launches a game: A is killed, Tier 0 owns the card, B remains queued (NOT granted).
    watcher.startOwnerGame(9001, "FakeOwner.exe");
    expect(killed).toContain(5001);
    expect((b.status() as any).holder).toMatchObject({ tier: 0, pid: 9001 });
    expect((b.status() as any).queueDepth).toBe(1);
    expect(granted).toEqual([]);

    // Waiter C arrives while owner plays: queued at #2; non-wait D still gets 409 owner-game.
    const waitC = api(b, "POST", "/acquire", { jobId: "c", label: "c", pid: 5003, wait: true }).then((r) => (granted.push("c"), r));
    await until(() => (b.status() as any).queueDepth === 2, "C queued");
    const rD = await api(b, "POST", "/acquire", { jobId: "d", label: "d", pid: 5004 });
    expect(rD.status).toBe(409);
    expect(rD.body.reason).toBe("owner-game");

    // Owner closes game: B is granted first (strict FIFO), tenant stays parked without ping-pong.
    watcher.exitPid(9001);
    const resB = await waitB;
    expect(resB.status).toBe(200);
    expect(resB.body.lease.id).toBe("b");
    expect(granted).toEqual(["b"]);
    expect((b.status() as any).queueDepth).toBe(1);
    expect((b.status() as any).waiters[0].jobId).toBe("c");
    expect(q.of("resume").length).toBe(0);

    // B releases -> C is granted; C releases -> tenant resumes.
    await api(b, "POST", "/release", { jobId: "b" });
    const resC = await waitC;
    expect(resC.status).toBe(200);
    expect(resC.body.lease.id).toBe("c");
    expect(granted).toEqual(["b", "c"]);
    await api(b, "POST", "/release", { jobId: "c" });
    expect(q.of("resume").length).toBe(1);
    await b.stop();
  });

  test("no-barge: during release snap handoff, non-wait gets 409 and new waiter queues behind #1", async () => {
    const { b, watcher } = await startFake();
    expect((await api(b, "POST", "/acquire", { jobId: "a", label: "a", pid: 5001 })).status).toBe(200);
    const waitB = api(b, "POST", "/acquire", { jobId: "b", label: "b", pid: 5002, wait: true });
    await until(() => (b.status() as any).queueDepth === 1, "B queued");

    let openSnap!: () => void;
    let enteredSnap!: () => void;
    const snapEntered = new Promise<void>((r) => (enteredSnap = r));
    watcher.snapGate = new Promise<void>((r) => (openSnap = r));
    watcher.onSnapStart = () => enteredSnap();

    const relA = api(b, "POST", "/release", { jobId: "a" });
    await snapEntered; // drainQueue is mid-snap right now; holder is null!

    // Non-wait caller must NOT barge in during the snap window.
    watcher.snapGate = null; // allow the incoming acquire's own snap? Wait: keep gated only for drain?
    // Test directly via b.acquire after snapGate opens won't hit the window, so keep snapGate open ONLY after assertions on drainQueue:
    let openSecond!: () => void;
    watcher.snapGate = new Promise<void>((r) => (openSecond = r));
    const barge = api(b, "POST", "/acquire", { jobId: "x", label: "x", pid: 5004 });
    const waitC = api(b, "POST", "/acquire", { jobId: "c", label: "c", pid: 5003, wait: true });
    openSecond(); // lets barge and waitC finish their snap while drainQueue is still blocked on openSnap
    const rBarge = await barge;
    expect(rBarge.status).toBe(409);
    expect(rBarge.body.reason).toBe("queued");
    await until(() => (b.status() as any).queueDepth === 2, "C queued behind B");
    expect((b.status() as any).waiters.map((w: any) => w.jobId)).toEqual(["b", "c"]);

    watcher.onSnapStart = null;
    watcher.snapGate = null;
    openSnap();
    await relA;
    expect((await waitB).status).toBe(200);
    expect((b.status() as any).holder.id).toBe("b");
    expect((b.status() as any).waiters.map((w: any) => w.jobId)).toEqual(["c"]);
    await api(b, "POST", "/release", { jobId: "b" });
    expect((await waitC).status).toBe(200);
    await b.stop();
  });

  test("waiter exiting mid-yield (410) hands straight to next waiter; yield-failed (503) fails remaining waiters instead of stranding them", async () => {
    let openYield!: () => void;
    const yieldGate = new Promise<void>((r) => (openYield = r));
    const q = mockTenant("model-server", { yieldGate });
    live.push(q);
    const { b, watcher } = await startFake();
    await api(b, "POST", "/tenants/register", q.reg);

    // B starts yielding; C queues behind B; B exits before yield finishes -> C takes over with zero resume.
    const acqB = api(b, "POST", "/acquire", { jobId: "b", label: "b", pid: 5002, wait: true });
    await q.nth("yield", 1);
    const waitC = api(b, "POST", "/acquire", { jobId: "c", label: "c", pid: 5003, wait: true });
    await until(() => (b.status() as any).queueDepth === 1, "C queued during B's yield");
    watcher.exitPid(5002);
    openYield();
    const resB = await acqB;
    expect(resB.status).toBe(410);
    const resC = await waitC;
    expect(resC.status).toBe(200);
    expect(resC.body.lease.id).toBe("c");
    expect(q.of("resume").length).toBe(0);
    await api(b, "POST", "/release", { jobId: "c" });
    expect(q.of("resume").length).toBe(1);
    await b.stop();

    // 503 yield-failed: A holds (no tenants), then refusing tenant registers while parked? Better: register stuck tenant while A holds!
    const stuck = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("busy", { status: 503 }) });
    live.push(stuck);
    const f2 = await startFake();
    expect((await api(f2.b, "POST", "/acquire", { jobId: "a", label: "a", pid: 5001 })).status).toBe(200);
    await api(f2.b, "POST", "/tenants/register", { id: "stuck", yieldUrl: `http://127.0.0.1:${stuck.port}/y`, resumeUrl: `http://127.0.0.1:${stuck.port}/r` });
    const wB = api(f2.b, "POST", "/acquire", { jobId: "b", label: "b", pid: 5002, graceMs: 0, wait: true });
    const wC = api(f2.b, "POST", "/acquire", { jobId: "c", label: "c", pid: 5003, graceMs: 0, wait: true });
    await until(() => (f2.b.status() as any).queueDepth === 2, "B and C queued");
    await api(f2.b, "POST", "/release", { jobId: "a" });
    const [rB, rC] = await Promise.all([wB, wC]);
    expect(rB.status).toBe(503);
    expect(rB.body.reason).toBe("yield-failed");
    expect(rC.status).toBe(503);
    expect(rC.body.reason).toBe("yield-failed");
    expect((f2.b.status() as any).queueDepth).toBe(0);
    expect((f2.b.status() as any).holder).toBeNull();
    await f2.b.stop();
  });
});

describe("launcher runtime selection (Blood binary with Bun fallback)", () => {
  test("prefers installed ~/.local/bin/gpu-broker.exe, honors COMPUTE_GPU_BROKER_RUNTIME=bun, and falls back to Bun when absent", () => {
    const fakeHome = tmp("gb-home-");
    try {
      // Absent -> null -> Bun fallback
      expect(resolveNativeBrokerExe({ USERPROFILE: fakeHome }, "win32")).toBeNull();
      const bunPlan = buildServeCommand(["--port", "3799"], {
        nativeExe: null,
        bunExecPath: "C:\\bun\\bun.exe",
        scriptPath: "C:\\repo\\gpu-broker.ts",
      });
      expect(bunPlan).toEqual({
        runtime: "bun",
        argv: ["C:\\bun\\bun.exe", "C:\\repo\\gpu-broker.ts", "serve", "--port", "3799"],
      });

      // Present under ~/.local/bin/gpu-broker.exe -> Blood native binary
      const binDir = path.join(fakeHome, ".local", "bin");
      mkdirSync(binDir, { recursive: true });
      const fakeExe = path.join(binDir, "gpu-broker.exe");
      writeFileSync(fakeExe, "stub");
      expect(resolveNativeBrokerExe({ USERPROFILE: fakeHome }, "win32")).toBe(fakeExe);

      // Explicit COMPUTE_GPU_BROKER_RUNTIME=bun forces fallback even when .exe exists
      expect(resolveNativeBrokerExe({ USERPROFILE: fakeHome, COMPUTE_GPU_BROKER_RUNTIME: "bun" }, "win32")).toBeNull();

      // Blood serve command forwards state-file, log, and probe-exe without duplicating explicit flags
      const bloodPlan = buildServeCommand(["--port", "3799"], {
        nativeExe: fakeExe,
        stateFile: "C:\\state\\gpu-tenants.json",
        logFile: "C:\\state\\gpu-broker.log",
        probeExe: "C:\\probe\\pc-probe.exe",
      });
      expect(bloodPlan).toEqual({
        runtime: "blood",
        argv: [
          fakeExe,
          "serve",
          "--port",
          "3799",
          "--state-file",
          "C:\\state\\gpu-tenants.json",
          "--log",
          "C:\\state\\gpu-broker.log",
          "--probe-exe",
          "C:\\probe\\pc-probe.exe",
        ],
      });

      // Explicit flags and --no-probe are preserved without duplicating
      const explicitPlan = buildServeCommand(["--state-file", "X", "--log", "Y", "--no-probe"], {
        nativeExe: fakeExe,
        stateFile: "C:\\ignored",
        logFile: "C:\\ignored.log",
        probeExe: "C:\\probe\\pc-probe.exe",
      });
      expect(explicitPlan).toEqual({
        runtime: "blood",
        argv: [fakeExe, "serve", "--state-file", "X", "--log", "Y", "--no-probe"],
      });
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});
