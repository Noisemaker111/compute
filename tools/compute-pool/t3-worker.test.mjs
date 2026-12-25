import "./test-env.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_WORKER_LOCAL_PORT, evaluateIdleStop, hqLaunchSpec, linkViaStdin, probeT3Server, tunnelCommand, WORKER_HOST_DEFAULTS, workerHeadroom, workerHostStop, workerHostUp } from "./t3-worker.mjs";

const PRICES = {
  core: { c3d: 0.00707 },
  ramGb: { c3d: 0.000951 },
  diskGbMonth: { "pd-balanced": 0.1 },
  ip: { spotVmH: 0.0025 },
};
const NOW = Date.parse("2026-12-22T01:45:00Z");

test("probe prefers the well-known environment descriptor and falls back on 404", async () => {
  const calls = [];
  const descriptor = { environmentId: "env-123", label: "worker", serverVersion: "0.1.16" };
  const result = await probeT3Server("http://localhost:3773/", {
    fetchImpl: async (url) => {
      calls.push(url);
      return { ok: true, json: async () => descriptor };
    },
  });
  assert.deepEqual(result, { reachable: true, ...descriptor });
  assert.deepEqual(calls, ["http://localhost:3773/.well-known/t3/environment"]);

  calls.length = 0;
  const fallback = await probeT3Server("http://localhost:3773", {
    fetchImpl: async (url) => {
      calls.push(url);
      return url.endsWith("/api/health")
        ? { ok: true, json: async () => descriptor }
        : { ok: false, status: 404 };
    },
  });
  assert.deepEqual(fallback, { reachable: true, ...descriptor });
  assert.deepEqual(calls, [
    "http://localhost:3773/.well-known/t3/environment",
    "http://localhost:3773/api/metadata/descriptor",
    "http://localhost:3773/api/descriptor",
    "http://localhost:3773/api/health",
  ]);
});

test("GCP worker driver is permanently disabled in code regardless of credit or dailyCapUsd", async () => {
  const host = { ...WORKER_HOST_DEFAULTS, id: "gcp-w1", driver: "gcp" };
  const cfg = { project: "p", dailyCapUsd: 4.43, floorUsd: 5 };
  const calls = [];
  const runGcloud = async (args) => {
    calls.push(args);
    return { ok: true, out: "[]", err: "" };
  };

  for (const officialCredits of [
    { status: "ok", remainingUsd: 0, asOf: new Date(NOW - 600_000).toISOString(), ageMs: 600_000, stale: false },
    { status: "unknown", remainingUsd: null, reason: "hub unreachable" },
    { status: "ok", remainingUsd: 80, asOf: new Date(NOW - 600_000).toISOString(), ageMs: 600_000, stale: false },
  ]) {
    const r = await workerHostUp(host, { gcpCfg: cfg, prices: PRICES, runGcloud, officialCredits, now: NOW });
    assert.equal(r.ok, false);
    assert.equal(r.blockedBy, "disabled");
    assert.match(r.reason, /permanently disabled in code/i);
  }
  assert.equal(calls.length, 0, "never calls gcloud for GCP worker starts");
});

test("Boat worker driver refuses wallet/overage mode and starts/stops cleanly inside prepaid plan hours", async () => {
  const host = { ...WORKER_HOST_DEFAULTS, id: "boat-w1", driver: "boat", boat: { name: "t3-worker-1", type: "large", ttlSeconds: 3600 } };
  const calls = [];
  const runBoat = async (args) => {
    calls.push(args);
    if (args[0] === "list") return { ok: true, out: JSON.stringify({ sandboxes: [{ id: "bx_1", name: "t3-worker-1", state: "stopped" }] }), err: "" };
    return { ok: true, out: JSON.stringify({ id: "bx_1" }), err: "" };
  };
  // Wallet mode / empty plan hours -> REFUSED
  const bad = await workerHostUp(host, {
    runBoat,
    billingReader: async () => ({ planHoursLeft: 2, planEnd: "2027-01-07T00:00:00Z", nextStartUsd: 0.036, canStart: true, types: { large: true } }),
    now: NOW,
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.blockedBy, "boat-plan");

  // Prepaid plan hours available -> resumes stopped sandbox (zero wallet charges)
  const good = await workerHostUp(host, {
    runBoat,
    billingReader: async () => ({ planHoursLeft: 100, planEnd: "2027-01-07T00:00:00Z", nextStartUsd: 0, canStart: true, types: { large: true } }),
    now: NOW,
  });
  assert.equal(good.ok, true);
  assert.equal(good.boatId, "bx_1");
  assert.ok(calls.some((c) => c[0] === "resume" && c[1] === "bx_1"));
});

test("stop-when-idle waits for idleStopMin with 0 active threads, checkpoints worktrees first, and leaves flat-rate SSH warm", async () => {
  const active = evaluateIdleStop({ activeCount: 2, lastActiveAt: new Date(NOW - 30 * 60_000).toISOString(), idleStopMin: 20, now: NOW, driver: "gcp" });
  assert.equal(active.shouldStop, false);
  assert.equal(active.idle, false);

  const briefIdle = evaluateIdleStop({ activeCount: 0, lastActiveAt: new Date(NOW - 10 * 60_000).toISOString(), idleStopMin: 20, now: NOW, driver: "gcp" });
  assert.equal(briefIdle.idle, true);
  assert.equal(briefIdle.shouldStop, false);

  const dueStop = evaluateIdleStop({ activeCount: 0, lastActiveAt: new Date(NOW - 21 * 60_000).toISOString(), idleStopMin: 20, now: NOW, driver: "gcp" });
  assert.equal(dueStop.shouldStop, true);

  const flatSsh = evaluateIdleStop({ activeCount: 0, lastActiveAt: new Date(NOW - 120 * 60_000).toISOString(), idleStopMin: 20, now: NOW, driver: "ssh" });
  assert.equal(flatSsh.shouldStop, false, "flat-rate SSH host costs $0/h idle and stays warm");

  // workerHostStop runs checkpoint BEFORE calling gcloud stop
  const order = [];
  const res = await workerHostStop(
    { ...WORKER_HOST_DEFAULTS, id: "gcp-w1", driver: "gcp" },
    {
      gcpCfg: { project: "p" },
      runCheckpoint: async () => {
        order.push("checkpoint");
        return { ran: true, ok: true };
      },
      runGcloud: async (args) => {
        order.push(`gcloud:${args[2]}`);
        return { ok: true, out: "", err: "" };
      },
      log: () => {},
    },
  );
  assert.equal(res.ok, true);
  assert.deepEqual(order, ["checkpoint", "gcloud:stop"]);
});

test("tunnels bind loopback-only (zero public ports), avoid gpu-broker port 3778, and pairing passes code over stdin never argv", () => {
  assert.equal(DEFAULT_WORKER_LOCAL_PORT, 13773);
  assert.equal(WORKER_HOST_DEFAULTS.localPort, 13773);
  const sshDefault = tunnelCommand({ ...WORKER_HOST_DEFAULTS, localPort: undefined, driver: "ssh", ssh: { host: "worker-vps", key: "~/.ssh/k" } });
  assert.ok(sshDefault.args.includes("127.0.0.1:13773:127.0.0.1:3773"));
  const sshT = tunnelCommand({ ...WORKER_HOST_DEFAULTS, driver: "ssh", localPort: 13773, remotePort: 3773, ssh: { host: "worker-vps", key: "~/.ssh/k" } });
  assert.equal(sshT.bin, "ssh");
  assert.ok(sshT.args.includes("127.0.0.1:13773:127.0.0.1:3773"));
  assert.ok(!sshT.args.includes("-R"));

  const reverseT = tunnelCommand({ ...WORKER_HOST_DEFAULTS, driver: "ssh", ssh: { host: "worker-vps", key: "~/.ssh/k" }, reversePorts: [8317, 8317, 0, -1, 1.5, 65536, "bad"] });
  assert.deepEqual(reverseT.args, [...sshT.args.slice(0, 3), "-R", "127.0.0.1:8317:127.0.0.1:8317", ...sshT.args.slice(3)]);

  const boatT = tunnelCommand({ ...WORKER_HOST_DEFAULTS, driver: "boat", localPort: 13773, remotePort: 3773, boat: { name: "t3-worker-1" } }, { boatId: "bx_1" });
  assert.deepEqual(boatT, { bin: "boat", args: ["forward", "bx_1", "13773:3773"] });

  let seenArgv = null;
  let seenInput = null;
  const linked = linkViaStdin({
    t3Bin: "node",
    t3ServerEntry: "/path/bin.mjs",
    url: "http://127.0.0.1:13773",
    pairingCode: "SECRET-PAIR-1234",
    exec: (_bin, args, opts) => {
      seenArgv = args;
      seenInput = opts.input;
      return { status: 0, stdout: "Linked cloud-worker-1", stderr: "" };
    },
  });
  assert.equal(linked.ok, true);
  assert.ok(!seenArgv.join(" ").includes("SECRET-PAIR-1234"), "pairing code must NEVER appear in argv");
  assert.equal(seenInput, "http://127.0.0.1:13773 SECRET-PAIR-1234\n");

  const spec = hqLaunchSpec({ environmentId: "env-123", projectId: "proj-456" });
  assert.equal(spec.t3_thread_launch.environmentId, "env-123");
  assert.equal(spec.t3_thread_launch.workspaceStrategy.startFromOrigin, true);
  assert.ok(spec.pcOnlyWork.length >= 4);
  assert.equal(workerHeadroom({ vcpu: 4, ramGb: 16 }), 2);
  assert.equal(workerHeadroom({ vcpu: 8, ramGb: 32 }), 5);
  assert.equal(workerHeadroom({ vcpu: 12, ramGb: 64 }), 7);
});

