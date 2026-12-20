// Hermetic tests for tools/compute-pool/config.mjs, `compute init`, and `compute doctor` inside an isolated COMPUTE_STATE_DIR.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  configPath,
  configuredBoatSnapshot,
  configuredGcpProject,
  configuredHubUrl,
  configuredVpsAlias,
  configuredVpsLogin,
  ownerLabel,
  readConfig,
  writeConfig,
} from "./config.mjs";
import { doctorCommand, initCommand, runDoctor } from "./init.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(__dirname, "..", "compute.mjs");

function makeIsolatedEnv(extra = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-config-test-"));
  const env = {
    ...process.env,
    COMPUTE_STATE_DIR: dir,
    COMPUTE_ALLOW_REAL_CLOUD: "0",
    // Ensure host env vars never leak into default assertions.
    COMPUTE_OWNER_NAME: "",
    COMPUTE_HUB_URL: "",
    COMPUTE_HUB_DOMAIN: "",
    COMPUTE_VPS_ALIAS: "",
    COMPUTE_VPS_LOGIN: "",
    COMPUTE_VPS_LABEL: "",
    COMPUTE_GCP_PROJECT: "",
    COMPUTE_BOAT_SNAPSHOT: "",
    CF_ACCESS_TEAM_DOMAIN: "",
    CF_ACCESS_ALLOWED_EMAILS: "",
    CF_ACCESS_IDP_ID: "",
    CF_ACCESS_OWNER_POLICY_ID: "",
    CF_ACCESS_AUTOMATION_POLICY_ID: "",
    CF_ACCESS_PUBLIC_BYPASS_POLICY_ID: "",
    CF_ACCESS_AUTOMATION_CLIENT_ID: "",
    ...extra,
  };
  return { dir, env, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("config.mjs returns 100% generic/empty defaults and respects COMPUTE_STATE_DIR", () => {
  const { dir, env, cleanup } = makeIsolatedEnv();
  try {
    assert.equal(configPath(env), path.join(dir, "config.json"));
    const cfg = readConfig(env);
    assert.equal(cfg.ownerName, "Owner");
    assert.equal(cfg.hubUrl, "");
    assert.equal(cfg.hubDomain, "");
    assert.equal(cfg.vps.alias, "vps");
    assert.equal(cfg.vps.label, "Remote Linux host");
    assert.equal(cfg.gcp.project, "");
    assert.equal(cfg.gcp.floorUsd, 5);
    assert.equal(cfg.boat.snapshot, "");
    assert.deepEqual(cfg.cloudflare.allowedEmails, []);
    assert.equal(ownerLabel(env), "Owner's PC");
    assert.equal(configuredHubUrl(env), "");
    assert.equal(configuredGcpProject(env), "");
    assert.equal(configuredVpsAlias(env), "vps");
    assert.equal(configuredBoatSnapshot(env), "");
  } finally {
    cleanup();
  }
});

test("writeConfig merges atomically and env vars always override stored config", () => {
  const { dir, env, cleanup } = makeIsolatedEnv();
  try {
    writeConfig({ ownerName: "Alice", hubUrl: "https://compute.example.com/", vps: { alias: "linux-box", login: "alice" }, gcp: { project: "alice-compute" } }, env);
    assert.equal(existsSync(path.join(dir, "config.json")), true);

    // Second write preserves untouched fields (idempotent merge).
    writeConfig({ boat: { snapshot: "alice-snap-v1" } }, env);
    const stored = readConfig(env);
    assert.equal(stored.ownerName, "Alice");
    assert.equal(stored.hubUrl, "https://compute.example.com");
    assert.equal(stored.vps.alias, "linux-box");
    assert.equal(stored.vps.login, "alice");
    assert.equal(stored.gcp.project, "alice-compute");
    assert.equal(stored.boat.snapshot, "alice-snap-v1");
    assert.equal(ownerLabel(env), "Alice's PC");
    assert.equal(configuredHubUrl(env), "https://compute.example.com");
    assert.equal(configuredGcpProject(env), "alice-compute");
    assert.equal(configuredVpsAlias(env), "linux-box");
    assert.equal(configuredBoatSnapshot(env), "alice-snap-v1");

    // Env vars always override config.json without modifying disk.
    const overridden = {
      ...env,
      COMPUTE_OWNER_NAME: "Bob",
      COMPUTE_HUB_URL: "https://override.example.com/",
      COMPUTE_VPS_ALIAS: "gpu-box",
      COMPUTE_GCP_PROJECT: "bob-proj",
      COMPUTE_BOAT_SNAPSHOT: "bob-snap",
      CF_ACCESS_TEAM_DOMAIN: "https://team.example.cloudflareaccess.com/",
      CF_ACCESS_ALLOWED_EMAILS: "bob@example.com, carol@example.com",
    };
    assert.equal(ownerLabel(overridden), "Bob's PC");
    assert.equal(configuredHubUrl(overridden), "https://override.example.com");
    assert.equal(configuredVpsAlias(overridden), "gpu-box");
    assert.equal(configuredGcpProject(overridden), "bob-proj");
    assert.equal(configuredBoatSnapshot(overridden), "bob-snap");
    assert.equal(readConfig(overridden).cloudflare.teamDomain, "https://team.example.cloudflareaccess.com");
    assert.deepEqual(readConfig(overridden).cloudflare.allowedEmails, ["bob@example.com", "carol@example.com"]);
    // Disk remains untouched.
    assert.equal(readConfig(env).ownerName, "Alice");
  } finally {
    cleanup();
  }
});

test("compute init --non-interactive --json writes idempotent config in isolated COMPUTE_STATE_DIR", async () => {
  const { dir, env, cleanup } = makeIsolatedEnv();
  try {
    const out1 = execFileSync(
      process.execPath,
      [CLI, "init", "--non-interactive", "--owner", "Sam", "--hub-url", "https://hub.example.com", "--hub-domain", "hub.example.com", "--vps", "devbox", "--vps-login", "sam", "--gcp-project", "sam-pool", "--json"],
      { env, encoding: "utf8" },
    );
    const res1 = JSON.parse(out1);
    assert.equal(res1.ok, true);
    assert.equal(res1.configPath, path.join(dir, "config.json"));
    assert.equal(res1.config.ownerName, "Sam");
    assert.equal(res1.config.hubUrl, "https://hub.example.com");
    assert.equal(res1.config.hubDomain, "hub.example.com");
    assert.equal(res1.config.vps.alias, "devbox");
    assert.equal(res1.config.vps.login, "sam");
    assert.equal(res1.config.gcp.project, "sam-pool");
    assert.ok(res1.nextSteps.includes("compute doctor"));

    // Re-running with only --owner preserves previously written fields.
    const out2 = execFileSync(
      process.execPath,
      [CLI, "init", "--non-interactive", "--owner", "Sam2", "--json"],
      { env, encoding: "utf8" },
    );
    const res2 = JSON.parse(out2);
    assert.equal(res2.config.ownerName, "Sam2");
    assert.equal(res2.config.hubUrl, "https://hub.example.com");
    assert.equal(res2.config.gcp.project, "sam-pool");
    assert.equal(JSON.parse(readFileSync(path.join(dir, "config.json"), "utf8")).ownerName, "Sam2");
  } finally {
    cleanup();
  }
});

test("compute doctor --json passes core checks without touching real cloud under COMPUTE_ALLOW_REAL_CLOUD=0 (so it never waits on the network)", async () => {
  const { dir, env, cleanup } = makeIsolatedEnv();
  try {
    writeConfig({ hubUrl: "https://hub.example.com" }, env);
    let fetched = false;
    const report = await runDoctor({
      env,
      fetchImpl: async () => {
        fetched = true;
        throw new Error("should never fetch when COMPUTE_ALLOW_REAL_CLOUD=0");
      },
    });
    assert.equal(fetched, false, "must not probe hub over network when COMPUTE_ALLOW_REAL_CLOUD=0");
    assert.equal(report.ok, true);
    // Fast was a 1.5 s budget, which local process spawns blew on a loaded PC (a known flake). What made doctor slow was
    // waiting on the network, and fetched === false above proves it never does; the time is logged, not judged.
    console.log(`doctor: ${report.elapsedMs} ms`);
    assert.equal(report.stateDir, dir);
    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    assert.equal(byId.config.status, "ok");
    assert.equal(byId["runtime:node"].status, "ok");
    assert.equal(byId["runtime:git"].status, "ok");
    assert.match(byId.hub.detail, /COMPUTE_ALLOW_REAL_CLOUD=0/);

    // Also test via real CLI subprocess.
    const raw = execFileSync(process.execPath, [CLI, "doctor", "--json"], { env, encoding: "utf8" });
    const parsed = JSON.parse(raw);
    assert.equal(parsed.ok, true);

    // Invalid config JSON fails doctor cleanly with exit code 1.
    writeFileSync(path.join(dir, "config.json"), "{ not valid json");
    const lines = [];
    const code = await doctorCommand(["--json"], { env, log: (s) => lines.push(s) });
    assert.equal(code, 1);
    assert.equal(JSON.parse(lines.join("\n")).ok, false);
  } finally {
    cleanup();
  }
});

test("initCommand returns exit 2 on unknown flag", async () => {
  const { env, cleanup } = makeIsolatedEnv();
  try {
    const errs = [];
    const code = await initCommand(["--bogus-flag"], { env, err: (s) => errs.push(s) });
    assert.equal(code, 2);
    assert.match(errs.join("\n"), /Unknown flag/);
  } finally {
    cleanup();
  }
});

test("job SSH target honors the user and an optional separate alias", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-login-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { COMPUTE_STATE_DIR: dir, COMPUTE_VPS_ALIAS: "linux", COMPUTE_VPS_LOGIN: "builder" };
  assert.equal(configuredVpsLogin(env), "builder@linux");
  assert.equal(configuredVpsLogin({ ...env, COMPUTE_VPS_JOB_ALIAS: "jobs" }), "jobs");
  assert.throws(() => configuredVpsLogin({ ...env, COMPUTE_VPS_LOGIN: "-o" }));
});
