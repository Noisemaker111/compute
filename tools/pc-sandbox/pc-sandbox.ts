#!/usr/bin/env bun
// pc-sandbox: runs a separate T3 server (`t3 serve`, own T3CODE_HOME) inside one kill-on-close Windows Job Object (Lock 2: hard RAM + CPU cap, 0 ghosts) optionally behind a restricted-token security wall (Lock 1, --wall: no access to the owner's other processes or personal folders) on the local PC, so every thread and every command it starts is contained with no `compute` prefix, and streams it to the configured Fleet Hub.
//
// Usage: bun tools/pc-sandbox/pc-sandbox.ts <command> [flags]
//   start [--foreground] [--port 3774] [--base-dir ~/.t3-pc-sandbox] [--cpu-pct N] [--ram-mb M] [--no-hub] [--wall]
//          Starts the daemon detached from the caller (WMI Win32_Process.Create, so it never lives inside the calling
//          thread's own job) and waits until the T3 server answers on loopback. --foreground runs the daemon here.
//          --wall (Lock 1, opt-in): the server and everything it starts can read/write only wallAllowlist()'s RW dirs,
//          read its RO dirs, and cannot open the owner's other processes. Not the default yet: behind a restricted token,
//          libuv (Node, Electron, Bun) cannot open the client end of its own stdio named pipes (their fixed default
//          DACL only lets SYSTEM, Administrators and the owner write), so the server cannot start provider CLIs with
//          piped stdio and agents cannot run shell tools (measured 2026-12-09; pc-sandbox.test.ts pins it).
//   start --user [name]          Lock 1, the owner's pick (2026-12-09): the server runs as the standard local user compute-agent
//          (made once by `setup-user --apply`) inside the same Job Object. The kernel walls it like any other account
//          (the owner's processes and profile are ERROR_ACCESS_DENIED) and its pipes are its own, so piped spawns work.
//   setup-user [--apply|--remove] [--json] [--no-elevate]   Dry run by default: the plan (agentUserPlan) and current state.
//          --apply / --remove run setup-agent-user.ps1 elevated (one UAC prompt; --no-elevate prints the command instead).
//   prove-user-wall [--json]     After setup: 5 live checks as compute-agent (no map-hack reads, no personal files, piped
//          Node/Bun spawns, loopback both ways, real `t3 serve` boot + 0-survivor teardown at Normal priority).
//   stop                         TerminateJobObject on the whole sandbox; prints teardown ms and survivors.
//   status [--json]              Live CPU / RAM / processes / limits / hub link from the running daemon.
//   limits [--cpu-pct N] [--ram-mb M]   Hot-updates the Job Object caps (no restart) and mirrors them to the hub sliders.
//   pause | resume               Suspends / resumes every process in the sandbox (same as the hub's on/off switch).
//   pair [--ttl 10m]             Mints a T3 pairing token for the sandbox server (`t3 pair` with its own T3CODE_HOME).
//   install | uninstall          Per-user logon entry (HKCU Run, no admin) that runs `start`.
//
// Files: state + control (daemon PID, loopback control port/token, limits, live stats) in ~/.compute-fleet/pc-sandbox.json
// (--state <file> or PC_SANDBOX_STATE overrides, for tests); T3 server output in ~/.compute-fleet/pc-sandbox.log. the owner's main ~/.t3 is never
// touched: the sandbox server always runs with T3CODE_HOME and --base-dir set to its own folder.
// Hub: registers as node `pc-sandbox` over /ws/worker with the join token in ~/.compute-fleet/hub.json, sends the same
// hello + binary telemetry deltas + process events as compute-worker.mjs, obeys the dashboard's CPU % / RAM sliders,
// on/off (pause) and per-process stop; mirrors local `limits` back with the Access service token.
import { execFile, execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statfsSync, watch, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { NodeCapabilities } from "../../compute-fleet/shared/types";
import { nativeExe } from "../native.mjs";

const HOME = os.homedir();
const HERE = import.meta.dir;
/** PC_SANDBOX_SUPERVISOR_EXE points tests at a temp build (the live daemon holds the default exe open). */
export const SUPERVISOR_EXE = process.env.PC_SANDBOX_SUPERVISOR_EXE || path.join(HERE, "pc-sandbox-supervisor.exe");
const customLauncher = path.join(process.env.LOCALAPPDATA || path.join(HOME, "AppData", "Local"), "CustomT3", "sandbox.cmd");
export const T3_CMD = process.env.PC_SANDBOX_T3_CMD || (existsSync(customLauncher) ? customLauncher : path.join(HOME, ".t3", "bin", "t3.cmd"));
const FLEET_DIR = process.env.COMPUTE_STATE_DIR ? path.resolve(process.env.COMPUTE_STATE_DIR) : path.join(HOME, ".compute-fleet");
/** State + control file. --state <file> (or PC_SANDBOX_STATE) moves it, e.g. for tests; set by main() before any use. */
export let STATE_FILE = process.env.PC_SANDBOX_STATE || path.join(FLEET_DIR, "pc-sandbox.json");
const HUB_FILE = path.join(FLEET_DIR, "hub.json");
const SERVICE_TOKEN_FILE = path.join(HOME, ".config", "cloudflare", "service-token.json");
const MAIN_T3_HOME = path.join(HOME, ".t3");
export const DEFAULTS = {
  host: "127.0.0.1",
  port: 3774,
  baseDir: path.join(HOME, ".t3-pc-sandbox"),
  cpuPct: 100,
  ramMb: 24576,
};
export const NODE_ID = "pc-sandbox";
const NODE_LABEL = `${process.env.COMPUTE_OWNER_NAME?.trim() || "Owner"}'s PC (Sandbox)`;
export const HUB_TELEMETRY_MS = 1000;
export const HUB_KEEPALIVE_MS = 15_000;
const STATE_WRITE_MS = 5000;
const FLUID_CHECK_MS = 5000;

// ---------- small helpers ----------

export type Limits = { cpuPct: number; ramMb: number };
export type Proc = { pid: number; ppid: number; name: string; wsMb: number; privMb: number; prio: string };
export type Tick = {
  type: "tick";
  t: number;
  active: number;
  total: number;
  cpuPct: number;
  commitMb: number;
  wsMb: number;
  peakMb: number;
  limits: Limits;
  suspended: boolean;
  procs: Proc[];
};
export type WallEvent = { type: "wall"; kind: string; name: string; sid: string; granted: number; skipped: number; missing: number; ancestors: number; grantMs: number; temp: string };
export type WallSpec = { name: string; rw: string[]; ro: string[]; temp?: string; ephemeral?: boolean };
export type UserEvent = { type: "user"; name: string; sid: string; profile: string; logonMs: number };
export type UserSpec = { name: string; credFile: string };
export type SupervisorEvent =
  | WallEvent
  | UserEvent
  | { type: "started"; rootPid: number; cpuPct: number; ramMb: number }
  | Tick
  | { type: "limits"; ok: boolean; cpuPct: number; ramMb: number; err: number }
  | { type: "suspend" | "resume"; count: number }
  | { type: "killpid"; pid: number; ok: boolean }
  | { type: "exit"; reason: string; rootExit: number; seen: number; teardownMs: number; survivors: number; wallCleanup?: string };

export type State = {
  daemonPid?: number;
  supervisorPid?: number;
  rootPid?: number;
  host: string;
  port: number;
  baseDir: string;
  limits: Limits;
  fluid?: FluidState;
  paused?: boolean;
  controlPort?: number;
  controlToken?: string;
  startedAt?: string;
  readyAt?: string;
  restarts?: number;
  hub?: { nodeId: string; ownerToken: string; connected?: boolean; url?: string; lastError?: string };
  wall?: Omit<WallEvent, "type"> | null;
  /** Lock 1 (user): the account the server runs as, from the supervisor's "user" event. */
  user?: Omit<UserEvent, "type"> | null;
  /** Set while the supervisor grants the wall's ACEs (the first boot walks ~/Projects etc. and can take minutes). */
  wallBuildingSince?: string;
  stats?: Omit<Tick, "type" | "procs"> & { procCount: number; top: Proc[] };
  lastExit?: SupervisorEvent & { type: "exit" };
};

export function clampLimits(l: Partial<Limits>, base: Limits): Limits {
  const cpu = Number.isFinite(l.cpuPct) ? Number(l.cpuPct) : base.cpuPct;
  const ram = Number.isFinite(l.ramMb) ? Number(l.ramMb) : base.ramMb;
  return { cpuPct: Math.max(5, Math.min(100, Math.round(cpu))), ramMb: Math.max(256, Math.round(ram)) };
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

export function readState(file = STATE_FILE): State | null {
  return readJson<State>(file);
}

function writeState(s: State, file = STATE_FILE) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 2));
  renameSync(tmp, file);
}

function pidAlive(pid?: number): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function parseFlags(argv: string[]) {
  const flags: Record<string, string | true> = {};
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) rest.push(a);
    else if (a.includes("=")) flags[a.slice(2, a.indexOf("="))] = a.slice(a.indexOf("=") + 1);
    else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) flags[a.slice(2)] = argv[++i];
    else flags[a.slice(2)] = true;
  }
  return { flags, rest };
}

function num(v: string | true | undefined): number | undefined {
  if (v === undefined || v === true) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/** Windows command-line quoting for one argument (CommandLineToArgvW rules). */
export function quoteArg(a: string): string {
  if (a && !/[\s"]/.test(a)) return a;
  return `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

/** Resolves once something accepts TCP on host:port, or rejects when `alive()` turns false or maxMs passes. */
export function waitForPort(host: string, port: number, alive: () => boolean, maxMs = 120_000): Promise<number> {
  const t0 = performance.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      if (!alive()) return reject(new Error("process exited before the port opened"));
      if (performance.now() - t0 > maxMs) return reject(new Error(`port ${port} not listening after ${maxMs} ms`));
      const s = net.connect({ host, port });
      s.once("connect", () => {
        s.destroy();
        resolve(performance.now() - t0);
      });
      s.once("error", () => {
        s.destroy();
        setTimeout(attempt, 100);
      });
    };
    attempt();
  });
}

/** Resolves when the T3 server reports ready: it opens its port during migrations and answers 503 "starting" until then. */
export async function waitForT3Ready(host: string, port: number, alive: () => boolean, maxMs = 180_000): Promise<{ portMs: number; readyMs: number; status: number }> {
  const t0 = performance.now();
  const portMs = await waitForPort(host, port, alive, maxMs);
  return new Promise((resolve, reject) => {
    const probe = () => {
      if (!alive()) return reject(new Error("T3 server exited before it was ready"));
      if (performance.now() - t0 > maxMs) return reject(new Error(`T3 server on port ${port} not ready after ${maxMs} ms`));
      fetch(`http://${host}:${port}/api/auth/session`, { redirect: "error", signal: AbortSignal.timeout(5000) })
        .then(async (r) => {
          // Unknown paths (including /health) can serve the SPA with HTTP 200.
          const session = await r.json() as { authenticated?: unknown } | null;
          if (alive() && r.ok && typeof session?.authenticated === "boolean") resolve({ portMs, readyMs: performance.now() - t0, status: r.status });
          else setTimeout(probe, 150);
        })
        .catch(() => setTimeout(probe, 150));
    };
    probe();
  });
}

export function portFree(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, host, () => srv.close(() => resolve(true)));
  });
}

// ---------- supervisor process wrapper ----------

export type Supervisor = {
  pid: number;
  rootPid: Promise<number>;
  events: EventTarget;
  last: { tick: Tick | null; wall: WallEvent | null; user: UserEvent | null };
  send(cmd: Record<string, unknown>): void;
  /** Resolves with the next event of `type` (optionally matching `pred`). */
  next<T extends SupervisorEvent["type"]>(type: T, pred?: (e: Extract<SupervisorEvent, { type: T }>) => boolean): Promise<Extract<SupervisorEvent, { type: T }>>;
  exited: Promise<number>;
  exitEvent: Promise<Extract<SupervisorEvent, { type: "exit" }> | null>;
};

/** True when this supervisor build knows --user (its --check-cred answers with a "cred" event even for a missing file). */
export function userCapable(exe: string): boolean {
  const r = spawnSync(exe, ["--check-cred", "--cred-file", path.join(os.tmpdir(), `pcs-no-such-cred-${process.pid}`)], { encoding: "utf8", windowsHide: true });
  return /"type":"cred"/.test(r.stdout ?? "");
}

/** Launches `commandLine` (run by cmd.exe) inside a new Job Object with the given caps. */
export function startSupervisor(opts: {
  commandLine: string;
  limits: Limits;
  cwd?: string;
  log?: string;
  env?: Record<string, string | undefined>;
  intervalMs?: number;
  /** Lock 1: run behind the restricted-token wall with these allowlists (omit for Job Object only). */
  wall?: WallSpec;
  /** Lock 1 (user): run as this local account, password from the owner's DPAPI file (exclusive with `wall`). */
  user?: UserSpec;
  exe?: string;
}): Supervisor {
  // Default path (no Lock 1 wall/user): the native Blood supervisor's `guard` mode (tools/compute-supervise-blood),
  // rebuilt by nativeExe when stale — the same binary that runs every compute-supervised command, so
  // pc-sandbox containment and compute containment can never drift apart again. The C# supervisor remains
  // only for the Lock 1 modes the Rust guard does not port yet (--wall / --user), and for tests that pass
  // an explicit exe (PC_SANDBOX_SUPERVISOR_EXE temp builds).
  const useGuard = !opts.exe && !opts.wall && !opts.user && !process.env.PC_SANDBOX_SUPERVISOR_EXE;
  const exe = useGuard ? nativeExe("win-supervise") : (opts.exe ?? SUPERVISOR_EXE);
  if (!useGuard) {
    // build.cmd is a no-op when the exe is newer than supervisor.cs, so a stop + start always runs the current code.
    const b = spawnSync("cmd.exe", ["/d", "/c", path.join(HERE, "build.cmd"), exe], { stdio: ["ignore", "ignore", "inherit"], windowsHide: true });
    if (!existsSync(exe)) throw new Error(`could not build ${exe}`);
    if (b.status !== 0) console.error(`pc-sandbox: build.cmd failed; running the existing ${exe}`);
    // An exe from before --user ignores unknown flags and would run the server as the owner: refuse instead of failing open.
    if (opts.user && !userCapable(exe)) throw new Error(`${exe} predates --user (it would run as ${os.userInfo().username}); stop pc-sandbox so build.cmd can rebuild it, then start again`);
  }
  const args = [...(useGuard ? ["guard"] : []), "--cpu-pct", String(opts.limits.cpuPct), "--ram-mb", String(opts.limits.ramMb), "--interval-ms", String(opts.intervalMs ?? 1000)];
  if (opts.cwd) args.push("--cwd", opts.cwd);
  if (opts.log) args.push("--log", opts.log);
  if (opts.wall) {
    args.push("--wall", "--wall-name", opts.wall.name);
    if (opts.wall.ephemeral) args.push("--wall-ephemeral");
    if (opts.wall.temp) args.push("--temp", opts.wall.temp);
    for (const d of opts.wall.rw) args.push("--rw", d);
    for (const d of opts.wall.ro) args.push("--ro", d);
  }
  if (opts.user) args.push("--user", opts.user.name, "--cred-file", opts.user.credFile);
  args.push("--", opts.commandLine);
  const child = spawn(exe, args, { env: { ...process.env, ...opts.env }, stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  const events = new EventTarget();
  const last = { tick: null as Tick | null, wall: null as WallEvent | null, user: null as UserEvent | null };
  let resolveRoot!: (n: number) => void;
  let rejectRoot!: (e: Error) => void;
  const rootPid = new Promise<number>((res, rej) => ((resolveRoot = res), (rejectRoot = rej)));
  rootPid.catch(() => {});
  let resolveExit!: (e: Extract<SupervisorEvent, { type: "exit" }> | null) => void;
  const exitEvent = new Promise<Extract<SupervisorEvent, { type: "exit" }> | null>((r) => (resolveExit = r));
  let buf = "";
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (chunk: string) => {
    buf += chunk;
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let ev: SupervisorEvent;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      if (ev.type === "started") resolveRoot(ev.rootPid);
      if (ev.type === "wall") last.wall = ev;
      if (ev.type === "user") last.user = ev;
      if (ev.type === "tick") last.tick = ev;
      if (ev.type === "exit") resolveExit(ev);
      events.dispatchEvent(Object.assign(new Event(ev.type), { data: ev }));
      events.dispatchEvent(Object.assign(new Event("any"), { data: ev }));
    }
  });
  child.stdin!.on("error", () => {});
  const exited = new Promise<number>((resolve) =>
    child.once("close", (code) => {
      rejectRoot(new Error(`supervisor exited (${code}) before starting`));
      resolveExit(null);
      resolve(code ?? 1);
    }),
  );
  return {
    pid: child.pid!,
    rootPid,
    events,
    last,
    exited,
    exitEvent,
    send(cmd) {
      if (child.stdin!.writable) child.stdin!.write(`${JSON.stringify(cmd)}\n`);
    },
    next(type, pred) {
      return new Promise((resolve, reject) => {
        const on = (e: Event) => {
          const d = (e as Event & { data: SupervisorEvent }).data as never;
          if (pred && !pred(d)) return;
          events.removeEventListener(type, on);
          resolve(d);
        };
        events.addEventListener(type, on);
        exited.then(() => {
          events.removeEventListener(type, on);
          reject(new Error(`supervisor exited before a "${type}" event`));
        });
      });
    },
  };
}

/**
 * What T3 Code's `t3.cmd` launcher runs: the desktop app's exe in Node mode plus its server script. The sandbox starts
 * that pair directly (with the launcher's env, see t3ServeEnv) so the walled server never needs to read the owner's main ~/.t3,
 * where t3.cmd lives. Read from t3.cmd each time, so an app update or move is followed. Null when t3.cmd has another shape.
 */
export function t3Launcher(cmdFile = T3_CMD): { exe: string; script: string } | null {
  try {
    const m = /^\s*"([^"]+\.exe)"\s+"([^"]+\.m?js)"\s+%\*/m.exec(readFileSync(cmdFile, "utf8"));
    return m && existsSync(m[1]) ? { exe: m[1], script: m[2] } : null;
  } catch {
    return null;
  }
}

/** The supervisor root may be cmd.exe. Check the actual server, including custom Electron. */
export function isT3ServerProcess(proc: { name: string }): boolean {
  const launcher = t3Launcher();
  return launcher ? proc.name.toLowerCase() === path.basename(launcher.exe).toLowerCase() : /T3 Code/i.test(proc.name);
}

/** Env for the sandboxed server: its own T3CODE_HOME plus what t3.cmd would have set. */
export function t3ServeEnv(baseDir: string): Record<string, string> {
  return { T3CODE_HOME: baseDir, T3CODE_CLI_PATH: T3_CMD, ELECTRON_RUN_AS_NODE: "1", T3CODE_DESKTOP_CLI_LAUNCHER: "1" };
}

/** The `t3 serve` command line the sandbox runs (direct app exe + server script when t3.cmd can be read, else t3.cmd). */
export function t3ServeCommandLine(o: { host: string; port: number; baseDir: string; cwd?: string }): string {
  const l = t3Launcher();
  const parts = [...(l ? [l.exe, l.script] : [T3_CMD]), "serve", "--host", o.host, "--port", String(o.port), "--base-dir", o.baseDir, "--no-browser"];
  if (o.cwd) parts.push(o.cwd);
  return parts.map(quoteArg).join(" ");
}

/** The T3 Code app folder (read+execute inside the wall). */
export function t3AppDir(home = HOME): string {
  const l = home === HOME ? t3Launcher() : null;
  return l ? path.dirname(l.exe) : path.join(home, "AppData", "Local", "Programs", "t3code");
}

/** A shared Electron runtime and its versioned server payload can live in separate directories. */
export function t3ReadDirs(home = HOME): string[] {
  const dirs = [t3AppDir(home)];
  const launcher = home === HOME && T3_CMD === customLauncher ? t3Launcher() : null;
  if (launcher) {
    const dist = path.dirname(launcher.script);
    const rel = path.relative(path.join(path.dirname(customLauncher), "releases"), dist);
    if (!/^\d{8}-\d{6}\\sandbox\\dist$/i.test(rel)) throw new Error("Unexpected sandbox server location");
    dirs.push(path.dirname(dist));
  }
  return dirs;
}

/** Refuses any base dir that is (or is inside) the owner's main T3 home. */
export function assertSandboxBaseDir(baseDir: string) {
  const a = path.resolve(baseDir).toLowerCase();
  const main = path.resolve(MAIN_T3_HOME).toLowerCase();
  if (a === main || a.startsWith(main + path.sep)) throw new Error(`refusing to run the sandbox on the owner's main T3 home (${baseDir})`);
}

/** Profile folders the wall must never open, whatever PATH or settings say. */
export function wallDenyList(home = HOME): string[] {
  const l = (...p: string[]) => path.join(home, ...p);
  return [l("Documents"), l("Desktop"), l("Downloads"), l("Pictures"), l("OneDrive"), l("AppData", "Local", "Google", "Chrome"), l("AppData", "Roaming", "discord"), home === HOME ? MAIN_T3_HOME : l(".t3")];
}

function under(p: string, dir: string) {
  const a = path.resolve(p).toLowerCase();
  const b = path.resolve(dir).toLowerCase();
  return a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
}

/**
 * What the walled T3 server may touch. RW: the sandbox base dir and the dev trees/tool homes agents work in. RO: the T3 app,
 * ~/.ssh and ~/.gitconfig (git push without letting a job rewrite keys), gh's login, and every PATH / provider binary dir
 * inside the profile (the owner's main ~/.t3, where t3.cmd lives, stays denied: the server is launched via t3Launcher()). Anything in
 * wallDenyList(), the profile root and the bare AppData roots are never granted. Missing dirs are skipped by the supervisor.
 */
export function wallAllowlist(baseDir: string, o: { home?: string; pathEnv?: string; binaryPaths?: string[] } = {}): { rw: string[]; ro: string[]; temp: string } {
  const home = o.home ?? HOME;
  const h = (...p: string[]) => path.join(home, ...p);
  const rw = [baseDir, h("Projects"), h(".claude"), h(".claude.json"), h(".codex"), h(".agents"), h(".compute-fleet"), h(".bun"), h(".cargo"), h(".rustup"), h(".local"), h(".config")];
  const ro = [...t3ReadDirs(home), h(".ssh"), h(".gitconfig"), h("AppData", "Roaming", "GitHub CLI")];
  ro.push(...profileToolDirs(home, [...rw, ...ro], wallDenyList(home), o));
  return { rw, ro, temp: path.join(baseDir, "tmp") };
}

/**
 * Every PATH / provider binary dir inside the profile, widened to its tool root (…\bin -> …, any WinGet package ->
 * WinGet\Packages), minus what `taken` already covers, the profile root, the bare AppData roots and anything touching `deny`.
 * Outside the profile Windows already lets Users read it, so nothing there is listed.
 */
function profileToolDirs(home: string, taken: string[], deny: string[], o: { pathEnv?: string; binaryPaths?: string[] }): string[] {
  const h = (...p: string[]) => path.join(home, ...p);
  const roots = [home, h("AppData"), h("AppData", "Local"), h("AppData", "Roaming"), h("AppData", "LocalLow")].map((d) => path.resolve(d).toLowerCase());
  const winget = h("AppData", "Local", "Microsoft", "WinGet", "Packages");
  const candidates = [...(o.pathEnv ?? process.env.PATH ?? "").split(path.delimiter), ...(o.binaryPaths ?? []).map((b) => path.dirname(b))];
  const out: string[] = [];
  for (let raw of candidates) {
    raw = raw.trim().replace(/^"|"$/g, "");
    if (!raw || !path.isAbsolute(raw)) continue;
    let d = path.resolve(raw);
    if (!under(d, home)) continue;
    if (under(d, winget)) d = winget;
    // ~/.local\bin stays itself: ~/.local\share holds other tools' logins (opencode's auth.json, ...).
    else if (/^(bin|scripts)$/i.test(path.basename(d)) && !roots.includes(path.dirname(d).toLowerCase()) && path.basename(path.dirname(d)).toLowerCase() !== ".local") d = path.dirname(d);
    if (roots.includes(d.toLowerCase())) continue;
    if ([...taken, ...out].some((a) => under(d, a))) continue;
    if (deny.some((x) => under(d, x) || under(x, d))) continue;
    out.push(d);
  }
  // A later PATH entry can be the parent of an earlier one: keep only the outermost.
  return out.filter((d) => !out.some((a) => a !== d && under(d, a)));
}

// ---------- Lock 1 (user): the compute-agent account ----------

export const AGENT_USER = "compute-agent";
/** the owner-only DPAPI (CurrentUser) file holding the agent's password; ~/.compute-fleet is never granted to the agent. */
export const AGENT_CRED_FILE = path.join(FLEET_DIR, "pc-sandbox-user.dpapi");
/** What `setup-user --apply` did (SID, granted paths, links), so `--remove` undoes exactly that. No secrets. */
export const AGENT_RECORD_FILE = path.join(FLEET_DIR, "pc-sandbox-user.json");

export type AgentUserPlan = {
  user: string;
  home: string;
  /** Where Windows normally puts the agent's profile (setup reads the real one from ProfileList). */
  profileDir: string;
  credFile: string;
  recordFile: string;
  /** rw = Modify (never change permissions or owner), ro = read + execute; both inherit into the tree. */
  grants: { path: string; access: "rw" | "ro" }[];
  /** Folders between the owner's profile root and a grant: this-folder-only read-attributes, so Node's lstat walk works but listing fails. */
  statOnly: string[];
  /** Links in the agent's own profile so its tools find the shared configs at ~ (targets need a grant above). */
  links: { link: string; target: string; kind: "junction" | "file" }[];
  /** Must hold no ACE for the agent after setup (checked by setup, proven by prove-user-wall). */
  deny: string[];
  rights: string[];
};

/** The wall's deny list plus ~/.compute-fleet (hub/daemon tokens and the agent's own credential file). */
export function agentDenyList(home = HOME): string[] {
  return [...wallDenyList(home), path.join(home, ".compute-fleet")];
}

/**
 * Who compute-agent may touch. RW: the sandbox base dir, the dev trees and the agent CLIs' shared state (.claude, .codex,
 * .agents). RO: the T3 app, git/ssh/gh/cloud configs, the owner's rustup toolchains and every PATH / provider binary dir in the
 * profile. Everything else in the owner's profile (Documents, Desktop, Chrome, Discord, ~/.t3, ~/.compute-fleet...) stays
 * ERROR_ACCESS_DENIED because the agent is simply another user. Its own caches (cargo registry, bun, npm, TEMP) live in its
 * own profile.
 */
export function agentUserPlan(baseDir: string, o: { home?: string; pathEnv?: string; binaryPaths?: string[]; user?: string } = {}): AgentUserPlan {
  const home = o.home ?? HOME;
  const user = o.user ?? AGENT_USER;
  const h = (...p: string[]) => path.join(home, ...p);
  const rw = [baseDir, h("Projects"), h(".claude"), h(".claude.json"), h(".codex"), h(".agents")];
  const ro = [...t3ReadDirs(home), h(".ssh"), h(".gitconfig"), h(".config"), h("AppData", "Roaming", "GitHub CLI"), h(".rustup")];
  const deny = agentDenyList(home);
  ro.push(...profileToolDirs(home, [...rw, ...ro], deny, o));
  const grants = [...rw.map((p) => ({ path: p, access: "rw" as const })), ...ro.map((p) => ({ path: p, access: "ro" as const }))];
  const statOnly: string[] = [];
  for (const g of grants) {
    for (let d = path.dirname(g.path); under(d, home) && path.resolve(d).toLowerCase() !== path.resolve(home).toLowerCase(); d = path.dirname(d)) {
      if (!statOnly.some((s) => s.toLowerCase() === d.toLowerCase())) statOnly.push(d);
    }
  }
  statOnly.sort((a, b) => a.length - b.length);
  const links: AgentUserPlan["links"] = [
    { link: ".claude", target: h(".claude"), kind: "junction" },
    { link: ".claude.json", target: h(".claude.json"), kind: "file" },
    { link: ".codex", target: h(".codex"), kind: "junction" },
    { link: ".agents", target: h(".agents"), kind: "junction" },
    { link: ".ssh", target: h(".ssh"), kind: "junction" },
    { link: ".gitconfig", target: h(".gitconfig"), kind: "file" },
    { link: ".config", target: h(".config"), kind: "junction" },
    { link: path.join("AppData", "Roaming", "GitHub CLI"), target: h("AppData", "Roaming", "GitHub CLI"), kind: "junction" },
  ];
  return {
    user,
    home,
    profileDir: path.join(path.dirname(home), user),
    credFile: home === HOME ? AGENT_CRED_FILE : h(".compute-fleet", "pc-sandbox-user.dpapi"),
    recordFile: home === HOME ? AGENT_RECORD_FILE : h(".compute-fleet", "pc-sandbox-user.json"),
    grants,
    statOnly,
    links,
    deny,
    rights: ["SeBatchLogonRight"],
  };
}

/** Extra env for a server running as the agent: the owner's rustup toolchains (read-only); its own CARGO_HOME, bun and npm caches stay in its profile. */
export function agentUserEnv(home = HOME): Record<string, string> {
  return existsSync(path.join(home, ".rustup")) ? { RUSTUP_HOME: path.join(home, ".rustup") } : {};
}

/** Runs setup-agent-user.ps1 with the plan (dry run unless action is apply/remove). */
export function runSetupScript(plan: AgentUserPlan, action: "plan" | "apply" | "remove", o: { json?: boolean; elevate?: boolean } = {}) {
  const planFile = path.join(os.tmpdir(), `pc-sandbox-user-plan-${process.pid}-${randomBytes(4).toString("hex")}.json`);
  writeFileSync(planFile, JSON.stringify(plan, null, 2));
  try {
    const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(HERE, "setup-agent-user.ps1"), "-Action", action, "-PlanFile", planFile];
    if (o.json) args.push("-Json");
    if (o.elevate) args.push("-Elevate");
    return spawnSync("powershell.exe", args, { encoding: "utf8", windowsHide: true });
  } finally {
    rmSync(planFile, { force: true });
  }
}

const CSC = path.join(process.env.WINDIR || "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");

/** Compiles probe.cs (the native-API probe the proofs run inside the walls) to `out`. */
export function buildProbe(out: string) {
  execFileSync(CSC, ["/nologo", "/optimize+", "/target:exe", "/platform:x64", `/out:${out}`, path.join(HERE, "probe.cs")], { windowsHide: true, stdio: "ignore" });
  return out;
}

export type ProofCheck = { name: string; ok: boolean; skipped?: boolean; detail: string };

/**
 * `prove-user-wall`: live proof, as the agent account inside the real supervisor, that Lock 1 (user) holds and that the
 * restricted-token blockers are gone. Needs `setup-user --apply` first. Everything it creates lives in
 * <baseDir>/prove-user-wall and the owner's %TEMP%, and is removed at the end.
 */
export async function proveUserWall(o: { baseDir: string; user: string; credFile: string; exe?: string; say?: (c: ProofCheck) => void }): Promise<ProofCheck[]> {
  if (!existsSync(o.credFile)) throw new Error(`no ${o.credFile}: run \`pc-sandbox setup-user --apply\` first (one UAC prompt)`);
  const checks: ProofCheck[] = [];
  const add = (c: ProofCheck) => {
    checks.push(c);
    o.say?.(c);
  };
  const dir = path.join(o.baseDir, "prove-user-wall");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const ownerTmp = mkdtempSync(path.join(os.tmpdir(), "pcs-prove-"));
  const probe = buildProbe(path.join(dir, "probe.exe"));
  // A fresh supervisor build the agent can read (its shim runs as the agent); the live daemon may hold the default exe.
  const exe = o.exe ?? path.join(dir, "pc-sandbox-supervisor.exe");
  const P = quoteArg(probe);
  const user: UserSpec = { name: o.user, credFile: o.credFile };
  let n = 0;
  const run = async (commandLine: string) => {
    const log = path.join(ownerTmp, `run-${n++}.log`);
    const sup = startSupervisor({ exe, commandLine, limits: { cpuPct: 100, ramMb: 4096 }, cwd: dir, log, intervalMs: 500, user });
    const exit = await sup.exitEvent;
    const code = await sup.exited;
    const lines = existsSync(log) ? readFileSync(log, "utf8").split(/\r?\n/).filter(Boolean) : [];
    return { lines, exit, code, user: sup.last.user };
  };
  // A Medium-integrity process of the owner's, like a game client: the agent must not read its memory.
  const sibling = path.join(ownerTmp, "sibling.exe");
  copyFileSync(probe, sibling);
  const target = spawn(sibling, ["sleep", "600000"], { windowsHide: true, stdio: "ignore" });
  const host = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("host-ok") });
  try {
    const who = await run(`${P} whoami`);
    if (!who.exit || !who.user) {
      add({ name: "runs as the agent", ok: false, detail: `the supervisor refused or failed (exit code ${who.code}); see its stderr above` });
      return checks;
    }
    add({ name: "runs as the agent", ok: who.lines[0] === `whoami=${o.user}`, detail: `${who.lines.join(" | ")} (profile ${who.user.profile}, logon ${who.user.logonMs} ms)` });

    const control = execFileSync(probe, ["vmread", String(target.pid)], { encoding: "utf8", windowsHide: true }).trim();
    const mem = await run(`${P} vmread ${target.pid}`);
    add({ name: "1. anti-map-hack: OpenProcess(PROCESS_VM_READ) on the owner's process", ok: control === "vmread ok=MZ" && mem.lines[0] === "vmread open_err=5", detail: `as the owner: ${control}; as ${o.user}: ${mem.lines.join(" | ")}` });

    const personal = [path.join(HOME, "Documents"), path.join(HOME, "Desktop"), path.join(HOME, "AppData", "Local", "Google", "Chrome"), MAIN_T3_HOME, FLEET_DIR].filter((d) => existsSync(d));
    const files = await run([...personal.map((d) => `${P} list ${quoteArg(d)}`), `${P} write ${quoteArg(path.join(dir, "agent.txt"))} agent-data`].join(" & "));
    const denied = personal.map((d, i) => `${path.basename(d)}=${files.lines[i]?.replace(/^list /, "")}`);
    add({
      name: "2. personal files: Documents, Desktop, Chrome, ~/.t3, ~/.compute-fleet",
      ok: personal.every((_, i) => files.lines[i] === "list io_err=5") && files.lines[personal.length] === "write ok",
      detail: `${denied.join(", ")}; own sandbox dir: ${files.lines[personal.length]}`,
    });

    writeFileSync(path.join(dir, "sp.js"), `const cp=require("child_process");for(const s of ["ignore","pipe"]){const r=cp.spawnSync(process.env.ComSpec||"C:\\\\Windows\\\\System32\\\\cmd.exe",["/d","/c","echo piped"],{stdio:s});console.log("spawn "+s+" "+(r.error?r.error.code:"ok")+(s==="pipe"&&r.stdout?" "+String(r.stdout).trim():""))}`);
    const node = spawnSync("where.exe", ["node"], { encoding: "utf8", windowsHide: true }).stdout.split(/\r?\n/)[0]?.trim();
    const pipes = await run([node ? `${quoteArg(node)} sp.js` : "", `${quoteArg(process.execPath)} sp.js`].filter(Boolean).join(" & "));
    const want = [...(node ? ["spawn ignore ok", "spawn pipe ok piped"] : []), "spawn ignore ok", "spawn pipe ok piped"];
    add({ name: "3. piped Node + Bun child processes (the restricted-token EPERM)", ok: JSON.stringify(pipes.lines) === JSON.stringify(want), detail: pipes.lines.join(" | ") });

    let brokerHost = 0;
    try {
      brokerHost = (await fetch("http://127.0.0.1:3778/status", { signal: AbortSignal.timeout(3000) })).status;
    } catch {}
    const net1 = await run(`${P} http http://127.0.0.1:${host.port}/ & ${P} http http://127.0.0.1:3778/status`);
    add({ name: "4a. loopback agent -> host server", ok: net1.lines[0] === "http 200", detail: net1.lines[0] ?? "no output" });
    if (brokerHost === 200) add({ name: "4b. loopback agent -> GPU broker 127.0.0.1:3778/status", ok: net1.lines[1] === "http 200", detail: net1.lines[1] ?? "no output" });
    else add({ name: "4b. loopback agent -> GPU broker 127.0.0.1:3778/status", ok: true, skipped: true, detail: `broker not answering on the host (${brokerHost || "no connection"}); start it with \`compute gpu start\` and rerun` });

    // 5. The real server, as the agent, in a throwaway base dir inside the agent-writable sandbox dir.
    const base = path.join(dir, "t3");
    mkdirSync(base, { recursive: true });
    const port = await new Promise<number>((r) => {
      const s = net.createServer().listen(0, "127.0.0.1", () => {
        const p = (s.address() as net.AddressInfo).port;
        s.close(() => r(p));
      });
    });
    const sup = startSupervisor({
      exe,
      commandLine: t3ServeCommandLine({ host: "127.0.0.1", port, baseDir: base }),
      limits: { cpuPct: 100, ramMb: 8192 },
      cwd: base,
      log: path.join(ownerTmp, "serve.log"),
      env: { ...t3ServeEnv(base), ...agentUserEnv() },
      intervalMs: 500,
      user,
    });
    let up = true;
    void sup.exited.then(() => (up = false));
    let detail = "";
    let ok = false;
    try {
      await sup.rootPid;
      const ready = await waitForT3Ready("127.0.0.1", port, () => up, 120_000);
      const health = await fetch(`http://127.0.0.1:${port}/api/auth/session`, { signal: AbortSignal.timeout(10_000) });
      await health.arrayBuffer();
      const t = await sup.next("tick", (x) => x.procs.some(isT3ServerProcess));
      const server = t.procs.find(isT3ServerProcess)!;
      const owner = execFileSync(probe, ["owner", String(server.pid)], { encoding: "utf8", windowsHide: true }).trim();
      const pids = t.procs.map((p) => p.pid);
      const exitP = sup.exitEvent;
      sup.send({ cmd: "kill" });
      const exit = (await exitP)!;
      await sup.exited;
      const survivors = pids.filter((pid) => spawnSync("tasklist.exe", ["/FI", `PID eq ${pid}`, "/NH", "/FO", "CSV"], { encoding: "utf8", windowsHide: true }).stdout.includes(`"${pid}"`));
      ok = health.status === 200 && t.procs.every((p) => p.prio === "Normal") && server.privMb > 0 && owner === `owner=${o.user}` && exit.survivors === 0 && exit.teardownMs < 5 && survivors.length === 0;
      detail = `ready ${Math.round(ready.readyMs)} ms, host /api/auth/session ${health.status}, server ${owner} ${Math.round(server.privMb)} MB visible to the supervisor, ${t.procs.length} procs all ${[...new Set(t.procs.map((p) => p.prio))].join("/")}, teardown ${exit.teardownMs} ms, ${exit.survivors} survivors in the job, ${survivors.length} of ${pids.length} PIDs alive after`;
    } catch (e) {
      sup.send({ cmd: "kill" });
      await sup.exited;
      const log = path.join(ownerTmp, "serve.log");
      detail = `${(e as Error).message}${existsSync(log) ? `\n${readFileSync(log, "utf8").slice(-2000)}` : ""}`;
    }
    add({ name: "5. real t3 serve as the agent: boot, /api/auth/session from the host, Normal priority, 0-survivor teardown < 5 ms", ok, detail });
    return checks;
  } finally {
    host.stop(true);
    if (target.exitCode === null) {
      const gone = new Promise((r) => target.once("exit", r));
      target.kill();
      await gone;
    }
    rmSync(ownerTmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}

/** One stable wall (SID + ACEs) per sandbox base dir. */
export function wallName(baseDir: string): string {
  return `compute.pc-sandbox.${createHash("sha256").update(path.resolve(baseDir).toLowerCase()).digest("hex").slice(0, 12)}`;
}

/** Provider CLI binaries the sandbox settings point at (they must stay executable inside the wall). */
function providerBinaryPaths(baseDir: string): string[] {
  const cfg = readJson<{ providerInstances?: Record<string, { config?: { binaryPath?: string } }> }>(path.join(baseDir, "userdata", "settings.json"));
  return Object.values(cfg?.providerInstances ?? {})
    .map((v) => v?.config?.binaryPath)
    .filter((b): b is string => typeof b === "string" && path.isAbsolute(b));
}

/** Ensures `<baseDir>/userdata/settings.json` has `"linkedEnvironmentsEnabled": true` and inherits safe `providerInstances` (binary paths + enablement, zero secrets) from `~/.t3/userdata/settings.json` when unset. */
export function ensureSandboxSettings(baseDir: string, mainSettingsFile = path.join(MAIN_T3_HOME, "userdata", "settings.json")): string {
  assertSandboxBaseDir(baseDir);
  const dir = path.join(baseDir, "userdata");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "settings.json");
  let cur: Record<string, unknown> = {};
  try {
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) cur = parsed as Record<string, unknown>;
    }
  } catch {}
  let changed = false;
  const next: Record<string, unknown> = { ...cur };
  if (next.linkedEnvironmentsEnabled !== true) {
    next.linkedEnvironmentsEnabled = true;
    changed = true;
  }
  if (!next.providerInstances && mainSettingsFile && existsSync(mainSettingsFile)) {
    try {
      const mainCfg = JSON.parse(readFileSync(mainSettingsFile, "utf8"));
      if (mainCfg?.providerInstances && typeof mainCfg.providerInstances === "object") {
        const clean: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(mainCfg.providerInstances as Record<string, any>)) {
          if (!v || typeof v !== "object") continue;
          clean[k] = {
            ...(v.driver ? { driver: v.driver } : {}),
            ...(v.displayName ? { displayName: v.displayName } : {}),
            ...(typeof v.enabled === "boolean" ? { enabled: v.enabled } : {}),
            ...(v.usageAccess ? { usageAccess: v.usageAccess } : {}),
            ...(v.config?.binaryPath ? { config: { binaryPath: v.config.binaryPath } } : {}),
          };
        }
        if (Object.keys(clean).length > 0) {
          next.providerInstances = clean;
          changed = true;
        }
      }
    } catch {}
  }
  if (changed) {
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
    renameSync(tmp, file);
  }
  return file;
}

// ---------- machine probes (GPU, CPU temp, the owner's game) for the hub ----------

export type GpuSample = { name: string; utilPct: number; vramUsedMb: number; vramTotalMb: number; tempC: number | null };

const NVIDIA_SMI_QUERY = "--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu";

/** One `nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits` line. */
export function parseNvidiaSmiLine(line: string): GpuSample | null {
  const parts = String(line || "").split(",").map((s) => s.trim());
  if (parts.length < 5 || !parts[0]) return null;
  const n = (s: string) => (/^-?\d+(?:\.\d+)?$/.test(s) ? Number(s) : null);
  const vramTotalMb = n(parts[3]);
  if (vramTotalMb == null) return null;
  const temp = n(parts[4]);
  return {
    name: parts[0],
    utilPct: Math.max(0, Math.min(100, Math.round(n(parts[1]) ?? 0))),
    vramUsedMb: Math.max(0, Math.round(n(parts[2]) ?? 0)),
    vramTotalMb: Math.round(vramTotalMb),
    tempC: temp == null ? null : Math.round(temp),
  };
}

/** Probes stay off under PC_SANDBOX_NO_GPU_PROBE=1 (tests, machines that must not touch the driver). */
export const hwProbesDisabled = () => process.env.PC_SANDBOX_NO_GPU_PROBE === "1";

/**
 * The GPU as one long-lived `nvidia-smi --loop-ms` stream: a single process for the daemon's life printing a CSV line
 * every ~1 s, so there is no spawn churn and the event loop never blocks. No nvidia-smi (or it keeps dying) = disabled.
 */
export class GpuProbe {
  latest: GpuSample | null = null;
  disabled = false;
  private child: ChildProcess | null = null;
  private stopped = false;
  private deaths = 0;
  private buf = "";
  private waiters: Array<(s: GpuSample | null) => void> = [];

  constructor(private o: { exe?: string; intervalMs?: number; spawnFn?: typeof spawn; onFirstSample?: () => void } = {}) {}

  start() {
    if (hwProbesDisabled()) this.disabled = true;
    if (this.disabled || this.stopped || this.child) return;
    const spawnFn = this.o.spawnFn ?? spawn;
    let child: ChildProcess;
    try {
      child = spawnFn(this.o.exe ?? "nvidia-smi", [NVIDIA_SMI_QUERY, "--format=csv,noheader,nounits", `--loop-ms=${this.o.intervalMs ?? 1000}`], {
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
    } catch {
      return this.disable();
    }
    this.child = child;
    child.on("error", () => this.disable());
    child.stdout?.on("data", (d: Buffer | string) => this.onData(String(d)));
    child.on("exit", () => {
      this.child = null;
      if (this.stopped || this.disabled) return;
      // Driver reset or a one-off crash: restart a few times, then give up quietly.
      if (++this.deaths >= 3 || !this.latest) return this.disable();
      setTimeout(() => this.start(), 5000 * this.deaths).unref?.();
    });
  }

  /** The first sample, or null once timeoutMs passes (hello never waits longer than that). */
  first(timeoutMs = 1500): Promise<GpuSample | null> {
    if (this.latest || this.disabled) return Promise.resolve(this.latest);
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== done);
        resolve(this.latest);
      }, timeoutMs);
      const done = (s: GpuSample | null) => {
        clearTimeout(t);
        resolve(s);
      };
      this.waiters.push(done);
    });
  }

  stop() {
    this.stopped = true;
    try {
      this.child?.kill();
    } catch {}
    this.child = null;
    this.flushWaiters();
  }

  private onData(chunk: string) {
    this.buf += chunk;
    const lines = this.buf.split(/\r?\n/);
    this.buf = lines.pop() ?? "";
    for (const line of lines) {
      const s = parseNvidiaSmiLine(line);
      if (!s) continue;
      const first = this.latest === null;
      this.latest = s;
      this.deaths = 0;
      this.flushWaiters();
      if (first) this.o.onFirstSample?.();
    }
  }

  private disable() {
    this.disabled = true;
    try {
      this.child?.kill();
    } catch {}
    this.child = null;
    this.flushWaiters();
  }

  private flushWaiters() {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f(this.latest);
  }
}

/** Kelvin from Win32_PerfFormattedData_Counters_ThermalZoneInformation -> °C, or null when the board has no sensor. */
export function parseThermalZoneKelvin(out: string): number | null {
  const k = Number(String(out || "").trim());
  return Number.isFinite(k) && k > 280 && k < 410 ? Math.round(k - 273.15) : null;
}

/**
 * CPU temperature, gently: at most one async PowerShell read every 30 s, and the first empty or failed read disables it
 * for the daemon's life (most desktop boards expose no ACPI thermal zone, so this costs exactly one spawn there).
 */
export class CpuTempProbe {
  latest: number | null = null;
  disabled = false;
  private lastAt = Number.NEGATIVE_INFINITY;
  private inFlight = false;

  constructor(private o: { everyMs?: number; read?: () => Promise<string> } = {}) {
    if (hwProbesDisabled() || (process.platform !== "win32" && !o.read)) this.disabled = true;
  }

  /** Fire-and-forget; never blocks the caller. */
  poke(now = Date.now()) {
    if (this.disabled || this.inFlight || now - this.lastAt < (this.o.everyMs ?? 30_000)) return;
    this.lastAt = now;
    this.inFlight = true;
    const read =
      this.o.read ??
      (() =>
        new Promise<string>((resolve) => {
          execFile(
            "powershell.exe",
            ["-NoProfile", "-NonInteractive", "-Command", "(Get-CimInstance -ErrorAction SilentlyContinue Win32_PerfFormattedData_Counters_ThermalZoneInformation | Select-Object -ExpandProperty Temperature | Measure-Object -Maximum).Maximum"],
            { windowsHide: true, timeout: 5000 },
            (_err, stdout) => resolve(String(stdout ?? "")),
          );
        }));
    void read()
      .then((out) => {
        const c = parseThermalZoneKelvin(out);
        if (c == null) this.disabled = true;
        this.latest = c;
      })
      .catch(() => {
        this.disabled = true;
      })
      .finally(() => {
        this.inFlight = false;
      });
  }
}

/** Active game on the local PC, as the GPU broker (tools/gpu-broker, 127.0.0.1:3778) already tracks it: no extra process scan. */
export function brokerGameName(status: unknown): string | null {
  const g = Object.entries(status ?? {}).find(([key]) => key.endsWith("Game"))?.[1] as Array<{ name?: unknown }> | null | undefined;
  const name = Array.isArray(g) && g.length ? g[0]?.name : null;
  return typeof name === "string" && name.trim() ? name.trim().replace(/\.exe$/i, "") : null;
}

export class GameProbe {
  latest: string | null = null;
  private lastAt = Number.NEGATIVE_INFINITY;
  private inFlight = false;

  constructor(private o: { url?: string; everyMs?: number; fetchFn?: typeof fetch } = {}) {}

  poke(now = Date.now()) {
    if (hwProbesDisabled() || this.inFlight || now - this.lastAt < (this.o.everyMs ?? 6000)) return;
    this.lastAt = now;
    this.inFlight = true;
    const url = this.o.url ?? `${process.env.COMPUTE_GPU_BROKER_URL || `http://127.0.0.1:${Number(process.env.COMPUTE_GPU_BROKER_PORT) || 3778}`}/status`;
    void (this.o.fetchFn ?? fetch)(url, { signal: AbortSignal.timeout(1000) })
      .then((r) => (r.ok ? r.json() : null))
      .then((s) => {
        this.latest = brokerGameName(s);
      })
      .catch(() => {
        // No broker running: no game signal, not an error.
        this.latest = null;
      })
      .finally(() => {
        this.inFlight = false;
      });
  }
}

// ---------- fluid smoothness control ----------

export const FLUID_WAKE_P99_MS = 4;
export const FLUID_FRAMES_DROPPED = 2;
export const FLUID_BUSY_CPU_PCT = 15;
export const FLUID_GAME_FLOOR_PCT = 15;
export const FLUID_SMOOTH_FLOOR_PCT = 20;
export const FLUID_BACKOFF_FACTOR = 0.65;
export const FLUID_RECOVERY_STEP_PCT = 15;

export type FluidSample = {
  wakeP99Ms?: number | null;
  framesDropped?: number | null;
  dwmDropped?: number | null;
  activeGame?: string | null;
  sandboxCpuPct?: number | null;
  autoPauseOnGame?: boolean;
};

export type FluidMode = "fluid" | "manual";

export type FluidState = {
  mode: FluidMode;
  ceilingCpuPct: number;
  effectiveCpuPct: number;
  reason: string;
};

export type SmoothSample = {
  wakeP99Ms: number;
  framesDropped: number;
  dwmDropped: number;
  at: number;
};

function clampCpuPct(pct: number): number {
  return Math.max(5, Math.min(100, Math.round(Number.isFinite(pct) ? pct : 100)));
}

/**
 * Pure deterministic step for fluid smoothness control.
 * Unconstrained up to `manualCeilingCpuPct` (default 100%) when the owner's desktop is smooth;
 * steps down to a gentle 15% floor while the owner plays a game (never suspending/freezing processes),
 * backs off multiplicatively when live desktop smoothness degrades while the sandbox is busy,
 * and smoothly steps back up toward the ceiling once clear.
 */
export function stepFluidCpuPct(
  currentEffectiveCpuPct: number,
  manualCeilingCpuPct: number,
  sample: FluidSample = {},
): FluidState {
  const ceiling = clampCpuPct(manualCeilingCpuPct);
  const cur = Math.min(ceiling, clampCpuPct(currentEffectiveCpuPct));
  const mode: FluidMode = ceiling < 100 ? "manual" : "fluid";

  const activeGame = typeof sample.activeGame === "string" && sample.activeGame.trim() ? sample.activeGame.trim() : null;
  if (activeGame && sample.autoPauseOnGame !== false) {
    return {
      mode,
      ceilingCpuPct: ceiling,
      effectiveCpuPct: Math.min(ceiling, FLUID_GAME_FLOOR_PCT),
      reason: `game active (${activeGame})`,
    };
  }

  const wakeP99 = Number.isFinite(sample.wakeP99Ms) ? Number(sample.wakeP99Ms) : 0;
  const framesDropped = Number.isFinite(sample.framesDropped) ? Number(sample.framesDropped) : 0;
  const dwmDropped = Number.isFinite(sample.dwmDropped) ? Number(sample.dwmDropped) : 0;
  const sandboxCpuPct = Number.isFinite(sample.sandboxCpuPct) ? Number(sample.sandboxCpuPct) : 0;

  const causes: string[] = [];
  if (wakeP99 >= FLUID_WAKE_P99_MS) causes.push(`wake p99 ${Number(wakeP99.toFixed(1))} ms`);
  if (framesDropped >= FLUID_FRAMES_DROPPED) causes.push(`${Math.round(framesDropped)} frames dropped`);
  if (dwmDropped > 0) causes.push(`${Math.round(dwmDropped)} dwm dropped`);

  if (causes.length > 0) {
    if (sandboxCpuPct >= FLUID_BUSY_CPU_PCT) {
      const floor = Math.min(cur, FLUID_SMOOTH_FLOOR_PCT);
      const next = Math.min(ceiling, Math.max(floor, Math.round(cur * FLUID_BACKOFF_FACTOR)));
      return {
        mode,
        ceilingCpuPct: ceiling,
        effectiveCpuPct: next,
        reason: `backoff (${causes.join(", ")})`,
      };
    }
    return {
      mode,
      ceilingCpuPct: ceiling,
      effectiveCpuPct: cur,
      reason: cur < ceiling ? `holding (${causes.join(", ")}, sandbox idle)` : mode === "manual" ? "manual ceiling" : "smooth",
    };
  }

  if (cur < ceiling) {
    const next = Math.min(ceiling, cur + FLUID_RECOVERY_STEP_PCT);
    return {
      mode,
      ceilingCpuPct: ceiling,
      effectiveCpuPct: next,
      reason: next >= ceiling ? (mode === "manual" ? "manual ceiling" : "smooth") : "recovering",
    };
  }

  return {
    mode,
    ceilingCpuPct: ceiling,
    effectiveCpuPct: ceiling,
    reason: mode === "manual" ? "manual ceiling" : "smooth",
  };
}

export class FluidController {
  ceilingCpuPct: number;
  effectiveCpuPct: number;
  reason: string;

  constructor(manualCeilingCpuPct = DEFAULTS.cpuPct) {
    this.ceilingCpuPct = clampCpuPct(manualCeilingCpuPct);
    this.effectiveCpuPct = this.ceilingCpuPct;
    this.reason = this.ceilingCpuPct < 100 ? "manual ceiling" : "smooth";
  }

  static step(currentEffectiveCpuPct: number, manualCeilingCpuPct: number, sample: FluidSample = {}): FluidState {
    return stepFluidCpuPct(currentEffectiveCpuPct, manualCeilingCpuPct, sample);
  }

  get mode(): FluidMode {
    return this.ceilingCpuPct < 100 ? "manual" : "fluid";
  }

  state(): FluidState {
    return {
      mode: this.mode,
      ceilingCpuPct: this.ceilingCpuPct,
      effectiveCpuPct: this.effectiveCpuPct,
      reason: this.reason,
    };
  }

  /** Updates the owner's manual ceiling without letting automatic backoff overwrite it. */
  setCeiling(manualCeilingCpuPct: number, o: { resetEffective?: boolean } = {}): FluidState {
    this.ceilingCpuPct = clampCpuPct(manualCeilingCpuPct);
    if (o.resetEffective || this.effectiveCpuPct > this.ceilingCpuPct) {
      this.effectiveCpuPct = this.ceilingCpuPct;
      this.reason = this.mode === "manual" ? "manual ceiling" : "smooth";
    }
    return this.state();
  }

  step(sample: FluidSample = {}): FluidState {
    const next = stepFluidCpuPct(this.effectiveCpuPct, this.ceilingCpuPct, sample);
    this.ceilingCpuPct = next.ceilingCpuPct;
    this.effectiveCpuPct = next.effectiveCpuPct;
    this.reason = next.reason;
    return next;
  }
}

/** Smoothness probes stay off under PC_SANDBOX_NO_SMOOTH_PROBE=1 (tests, environments without pc-probe). */
export const smoothProbeDisabled = () => process.env.PC_SANDBOX_NO_SMOOTH_PROBE === "1";

/** Locates pc-probe.exe: explicit env override, the owner-only staged sibling, or repo build. */
export function findPcProbeExe(): string | null {
  if (process.env.PC_SANDBOX_PC_PROBE_EXE) return existsSync(process.env.PC_SANDBOX_PC_PROBE_EXE) ? process.env.PC_SANDBOX_PC_PROBE_EXE : null;
  for (const p of [
    path.join(HERE, "pc-probe.exe"),
    path.join(HERE, "..", "compute", "pc-probe.exe"),
    path.join(HOME, "Projects", "compute", "tools", "compute", "pc-probe.exe"),
  ]) {
    if (existsSync(p)) return p;
  }
  return null;
}

/** Parses `pc-probe.exe --smooth-ms N` JSON stdout into smoothness pressure metrics (null on invalid/missing smooth block). */
export function parsePcProbeSmooth(stdout: string, now = Date.now()): SmoothSample | null {
  try {
    const parsed = JSON.parse(String(stdout || "").trim()) as {
      smooth?: {
        wake?: { p99?: unknown };
        frames?: { ok?: unknown; dropped?: unknown };
        dwm?: { live?: unknown; dropped?: unknown };
      } | null;
    };
    const s = parsed?.smooth;
    if (!s || typeof s !== "object") return null;
    const wakeP99Ms = Number.isFinite(Number(s.wake?.p99)) ? Math.max(0, Number(s.wake?.p99)) : 0;
    const framesDropped = s.frames?.ok === true && Number.isFinite(Number(s.frames?.dropped)) ? Math.max(0, Math.round(Number(s.frames?.dropped))) : 0;
    const dwmDropped = s.dwm?.live === true && Number.isFinite(Number(s.dwm?.dropped)) ? Math.max(0, Math.round(Number(s.dwm?.dropped))) : 0;
    return { wakeP99Ms, framesDropped, dwmDropped, at: now };
  } catch {
    return null;
  }
}

/**
 * Lightweight optional desktop smoothness probe backed by `pc-probe.exe --smooth-ms 250`.
 * Only samples when the sandbox is busy (`sandboxCpuPct >= 15`) or currently stepped down
 * (`effectiveCpuPct < ceilingCpuPct`) — zero spawns and zero overhead when idle.
 */
export class SmoothnessProbe {
  latest: SmoothSample | null = null;
  disabled = false;
  private lastAt = Number.NEGATIVE_INFINITY;
  private inFlight = false;
  private exe: string | null;

  constructor(
    private o: {
      exe?: string | null;
      windowMs?: number;
      everyMs?: number;
      run?: (exe: string, args: string[]) => Promise<string | null>;
    } = {},
  ) {
    this.exe = o.exe !== undefined ? o.exe : findPcProbeExe();
    if (smoothProbeDisabled() || (process.platform !== "win32" && !o.run) || (!this.exe && !o.run)) {
      this.disabled = true;
    }
  }

  /** True only when the sandbox is actively using CPU or currently stepped down below its ceiling. */
  static shouldSample(sandboxCpuPct: number, effectiveCpuPct: number, ceilingCpuPct: number): boolean {
    return sandboxCpuPct >= FLUID_BUSY_CPU_PCT || effectiveCpuPct < ceilingCpuPct;
  }

  /**
   * Samples desktop smoothness if and only if needed (busy or stepped down), enabled, and past `everyMs`.
   * Resolves with the fresh sample, or `null` when skipped, disabled, or unavailable.
   */
  async sample(o: { sandboxCpuPct: number; effectiveCpuPct: number; ceilingCpuPct: number; now?: number }): Promise<SmoothSample | null> {
    if (smoothProbeDisabled()) {
      this.disabled = true;
      return null;
    }
    if (this.disabled || this.inFlight) return null;
    if (!SmoothnessProbe.shouldSample(o.sandboxCpuPct, o.effectiveCpuPct, o.ceilingCpuPct)) {
      this.latest = null;
      return null;
    }
    const now = o.now ?? Date.now();
    if (now - this.lastAt < (this.o.everyMs ?? 4000)) return null;
    this.lastAt = now;
    this.inFlight = true;
    const args = ["--smooth-ms", String(this.o.windowMs ?? 250)];
    const exe = this.exe ?? "pc-probe.exe";
    const run =
      this.o.run ??
      ((bin: string, argv: string[]) =>
        new Promise<string | null>((resolve) => {
          execFile(bin, argv, { windowsHide: true, timeout: 4000 }, (err, stdout) => {
            if (err && (err as NodeJS.ErrnoException).code === "ENOENT") {
              this.disabled = true;
              return resolve(null);
            }
            resolve(err ? null : String(stdout ?? ""));
          });
        }));
    try {
      const out = await run(exe, args);
      if (out == null) return null;
      const parsed = parsePcProbeSmooth(out, now);
      if (parsed) this.latest = parsed;
      return parsed;
    } catch {
      return null;
    } finally {
      this.inFlight = false;
    }
  }
}

export type HwReadings = { gpu: GpuSample | null; cpuTempC: number | null; activeGame: string | null; smooth?: SmoothSample | null };
export type HostHardwareSpecs = {
  cpuModel: string | null;
  physicalCores: number | null;
  ramModel: string | null;
  diskModel: string | null;
};

/** Strips vendor trademark & frequency bloat from `os.cpus()[0].model` (matches compute-fleet/shared/types.ts). */
export function cleanCpuModel(raw: string): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/\((?:R|TM|C)\)|[®™©]/gi, "")
    .replace(/\bCPU\s*@\s*[\d.]+\s*[GM]Hz\b/gi, "")
    .replace(/@\s*[\d.]+\s*[GM]Hz\b/gi, "")
    .replace(/\b\d+-Core\s+Processor\b/gi, "")
    .replace(/\b(?:Dual|Quad|Six|Eight)-Core\s+Processor\b/gi, "")
    .replace(/\bProcessor\b\s*$/gi, "")
    .replace(/\bCPU\b\s*(?=@|$|[A-Z]\d)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Zero-spawn per-logical-CPU utilization (0..100 integer %) from two `os.cpus()` snapshots (matches compute-fleet/shared/types.ts). */
export function computePerCoreUtil(
  prevCpus: ReadonlyArray<{ times: { user: number; nice: number; sys: number; idle: number; irq: number } }>,
  nextCpus: ReadonlyArray<{ times: { user: number; nice: number; sys: number; idle: number; irq: number } }>,
): number[] {
  if (!Array.isArray(prevCpus) || !Array.isArray(nextCpus)) return [];
  const len = Math.min(prevCpus.length, nextCpus.length);
  const out: number[] = new Array(len);
  for (let i = 0; i < len; i++) {
    const a = prevCpus[i]?.times;
    const b = nextCpus[i]?.times;
    if (!a || !b) {
      out[i] = 0;
      continue;
    }
    const dUser = Math.max(0, b.user - a.user);
    const dNice = Math.max(0, b.nice - a.nice);
    const dSys = Math.max(0, b.sys - a.sys);
    const dIrq = Math.max(0, b.irq - a.irq);
    const dIdle = Math.max(0, b.idle - a.idle);
    const total = dUser + dNice + dSys + dIrq + dIdle;
    out[i] = total > 0 ? Math.max(0, Math.min(100, Math.round((1 - dIdle / total) * 100))) : 0;
  }
  return out;
}

/** True when any core utilization changed by at least `threshold` percentage points (matches compute-fleet/shared/types.ts). */
export function coreUtilChanged(prev: readonly number[] | null | undefined, next: readonly number[], threshold = 3): boolean {
  if (!Array.isArray(next) || next.length === 0) return false;
  if (!prev || prev.length !== next.length) return true;
  for (let i = 0; i < next.length; i++) {
    if (Math.abs(next[i] - prev[i]) >= threshold) return true;
  }
  return false;
}

const SMBIOS_RAM_TYPES: Record<number, string> = {
  20: "DDR",
  21: "DDR2",
  24: "DDR3",
  26: "DDR4",
  27: "LPDDR",
  28: "LPDDR2",
  29: "LPDDR3",
  30: "LPDDR4",
  34: "DDR5",
  35: "LPDDR5",
};

export function formatSmbiosRam(memType: unknown, memSpeed: unknown, ecc = false): string | null {
  const kind = SMBIOS_RAM_TYPES[Number(memType)];
  if (!kind) return null;
  const speed = Number(memSpeed);
  const base = Number.isFinite(speed) && speed >= 400 && speed <= 20000 ? `${kind}-${Math.round(speed)}` : kind;
  return ecc ? `${base} ECC` : base;
}

/**
 * Collects static host hardware names (cpuModel, physicalCores, ramModel, diskModel) ONCE at startup.
 * Fast, non-blocking, never throws; reads nothing under PC_SANDBOX_NO_GPU_PROBE=1.
 *
 * `pc-probe specs` answers from native calls in ~0.1 s. The PowerShell + CIM query below took 3.2-3.5 s on an idle PC
 * (2026-12-14) against its 4.5 s kill, so under load physicalCores came back null; it stays only for a pc-probe.exe too old
 * to know `specs` (or none at all).
 */
export async function detectHostSpecs(driveLetter = "C"): Promise<HostHardwareSpecs> {
  const cpuModel = cleanCpuModel(os.cpus()[0]?.model || "") || null;
  if (hwProbesDisabled() || process.platform !== "win32") {
    return { cpuModel, physicalCores: null, ramModel: null, diskModel: null };
  }
  const drive = /^[A-Z]$/i.test(driveLetter) ? driveLetter.toUpperCase() : "C";
  const probe = findPcProbeExe();
  const native = probe
    ? await new Promise<string>((resolve) => {
        try {
          execFile(probe, ["specs", "--drive", drive], { windowsHide: true }, (_err, stdout) => resolve(String(stdout ?? "").trim()));
        } catch {
          resolve("");
        }
      })
    : "";
  const fromNative = parseHostSpecs(native, cpuModel);
  if (fromNative) return fromNative;
  const ps = [
    "$cpu = (Get-CimInstance -ErrorAction SilentlyContinue Win32_Processor | Measure-Object -Property NumberOfCores -Sum).Sum",
    "$mem = Get-CimInstance -ErrorAction SilentlyContinue Win32_PhysicalMemory | Select-Object -First 1 SMBIOSMemoryType,MemoryType,ConfiguredClockSpeed,Speed,DataWidth,TotalWidth",
    `$disk = Get-Partition -DriveLetter ${drive} -ErrorAction SilentlyContinue | Get-Disk -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FriendlyName`,
    "if (-not $disk) { $disk = Get-CimInstance -ErrorAction SilentlyContinue Win32_DiskDrive | Where-Object { $_.InterfaceType -ne 'USB' } | Sort-Object Index | Select-Object -First 1 -ExpandProperty Model }",
    "$mtype = if ($mem.SMBIOSMemoryType -and $mem.SMBIOSMemoryType -gt 0) { $mem.SMBIOSMemoryType } else { $mem.MemoryType }",
    "$mecc = ($mem.TotalWidth -and $mem.DataWidth -and ($mem.TotalWidth -gt $mem.DataWidth))",
    "[PSCustomObject]@{ physicalCores = $cpu; memType = $mtype; memSpeed = if ($mem.ConfiguredClockSpeed) { $mem.ConfiguredClockSpeed } else { $mem.Speed }; memEcc = [bool]$mecc; diskModel = $disk } | ConvertTo-Json -Compress",
  ].join("; ");
  const out = await new Promise<string>((resolve) => {
    try {
      execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { windowsHide: true, timeout: 4500 }, (_err, stdout) =>
        resolve(String(stdout ?? "").trim()),
      );
    } catch {
      resolve("");
    }
  });
  return parseHostSpecs(out, cpuModel) ?? { cpuModel, physicalCores: null, ramModel: null, diskModel: null };
}

/** `pc-probe specs` or the PowerShell query's JSON as host specs; null when it is not that JSON (an old pc-probe prints its snapshot). */
export function parseHostSpecs(out: string, cpuModel: string | null): HostHardwareSpecs | null {
  try {
    const p = JSON.parse(out) as { physicalCores?: unknown; memType?: unknown; memSpeed?: unknown; memEcc?: unknown; diskModel?: unknown };
    if (!p || typeof p !== "object" || !("physicalCores" in p)) return null;
    const cores = Number(p.physicalCores);
    const disk = typeof p.diskModel === "string" ? p.diskModel.replace(/\s+/g, " ").trim() : "";
    return {
      cpuModel,
      physicalCores: Number.isInteger(cores) && cores > 0 ? cores : null,
      ramModel: formatSmbiosRam(p.memType, p.memSpeed, p.memEcc === true),
      diskModel: disk || null,
    };
  } catch {
    return null;
  }
}

/** The fleet hardware block: whole-machine cores/RAM/disk plus static component names and the real GPU once probed. */
export function hubHardware(diskTotalGb: number, gpu: GpuSample | null, specs?: Partial<HostHardwareSpecs>) {
  const cpuModel = specs?.cpuModel !== undefined ? specs.cpuModel : cleanCpuModel(os.cpus()[0]?.model || "") || null;
  const physicalCores = specs?.physicalCores !== undefined ? specs.physicalCores : null;
  const ramModel = specs?.ramModel !== undefined ? specs.ramModel : null;
  const diskModel = specs?.diskModel !== undefined ? specs.diskModel : null;
  return {
    hostname: os.hostname(),
    platform: process.platform,
    arch: process.arch,
    cores: os.cpus().length,
    cpuModel,
    physicalCores,
    ramTotalGb: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
    ramModel,
    diskTotalGb,
    diskModel,
    gpuName: gpu?.name ?? null,
    vramTotalGb: gpu ? Number((gpu.vramTotalMb / 1024).toFixed(1)) : 0,
  };
}

/** The fleet wire sample: CPU is the sandbox's share of the whole machine, "RAM used" (total - free) its commit; GPU, temps, smoothness and game are the whole PC's. */
export function hubSample(t: Pick<Tick, "cpuPct" | "commitMb"> | null, hw: HwReadings, totalMb: number, diskFreeGb: number) {
  const frameDrops = hw.smooth ? hw.smooth.framesDropped + hw.smooth.dwmDropped : 0;
  const wakeP99TenthsMs = hw.smooth ? Math.round(hw.smooth.wakeP99Ms * 10) : 0;
  return {
    cpuPct: Math.round(t?.cpuPct ?? 0),
    cpuTempC: hw.cpuTempC,
    gpuUtilPct: hw.gpu?.utilPct ?? 0,
    gpuTempC: hw.gpu?.tempC ?? null,
    vramUsedMb: hw.gpu?.vramUsedMb ?? 0,
    ramFreeMb: Math.max(0, totalMb - Math.round(t?.commitMb ?? 0)),
    diskFreeGb,
    frameDrops,
    wakeP99TenthsMs,
    activeGame: hw.activeGame,
    workspaceUsedMb: 0,
  };
}

// ---------- hub link ----------

type Wire = {
  TelemetryDeltaEncoder: new () => { encode(slot: number, s: Record<string, unknown>): Uint8Array | null };
  CoreUtilDeltaEncoder?: new (threshold?: number) => {
    seed?(pcts: readonly number[] | null | undefined): void;
    encode(slot: number, pcts: readonly number[], forceFull?: boolean): Uint8Array | null;
  };
  encodeTelemetryDelta(slot: number, mask: number, fields: Record<string, unknown>): Uint8Array;
  encodeProcessEvent(ev: Record<string, unknown>): Uint8Array;
};

/** The fleet's binary wire codec: prefer a sibling the owner-only staged copy (in ~/.compute-fleet/pc-sandbox-bin) before repo paths. */
async function loadWire(): Promise<Wire | null> {
  for (const p of [
    path.join(HERE, "shared", "telemetry-wire.ts"),
    path.join(HERE, "telemetry-wire.ts"),
    path.join(HERE, "..", "..", "compute-fleet", "shared", "telemetry-wire.ts"),
  ]) {
    if (!existsSync(p)) continue;
    try {
      return (await import(p)) as Wire;
    } catch {}
  }
  return null;
}

/** Reuse the standalone worker's startup probe from the repo or the owner's staged install. */
export async function detectSandboxCapabilities(firstGpu: Promise<GpuSample | null>): Promise<NodeCapabilities> {
  for (const root of [HERE, path.resolve(HERE, "..", "..", "compute-fleet")]) {
    const probe = path.join(root, "worker-agent", "compute-worker.mjs");
    if (!existsSync(probe)) continue;
    const { detectWorkerCapabilities } = await import(probe);
    return detectWorkerCapabilities({ nvidiaGpu: firstGpu });
  }
  const platform = process.platform;
  const gpu = !hwProbesDisabled() && await firstGpu;
  return {
    os: platform === "win32" ? "windows" : platform === "linux" || platform === "darwin" ? platform : undefined,
    gpuApis: gpu ? ["cuda"] : [],
    gpuSoftware: false,
    crossTargets: [],
  };
}

function serviceTokenHeaders(): Record<string, string> {
  const t = readJson<{ clientId?: string; clientSecret?: string }>(SERVICE_TOKEN_FILE);
  return t?.clientId && t?.clientSecret ? { "CF-Access-Client-Id": t.clientId.trim(), "CF-Access-Client-Secret": t.clientSecret.trim() } : {};
}

type HubLimits = { enabled: boolean; maxCores: number; maxRamGb: number; maxCpuPct: number; autoPauseOnGame?: boolean };

/** Hub sliders -> Job Object caps: the stricter of the cores slider and the CPU % slider, RAM GB -> MB. */
export function hubToLocal(l: HubLimits, cores: number): Limits {
  const byCores = (Math.max(0, l.maxCores) / Math.max(1, cores)) * 100;
  const cpu = Math.min(byCores, Number.isFinite(l.maxCpuPct) ? l.maxCpuPct : 100);
  return clampLimits({ cpuPct: cpu, ramMb: Math.max(1, l.maxRamGb) * 1024 }, DEFAULTS);
}

export function localToHub(l: Limits, cores: number, paused: boolean): HubLimits {
  return { enabled: !paused, maxCores: cores, maxCpuPct: l.cpuPct, maxRamGb: Math.max(1, Math.round(l.ramMb / 1024)) };
}

class HubLink {
  ws: WebSocket | null = null;
  connected = false;
  /** True once the hub has answered hello (the node is on the dashboard). */
  registered = false;
  lastError = "";
  private stopped = false;
  private backoff = 1000;
  private timer: ReturnType<typeof setInterval> | null = null;
  private cpuTempTimer: ReturnType<typeof setInterval> | null = null;
  private skipHubLimits = false;
  private procStart = new Map<number, number>();
  private connectedAt = 0;
  private wire: Wire | null = null;
  private publishGpuHardware: (() => void) | null = null;
  private gpu = new GpuProbe({ onFirstSample: () => this.publishGpuHardware?.() });
  private cpuTemp = new CpuTempProbe();
  private capabilities: NodeCapabilities | null = null;
  private hostSpecs: HostHardwareSpecs | null = null;
  private prevCpus = os.cpus();
  private lastCoreUtil: number[] | null = null;
  /** The GPU name the last hello carried; a later first GPU sample re-sends hello so the card shows the real GPU. */
  private helloGpuName: string | null = null;

  constructor(
    private cfg: { hubUrl: string; joinToken: string },
    private d: Daemon,
  ) {}

  async start() {
    this.wire = await loadWire();
    if (!this.wire) this.lastError = "telemetry-wire.ts not found; sending JSON telemetry";
    this.gpu.start();
    this.cpuTemp.poke();
    if (!this.cpuTemp.disabled) this.cpuTempTimer = setInterval(() => this.cpuTemp.poke(), 30_000);
    this.d.game.poke();
    // hello carries GPU + static component names (CPU/RAM/disk): probe in parallel, never blocking long.
    const drive = path.parse(this.d.state.baseDir).root.slice(0, 1);
    const [capabilities, specs] = await Promise.all([detectSandboxCapabilities(this.gpu.first()), detectHostSpecs(drive)]);
    this.capabilities = capabilities;
    this.hostSpecs = specs;
    this.connect();
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.cpuTempTimer) clearInterval(this.cpuTempTimer);
    this.gpu.stop();
    try {
      this.ws?.close(1000, "pc-sandbox stopped");
    } catch {}
  }

  private readings(): HwReadings {
    const now = Date.now();
    this.d.game.poke(now);
    return { gpu: this.gpu.latest, cpuTempC: this.cpuTemp.latest, activeGame: this.d.game.latest, smooth: this.d.smooth.latest };
  }

  private hardware() {
    let diskTotalGb = 0;
    try {
      const s = statfsSync(path.parse(this.d.state.baseDir).root);
      diskTotalGb = Math.round((s.blocks * s.bsize) / 1024 ** 3);
    } catch {}
    return hubHardware(diskTotalGb, this.gpu.latest, this.hostSpecs ?? undefined);
  }

  /** Samples zero-spawn per-thread CPU utilization from `os.cpus()` tick deltas. */
  private sampleCoreUtil(): number[] {
    const nextCpus = os.cpus();
    const pcts = computePerCoreUtil(this.prevCpus, nextCpus);
    this.prevCpus = nextCpus;
    return pcts;
  }

  /** The fleet sample: CPU is the sandbox's share of the whole machine; "RAM used" (total - free) is the sandbox's commit. */
  private sample(t: Tick | null) {
    let diskFreeGb = 0;
    try {
      const s = statfsSync(path.parse(this.d.state.baseDir).root);
      diskFreeGb = Math.round((s.bavail * s.bsize) / 1024 ** 3);
    } catch {}
    return hubSample(t, this.readings(), Math.round(os.totalmem() / 1048576), diskFreeGb);
  }

  private sendHello(t: Tick | null, s: ReturnType<typeof hubSample>) {
    const hardware = this.hardware();
    if (hardware.gpuName && this.capabilities && !this.capabilities.gpuApis?.includes("cuda")) {
      this.capabilities = { ...this.capabilities, gpuApis: ["cuda", ...(this.capabilities.gpuApis ?? [])], gpuSoftware: false };
    }
    const coreUtilPct = this.sampleCoreUtil();
    this.lastCoreUtil = coreUtilPct.length > 0 ? coreUtilPct : null;
    this.helloGpuName = hardware.gpuName;
    this.send(
      JSON.stringify({
        type: "hello",
        nodeId: NODE_ID,
        label: NODE_LABEL,
        ownerToken: this.d.state.hub!.ownerToken,
        hardware,
        telemetry: {
          cpuPct: s.cpuPct,
          cpuTempC: s.cpuTempC,
          ...(coreUtilPct.length > 0 ? { coreUtilPct } : {}),
          ramFreeGb: Number((s.ramFreeMb / 1024).toFixed(1)),
          ramFreeMb: s.ramFreeMb,
          diskFreeGb: s.diskFreeGb,
          workspaceUsedGb: 0,
          gpuUtilPct: s.gpuUtilPct,
          vramUsedGb: Number((s.vramUsedMb / 1024).toFixed(2)),
          vramUsedMb: s.vramUsedMb,
          gpuTempC: s.gpuTempC,
          frameDrops: s.frameDrops,
          wakeP99Ms: Number((s.wakeP99TenthsMs / 10).toFixed(1)),
          activeGame: s.activeGame,
          activeJobs: this.jobs(t),
          updatedAt: new Date().toISOString(),
        },
        caps: ["binary-telemetry", "pc-sandbox"],
        capabilities: this.capabilities,
      }),
    );
    // The hub answers hello with its stored sliders; this daemon's limits win at connect and are mirrored back once
    // that answer arrives (the node record exists by then, so the PATCH cannot race the hello).
    this.skipHubLimits = true;
  }

  private jobs(t: Tick | null) {
    return (t?.procs ?? []).map((p) => ({
      jobId: `w-${p.pid}`,
      name: "pc-sandbox",
      kind: "cpu",
      cmd: `${p.name} (${Math.round(p.privMb)} MB)`,
      startedAt: new Date(this.procStart.get(p.pid) ?? Date.now()).toISOString(),
    }));
  }

  private send(data: string | Uint8Array) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(data);
  }

  private connect() {
    if (this.stopped) return;
    const url = `${this.cfg.hubUrl.replace(/^http/, "ws")}/ws/worker?id=${encodeURIComponent(NODE_ID)}&token=${encodeURIComponent(this.cfg.joinToken)}`;
    // Bun's WebSocket takes headers; /ws/worker is the join-token path, the Access headers are only defense in depth.
    const ws = new WebSocket(url, { headers: serviceTokenHeaders() } as unknown as string[]);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    ws.addEventListener("open", () => {
      this.connected = true;
      this.backoff = 1000;
      this.lastError = "";
      this.connectedAt = Date.now();
      const t = this.d.sup?.last.tick ?? null;
      const s = this.sample(t);
      this.sendHello(t, s);
      const enc = this.wire ? new this.wire.TelemetryDeltaEncoder() : null;
      enc?.encode(0, s);
      const coreEnc = this.wire?.CoreUtilDeltaEncoder ? new this.wire.CoreUtilDeltaEncoder() : null;
      if (coreEnc && this.lastCoreUtil) {
        if (typeof coreEnc.seed === "function") coreEnc.seed(this.lastCoreUtil);
        else coreEnc.encode(0, this.lastCoreUtil);
      }
      let lastSent = Date.now();
      const known = new Set((t?.procs ?? []).map((p) => p.pid));
      for (const p of t?.procs ?? []) this.procStart.set(p.pid, this.procStart.get(p.pid) ?? Date.now());
      if (this.timer) clearInterval(this.timer);
      // A delayed first NVIDIA sample updates hello directly, outside the telemetry timer.
      this.publishGpuHardware = () => {
        if (this.helloGpuName || !this.gpu.latest || !this.registered || ws !== this.ws) return;
        const tick = this.d.sup?.last.tick ?? null;
        const sample = this.sample(tick);
        this.sendHello(tick, sample);
        enc?.encode(0, sample);
        if (coreEnc && this.lastCoreUtil) {
          if (typeof coreEnc.seed === "function") coreEnc.seed(this.lastCoreUtil);
          else coreEnc.encode(0, this.lastCoreUtil);
        }
      };
      this.timer = setInterval(() => {
        const tick = this.d.sup?.last.tick ?? null;
        const now = Date.now();
        // Process lifecycle: one start/exit event per sandboxed PID, so the dashboard lists and can stop them.
        if (this.wire) {
          const live = new Set((tick?.procs ?? []).map((p) => p.pid));
          for (const p of tick?.procs ?? []) {
            if (known.has(p.pid)) continue;
            known.add(p.pid);
            this.procStart.set(p.pid, now);
            this.send(this.wire.encodeProcessEvent({ nodeSlot: 0, phase: "start", kind: "cpu", jobNum: p.pid, tsDeltaMs: now - this.connectedAt, cores: null, repo: "pc-sandbox", cmd: p.name }));
          }
          for (const pid of [...known]) {
            if (live.has(pid)) continue;
            known.delete(pid);
            const began = this.procStart.get(pid);
            this.procStart.delete(pid);
            this.send(this.wire.encodeProcessEvent({ nodeSlot: 0, phase: "exit", kind: "cpu", jobNum: pid, tsDeltaMs: now - this.connectedAt, exitCode: 0, durationMs: began ? now - began : null }));
          }
          const frame = enc!.encode(0, this.sample(tick));
          if (frame) {
            this.send(frame);
            lastSent = now;
          } else if (now - lastSent >= HUB_KEEPALIVE_MS) {
            this.send(this.wire.encodeTelemetryDelta(0, 0, {}));
            lastSent = now;
          }
          const coreUtilPct = this.sampleCoreUtil();
          if (coreEnc) {
            const coreFrame = coreEnc.encode(0, coreUtilPct);
            if (coreFrame) {
              this.lastCoreUtil = coreUtilPct;
              this.send(coreFrame);
              lastSent = now;
            }
          } else if (coreUtilChanged(this.lastCoreUtil, coreUtilPct, 2)) {
            this.lastCoreUtil = coreUtilPct;
            this.send(JSON.stringify({ type: "core_util", pcts: coreUtilPct }));
            lastSent = now;
          }
        } else {
          const s2 = this.sample(tick);
          const coreUtilPct = this.sampleCoreUtil();
          this.send(JSON.stringify({ type: "telemetry", telemetry: { ...s2, ...(coreUtilPct.length > 0 ? { coreUtilPct } : {}), ramFreeGb: Number((s2.ramFreeMb / 1024).toFixed(1)), workspaceUsedGb: 0, vramUsedGb: Number((s2.vramUsedMb / 1024).toFixed(2)), activeJobs: this.jobs(tick), updatedAt: new Date().toISOString() } }));
        }
      }, HUB_TELEMETRY_MS);
    });
    ws.addEventListener("message", (ev) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer));
      } catch {
        return;
      }
      if (msg.type === "limits") {
        if (this.skipHubLimits) {
          this.skipHubLimits = false;
          this.registered = true;
          void this.pushLimits();
          this.publishGpuHardware?.();
          return;
        }
        const l = msg.limits as HubLimits;
        if (typeof l.autoPauseOnGame === "boolean") this.d.setAutoPauseOnGame(l.autoPauseOnGame);
        void this.d.applyLimits(hubToLocal(l, os.cpus().length), { fromHub: true });
        void this.d.setPaused(!l.enabled, { fromHub: true });
      } else if (msg.type === "cancel_job") {
        const pid = Number(String(msg.jobId || "").replace(/^w-/, ""));
        if (pid > 0) this.d.sup?.send({ cmd: "killpid", pid });
      } else if (msg.type === "run_job") {
        // This node hosts T3 threads; pool jobs belong on the PC's normal worker or off-PC.
        this.send(JSON.stringify({ type: "job_error", jobId: msg.jobId, message: "Refused by node limits: pc-sandbox hosts T3 threads, not pool jobs" }));
        this.send(JSON.stringify({ type: "job_exit", jobId: msg.jobId, code: 125 }));
      }
    });
    ws.addEventListener("error", () => {
      this.lastError = "websocket error";
    });
    ws.addEventListener("close", (ev) => {
      this.connected = false;
      this.registered = false;
      this.publishGpuHardware = null;
      if (this.timer) clearInterval(this.timer);
      this.timer = null;
      if (this.stopped) return;
      this.lastError = `disconnected (${ev.code})`;
      setTimeout(() => this.connect(), this.backoff);
      this.backoff = Math.min(30_000, this.backoff * 2);
    });
  }

  /** Mirrors this daemon's caps and pause state onto the hub sliders (PATCH as the node's owner, through Access). */
  async pushLimits() {
    const l = localToHub(this.d.state.limits, os.cpus().length, Boolean(this.d.state.paused));
    try {
      const r = await fetch(`${this.cfg.hubUrl}/api/nodes/${encodeURIComponent(NODE_ID)}/limits`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.d.state.hub!.ownerToken}`, ...serviceTokenHeaders() },
        body: JSON.stringify(l),
        signal: AbortSignal.timeout(10_000),
      });
      if (!r.ok) this.lastError = `limits sync HTTP ${r.status}`;
    } catch (e) {
      this.lastError = `limits sync: ${(e as Error).message}`;
    }
  }
}

// ---------- daemon ----------

export class Daemon {
  state: State;
  sup: Supervisor | null = null;
  hub: HubLink | null = null;
  fluid: FluidController;
  game = new GameProbe();
  smooth = new SmoothnessProbe();
  autoPauseOnGame = true;
  private stopping = false;
  private token = randomBytes(24).toString("hex");
  private logFile: string;
  private limitsChain: Promise<unknown> = Promise.resolve();
  private ceilingGen = 0;
  private fluidInFlight: Promise<void> | null = null;
  private fluidTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private o: { host: string; port: number; baseDir: string; limits: Limits; noHub: boolean; noWall: boolean; user?: string },
    private stateFile: string,
  ) {
    const prev = readState(stateFile);
    this.fluid = new FluidController(o.limits.cpuPct);
    this.state = {
      host: o.host,
      port: o.port,
      baseDir: o.baseDir,
      limits: o.limits,
      fluid: this.fluid.state(),
      paused: false,
      restarts: 0,
      hub: { nodeId: NODE_ID, ownerToken: prev?.hub?.ownerToken || randomBytes(24).toString("hex") },
    };
    this.logFile = path.join(path.dirname(stateFile), path.basename(stateFile, ".json") + ".log");
  }

  private save() {
    this.state.fluid = this.fluid.state();
    const t = this.sup?.last.tick;
    if (t) {
      const { procs, type: _t, ...rest } = t;
      this.state.stats = { ...rest, procCount: procs.length, top: [...procs].sort((a, b) => b.privMb - a.privMb).slice(0, 8) };
    }
    if (this.state.hub && this.hub) {
      this.state.hub.connected = this.hub.connected;
      this.state.hub.lastError = this.hub.lastError || undefined;
    }
    writeState(this.state, this.stateFile);
  }

  statusJson() {
    const t = this.sup?.last.tick ?? null;
    return {
      running: Boolean(this.sup),
      url: `http://${this.state.host}:${this.state.port}`,
      daemonPid: process.pid,
      supervisorPid: this.sup?.pid ?? null,
      rootPid: this.state.rootPid ?? null,
      baseDir: this.state.baseDir,
      limits: this.state.limits,
      fluid: this.fluid.state(),
      paused: Boolean(this.state.paused),
      startedAt: this.state.startedAt,
      readyAt: this.state.readyAt ?? null,
      restarts: this.state.restarts ?? 0,
      wall: this.state.wall ?? null,
      user: this.state.user ?? null,
      wallBuildingSince: this.state.wallBuildingSince ?? null,
      hub: this.state.hub ? { nodeId: NODE_ID, connected: this.hub?.connected ?? false, registered: this.hub?.registered ?? false, url: this.state.hub.url ?? null, lastError: this.hub?.lastError || null, enabled: !this.o.noHub } : null,
      stats: t ? { active: t.active, total: t.total, cpuPct: t.cpuPct, commitMb: t.commitMb, wsMb: t.wsMb, peakMb: t.peakMb, kernelLimits: t.limits, suspended: t.suspended } : null,
      procs: t?.procs ?? [],
      lastExit: this.state.lastExit ?? null,
    };
  }

  setAutoPauseOnGame(enabled: boolean) {
    this.autoPauseOnGame = enabled;
  }

  private enqueueLimits<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.limitsChain.then(fn, fn);
    this.limitsChain = p.then(
      () => undefined,
      () => undefined,
    );
    return p;
  }

  private async sendKernelLimits(next: Limits) {
    if (!this.sup) return { ok: true, cpuPct: next.cpuPct, ramMb: next.ramMb, err: 0 };
    const ack = this.sup.next("limits");
    this.sup.send({ cmd: "limits", ...next });
    return await ack;
  }

  async applyLimits(l: Partial<Limits>, o: { fromHub?: boolean } = {}) {
    return this.enqueueLimits(async () => {
      this.ceilingGen++;
      const next = clampLimits(l, this.state.limits);
      this.fluid.setCeiling(next.cpuPct, { resetEffective: l.cpuPct !== undefined });
      // Never lift the kernel CPU cap above the gaming floor while the owner's game is active.
      if (this.game.latest && this.autoPauseOnGame) {
        this.fluid.step({ activeGame: this.game.latest, autoPauseOnGame: true });
      }
      const kernelTarget: Limits = { cpuPct: this.fluid.effectiveCpuPct, ramMb: next.ramMb };
      if (!this.sup) {
        this.state.limits = next;
        this.save();
        return { ok: true, cpuPct: kernelTarget.cpuPct, ramMb: kernelTarget.ramMb, err: 0 };
      }
      const r = await this.sendKernelLimits(kernelTarget);
      if (r.ok) {
        this.state.limits = { cpuPct: next.cpuPct, ramMb: r.ramMb };
        this.fluid.effectiveCpuPct = r.cpuPct;
      }
      this.save();
      if (!o.fromHub) void this.hub?.pushLimits();
      return r;
    });
  }

  /** Periodic fluid smoothness check: 0 pc-probe spawns when idle at full ceiling; never overwrites the owner's manual ceiling. */
  async fluidTick(now = Date.now()) {
    const run = async () => {
      if (this.stopping || !this.sup || this.state.paused) return;
      this.game.poke(now);
      const gen = this.ceilingGen;
      const activeGame = this.game.latest;
      const sandboxCpuPct = this.sup.last.tick?.cpuPct ?? 0;

      let smooth: SmoothSample | null = null;
      if (activeGame && this.autoPauseOnGame) {
        // Active game already sets the gentle floor; skip spawning pc-probe while gaming.
      } else if (SmoothnessProbe.shouldSample(sandboxCpuPct, this.fluid.effectiveCpuPct, this.fluid.ceilingCpuPct)) {
        if (!this.smooth.disabled && !smoothProbeDisabled()) {
          smooth = await this.smooth.sample({
            sandboxCpuPct,
            effectiveCpuPct: this.fluid.effectiveCpuPct,
            ceilingCpuPct: this.fluid.ceilingCpuPct,
            now,
          });
          // If the probe is enabled but skipped (in-flight / throttled / transient error), hold rather than falsely ramping up,
          // unless the owner started a game while we were probing.
          if (!smooth && !this.smooth.disabled && !smoothProbeDisabled() && !(this.game.latest && this.autoPauseOnGame)) return;
        }
      } else {
        this.smooth.latest = null;
      }

      await this.enqueueLimits(async () => {
        if (this.stopping || !this.sup || this.state.paused) return;
        const liveGame = this.game.latest;
        const liveSandboxCpuPct = this.sup.last.tick?.cpuPct ?? sandboxCpuPct;
        const ceilingChanged = this.ceilingGen !== gen;
        if (ceilingChanged && !(liveGame && this.autoPauseOnGame)) return;
        const prev = this.fluid.effectiveCpuPct;
        const next = this.fluid.step({
          wakeP99Ms: ceilingChanged ? undefined : smooth?.wakeP99Ms,
          framesDropped: ceilingChanged ? undefined : smooth?.framesDropped,
          dwmDropped: ceilingChanged ? undefined : smooth?.dwmDropped,
          activeGame: liveGame,
          sandboxCpuPct: liveSandboxCpuPct,
          autoPauseOnGame: this.autoPauseOnGame,
        });
        if (next.effectiveCpuPct !== prev) {
          const r = await this.sendKernelLimits({ cpuPct: next.effectiveCpuPct, ramMb: this.state.limits.ramMb });
          if (r.ok) {
            this.fluid.effectiveCpuPct = r.cpuPct;
            console.log(`pc-sandbox: fluid CPU ${prev}% -> ${r.cpuPct}% (ceiling ${this.fluid.ceilingCpuPct}%, ${next.reason})`);
          }
          this.save();
        }
      });
    };
    const prev = this.fluidInFlight ?? Promise.resolve();
    const cur = prev.then(run, run);
    this.fluidInFlight = cur;
    try {
      await cur;
    } finally {
      if (this.fluidInFlight === cur) this.fluidInFlight = null;
    }
  }

  async setPaused(paused: boolean, o: { fromHub?: boolean } = {}) {
    if (Boolean(this.state.paused) === paused) return { count: 0 };
    this.state.paused = paused;
    let count = 0;
    if (this.sup) {
      const type = paused ? "suspend" : "resume";
      const ack = this.sup.next(type);
      this.sup.send({ cmd: type });
      count = (await ack).count;
    }
    this.save();
    if (!o.fromHub) void this.hub?.pushLimits();
    return { count };
  }

  /** The live wall, or PC_SANDBOX_WALL_SPEC (a WallSpec as JSON) so tests run the walled daemon without touching the owner's real trees. */
  private wallSpec(): WallSpec {
    if (process.env.PC_SANDBOX_WALL_SPEC) return JSON.parse(process.env.PC_SANDBOX_WALL_SPEC) as WallSpec;
    return { name: wallName(this.state.baseDir), ...wallAllowlist(this.state.baseDir, { binaryPaths: providerBinaryPaths(this.state.baseDir) }) };
  }

  /** One run of the T3 server inside a fresh Job Object; resolves with its exit event. */
  private async runOnce() {
    mkdirSync(this.state.baseDir, { recursive: true });
    ensureSandboxSettings(this.state.baseDir);
    if (!(await portFree(this.state.host, this.state.port))) throw new Error(`port ${this.state.host}:${this.state.port} is already in use`);
    if (!this.o.noWall) {
      // A warm boot finds every ACE already in place and takes milliseconds; the first one re-ACLs whole trees.
      this.state.wallBuildingSince = new Date().toISOString();
      this.save();
      console.log("pc-sandbox: building the wall (first boot grants ACEs across the allowlisted trees and can take minutes)");
    }
    const walledIn = !this.o.noWall || Boolean(this.o.user);
    const sup = startSupervisor({
      commandLine: t3ServeCommandLine({ host: this.state.host, port: this.state.port, baseDir: this.state.baseDir }),
      limits: { cpuPct: this.fluid.effectiveCpuPct, ramMb: this.state.limits.ramMb },
      // Neither the walled token nor the agent account can open the owner's profile root, so walled servers start in their base dir.
      cwd: walledIn ? this.state.baseDir : HOME,
      log: this.logFile,
      env: { ...t3ServeEnv(this.state.baseDir), ...(this.o.user ? agentUserEnv() : {}) },
      wall: this.o.noWall ? undefined : this.wallSpec(),
      user: this.o.user ? { name: this.o.user, credFile: process.env.PC_SANDBOX_CRED_FILE || AGENT_CRED_FILE } : undefined,
    });
    this.sup = sup;
    this.state.supervisorPid = sup.pid;
    try {
      this.state.rootPid = await sup.rootPid;
    } finally {
      this.state.wallBuildingSince = undefined;
    }
    if (sup.last.wall) {
      const { type: _w, ...wall } = sup.last.wall;
      this.state.wall = wall;
      console.log(`pc-sandbox: wall on (${wall.kind}, SID ${wall.sid}): ${wall.granted} dirs granted, ${wall.skipped} already granted, ${wall.missing} missing, ${wall.ancestors} parent dirs stat-only, ${Math.round(wall.grantMs)} ms`);
    } else this.state.wall = null;
    if (sup.last.user) {
      const { type: _u, ...u } = sup.last.user;
      this.state.user = u;
      console.log(`pc-sandbox: running as ${u.name} (${u.sid}, profile ${u.profile}), logon ${Math.round(u.logonMs)} ms`);
    } else this.state.user = null;
    this.state.startedAt = new Date().toISOString();
    this.state.readyAt = undefined;
    this.save();
    let alive = true;
    void sup.exited.then(() => (alive = false));
    try {
      const ms = (await waitForT3Ready(this.state.host, this.state.port, () => alive)).readyMs;
      this.state.readyAt = new Date().toISOString();
      console.log(`pc-sandbox: T3 server ready on http://${this.state.host}:${this.state.port} after ${Math.round(ms)} ms (root pid ${this.state.rootPid})`);
      if (this.state.paused) {
        const ack = sup.next("suspend");
        sup.send({ cmd: "suspend" });
        await ack;
      }
      this.save();
    } catch (e) {
      console.error(`pc-sandbox: ${(e as Error).message}`);
      // An unready but still listening child would otherwise prevent every restart.
      if (alive && !this.stopping) sup.send({ cmd: "kill" });
    }
    const exit = await sup.exitEvent;
    await sup.exited;
    this.sup = null;
    if (exit) this.state.lastExit = exit;
    this.state.supervisorPid = undefined;
    this.state.rootPid = undefined;
    this.state.readyAt = undefined;
    this.save();
    return exit;
  }

  async run() {
    assertSandboxBaseDir(this.state.baseDir);
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        if (req.headers.get("authorization") !== `Bearer ${this.token}`) return new Response("unauthorized", { status: 401 });
        const u = new URL(req.url);
        if (req.method === "GET" && u.pathname === "/status") return Response.json(this.statusJson());
        if (req.method === "POST" && u.pathname === "/limits") return Response.json(await this.applyLimits((await req.json()) as Partial<Limits>));
        if (req.method === "POST" && u.pathname === "/pause") return Response.json(await this.setPaused(true));
        if (req.method === "POST" && u.pathname === "/resume") return Response.json(await this.setPaused(false));
        if (req.method === "POST" && u.pathname === "/stop") return Response.json(await this.stop());
        return new Response("not found", { status: 404 });
      },
    });
    this.state.daemonPid = process.pid;
    this.state.controlPort = server.port;
    this.state.controlToken = this.token;
    this.save();
    this.server = server;

    if (!this.o.noHub) {
      const hub = readJson<{ hubUrl?: string; joinToken?: string }>(HUB_FILE);
      if (hub?.hubUrl && hub?.joinToken) {
        this.hub = new HubLink({ hubUrl: hub.hubUrl.replace(/\/$/, ""), joinToken: hub.joinToken }, this);
        this.state.hub!.url = hub.hubUrl;
        await this.hub.start();
      } else console.error(`pc-sandbox: no hub config in ${HUB_FILE}; running without the dashboard`);
    }
    const saver = setInterval(() => this.save(), STATE_WRITE_MS);
    this.fluidTimer = setInterval(() => void this.fluidTick(), FLUID_CHECK_MS);
    for (const sig of ["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"] as const) {
      try {
        process.on(sig, () => void this.stop().then(() => process.exit(0)));
      } catch {}
    }

    // The server restarts if it ever exits on its own (crash, update); backoff resets after 5 healthy minutes.
    let backoff = 1000;
    while (!this.stopping) {
      const t0 = Date.now();
      let exit: Awaited<ReturnType<Daemon["runOnce"]>> = null;
      try {
        exit = await this.runOnce();
      } catch (e) {
        console.error(`pc-sandbox: ${(e as Error).message}`);
      }
      if (this.stopping) break;
      if (Date.now() - t0 > 300_000) backoff = 1000;
      this.state.restarts = (this.state.restarts ?? 0) + 1;
      console.error(`pc-sandbox: T3 server exited (${exit?.reason ?? "error"}, code ${exit?.rootExit ?? "?"}); restarting in ${backoff / 1000} s`);
      this.save();
      await new Promise((r) => setTimeout(r, backoff));
      backoff = Math.min(60_000, backoff * 2);
    }
    if (this.fluidTimer) clearInterval(this.fluidTimer);
    this.fluidTimer = null;
    clearInterval(saver);
  }

  private server: ReturnType<typeof Bun.serve> | null = null;
  private stopResult: Promise<unknown> | null = null;

  stop() {
    this.stopResult ??= (async () => {
      this.stopping = true;
      if (this.fluidTimer) clearInterval(this.fluidTimer);
      this.fluidTimer = null;
      let exit: SupervisorEvent | null = null;
      const sup = this.sup;
      if (sup) {
        const ev = sup.exitEvent;
        sup.send({ cmd: "kill" });
        exit = await ev;
        await sup.exited;
      }
      this.hub?.stop();
      const result = { stopped: true, teardownMs: exit && "teardownMs" in exit ? exit.teardownMs : null, survivors: exit && "survivors" in exit ? exit.survivors : null, seen: exit && "seen" in exit ? exit.seen : null };
      // Keep only what must survive a stop (limits, hub owner token); runtime fields go.
      writeState({ host: this.state.host, port: this.state.port, baseDir: this.state.baseDir, limits: this.state.limits, paused: this.state.paused, hub: { nodeId: NODE_ID, ownerToken: this.state.hub!.ownerToken }, lastExit: (exit as State["lastExit"]) ?? this.state.lastExit }, this.stateFile);
      // Let the HTTP response go out, then leave.
      setTimeout(() => {
        this.server?.stop(true);
        process.exit(0);
      }, 50);
      return result;
    })();
    return this.stopResult;
  }
}

// ---------- CLI ----------

async function control(pathname: string, body?: unknown) {
  const s = readState();
  if (!s?.controlPort || !s.controlToken || !pidAlive(s.daemonPid)) throw new Error("pc-sandbox is not running (start it with `pc-sandbox start`)");
  const r = await fetch(`http://127.0.0.1:${s.controlPort}${pathname}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { Authorization: `Bearer ${s.controlToken}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`pc-sandbox daemon answered HTTP ${r.status}`);
  return r.json();
}

function daemonOptions(flags: Record<string, string | true>) {
  const prev = readState();
  const baseDir = typeof flags["base-dir"] === "string" ? path.resolve(flags["base-dir"]) : (prev?.baseDir ?? DEFAULTS.baseDir);
  const base = prev?.limits ?? { cpuPct: DEFAULTS.cpuPct, ramMb: DEFAULTS.ramMb };
  return {
    host: typeof flags.host === "string" ? flags.host : DEFAULTS.host,
    port: num(flags.port) ?? prev?.port ?? DEFAULTS.port,
    baseDir,
    limits: clampLimits({ cpuPct: num(flags["cpu-pct"]), ramMb: num(flags["ram-mb"]) }, base),
    noHub: Boolean(flags["no-hub"]),
    noWall: !flags.wall,
    user: flags.user === true ? AGENT_USER : typeof flags.user === "string" ? flags.user : undefined,
  };
}

/** Waits (file-change events, with the daemon's liveness checked) until the daemon reports the server ready. The maxMs
 * budget starts once the wall is built (wallBuildingSince cleared), since the first walled boot can take minutes. */
function waitReady(daemonPid: number | null, maxMs = 180_000): Promise<State> {
  return new Promise((resolve, reject) => {
    const dir = path.dirname(STATE_FILE);
    mkdirSync(dir, { recursive: true });
    let done = false;
    const finish = (err: Error | null, s?: State) => {
      if (done) return;
      done = true;
      w.close();
      clearInterval(live);
      err ? reject(err) : resolve(s!);
    };
    const check = () => {
      const s = readState();
      if (s?.readyAt && s.daemonPid && pidAlive(s.daemonPid)) finish(null, s);
    };
    const w = watch(dir, (_e, f) => f && path.basename(STATE_FILE) === String(f) && check());
    const live = setInterval(() => {
      const s = readState();
      const pid = s?.daemonPid ?? daemonPid;
      if (pid && !pidAlive(pid) && (s?.daemonPid || daemonPid)) finish(new Error(`pc-sandbox daemon (pid ${pid}) exited; see ${STATE_FILE.replace(/\.json$/, ".log")}`));
      else if (s?.wallBuildingSince) deadline = Date.now() + maxMs;
      else if (Date.now() > deadline) finish(new Error(`pc-sandbox not ready after ${maxMs / 1000} s`));
      else check();
    }, 1000);
    let deadline = Date.now() + maxMs;
    check();
  });
}

/** Starts a process outside the caller's Job Object (WMI creates it), hidden. Returns its PID. */
function launchDetached(commandLine: string, cwd: string): number {
  const ps = [
    "$ErrorActionPreference='Stop'",
    "$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ShowWindow=[uint16]0}",
    `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=$env:PCS_CMD; CurrentDirectory=$env:PCS_CWD; ProcessStartupInformation=$si}`,
    "if ($r.ReturnValue -ne 0) { throw ('Win32_Process.Create returned ' + $r.ReturnValue) }",
    "$r.ProcessId",
  ].join("; ");
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", windowsHide: true, env: { ...process.env, PCS_CMD: commandLine, PCS_CWD: cwd } });
  const pid = Number(r.stdout.trim());
  if (r.status !== 0 || !pid) throw new Error(`could not launch the daemon: ${(r.stderr || r.stdout).trim()}`);
  return pid;
}

/** Preserve the runtime import tree, including the worker capability probe and native guard.
 * Staging is separate from registering logon so the actual copy can be boot-tested in isolation. */
export function stageSandbox(dir: string) {
  const root = path.resolve(HERE, "../..");
  const copy = (rel: string, src = path.join(root, rel)) => {
    const dest = path.join(dir, rel);
    mkdirSync(path.dirname(dest), { recursive: true });
    copyFileSync(src, dest);
    return dest;
  };
  for (const name of ["supervisor.cs", "build.cmd", "probe.cs", "setup-agent-user.ps1", "pc-sandbox-supervisor.exe"]) {
    if (existsSync(path.join(HERE, name))) copy(`tools/pc-sandbox/${name}`);
  }
  copy("tools/native.mjs");
  for (const name of ["facts", "needs", "state-dir", "provision"]) copy(`tools/compute-pool/${name}.mjs`);
  copy("compute-fleet/shared/telemetry-wire.ts");
  copy("compute-fleet/worker-agent/compute-worker.mjs");
  copy("tools/compute/pc-probe.exe", nativeExe("pc-probe"));
  copy("tools/compute-pool/win-supervise.exe", nativeExe("win-supervise"));
  return copy("tools/pc-sandbox/pc-sandbox.ts");
}

const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const RUN_VALUE = "pc-sandbox";

function fmtMb(mb: number) {
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}

export async function main(argv: string[]): Promise<number> {
  const [cmd = "status", ...restArgv] = argv;
  const { flags } = parseFlags(restArgv);
  if (typeof flags.state === "string") STATE_FILE = path.resolve(flags.state);
  switch (cmd) {
    case "start":
    case "daemon": {
      const o = daemonOptions(flags);
      assertSandboxBaseDir(o.baseDir);
      if (o.user && !o.noWall) throw new Error("--user and --wall are two different Lock 1 walls; pick one");
      const s = readState();
      if (s?.daemonPid && pidAlive(s.daemonPid)) {
        console.log(`pc-sandbox already running (daemon pid ${s.daemonPid}) on http://${s.host}:${s.port}`);
        return 0;
      }
      if (cmd === "daemon" || flags.foreground) {
        await new Daemon(o, STATE_FILE).run();
        return 0;
      }
      const passed = ["--state", STATE_FILE, "--port", String(o.port), "--base-dir", o.baseDir, "--cpu-pct", String(o.limits.cpuPct), "--ram-mb", String(o.limits.ramMb), ...(o.noHub ? ["--no-hub"] : []), ...(o.noWall ? [] : ["--wall"]), ...(o.user ? ["--user", o.user] : [])];
      const line = [process.execPath, path.join(HERE, "pc-sandbox.ts"), "daemon", ...passed].map(quoteArg).join(" ");
      const pid = launchDetached(line, HOME);
      console.log(`pc-sandbox daemon launched (pid ${pid}); waiting for the T3 server...`);
      const ready = await waitReady(pid);
      console.log(`pc-sandbox ready: http://${ready.host}:${ready.port}  (CPU cap ${ready.limits.cpuPct}%, RAM cap ${fmtMb(ready.limits.ramMb)}, data ${ready.baseDir})`);
      console.log("Pair it in T3 Desktop: `pc-sandbox pair`");
      return 0;
    }
    case "stop": {
      const s = readState();
      if (!s?.daemonPid || !pidAlive(s.daemonPid)) {
        console.log("pc-sandbox is not running");
        return 0;
      }
      const r = (await control("/stop", {})) as { teardownMs: number | null; survivors: number | null; seen: number | null };
      console.log(`pc-sandbox stopped: Job Object torn down in ${r.teardownMs ?? "?"} ms, ${r.seen ?? "?"} processes ran, ${r.survivors ?? "?"} survivors`);
      return 0;
    }
    case "status": {
      const s = readState();
      if (!s?.daemonPid || !pidAlive(s.daemonPid)) {
        if (flags.json) console.log(JSON.stringify({ running: false, limits: s?.limits ?? null, lastExit: s?.lastExit ?? null }));
        else console.log(`pc-sandbox: stopped${s?.limits ? ` (caps when started: CPU ${s.limits.cpuPct}%, RAM ${fmtMb(s.limits.ramMb)})` : ""}`);
        if (!flags.json && s?.lastExit) console.log(`Last exit was ${s.lastExit.reason}, ${s.lastExit.survivors} survivors. Start with compute pc-sandbox start.`);
        return flags.json ? 0 : 3;
      }
      const st = (await control("/status")) as ReturnType<Daemon["statusJson"]>;
      if (flags.json) {
        console.log(JSON.stringify(st, null, 2));
        return 0;
      }
      const x = st.stats;
      console.log(`pc-sandbox: ${st.paused ? "PAUSED" : st.readyAt ? "running" : "starting"} on ${st.url}  (daemon ${st.daemonPid}, data ${st.baseDir})`);
      console.log(`  wall: ${st.user ? `on (user ${st.user.name}, SID ${st.user.sid})` : st.wall ? `on (${st.wall.kind}, SID ${st.wall.sid})` : st.wallBuildingSince ? `building since ${st.wallBuildingSince} (first boot re-ACLs the allowlisted trees)` : "off (start with --user after setup-user --apply)"}`);
      console.log(`  caps: CPU ${st.limits.cpuPct}% hard, RAM ${fmtMb(st.limits.ramMb)} hard${x ? `  (kernel: ${x.kernelLimits.cpuPct}% / ${fmtMb(x.kernelLimits.ramMb)})` : ""}`);
      if (st.fluid) console.log(`  fluid: ${st.fluid.mode} (effective ${st.fluid.effectiveCpuPct}% / ceiling ${st.fluid.ceilingCpuPct}%, ${st.fluid.reason})`);
      if (x) console.log(`  now: ${x.active} processes, CPU ${x.cpuPct.toFixed(1)}%, RAM ${fmtMb(x.commitMb)} committed (${fmtMb(x.wsMb)} in use), peak ${fmtMb(x.peakMb)}`);
      for (const p of [...st.procs].sort((a, b) => b.privMb - a.privMb).slice(0, 10)) console.log(`    ${String(p.pid).padStart(6)}  ${p.name.padEnd(28)} ${fmtMb(p.privMb).padStart(8)}  ${p.prio}`);
      console.log(`  dashboard: ${st.hub?.enabled ? (st.hub.connected ? "connected as pc-sandbox" : `not connected${st.hub.lastError ? ` (${st.hub.lastError})` : ""}`) : "off (--no-hub)"}  restarts: ${st.restarts}`);
      return 0;
    }
    case "limits": {
      const want: Partial<Limits> = { cpuPct: num(flags["cpu-pct"]), ramMb: num(flags["ram-mb"]) };
      const s = readState();
      if (!s?.daemonPid || !pidAlive(s.daemonPid)) {
        const base = s?.limits ?? { cpuPct: DEFAULTS.cpuPct, ramMb: DEFAULTS.ramMb };
        const next = clampLimits(want, base);
        writeState({ ...(s ?? { host: DEFAULTS.host, port: DEFAULTS.port, baseDir: DEFAULTS.baseDir }), limits: next } as State);
        console.log(`pc-sandbox not running; next start uses CPU ${next.cpuPct}%, RAM ${fmtMb(next.ramMb)}`);
        return 0;
      }
      const r = (await control("/limits", want)) as { ok: boolean; cpuPct: number; ramMb: number; err: number };
      console.log(`${r.ok ? "applied live" : `kernel refused (error ${r.err})`}: CPU ${r.cpuPct}% hard cap, RAM ${fmtMb(r.ramMb)} hard cap`);
      return r.ok ? 0 : 1;
    }
    case "pause":
    case "resume": {
      const r = (await control(`/${cmd}`, {})) as { count: number };
      console.log(`pc-sandbox ${cmd === "pause" ? "paused" : "resumed"} (${r.count} processes)`);
      return 0;
    }
    case "pair": {
      const s = readState();
      if (!s?.daemonPid || !pidAlive(s.daemonPid)) throw new Error("pc-sandbox is not running (start it with `pc-sandbox start`)");
      console.log(`pc-sandbox server: http://${s.host}:${s.port}  (data ${s.baseDir})`);
      const args = ["/d", "/s", "/c", [T3_CMD, "pair", "--base-dir", s.baseDir, "--label", "pc-sandbox", ...(typeof flags.ttl === "string" ? ["--ttl", flags.ttl] : [])].map(quoteArg).join(" ")];
      const r = spawnSync("cmd.exe", args, { stdio: "inherit", env: { ...process.env, T3CODE_HOME: s.baseDir }, windowsVerbatimArguments: true });
      return r.status ?? 1;
    }
    case "install": {
      // Stage into the owner-only ~/.compute-fleet/pc-sandbox-bin so compute-agent (which can edit ~/Projects) can never modify the daemon that runs as the owner.
      const binDir = path.join(FLEET_DIR, "pc-sandbox-bin");
      const script = stageSandbox(binDir);
      const conhost = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "conhost.exe");
      const startArgs = [conhost, "--headless", process.execPath, script, "start"];
      if (flags.user) startArgs.push("--user", ...(typeof flags.user === "string" ? [flags.user] : []));
      const value = startArgs.map(quoteArg).join(" ");
      const r = spawnSync("reg.exe", ["add", RUN_KEY, "/v", RUN_VALUE, "/t", "REG_SZ", "/d", value, "/f"], { encoding: "utf8", windowsHide: true });
      if (r.status !== 0) throw new Error(`reg add failed: ${r.stderr || r.stdout}`);
      console.log(`pc-sandbox staged to the owner-only ${binDir} and will start at logon (${RUN_KEY}\\${RUN_VALUE}):\n  ${value}`);
      return 0;
    }
    case "setup-user": {
      const o = daemonOptions(flags);
      const plan = agentUserPlan(o.baseDir, { binaryPaths: providerBinaryPaths(o.baseDir), user: o.user });
      const action = flags.remove ? "remove" : flags.apply ? "apply" : "plan";
      const r = runSetupScript(plan, action, { json: Boolean(flags.json), elevate: !flags["no-elevate"] });
      process.stdout.write(r.stdout ?? "");
      process.stderr.write(r.stderr ?? "");
      return r.status ?? 1;
    }
    case "prove-user-wall": {
      const o = daemonOptions(flags);
      const say = flags.json ? undefined : (c: ProofCheck) => console.log(`${c.skipped ? "SKIP" : c.ok ? "PASS" : "FAIL"}  ${c.name}\n      ${c.detail}`);
      const checks = await proveUserWall({ baseDir: o.baseDir, user: o.user ?? AGENT_USER, credFile: process.env.PC_SANDBOX_CRED_FILE || AGENT_CRED_FILE, say });
      const ok = checks.length > 0 && checks.every((c) => c.ok);
      if (flags.json) console.log(JSON.stringify({ ok, checks }, null, 2));
      else console.log(ok ? `prove-user-wall: all ${checks.length} checks pass` : `prove-user-wall: ${checks.filter((c) => !c.ok).length} of ${checks.length} checks FAILED`);
      return ok ? 0 : 1;
    }
    case "uninstall": {
      const r = spawnSync("reg.exe", ["delete", RUN_KEY, "/v", RUN_VALUE, "/f"], { encoding: "utf8", windowsHide: true });
      console.log(r.status === 0 ? "pc-sandbox logon entry removed" : "pc-sandbox logon entry was not installed");
      return 0;
    }
    default:
      console.error("usage: pc-sandbox <start|stop|status|limits|pause|resume|pair|install|uninstall|setup-user|prove-user-wall> [flags]  (see the top of pc-sandbox.ts)");
      return 2;
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => {
      if (process.argv[2] !== "daemon" && !(process.argv[2] === "start" && process.argv.includes("--foreground"))) process.exit(code);
    },
    (e) => {
      console.error(`pc-sandbox: ${(e as Error).message}`);
      process.exit(1);
    },
  );
}
