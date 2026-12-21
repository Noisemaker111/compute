// Machine roles: a role resolves to the owner's real name only through machines.json, and old real-name keys in local
// files (guard-policy hosts.*, hosts.json provider values) read as their role. Example names only; temp files only.
import "./test-env.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import {
  API_PROVIDER,
  canonicalHostKey,
  canonicalProvider,
  DOOR_RUNNER,
  GAME_HOST,
  machineName,
  mentions,
  POOL_BOX,
  providerApi,
  providerName,
  readMachines,
  roleOf,
} from "./machines.mjs";
import { dialsForHost, localHostKey, readGuardPolicy, writeGuardPolicy } from "./host-guard.mjs";

const dir = mkdtempSync(path.join(os.tmpdir(), "compute-machines-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const file = path.join(dir, "machines.json");
writeFileSync(file, JSON.stringify({
  roles: { "game-host": "Example-Games", "pool-box": "examplebox", "door-runner": "box-alias" },
  providers: { "api-vps": { id: "examplecloud", name: "Example Cloud", api: "https://api.example.com/", signIn: "https://my.example.com/login" } },
}));
const M = readMachines(file);

test("with no machines.json every role is its own name", () => {
  const none = readMachines(path.join(dir, "missing.json"));
  assert.deepEqual([machineName(GAME_HOST, none), machineName(POOL_BOX, none), machineName(DOOR_RUNNER, none)], ["game-host", "pool-box", "door-runner"]);
  assert.equal(canonicalHostKey("examplebox", none), "examplebox");
  assert.equal(providerApi(API_PROVIDER, none), null);
  assert.equal(providerName(API_PROVIDER, none), "api-vps");
  // The test state dir has no machines.json, so the default read sees role names too.
  assert.equal(machineName(GAME_HOST), "game-host");
});

test("roles resolve to real names, and real names (any case) back to roles", () => {
  assert.deepEqual([machineName(GAME_HOST, M), machineName(POOL_BOX, M), machineName(DOOR_RUNNER, M)], ["Example-Games", "examplebox", "box-alias"]);
  assert.equal(roleOf("example-games", M), GAME_HOST);
  assert.equal(roleOf("pool-box", M), POOL_BOX);
  assert.equal(roleOf("other", M), null);
  assert.ok(mentions("vmi-examplebox-01", POOL_BOX, M));
  assert.ok(mentions("Node pool-box-2", POOL_BOX, {}));
  assert.ok(!mentions("example-games", POOL_BOX, M));
});

test("old real-name keys read as roles; unknown keys pass through", () => {
  assert.equal(canonicalHostKey("ExampleBox", M), POOL_BOX);
  assert.equal(canonicalHostKey("vps", M), "vps");
  assert.equal(canonicalHostKey("fleet:worker-east", M), "fleet:worker-east");
});

test("a provider's real id reads as its neutral id; its API comes from the map", () => {
  assert.equal(canonicalProvider("ExampleCloud", M), API_PROVIDER);
  assert.equal(canonicalProvider("ovh", M), "ovh");
  assert.deepEqual(providerApi(API_PROVIDER, M), { api: "https://api.example.com", signIn: "https://my.example.com/login", name: "Example Cloud" });
});

test("host guard: a policy file keyed by the pool box's real name reads as pool-box, and a write keeps only the role key", () => {
  const prior = process.env.COMPUTE_MACHINES_FILE;
  process.env.COMPUTE_MACHINES_FILE = file;
  try {
    const policyFile = path.join(dir, "guard-policy.json");
    const dials = { cpuCapPct: 55, ramCapPct: 66, spillCpuPct: 77, spillRamPct: 88, threadCapPct: 44 };
    writeFileSync(policyFile, JSON.stringify({ normalizerMode: "active", hosts: { examplebox: dials } }));
    const policy = readGuardPolicy(policyFile);
    assert.deepEqual(policy.hosts[POOL_BOX], dials);
    assert.equal("examplebox" in policy.hosts, false);
    assert.deepEqual(dialsForHost("examplebox", policy), dials, "the old key still finds its dials");
    assert.deepEqual(dialsForHost("fleet:some-node", policy), dials, "a fleet node without its own dials takes the pool box's");
    const written = writeGuardPolicy({ ...policy, hosts: { examplebox: dials } }, policyFile);
    assert.deepEqual(Object.keys(written.hosts).sort(), ["cloud", "pc", POOL_BOX, "vps"].sort());
    assert.equal(localHostKey("linux", "vmi-ExampleBox-01"), POOL_BOX);
    assert.equal(localHostKey("linux", "Example-Games"), "vps");
    assert.equal(localHostKey("win32", "anything"), "pc");
  } finally {
    if (prior === undefined) delete process.env.COMPUTE_MACHINES_FILE;
    else process.env.COMPUTE_MACHINES_FILE = prior;
  }
});

test("without the map the pool box is known only by its role name", () => {
  assert.equal(localHostKey("linux", "examplebox"), "vps");
  assert.equal(localHostKey("linux", "pool-box"), POOL_BOX);
});
