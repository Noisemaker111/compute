// Tests for Layer-0 hermetic state isolation (COMPUTE_STATE_DIR) and fail-closed cloud blocker (COMPUTE_ALLOW_REAL_CLOUD=0).
import "./test-env.mjs";
import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { rmTree } from "./fixtures/settle.mjs";
import { pathToFileURL } from "node:url";
import {
  assertCloudAllowed,
  computeStateDir,
  isRealCloudBlocked,
  RealCloudBlockedError,
  statePath,
} from "./state-dir.mjs";
import {
  activeGcpCpuImage,
  deleteVmDetached,
  gcpConfigFile,
  gcpPricesFile,
  gcpStatusFile,
  gcloudRun,
  listVms,
  loadGcpConfig,
  saveGcpConfig,
} from "./gcp.mjs";
import { boatRun, boatWarmStateFile, deleteSandboxDetached, readBilling } from "./boat.mjs";
import { colabRun, startSession, stopSession } from "./colab.mjs";
import { cloudflareCacheFile } from "./cost.mjs";
import { decisionsFile } from "./decisions.mjs";
import { capsFile } from "./history.mjs";
import { resolveHostsFile } from "./hosts.ts";
import { hubConfigFile, loadHubConfig } from "./hub.mjs";
import { waitSshReady } from "./job.mjs";
import { historyFile, ledgerFile, usageFile } from "./ledger.mjs";
import { provenFile } from "./proven.mjs";
import { remoteScript, runOverSsh, windowsBash } from "./remote.mjs";
import { createMuxDaemon, defaultInfoFile, defaultSpawnRelay } from "./ssh-mux.mjs";
import { bakeBoat, bakeGcp, boatExec, gcpSshExec, sshExec } from "./toolchains.ts";

const HOME_FLEET = path.join(os.homedir(), ".compute-fleet");

function withTempState(t) {
  const prevDir = process.env.COMPUTE_STATE_DIR;
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-state-test-"));
  process.env.COMPUTE_STATE_DIR = dir;
  t.after(() => {
    if (prevDir === undefined) delete process.env.COMPUTE_STATE_DIR;
    else process.env.COMPUTE_STATE_DIR = prevDir;
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test("test-env.mjs isolates COMPUTE_STATE_DIR away from ~/.compute-fleet and sets COMPUTE_ALLOW_REAL_CLOUD=0", () => {
  assert.notEqual(path.resolve(computeStateDir()), path.resolve(HOME_FLEET));
  assert.equal(process.env.COMPUTE_ALLOW_REAL_CLOUD, "0");
  assert.equal(isRealCloudBlocked(), true);
});

test("computeStateDir and statePath follow COMPUTE_STATE_DIR dynamically across every pool module", (t) => {
  const dirA = withTempState(t);
  assert.equal(computeStateDir(), path.resolve(dirA));
  assert.equal(statePath("gcp.json"), path.join(dirA, "gcp.json"));

  // Every module's path helper resolves under dirA, never ~/.compute-fleet.
  const checkUnder = (dir) => {
    for (const p of [
      gcpConfigFile(),
      gcpPricesFile(),
      gcpStatusFile(),
      boatWarmStateFile(),
      hubConfigFile(),
      capsFile(),
      decisionsFile(),
      ledgerFile(),
      historyFile(),
      usageFile(),
      provenFile(),
      defaultInfoFile(),
      cloudflareCacheFile(),
      resolveHostsFile(),
    ]) {
      assert.ok(p.startsWith(dir), `expected ${p} to start with ${dir}`);
      assert.ok(!p.startsWith(HOME_FLEET), `leaked live ~/.compute-fleet path: ${p}`);
    }
  };
  checkUnder(dirA);

  // Empty temp state dir means no gcp.json (stock image) and no hub.json.
  assert.equal(loadGcpConfig().recorded, false);
  assert.equal(activeGcpCpuImage(), null);
  assert.equal(loadHubConfig(), null);

  // Writing gcp.json and hub.json into dirA is visible immediately via dynamic lookup.
  saveGcpConfig({ cpuImage: "compute-dev-test-v1" });
  assert.equal(existsSync(path.join(dirA, "gcp.json")), true);
  assert.equal(activeGcpCpuImage(), "compute-dev-test-v1");
  writeFileSync(path.join(dirA, "hub.json"), JSON.stringify({ hubUrl: "http://127.0.0.1:8787", adminToken: "tok-a" }));
  assert.equal(loadHubConfig()?.adminToken, "tok-a");

  // Switching COMPUTE_STATE_DIR at runtime immediately switches every helper to dirB.
  const dirB = mkdtempSync(path.join(os.tmpdir(), "compute-state-test-b-"));
  t.after(() => rmSync(dirB, { recursive: true, force: true }));
  process.env.COMPUTE_STATE_DIR = dirB;
  checkUnder(dirB);
  assert.equal(activeGcpCpuImage(), null);
  assert.equal(loadHubConfig(), null);

  // Unset COMPUTE_STATE_DIR falls back to ~/.compute-fleet.
  assert.equal(computeStateDir({}), HOME_FLEET);
  assert.equal(computeStateDir({ COMPUTE_STATE_DIR: "   " }), HOME_FLEET);
});

test("per-file env overrides keep higher precedence than COMPUTE_STATE_DIR", (t) => {
  const dir = withTempState(t);
  const overrides = [
    ["COMPUTE_CAPS_FILE", () => capsFile()],
    ["COMPUTE_BOAT_WARM_FILE", () => boatWarmStateFile()],
    ["COMPUTE_HOSTS_FILE", () => resolveHostsFile()],
    ["COMPUTE_GCP_CONFIG", () => gcpConfigFile()],
    ["COMPUTE_GCP_STATUS_FILE", () => gcpStatusFile()],
    ["COMPUTE_DECISIONS_FILE", () => decisionsFile()],
    ["COMPUTE_LEDGER_FILE", () => ledgerFile()],
    ["COMPUTE_USAGE_FILE", () => usageFile()],
    ["COMPUTE_PROVEN_FILE", () => provenFile()],
    ["COMPUTE_SSH_MUX_INFO", () => defaultInfoFile()],
    ["COMPUTE_HUB_CONFIG", () => hubConfigFile()],
  ];
  for (const [key, fn] of overrides) {
    const prev = process.env[key];
    const custom = path.join(dir, "override", `${key.toLowerCase()}.dat`);
    process.env[key] = custom;
    try {
      assert.equal(fn(), custom, `${key} must take precedence over COMPUTE_STATE_DIR`);
    } finally {
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
  }
});

test("assertCloudAllowed and isRealCloudBlocked respect COMPUTE_ALLOW_REAL_CLOUD", () => {
  assert.equal(isRealCloudBlocked({ COMPUTE_ALLOW_REAL_CLOUD: "0" }), true);
  assert.equal(isRealCloudBlocked({ COMPUTE_ALLOW_REAL_CLOUD: "1" }), false);
  assert.equal(isRealCloudBlocked({}), false);
  assert.doesNotThrow(() => assertCloudAllowed("gcloud", "list", { COMPUTE_ALLOW_REAL_CLOUD: "1" }));
  assert.doesNotThrow(() => assertCloudAllowed("gcloud", "list", {}));
  assert.throws(
    () => assertCloudAllowed("gcloud", "compute instances list", { COMPUTE_ALLOW_REAL_CLOUD: "0" }),
    (err) =>
      err instanceof RealCloudBlockedError &&
      err.tool === "gcloud" &&
      /COMPUTE_ALLOW_REAL_CLOUD=0/.test(err.message) &&
      /gcloud/.test(err.message) &&
      /mock/i.test(err.message),
  );
});

/**
 * Counts every process started through node:child_process while `fn` runs. The blocker's claim is "refused before any
 * process starts": that is this count, 0, where a <5 ms budget only stood in for it and failed on a loaded PC.
 */
async function spawnsDuring(fn) {
  const names = ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"];
  const real = Object.fromEntries(names.map((n) => [n, childProcess[n]]));
  let n = 0;
  for (const k of names) childProcess[k] = (...a) => (n++, real[k](...a));
  syncBuiltinESMExports();
  try {
    await fn();
  } finally {
    Object.assign(childProcess, real);
    syncBuiltinESMExports();
  }
  return n;
}

test("COMPUTE_ALLOW_REAL_CLOUD=0 blocks gcloudRun, boatRun, colabRun, unmocked SSH, ssh-mux relay, and toolchains bakes before any subprocess starts", async () => {
  const assertBlockedFast = async (label, fn, expectedTool) => {
    const t0 = performance.now();
    let spawned = 0;
    spawned = await spawnsDuring(() =>
      assert.rejects(
        async () => await fn(),
        (err) => {
          assert.ok(err instanceof RealCloudBlockedError, `${label}: expected RealCloudBlockedError, got ${err}`);
          assert.equal(err.tool, expectedTool, `${label}: expected tool ${expectedTool}, got ${err.tool}`);
          return true;
        },
      ),
    );
    assert.equal(spawned, 0, `${label}: refused only after starting ${spawned} process(es) (took ${(performance.now() - t0).toFixed(2)} ms)`);
  };

  // Exact negative-test check: gcloudRun rejects with 0 subprocesses spawned.
  assert.equal(await spawnsDuring(() => assert.rejects(gcloudRun(["compute", "instances", "list"]), RealCloudBlockedError)), 0, "gcloudRun must throw RealCloudBlockedError before starting gcloud");

  await assertBlockedFast("boatRun", () => boatRun(["billing", "--json"]), "boat");
  await assertBlockedFast("colabRun", () => colabRun(["start", "-s", "test"]), "colab");
  await assertBlockedFast("stopSession", () => stopSession("test"), "colab");

  assert.throws(() => deleteVmDetached({ name: "pool-x", zone: "us-central1-a", project: "example-compute-proj" }), RealCloudBlockedError);
  assert.throws(() => deleteSandboxDetached("sbx-123"), RealCloudBlockedError);
  assert.throws(() => defaultSpawnRelay("game-host"), RealCloudBlockedError);

  const script = remoteScript({ id: "t1", nonce: "deadbeef", tarBytes: 0, cmd: "echo hi" });
  await assertBlockedFast(
    "unmocked runOverSsh",
    () => runOverSsh({ id: "t1", sshArgs: ["t3"], script, out: () => {}, err: () => {} }),
    "ssh",
  );
  await assertBlockedFast(
    "unmocked runOverSsh with mux disabled",
    () => runOverSsh({ id: "t1", sshArgs: ["t3"], script, mux: false, out: () => {}, err: () => {} }),
    "ssh",
  );
  await assertBlockedFast(
    "unmocked waitSshReady",
    () => waitSshReady(["t3"], "true"),
    "ssh",
  );

  const union = { repos: [], tools: { bun: { repos: ["compute"] } } };
  const gcpDisabled = await bakeGcp({ union, log: () => {} });
  assert.equal(gcpDisabled.ok, false);
  assert.match(gcpDisabled.reason, /permanently disabled in code/i);
  await assertBlockedFast("unmocked bakeBoat", () => bakeBoat({ union, log: () => {} }), "boat");
  await assertBlockedFast("unmocked sshExec", () => sshExec("t3", "true"), "ssh");
  await assertBlockedFast("unmocked boatExec", () => boatExec(["billing", "--json"]), "boat");
  await assertBlockedFast("unmocked gcpSshExec", () => gcpSshExec("198.51.100.10", "true"), "ssh");
});

test("mocked runners, transports, and custom ssh-mux relays still succeed under COMPUTE_ALLOW_REAL_CLOUD=0", async () => {
  assert.equal(process.env.COMPUTE_ALLOW_REAL_CLOUD, "0");

  // Mocked gcloud runner
  const vms = await listVms({
    project: "test-proj",
    run: async () => ({ ok: true, code: 0, out: "[]", err: "" }),
  });
  assert.deepEqual(vms, []);

  // Mocked boat runner
  const billing = await readBilling({
    run: async () => ({
      ok: true,
      code: 0,
      out: JSON.stringify({ limits: { sandboxPlanKey: "box_20", planIncluded: { vmHoursRemaining: 100, vmHours: 500 }, canStart: true } }),
      err: "",
    }),
  });
  assert.equal(billing.ok, true);
  assert.equal(billing.billing.planHoursLeft, 100);

  // Mocked colab runner
  const colab = await startSession("pool-mock", ["T4"], {
    run: async () => ({ ok: true, code: 0, out: "ready" }),
    stop: async () => ({ ok: true, code: 0, out: "stopped" }),
  });
  assert.equal(colab.ok, true);
  assert.equal(colab.tier, "T4");

  // Mocked bakeBoat / bakeGcp runners (refuse at guard, never trigger RealCloudBlockedError)
  const union = { repos: [], tools: { bun: { repos: ["compute"] } } };
  const boatRes = await bakeBoat({
    union,
    run: async () => ({ ok: false, code: 1, out: "", err: "mock billing error" }),
    log: () => {},
  });
  assert.equal(boatRes.ok, false);
  assert.match(boatRes.reason, /mock billing error/);

  const gcpRes = await bakeGcp({
    union,
    cfg: { project: "p", billingAccount: "billingAccounts/x", creditUsd: 4, creditAsOf: "2026-12-07T00:00:00Z", floorUsd: 5, maxHours: 1, region: "us-central1", zones: ["us-central1-a"] },
    officialCredits: { status: "ok", remainingUsd: 4, asOf: new Date().toISOString(), ageMs: 60_000, stale: false },
    pubKey: "ssh-ed25519 AAA mock",
    run: async (args) => {
      if (args[0] === "billing") return { ok: true, code: 0, out: JSON.stringify({ billingEnabled: true, billingAccountName: "billingAccounts/x" }), err: "" };
      if (args[0] === "logging") return { ok: true, code: 0, out: "[]", err: "" };
      if (args[2] === "describe") return { ok: true, code: 0, out: JSON.stringify({ quotas: [] }), err: "" };
      return { ok: true, code: 0, out: "[]", err: "" };
    },
    log: () => {},
  });
  assert.equal(gcpRes.ok, false);
  assert.match(gcpRes.reason, /permanently disabled in code/i);

  // Custom transport mock on runOverSsh succeeds under COMPUTE_ALLOW_REAL_CLOUD=0
  const bash = process.platform === "win32" ? windowsBash() : "bash";
  if (bash) {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "compute-mock-ssh-"));
    try {
      const base = tmp.replace(/\\/g, "/");
      const out = [];
      const script = `command -v setsid >/dev/null || setsid() { "$@"; }\n` + remoteScript({
        id: "mock-ssh",
        nonce: "cafebabe",
        tarBytes: 0,
        cmd: "echo mock-transport-ok",
        base: `${base}/jobs`,
        cache: `${base}/cache`,
      });
      const res = await runOverSsh({
        id: "mock-ssh",
        sshArgs: [],
        script,
        env: process.env,
        out: (l) => out.push(l),
        err: () => {},
        transport: [bash, "-c"],
      });
      assert.equal(res.code, 0);
      assert.ok(out.includes("mock-transport-ok"));
    } finally {
      rmTree(tmp); // the job's cleanup runs after it answers
    }
  }

  // Custom spawnRelay on createMuxDaemon succeeds under COMPUTE_ALLOW_REAL_CLOUD=0
  const daemon = await createMuxDaemon({
    writeInfo: false,
    spawnRelay: () => {
      throw new Error("mock-relay-called");
    },
  });
  await daemon.close();
});

test("test-env.mjs cleans up its own temp COMPUTE_STATE_DIR on process exit", () => {
  const env = { ...process.env };
  delete env.COMPUTE_STATE_DIR;
  delete env.COMPUTE_ALLOW_REAL_CLOUD;
  const modUrl = pathToFileURL(path.join(import.meta.dirname, "test-env.mjs")).href;
  const r = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const { TEST_STATE_DIR } = await import(${JSON.stringify(modUrl)}); console.log(JSON.stringify({ dir: TEST_STATE_DIR, allow: process.env.COMPUTE_ALLOW_REAL_CLOUD }));`,
    ],
    { env, encoding: "utf8" },
  );
  assert.equal(r.status, 0, r.stderr);
  const { dir, allow } = JSON.parse(r.stdout.trim());
  assert.equal(allow, "0");
  assert.ok(dir && !dir.startsWith(HOME_FLEET));
  assert.equal(existsSync(dir), false, `expected temp state dir ${dir} to be deleted on process exit`);
});

test("test-env.mjs keeps a spawned bash from sourcing startup files, as it would under the door's ssh with SHLVL=0", () => {
  const modUrl = pathToFileURL(path.join(import.meta.dirname, "test-env.mjs")).href;
  const r = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `await import(${JSON.stringify(modUrl)}); console.log(JSON.stringify(["SSH_CLIENT", "SSH2_CLIENT", "BASH_ENV"].filter((k) => k in process.env)));`,
    ],
    { env: { ...process.env, SSH_CLIENT: "10.0.0.1 50000 22", SSH2_CLIENT: "10.0.0.1 50000 22", BASH_ENV: "/nonexistent/rc", SHLVL: "0" }, encoding: "utf8" },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout.trim()), [], "bash reads /etc/bash.bashrc and ~/.bashrc when SSH_CLIENT is set and SHLVL < 2, and BASH_ENV always");
});

test("test-env.mjs gives each test process its own state dir inside a shared COMPUTE_STATE_DIR, as the door passes one to every file", () => {
  const shared = mkdtempSync(path.join(os.tmpdir(), "shared-state-"));
  try {
    const modUrl = pathToFileURL(path.join(import.meta.dirname, "test-env.mjs")).href;
    const dirOf = () => {
      const r = spawnSync(process.execPath, ["--input-type=module", "-e", `const { TEST_STATE_DIR } = await import(${JSON.stringify(modUrl)}); console.log(TEST_STATE_DIR);`], {
        env: { ...process.env, COMPUTE_STATE_DIR: shared },
        encoding: "utf8",
      });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    const [a, b] = [dirOf(), dirOf()];
    assert.notEqual(a, b, "two test files running at once share no state, so no lock or file in it meets the other's");
    for (const d of [a, b]) assert.equal(path.dirname(d), shared, `${d} stays inside the caller's dir`);
  } finally {
    rmSync(shared, { recursive: true, force: true });
  }
});
