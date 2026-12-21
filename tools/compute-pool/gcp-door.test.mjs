import assert from "node:assert/strict";
import { test } from "node:test";
import { createArgs, doorVmConfig, doorVmKeeper, doorVmUsdDay, DOOR_VM_DEFAULTS } from "./gcp-door.mjs";

const cfg = { project: "p", cpuImage: "img", doorRunner: {} };

test("the door VM is Spot, stops (never deletes) on preemption, keeps its disk, and is no pool VM", () => {
  const args = createArgs(doorVmConfig(cfg), cfg, { ip: "1.2.3.4", keysFile: "k" });
  assert.ok(args.includes("--provisioning-model=SPOT"));
  assert.ok(args.includes("--instance-termination-action=STOP"));
  assert.ok(args.includes("--no-boot-disk-auto-delete"));
  assert.ok(args.includes("--address=1.2.3.4"));
  assert.ok(!args.some((a) => a.startsWith("--max-run-duration")), "no max run: it is a standing runner");
  assert.ok(!args.some((a) => /compute-pool/.test(a)), "a compute-pool label would let the orphan sweep delete it");
  assert.equal(doorVmConfig({}), null);
});

test("it costs under GCP's $3/day cap at the recorded prices", () => {
  const prices = { core: { c3d: 0.00707 }, ramGb: { c3d: 0.000951 }, diskGbMonth: { "pd-balanced": 0.1 }, ip: { spotVmH: 0.0025 } };
  const usd = doorVmUsdDay(DOOR_VM_DEFAULTS, prices);
  assert.ok(usd > 2 && usd < 3, `$${usd.toFixed(2)}/day`);
});

function fakeGcp(statuses) {
  const calls = [];
  const fetchImpl = async (url, { method }) => {
    calls.push(`${method} ${url.split("/").slice(-2).join("/")}`);
    return { ok: true, status: 200, json: async () => (method === "GET" ? { status: statuses.shift(), lastStopTimestamp: "t" } : {}) };
  };
  const run = async () => ({ ok: true, out: "tok", err: "" });
  return { calls, fetchImpl, run };
}

test("the keeper starts the VM when a preemption stopped it, and leaves a running one alone", async () => {
  const g = fakeGcp(["RUNNING", "TERMINATED"]);
  const tick = doorVmKeeper({ cfg, run: g.run, fetchImpl: g.fetchImpl, log: () => {} });
  assert.deepEqual(await tick(), { status: "RUNNING", started: false });
  assert.deepEqual(await tick(), { status: "TERMINATED", started: true });
  assert.deepEqual(g.calls, ["GET instances/door-runner", "GET instances/door-runner", "POST door-runner/start"]);
});

test("no door VM configured: no keeper", () => {
  assert.equal(doorVmKeeper({ cfg: { project: "p" } }), null);
});
