// Local fleet hub: the real Worker + FleetHub Durable Object + built dashboard under `wrangler dev` on 127.0.0.1:8787, for
// browser proof before a deploy. Access is off and the tokens are fixed dev ones; state persists in .wrangler/dev-hub.
// Usage: bun run dev:hub [--port 8787] [--no-build] [--state <dir>]   then open http://127.0.0.1:8787/?token=dev-admin-token-local
// Mirrors alchemy.run.ts (same main, binding, assets and runWorkerFirst list); never touches the deployed hub.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const args = process.argv.slice(2);
const port = Number(args[args.indexOf("--port") + 1]) || 8787;
// --state <dir>: a throwaway Durable Object store (demo capture, clean screenshots); default persists in .wrangler/dev-hub/state.
const stateArg = args.indexOf("--state") >= 0 ? args[args.indexOf("--state") + 1] : undefined;
export const DEV_ADMIN_TOKEN = "dev-admin-token-local";

const run = (cmd: string, cmdArgs: string[]) => {
  const r = spawnSync(cmd, cmdArgs, { cwd: root, stdio: "inherit", shell: process.platform === "win32" });
  if (r.status !== 0) {
    console.error(`dev-hub: ${cmd} ${cmdArgs.join(" ")} failed (exit ${r.status})`);
    process.exit(r.status ?? 1);
  }
};

if (!args.includes("--no-build")) {
  run("node", ["scripts/bundle-agent.mjs"]);
  run("bunx", ["vite", "build"]);
}

const dir = join(root, ".wrangler", "dev-hub");
mkdirSync(dir, { recursive: true });
const config = {
  name: "compute-fleet-dev",
  main: join(root, "worker", "index.ts"),
  compatibility_date: "2026-08-29",
  assets: {
    directory: join(root, "dist"),
    not_found_handling: "single-page-application",
    run_worker_first: ["/api/*", "/ws/*", "/health", "/admin", "/admin/*", "/basic", "/basic/", "/download/*", "/install.ps1", "/install.sh", "/uninstall.ps1", "/uninstall.sh", "/worker.mjs", "/worker-exec.cs"],
    binding: "ASSETS",
  },
  durable_objects: { bindings: [{ name: "FLEET_HUB", class_name: "FleetHub" }] },
  migrations: [{ tag: "v1", new_classes: ["FleetHub"] }],
  vars: { ADMIN_TOKEN: DEV_ADMIN_TOKEN, JOIN_TOKEN: "dev-join-token-local", CF_ACCESS_DISABLE: "1" },
};
const configPath = join(dir, "wrangler.json");
writeFileSync(configPath, JSON.stringify(config, null, 2));
console.log(`dev-hub: http://127.0.0.1:${port}/?token=${DEV_ADMIN_TOKEN}`);
const child = spawn("bunx", ["wrangler", "dev", "--config", configPath, "--ip", "127.0.0.1", "--port", String(port), "--persist-to", stateArg || join(dir, "state")], {
  cwd: root,
  stdio: "inherit",
  shell: process.platform === "win32",
});
child.on("exit", (code) => process.exit(code ?? 0));
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => child.kill(sig));
