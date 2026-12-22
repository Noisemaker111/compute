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
  const warm = createArgs(doorVmConfig(cfg), cfg, { ip: "1.2.3.4", keysFile: "k", fromSnapshot: true });
  assert.ok(warm.includes("--source-snapshot=door-runner-warm"), "a cutover restores the warm disk");
  assert.ok(!warm.some((a) => a.startsWith("--image")));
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

test("the keeper starts the VM when a preemption stopped it (with fresh credit), and leaves a running one alone", async () => {
  const g = fakeGcp(["RUNNING", "TERMINATED"]);
  const freshOfficial = async () => ({ status: "ok", remainingUsd: 80, asOf: new Date().toISOString(), ageMs: 60_000, stale: false });
  const tick = doorVmKeeper({ cfg, run: g.run, fetchImpl: g.fetchImpl, fetchOfficial: freshOfficial, log: () => {} });
  assert.deepEqual(await tick(), { status: "RUNNING", started: false });
  assert.deepEqual(await tick(), { status: "TERMINATED", started: true });
  assert.deepEqual(g.calls, ["GET instances/door-runner", "GET instances/door-runner", "POST door-runner/start"]);
});

test("no door VM configured: no keeper", () => {
  assert.equal(doorVmKeeper({ cfg: { project: "p" } }), null);
});

test("a Spot VM preempted and started again bills each running span, not just up to its first stop", async () => {
  const { spendFromAudit } = await import("./gcp.mjs");
  const ev = (method, t, extra = {}) => ({ timestamp: t, severity: "NOTICE", operation: { id: `${method}-${t}`, first: true, last: true }, protoPayload: { methodName: `v1.compute.instances.${method}`, resourceName: "projects/p/zones/z/instances/door-runner", ...extra } });
  const insert = ev("insert", "2026-12-21T10:00:00Z", { request: { machineType: "zones/z/machineTypes/c3d-standard-8", scheduling: { provisioningModel: "SPOT" }, disks: [] } });
  const entries = [insert, ev("preempted", "2026-12-21T12:00:00Z"), ev("stop", "2026-12-21T12:00:01Z"), ev("start", "2026-12-21T12:30:00Z")];
  const listed = [{ name: "door-runner", machine: "c3d-standard-8", usdH: { total: 1 } }];
  const s = spendFromAudit(entries, listed, { since: "2026-12-21T00:00:00Z", now: Date.parse("2026-12-21T14:30:00Z") });
  assert.equal(Number(s.vms[0].hours.toFixed(2)), 4, "10:00-12:00 and 12:30-14:30");
});

test("the day cap counts the standing door VM for a whole day, and refuses a pool job past it", async () => {
  const { dailyCapGuard } = await import("./gcp.mjs");
  const door = { name: "door-runner", status: "RUNNING", labels: { "door-runner": "1" }, usdH: { total: 0.1033 } };
  const pool = { name: "pool-x", status: "RUNNING", labels: { "compute-pool": "1" }, usdH: { total: 0.2 } };
  assert.equal(dailyCapGuard({ capUsd: 0, vms: [door], worstUsd: 99 }).ok, true, "no cap set: no limit");
  assert.equal(dailyCapGuard({ capUsd: 3, vms: [door, pool], worstUsd: 0.3 }).ok, true, "$2.48 + $0.30");
  const r = dailyCapGuard({ capUsd: 3, vms: [door, pool], poolDayUsd: 0.2, worstUsd: 0.4 });
  assert.equal(r.ok, false);
  assert.match(r.reason, /\$3\/day cap: \$2\.48\/day standing VMs/);
  assert.equal(dailyCapGuard({ capUsd: 3, vms: [{ ...door, status: "TERMINATED" }], worstUsd: 2.9 }).ok, true, "a stopped door VM is not standing spend");
});
