#!/usr/bin/env bun
// README demo capture: the real flow, start to finish, on a throwaway local hub.
//
//   bun scripts/demo/capture.ts [--out docs/media] [--port 8799] [--no-build]
//
// 1. Starts the real Fleet Hub (wrangler dev, Access off, dev tokens) on a fresh temp Durable Object store.
// 2. Films /basic in headless Edge while it is empty, then mints a real 2-minute pairing code through the hub API.
// 3. Runs the real release compute-give.exe headless (its own --script taps Allow, pastes the code, submits). The app
//    redeems the code, downloads /worker.mjs, starts the sandboxed worker, and the friend PC appears on /basic live.
// 4. Composes each step (app window + hub page + caption) into PNG stills and an animated GIF (ffmpeg).
// App frames before pairing come from the app's own headless scene renderer (`--scene`), the last one is the real
// exe's snapshot after pairing. Nothing touches %LOCALAPPDATA%\ComputeGive, ~/.compute-worker, or the deployed hub.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Page } from "playwright-core";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const FLEET = path.join(ROOT, "compute-fleet");
const EXE = path.join(process.env.CARGO_TARGET_DIR || path.join(ROOT, "apps", "compute-give", "target"), "release", "compute-give.exe");
const args = process.argv.slice(2);
const opt = (k: string, d: string) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const OUT = path.resolve(ROOT, opt("--out", "docs/media"));
const PORT = Number(opt("--port", "8799"));
const HUB = `http://127.0.0.1:${PORT}`;
const TOKEN = "dev-admin-token-local";
const PC_NAME = "My PC";

const t0 = Date.now();
const log = (m: string) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);
function fail(m: string): never {
  console.error(`FAIL: ${m}`);
  cleanup();
  process.exit(1);
}
/** Hang guard around a real event, never a wait in itself. */
function guard<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`${what} never happened (${ms / 1000}s guard)`)), ms))]);
}

if (process.platform !== "win32") fail("compute-give.exe is a Windows app; run this on Windows");
if (!existsSync(EXE)) fail(`build the app first: cd apps/compute-give; COMPUTE_HOOK_OFF=1 cargo build --release (${EXE})`);
const ffmpeg = spawnSync("where", ["ffmpeg"], { encoding: "utf8" }).stdout.split(/\r?\n/)[0]?.trim();
if (!ffmpeg) fail("ffmpeg not on PATH (winget install Gyan.FFmpeg)");

const tmp = mkdtempSync(path.join(os.tmpdir(), "compute-demo-"));
const frames = path.join(tmp, "frames");
mkdirSync(frames, { recursive: true });
mkdirSync(OUT, { recursive: true });
const kids: ChildProcess[] = [];
function cleanup() {
  for (const k of kids) if (k.pid && k.exitCode === null) spawnSync("taskkill", ["/T", "/F", "/PID", String(k.pid)], { stdio: "ignore" });
  try {
    rmSync(tmp, { recursive: true, force: true });
  } catch {}
}
process.on("SIGINT", () => fail("interrupted"));

// ---- 1. The real hub on a throwaway store ---------------------------------------------------------------------------
log(`hub: starting on ${HUB} (state in a temp folder)`);
const hub = spawn("bun", ["scripts/dev-hub.ts", "--port", String(PORT), "--state", path.join(tmp, "state"), ...(args.includes("--no-build") ? ["--no-build"] : [])], {
  cwd: FLEET,
  stdio: ["ignore", "pipe", "pipe"],
});
kids.push(hub);
let hubLog = "";
const hubReady = new Promise<void>((res, rej) => {
  const on = (b: Buffer) => {
    hubLog += b.toString();
    if (/Ready on http/i.test(hubLog)) res();
  };
  hub.stdout!.on("data", on);
  hub.stderr!.on("data", on);
  hub.on("exit", (c) => rej(new Error(`hub exited ${c}: ${hubLog.slice(-600)}`)));
});
await guard(hubReady, 240_000, "the dev hub listening").catch((e) => fail(String(e.message)));
log("hub: ready");

const api = (p: string, init: RequestInit = {}) =>
  fetch(`${HUB}${p}`, { ...init, headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", ...(init.headers || {}) } });

// ---- 2. Film the hub page --------------------------------------------------------------------------------------------
const browser = await chromium.launch({ channel: "msedge", headless: true });
const ctx = await browser.newContext({ viewport: { width: 960, height: 640 }, deviceScaleFactor: 1 });
const page = await ctx.newPage();
await page.goto(`${HUB}/basic?token=${TOKEN}`);
await page.waitForSelector("#empty-state:not(.hidden)", { timeout: 30_000 }).catch(() => fail("the empty fleet never showed on /basic"));
const shot = async (p: Page, name: string) => {
  const file = path.join(tmp, `${name}.png`);
  await p.screenshot({ path: file });
  return file;
};
const hubEmpty = await shot(page, "hub-empty");
log("hub page: empty fleet filmed");

// ---- 3. Real app frames: each run is the release exe driven by its own --script, snapped at the end -----------------
const appEnv = {
  ...process.env,
  COMPUTERNAME: PC_NAME,
  COMPUTE_HUB_URL: HUB,
  COMPUTE_GIVE_PAIRING: path.join(tmp, "home", "pairing.dpapi"),
  COMPUTE_GIVE_CONFIG: path.join(tmp, "state-worker", "config.json"),
  COMPUTE_HOOK_OFF: "1",
};
function runApp(name: string, events: object[], endSecs: number) {
  const script = path.join(tmp, `${name}.json`);
  writeFileSync(script, JSON.stringify([...events, { t: endSecs, focus: true }]));
  const snap = path.join(tmp, `app-${name}.png`);
  const tree = path.join(tmp, `${name}-tree.json`);
  const proc = spawn(EXE, ["--script", script, "--realtime", "--tree", tree, "--snap", snap, "--size", "420x640"], { env: appEnv, stdio: "ignore", windowsHide: true });
  kids.push(proc);
  const done = guard(new Promise<void>((res) => proc.on("exit", () => res())), endSecs * 1000 + 60_000, `compute-give.exe run "${name}"`).then(() => {
    if (!existsSync(snap)) fail(`run "${name}" wrote no snapshot`);
    return { snap, tree: existsSync(tree) ? readFileSync(tree, "utf8") : "" };
  });
  return { proc, done };
}
const appUnpaired = (await runApp("unpaired", [], 1.5).done.catch((e) => fail(e.message))).snap;
log("app: real first-run screen snapped");

// ---- 4. The real pairing ---------------------------------------------------------------------------------------------
const mint = await api("/api/pair/mint", { method: "POST", body: "{}" });
if (!mint.ok) fail(`mint ${mint.status}: ${await mint.text()}`);
const { code } = (await mint.json()) as { code: string };
log(`minted a real pairing code (${code.length} digits)`);
const typing = [{ t: 0.5, key: "allow" }, { t: 1.5, key: "code-input" }, { t: 2.0, paste: code }];
// The code typed in but not sent yet (no submit, so the single-use code stays unspent).
const appCode = (await runApp("code", typing, 2.8).done.catch((e) => fail(e.message))).snap;
log("app: real code-entry screen snapped");

log("compute-give.exe: Allow -> code -> submit, against the local hub");
const pairing = runApp("paired", [...typing, { t: 2.5, key: "code-submit" }], 40);

// The PC appearing on the hub page is the event we film.
const hubFrames: string[] = [];
await page
  .waitForFunction(() => document.querySelectorAll("#node-grid > *").length > 0, null, { timeout: 90_000, polling: 250 })
  .catch(() => fail(`the PC never appeared on /basic; hub log tail: ${hubLog.slice(-400)}`));
log("hub page: PC appeared");
hubFrames.push(await shot(page, "hub-join-0"));
// Live telemetry: a few frames as real samples arrive (each waits for the card text to change).
for (let i = 1; i <= 5; i++) {
  const before = await page.locator("#node-grid").innerText();
  await page
    .waitForFunction((b) => (document.querySelector("#node-grid") as HTMLElement).innerText !== b, before, { timeout: 15_000, polling: 250 })
    .catch(() => {});
  hubFrames.push(await shot(page, `hub-join-${i}`));
}
const paired = await pairing.done.catch((e) => fail(e.message));
const state = paired.tree.match(/"name": "(Allowed · [^"]*)"/)?.[1];
log(`app said: ${state ?? "(no state)"}`);
if (!state?.startsWith("Allowed")) fail("the app did not reach Allowed");
const appDone = paired.snap;

// Revoke so the demo leaves no paired device behind (the store is deleted anyway).
const devices = (await (await api("/api/pair/devices")).json().catch(() => ({}))) as { devices?: { deviceId: string }[] };
for (const d of devices.devices ?? []) await api("/api/pair/revoke", { method: "POST", body: JSON.stringify({ deviceId: d.deviceId }) });

// ---- 5. Compose stills + GIF -----------------------------------------------------------------------------------------
const b64 = (f: string) => `data:image/png;base64,${readFileSync(f).toString("base64")}`;
const stage = await ctx.newPage();
await stage.setViewportSize({ width: 1440, height: 780 });
async function compose(name: string, step: string, caption: string, appImg: string, hubImg: string): Promise<string> {
  await stage.setContent(`<!doctype html><html><body style="margin:0;background:#eef1f5;font:600 26px system-ui,Segoe UI,sans-serif;color:#111">
  <div style="height:84px;display:flex;align-items:center;gap:16px;padding:0 40px">
    <span style="background:#111;color:#fff;border-radius:999px;padding:6px 16px;font-size:20px">${step}</span><span>${caption}</span></div>
  <div style="display:flex;gap:24px;padding:0 40px;align-items:flex-start">
    <figure style="margin:0;text-align:center"><img src="${b64(appImg)}" style="width:400px;border-radius:14px;box-shadow:0 8px 30px #0002;background:#fff"/>
      <figcaption style="font-size:17px;color:#555;margin-top:10px">Your PC · compute-give.exe</figcaption></figure>
    <div style="font-size:44px;color:#9aa3af;align-self:center">→</div>
    <figure style="margin:0;text-align:center"><img src="${b64(hubImg)}" style="width:880px;border-radius:14px;box-shadow:0 8px 30px #0002"/>
      <figcaption style="font-size:17px;color:#555;margin-top:10px">Your host · /basic</figcaption></figure>
  </div></body></html>`);
  const file = path.join(frames, `${name}.png`);
  await stage.screenshot({ path: file });
  return file;
}
type Frame = { file: string; secs: number };
const seq: Frame[] = [
  { file: await compose("01", "1", "Run the app on your PC. Nothing is sent until you allow it", appUnpaired, hubEmpty), secs: 2.6 },
  { file: await compose("02", "2", "Enter the 2-minute code from your host", appCode, hubEmpty), secs: 2.2 },
];
// One stage page, so frames compose one after another.
for (let i = 0; i < hubFrames.length; i++) {
  seq.push({ file: await compose(`03-${i}`, "3", "Your PC streams its live stats to your host", appDone, hubFrames[i]), secs: i === hubFrames.length - 1 ? 3 : 0.9 });
}
await browser.close();

const list = path.join(tmp, "frames.txt");
writeFileSync(list, seq.map((f) => `file '${f.file.replace(/\\/g, "/")}'\nduration ${f.secs}`).join("\n") + `\nfile '${seq.at(-1)!.file.replace(/\\/g, "/")}'\n`);
const gif = path.join(OUT, "demo.gif");
const vf = "fps=10,scale=1100:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4";
const ff = spawnSync(ffmpeg, ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", list, "-vf", vf, "-loop", "0", gif], { encoding: "utf8" });
if (ff.status !== 0) fail(`ffmpeg: ${ff.stderr}`);

// Stills for the README.
const copy = (from: string, to: string) => writeFileSync(path.join(OUT, to), readFileSync(from));
copy(hubFrames.at(-1)!, "hub-basic.png");
copy(appUnpaired, "app-allow.png");
copy(appDone, "app-allowed.png");
const kb = (f: string) => `${Math.round(readFileSync(path.join(OUT, f)).length / 1024)} KB`;
log(`wrote ${path.relative(ROOT, gif)} (${kb("demo.gif")}), hub-basic.png, app-allow.png, app-allowed.png (code-entry frame ${path.basename(appCode)} is in the GIF only)`);
cleanup();
process.exit(0);
