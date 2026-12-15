// Plan or deploy the compute-fleet hub through Alchemy: `bun run plan`, `bun run deploy` (production), or pass a stage name for a throwaway copy.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join, resolve } from "node:path";

const root = join(import.meta.dirname, "..");
const [action = "plan", stage = "prod"] = process.argv.slice(2);
if (!["plan", "deploy", "destroy"].includes(action)) throw new Error(`Unknown action ${action}: use plan, deploy or destroy.`);
if (action === "destroy" && stage === "prod") throw new Error("Refused: taking the live hub down (and every FleetHub record with it) is done by hand, not by this script.");

// The live hub is main, exactly. A deploy replaces the whole Worker and its Access apps, so a branch that lacked another
// branch's routes took them away (Dec 14: S3b's deploy dropped S2b's /api/runs and its Access bypass; VMs got 302s).
// A branch proves itself on a stage of its own (`bun run deploy <stage>`) or the local hub, and goes live once landed.
if (action === "deploy" && stage === "prod") {
  const git = (...a) => spawnSync("git", a, { cwd: root, encoding: "utf8" });
  if (git("fetch", "-q", "origin", "main").status !== 0) throw new Error("Could not fetch origin/main to compare with; nothing was deployed.");
  const head = git("rev-parse", "HEAD").stdout.trim();
  const main = git("rev-parse", "origin/main").stdout.trim();
  const dirty = git("status", "--porcelain", "--untracked-files=no").stdout.trim();
  if (head !== main || dirty)
    throw new Error(
      `The live hub deploys from origin/main exactly (${main.slice(0, 7)}); this tree is ${head.slice(0, 7)}${dirty ? " with uncommitted changes" : ""}. ` +
        "Land it on main first, or prove it on a stage: bun run deploy <stage>. Nothing was deployed.",
    );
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
}
