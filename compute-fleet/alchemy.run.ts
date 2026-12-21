// The compute-fleet hub on Cloudflare (Worker + dashboard + FleetHub Durable Object), declared once: `bun run plan` / `bun run deploy`.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as AdoptPolicy from "alchemy/AdoptPolicy";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import { Effect, Redacted } from "effect";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import { join, resolve } from "node:path";
import { hasAccessAppsConfig, loadCfAuth, ownerAuth, publicBypassApp, type CfAuthConfig } from "./shared/cf-auth";
import { parseMachineRoles } from "./shared/machine-roles";

function stateDir(): string {
  const raw = process.env.COMPUTE_STATE_DIR?.trim();
  return raw ? resolve(raw) : join(os.homedir(), ".compute-fleet");
}

function readUserConfig(): { hubDomain?: string; cloudflare?: Partial<CfAuthConfig> } {
  const file = join(stateDir(), "config.json");
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, "utf8")) as { hubDomain?: string; cloudflare?: Partial<CfAuthConfig> };
  } catch {
    return {};
  }
}

const USER_CONFIG = readUserConfig();

// The owner's real machine names stay in the untracked machines.json; the hub gets only its `roles` (role -> name) so it
// can tag the game host's fleet node and read guard-policy keys written with a real name. Absent file: role names only.
function readMachineRoles(): string | null {
  const file = process.env.COMPUTE_MACHINES_FILE?.trim() || join(stateDir(), "machines.json");
  if (!existsSync(file)) return null;
  try {
    const roles = parseMachineRoles((JSON.parse(readFileSync(file, "utf8")) as { roles?: unknown }).roles);
    return Object.keys(roles).length ? JSON.stringify(roles) : null;
  } catch {
    return null;
  }
}
const MACHINE_ROLES = readMachineRoles();
const HUB_DOMAIN = (process.env.COMPUTE_HUB_DOMAIN || USER_CONFIG.hubDomain || "")
  .trim()
  .replace(/^https?:\/\//i, "")
  .replace(/\/.*$/, "");
const CF_AUTH = loadCfAuth(process.env, USER_CONFIG.cloudflare);

// Paths the owner's Access login guards when custom-domain Access is enabled. The dashboard shell (/ and its assets) is
// public so guests see Give/View; it holds no data. Every admin API is also checked inside the Worker (Access JWT or
// ADMIN_TOKEN), so a gap here fails closed, never open.
const PROTECTED_PATHS = ["/admin", "/api", "/ws", "/health"] as const;

// Narrow hostname+path bypasses (a longer path wins over PROTECTED_PATHS): bootstrap scripts (zero secrets), the worker
// socket (JOIN_TOKEN or a per-machine invite token, checked in FleetHub), and the guest Give/View routes (6-digit codes,
// rate-limited; view sessions and owner tokens checked in FleetHub).
const PUBLIC_BYPASS_PATHS = [
  { id: "BypassInstallPs1", path: "/install.ps1", name: "Compute Fleet: install.ps1" },
  { id: "BypassInstallSh", path: "/install.sh", name: "Compute Fleet: install.sh" },
  { id: "BypassUninstallPs1", path: "/uninstall.ps1", name: "Compute Fleet: uninstall.ps1" },
  { id: "BypassUninstallSh", path: "/uninstall.sh", name: "Compute Fleet: uninstall.sh" },
  { id: "BypassWorkerMjs", path: "/worker.mjs", name: "Compute Fleet: worker.mjs" },
  { id: "BypassWorkerExecCs", path: "/worker-exec.cs", name: "Compute Fleet: worker-exec.cs" },
  { id: "BypassWsWorker", path: "/ws/worker", name: "Compute Fleet: worker WebSocket" },
  // A job's place uploads its run bundle with a per-job token (checked in FleetHub, worker/runs.ts).
  { id: "BypassApiRunUpload", path: "/api/run-upload", name: "Compute Fleet: run bundle upload" },
  { id: "BypassApiMe", path: "/api/me", name: "Compute Fleet: who am I" },
  { id: "BypassApiGive", path: "/api/give", name: "Compute Fleet: Give code" },
  { id: "BypassApiView", path: "/api/view", name: "Compute Fleet: View code" },
  { id: "BypassApiOwner", path: "/api/owner", name: "Compute Fleet: worker owner token" },
  // "Allow resource usage" pairing: redeem (2-minute code, rate-limited, 3-strike burn) and revoke (device token, or
  // owner's Access JWT checked by the Worker). /api/pair/mint and /api/pair/devices stay behind HubAccess.
  { id: "BypassApiPairRedeem", path: "/api/pair/redeem", name: "Compute Fleet: pair redeem" },
  { id: "BypassApiPairRevoke", path: "/api/pair/revoke", name: "Compute Fleet: pair revoke" },
  // Covers /download/compute-give.exe (anyone may download and inspect the app; nothing connects without a code)
  // and /download/give (one-time ticket).
  { id: "BypassDownload", path: "/download", name: "Compute Fleet: Give download" },
] as const;

// The hub's two tokens: the admin token (compute CLI, dashboard) and the join token (worker agents).
// They live in ~/.compute-fleet/hub.json, which `bun run deploy` creates on first run; env wins for CI.
const HUB_CONFIG = join(stateDir(), "hub.json");

function hubToken(envName: string, key: "adminToken" | "joinToken"): Effect.Effect<Redacted.Redacted<string>> {
  return Effect.sync(() => {
    const fromEnv = process.env[envName]?.trim();
    if (fromEnv) return Redacted.make(fromEnv);
    const cfg = existsSync(HUB_CONFIG) ? JSON.parse(readFileSync(HUB_CONFIG, "utf8")) : {};
    const value = typeof cfg[key] === "string" ? cfg[key].trim() : "";
    if (value.length >= 16) return Redacted.make(value);
    throw new Error(`No ${key}: set ${envName} or run \`bun run deploy\`, which creates ${HUB_CONFIG}. Nothing was changed.`);
  });
}

export default Alchemy.Stack(
  "ComputeFleet",
  {
    providers: Cloudflare.providers(),
    // State lives in the account so any machine deploys the same hub. The account comes from
    // CLOUDFLARE_ACCOUNT_ID, which scripts/deploy.mjs resolves from the Cloudflare login.
    state: Cloudflare.state({ workerName: "compute-fleet-state", accountId: process.env.CLOUDFLARE_ACCOUNT_ID }),
  },
  Effect.gen(function* computeFleet() {
    const stage = yield* Alchemy.Stage;
    const live = stage === "prod";
    const useCustomDomain = live && Boolean(HUB_DOMAIN);
    const useAccess = useCustomDomain && hasAccessAppsConfig(CF_AUTH);

    // Optional owner Access app (Google allow-list + automation service token) over PROTECTED_PATHS only; created first so
    // its `aud` flows into the Worker's env for JWKS verification (ctx.access is undefined on Static Assets Workers).
    // When hubDomain or Access policy IDs are omitted (default self-hosted deploy), deploys cleanly on workers.dev with
    // CF_ACCESS_DISABLE="1" and ADMIN_TOKEN / JOIN_TOKEN auth.
    const hubAccess = useAccess
      ? yield* Cloudflare.Access.Application("HubAccess", {
          type: "self_hosted",
          domain: `${HUB_DOMAIN}/admin`,
          destinations: PROTECTED_PATHS.map((path) => ({ type: "public" as const, uri: `${HUB_DOMAIN}${path}` })),
          ...ownerAuth(CF_AUTH, { allowAutomation: true, name: "Compute Fleet" }),
        }).pipe(RemovalPolicy.retain(live))
      : undefined;

    if (useAccess) {
      for (const entry of PUBLIC_BYPASS_PATHS) {
        yield* Cloudflare.Access.Application(
          entry.id,
          publicBypassApp(CF_AUTH, `${HUB_DOMAIN}${entry.path}`, entry.name),
        );
      }
    }

    const hub = yield* Cloudflare.Worker("Hub", {
      // Same script name as the hub wrangler deployed, so FleetHub keeps its stored nodes.
      name: live ? "compute-fleet" : `compute-fleet-${stage}`,
      main: join(import.meta.dirname, "worker", "index.ts"),
      domain: useCustomDomain ? HUB_DOMAIN : undefined,
      workersDev: useCustomDomain ? false : true,
      // No Worker-level `access`: it would put owner login in front of every path, guests' Give/View page included.
      // HubAccess above guards the private paths and the Worker re-checks every admin API itself.
      // The dashboard (vite build -> dist/) is served by Cloudflare; the API, sockets and installers reach the script.
      assets: {
        directory: join(import.meta.dirname, "dist"),
        notFoundHandling: "single-page-application",
        runWorkerFirst: ["/api/*", "/ws/*", "/health", "/admin", "/admin/*", "/basic", "/basic/", "/download/*", "/install.ps1", "/install.sh", "/uninstall.ps1", "/uninstall.sh", "/worker.mjs", "/worker-exec.cs"],
      },
      compatibility: { date: "2026-08-29" },
      // Immediate DO rollover: worker agents & lease sockets stay open 24/7 (never hibernate), and hub.mjs / workers
      // auto-reconnect and re-take leases in <1 s, so deferred mode would pin FleetHub on old code indefinitely.
      codeUpdateStrategy: { mode: "immediate" },
      observability: { enabled: true },
      env: {
        // Binding and class names match the wrangler deploy, so adoption reuses the SQLite namespace.
        FLEET_HUB: Cloudflare.DurableObject("FleetHub", { className: "FleetHub" }),
        ADMIN_TOKEN: yield* hubToken("COMPUTE_FLEET_ADMIN_TOKEN", "adminToken"),
        JOIN_TOKEN: yield* hubToken("COMPUTE_FLEET_JOIN_TOKEN", "joinToken"),
        ...(MACHINE_ROLES ? { MACHINE_ROLES } : {}),
        ...(hubAccess
          ? {
              CF_ACCESS_AUD: hubAccess.aud,
              CF_ACCESS_TEAM_DOMAIN: CF_AUTH.teamDomain,
              ...(CF_AUTH.allowedEmails.length ? { CF_ACCESS_ALLOWED_EMAILS: CF_AUTH.allowedEmails.join(",") } : {}),
              ...(CF_AUTH.automationClientId ? { CF_ACCESS_AUTOMATION_CLIENT_ID: CF_AUTH.automationClientId } : {}),
            }
          : { CF_ACCESS_DISABLE: "1" }),
      },
      // Deleting the live Worker deletes every FleetHub object, so prod outlives a destroy or a rename;
      // the first prod deploy takes over the Worker wrangler made (it carries no Alchemy tags).
    }).pipe(RemovalPolicy.retain(live), AdoptPolicy.adopt(live));
    return { url: hub.url, ...(hubAccess ? { accessAud: hubAccess.aud } : {}) };
  }),
);
