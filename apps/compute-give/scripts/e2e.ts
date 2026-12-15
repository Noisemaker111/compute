// Real-exe proof of Compute Give's friend-PC onboarding: the release compute-give.exe, headless (no window), against a loopback stand-in hub serving the hub's real worker bundle.
//
//   bun apps/compute-give/scripts/e2e.ts [--exe <path>]   (build first: COMPUTE_HOOK_OFF=1 cargo build --release)
//
// Run 1 (pair): the exe's own script taps Allow, types the 6-digit code and submits; the app redeems it, downloads
// /worker.mjs, starts the worker hidden in its Job Object, and the worker opens its WebSocket to this hub. At the end
// the app's element tree must say "Allowed · Sandbox Wall ON" and, once the exe exits, no worker process may remain.
// Run 2 (crash): a fresh launch with the saved pairing starts the worker without any input; the exe is then killed
// outright (TerminateProcess) and the worker must die with it (kill-on-close Job Object).
// Throughout: the device token never appears on any process command line. Everything lives in one temp folder;
// %LOCALAPPDATA%\ComputeGive and %USERPROFILE%\.compute-worker are never touched.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const app = path.resolve(here, "..");
const fleet = path.resolve(app, "..", "..", "compute-fleet");
const exeArg = process.argv.indexOf("--exe");
const exe =
  exeArg > 0
    ? path.resolve(process.argv[exeArg + 1])
    : path.join(process.env.CARGO_TARGET_DIR || path.join(app, "target"), "release", "compute-give.exe");

const CODE = "482913";
const DEVICE_ID = "friend-1234abcd";
const TOKEN = `cg_${"e2e0".repeat(8)}`;
const started = Date.now();
const log = (msg: string) => console.log(`[+${((Date.now() - started) / 1000).toFixed(1)}s] ${msg}`);
function fail(msg: string): never {
  console.error(`FAIL: ${msg}`);
  process.exit(1);
}
/** Resolves with `p`, or fails loudly naming `what` if it hasn't happened in `ms` (a hang guard, not a wait). */
function guard<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`${what} never happened (${ms / 1000}s guard)`)), ms))]);
}

// ---- The hub's real worker bundle -----------------------------------------------------------------------------------
const bundled = Bun.spawnSync(["bun", "scripts/bundle-agent.mjs"], { cwd: fleet });
if (bundled.exitCode !== 0) fail(`bundle-agent: ${bundled.stderr}`);
const { WORKER_MJS, WORKER_EXEC_CS } = await import(path.join(fleet, "worker", "agent-bundle.ts"));
log(`worker bundle: ${WORKER_MJS.length} bytes`);

// ---- A stand-in hub on 127.0.0.1 ------------------------------------------------------------------------------------
const seen: string[] = [];
let onWorker: (() => void) | null = null;
const hub = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req, server) {
    const url = new URL(req.url);
    seen.push(`${req.method} ${url.pathname}`);
    if (url.pathname === "/ws/worker") {
      if (url.searchParams.get("token") !== TOKEN || url.searchParams.get("id") !== DEVICE_ID) return new Response("no", { status: 401 });
      return server.upgrade(req) ? undefined : new Response("upgrade failed", { status: 400 });
    }
    if (req.method === "POST" && url.pathname === "/api/pair/redeem") {
      const body = await req.json();
      if (body.code !== CODE) return Response.json({ error: "wrong" }, { status: 401 });
      return Response.json({ deviceId: DEVICE_ID, deviceToken: TOKEN, hubUrl: url.origin, label: "E2E PC" });
    }
    if (req.method === "POST" && url.pathname === "/api/pair/revoke") return Response.json({ ok: true });
    if (url.pathname === "/worker.mjs") return new Response(WORKER_MJS, { headers: { "Content-Type": "application/javascript" } });
    if (url.pathname === "/worker-exec.cs") return new Response(WORKER_EXEC_CS);
    return Response.json({ error: "not here" }, { status: 404 });
  },
  websocket: {
    open() {
      log("worker connected over WebSocket");
      onWorker?.();
    },
    message() {},
  },
});
const hubUrl = `http://127.0.0.1:${hub.port}`;
log(`stand-in hub ${hubUrl}`);

const tmp = mkdtempSync(path.join(os.tmpdir(), "compute-give-e2e-"));
const env = {
  ...process.env,
  COMPUTE_HUB_URL: hubUrl,
  COMPUTE_GIVE_PAIRING: path.join(tmp, "home", "pairing.dpapi"),
  COMPUTE_GIVE_CONFIG: path.join(tmp, "state", "config.json"),
};

/** Every process (but compute-give.exe and this query) whose command line contains `needle`, passed by
 * environment so the query's own command line never matches. */
function procsWith(needle: string): { ProcessId: number; Name: string; CommandLine: string }[] {
  const ps = Bun.spawnSync(
    [
      "powershell",
      "-NoProfile",
      "-Command",
      "@(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.Name -ne 'compute-give.exe' -and $_.CommandLine -and $_.CommandLine.Contains($env:E2E_NEEDLE) } | Select-Object ProcessId,Name,CommandLine) | ConvertTo-Json -Compress",
    ],
    { env: { ...process.env, E2E_NEEDLE: needle } },
  );
  const text = ps.stdout.toString().trim();
  return text ? [].concat(JSON.parse(text)) : [];
}
/** The worker and anything it started in the temp folder. */
const workerProcs = () => procsWith(path.basename(tmp));
const tokenOnAnyCommandLine = () => procsWith(TOKEN).length > 0;

function launch(name: string, events: object[], seconds: number) {
  const script = path.join(tmp, `${name}.json`);
  writeFileSync(script, JSON.stringify([...events, { t: seconds, focus: true }]));
  const tree = path.join(tmp, `${name}-tree.json`);
  const proc = Bun.spawn([exe, "--script", script, "--realtime", "--tree", tree], { env, stdout: "pipe", stderr: "pipe" });
  return { proc, tree };
}

const connected = () => new Promise<void>((res) => (onWorker = res));

// ---- Run 1: pair through the window, worker comes up, Sandbox Wall ON -----------------------------------------------
log(`run 1: ${path.basename(exe)} headless; Allow, type the code, submit`);
let ws = connected();
const one = launch(
  "pair",
  // A second between steps lets each view finish coming in before it is tapped.
  [
    { t: 0.5, key: "allow" },
    { t: 1.5, key: "code-input" },
    { t: 2.0, paste: CODE },
    { t: 2.5, key: "code-submit" },
  ],
  25,
);
let up = false;
one.proc.exited.then(async () => up || fail(`the exe ended before its worker connected: ${await new Response(one.proc.stderr).text()}; hub saw ${seen.join(", ")}`));
await guard(ws, 60_000, "the worker connecting to the hub");
up = true;
const running = workerProcs();
log(`worker tree: ${running.map((p) => `${p.Name}#${p.ProcessId}`).join(", ")}`);
if (!running.some((p) => /worker\.mjs/.test(p.CommandLine))) fail("no worker.mjs process found");
if (tokenOnAnyCommandLine()) fail("the device token is on a command line");
const want = [`--hub ${hubUrl}`, `--device-id ${DEVICE_ID}`, "--name"];
const line = running.find((p) => /worker\.mjs/.test(p.CommandLine))!.CommandLine;
for (const w of want) if (!line.includes(w)) fail(`worker command line lacks "${w}": ${line}`);
const config = readFileSync(path.join(tmp, "state", "config.json"), "utf8");
if (config.includes(TOKEN)) fail("config.json holds the token");
log("token only in the worker's environment: not on any command line, not in config.json");
const code1 = await guard(one.proc.exited, 60_000, "run 1 finishing its script");
const tree = readFileSync(one.tree, "utf8");
const state = tree.match(/"name": "(Allowed · [^"]*|Setting up[^"]*|Not allowed[^"]*)"/)?.[1];
log(`run 1 exited ${code1}; window said: ${state}`);
if (state !== "Allowed · Sandbox Wall ON") fail(`expected "Allowed · Sandbox Wall ON", got ${state}`);
const afterExit = workerProcs();
if (afterExit.length) fail(`left running after the exe exited: ${JSON.stringify(afterExit)}`);
log("exe exited: 0 worker processes left");

// ---- Run 2: launch with the saved pairing, then kill the exe outright ----------------------------------------------
log("run 2: launch with the saved pairing, no input");
ws = connected();
const two = launch("crash", [], 60);
await guard(ws, 60_000, "the worker connecting on launch");
const tree2 = workerProcs();
log(`worker tree: ${tree2.map((p) => `${p.Name}#${p.ProcessId}`).join(", ")}; killing compute-give.exe (TerminateProcess)`);
two.proc.kill(9);
await two.proc.exited;
const left = workerProcs();
if (left.length) fail(`survived the crash: ${JSON.stringify(left)}`);
log("exe killed: 0 worker processes left");

log(`hub saw: ${[...new Set(seen)].join(", ")}`);
hub.stop(true);
rmSync(tmp, { recursive: true, force: true });
log("PASS");
