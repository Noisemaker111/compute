// Plan or deploy the compute-fleet hub through Alchemy: `bun run plan`, `bun run deploy` (production), or pass a stage name for a throwaway copy.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join, resolve } from "node:path";

const root = join(import.meta.dirname, "..");
const repoRoot = resolve(root, "..");
const liveGuard = process.env.LIVE_GUARD_SCRIPT || join(os.homedir(), "Projects", "tokens-and-context", "tools", "live-guard.ts");
const args = process.argv.slice(2);
const positional = [];
const hasFlag = (f) => args.includes(f);
const optFlag = (f) => {
  const i = args.indexOf(f);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : "";
};
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--reason") { i++; continue; }
  if (args[i].startsWith("--")) continue;
  positional.push(args[i]);
}
const [action = "plan", stage = "prod"] = positional;
if (!["plan", "deploy", "destroy"].includes(action)) throw new Error(`Unknown action ${action}: use plan, deploy or destroy.`);
if (action === "destroy" && stage === "prod") throw new Error("Refused: taking the live hub down (and every FleetHub record with it) is done by hand, not by this script.");

// The live hub is main, validated through the shared live-guard monotonic deploy gate.
// A branch proves itself on a stage of its own (`bun run deploy <stage>`) or the local hub, and goes live once landed.
let guardChecked = null;
const isRollback = hasFlag("--rollback");
const rollbackReason = optFlag("--reason");
if (action === "deploy" && stage === "prod") {
  const bunBin = process.platform === "win32" ? "bun.exe" : "bun";
  const g = spawnSync(bunBin, [
    liveGuard, "check", "--repo", repoRoot, "--target", "compute/hub-prod",
    "--exact-trunk", "--require-clean",
    ...(hasFlag("--no-fetch") ? ["--no-fetch"] : []),
    ...(isRollback ? ["--rollback", ...(rollbackReason ? ["--reason", rollbackReason] : [])] : []),
    "--json",
  ], { encoding: "utf8", windowsHide: true });
  try { guardChecked = JSON.parse((g.stdout || "").trim()); } catch {}
  if (g.status !== 0 || !guardChecked?.ok) {
    throw new Error((guardChecked?.errors ?? [g.stderr || g.stdout || "live-guard refused deploy"]).join("\n"));
  }
}

// The hub's tokens and address live in ~/.compute-fleet/hub.json (or $COMPUTE_STATE_DIR/hub.json), read by the compute CLI, the VPS copy and alchemy.run.ts.
const stateDir = process.env.COMPUTE_STATE_DIR?.trim() ? resolve(process.env.COMPUTE_STATE_DIR.trim()) : join(os.homedir(), ".compute-fleet");
const configFile = join(stateDir, "hub.json");
mkdirSync(stateDir, { recursive: true });
let cfg = {};
if (existsSync(configFile)) cfg = JSON.parse(readFileSync(configFile, "utf8"));
if (!cfg.adminToken || !cfg.joinToken) {
  cfg.adminToken ||= randomBytes(24).toString("hex");
  cfg.joinToken ||= randomBytes(16).toString("hex");
  writeFileSync(configFile, JSON.stringify(cfg, null, 2), { mode: 0o600 });
}

// Prefer the scoped Alchemy API token (~/.config/cloudflare/alchemy-token, which has Access + DNS + Workers);
// fall back to wrangler's OAuth token only if the scoped token file is absent.
const tokenFile = join(os.homedir(), ".config", "cloudflare", "alchemy-token");
const wrangler = (...args) => {
  const out = spawnSync(process.execPath, [join(root, "node_modules", "wrangler", "bin", "wrangler.js"), ...args], { cwd: root, encoding: "utf8" });
  const start = (out.stdout ?? "").indexOf("{");
  return out.status === 0 && start >= 0 ? JSON.parse(out.stdout.slice(start)) : undefined;
};
const env = { ...process.env };
if (!env.CLOUDFLARE_API_TOKEN && existsSync(tokenFile)) env.CLOUDFLARE_API_TOKEN = readFileSync(tokenFile, "utf8").trim();
if (!env.CLOUDFLARE_API_TOKEN) env.CLOUDFLARE_API_TOKEN = wrangler("auth", "token", "--json")?.token;
if (!env.CLOUDFLARE_ACCOUNT_ID) {
  const accounts = wrangler("whoami", "--json")?.accounts ?? [];
  if (accounts.length > 1) throw new Error(`The Cloudflare login reaches ${accounts.length} accounts: set CLOUDFLARE_ACCOUNT_ID. Nothing was changed.`);
  env.CLOUDFLARE_ACCOUNT_ID = accounts[0]?.id || "";
}
if (!env.CLOUDFLARE_API_TOKEN || !env.CLOUDFLARE_ACCOUNT_ID) throw new Error("No Cloudflare login: run `npx wrangler login` or set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID (or create ~/.config/cloudflare/alchemy-token). Nothing was changed.");

// What goes out is built fresh: the Give app binary (when built), the agent files inlined into the Worker, then the dashboard into dist/.
if (action !== "destroy") {
  const giveExe = join(root, "..", "apps", "compute-give", "target", "release", "compute-give.exe");
  if (existsSync(giveExe)) {
    const dlDir = join(root, "public", "downloads");
    mkdirSync(dlDir, { recursive: true });
    copyFileSync(giveExe, join(dlDir, "compute-give.exe"));
    console.log(`staged ${giveExe} -> public/downloads/compute-give.exe`);
  }
  for (const [cmd, args] of [[process.execPath, [join(root, "scripts", "bundle-agent.mjs")]], [process.platform === "win32" ? "bun.exe" : "bun", ["run", "build"]]]) {
    const built = spawnSync(cmd, args, { cwd: root, stdio: "inherit" });
    if (built.status !== 0) process.exit(built.status ?? 1);
  }
}

// Alchemy's output is shown live and kept, so the deployed address can be saved as the hub's URL.
const cli = join(root, "node_modules", "alchemy", "bin", "cli.js");
const child = spawn(process.execPath, [cli, action, "--stage", stage, "--no-input", ...(action === "plan" ? [] : ["--yes"])], { cwd: root, env, stdio: ["ignore", "pipe", "inherit"] });
let printed = "";
child.stdout.on("data", (chunk) => {
  process.stdout.write(chunk);
  printed += chunk;
});
const code = await new Promise((resolve) => child.on("close", resolve));
if (code !== 0) process.exit(code ?? 1);

// Production's address comes from the stack's `url` output, never a hard-coded one.
if (action === "deploy" && stage === "prod") {
  const url = printed.match(/url\W+(https:\/\/[^\s"'│]+)/)?.[1]?.replace(/\/$/, "");
  if (!url) throw new Error("Deployed, but the stack printed no url output: hub.json keeps its old hubUrl.");
  if (cfg.hubUrl !== url) {
    writeFileSync(configFile, JSON.stringify({ ...cfg, hubUrl: url }, null, 2), { mode: 0o600 });
    console.log(`hubUrl in ${configFile} is now ${url}`);
  }
  if (guardChecked?.candidate) {
    const bunBin = process.platform === "win32" ? "bun.exe" : "bun";
    spawnSync(bunBin, [
      liveGuard, "record", "--repo", repoRoot, "--target", "compute/hub-prod",
      "--commit", guardChecked.candidate, ...(guardChecked.live ? ["--prev", guardChecked.live] : []),
      "--action", isRollback ? "rollback" : "deploy", ...(rollbackReason ? ["--reason", rollbackReason] : []),
    ], { windowsHide: true, stdio: "inherit" });
  }
}
