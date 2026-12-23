import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { findPointers, judge, movedHolds, namesHost, parseSelfStop, pointerSources, retiringHosts, sshAliasesByIp } from "./retired-hosts.mjs";

const HOLDS = ["door-runner", "door-runner-role", "pool-box", "openark-offbox"];
const HOSTS = {
  hosts: [
    { alias: "game-host", status: "active", ip: "10.0.0.1" },
    { alias: "old-box", status: "cancelled", cancelDate: "2026-12-29", ip: "10.0.0.9", sshHost: "old-box", hostId: "4242", fleetNodeId: "node-ab12", holds: HOLDS },
  ],
};
const SSH = "Host old-box\n  HostName 10.0.0.9\nHost ark-old\n  HostName 10.0.0.9\nHost game-host\n  HostName 10.0.0.1\nHost *\n  ServerAliveInterval 5\n";
const FLEET = [{ id: "node-ab12", label: "oldlabel", online: true }];
const at = (iso) => Date.parse(iso);

function home(files) {
  const h = mkdtempSync(path.join(os.tmpdir(), "retired-hosts-"));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(h, rel)), { recursive: true });
    writeFileSync(path.join(h, rel), JSON.stringify(body));
  }
  return h;
}
/** The box still doing its jobs: what the PC held before the early move, and after its revert (2026-12-21). */
const STAYING = {
  ".door/config.json": { runner: "old-box", runners: ["old-box", "boat:door-runner"] },
  ".compute-fleet/machines.json": { roles: { "game-host": "build-box", "pool-box": "oldlabel", "door-runner": "old-box" }, providers: { "api-vps": { id: "old-box" } } },
  ".openark/hosts.json": { offbox: "ark-old" },
};
/** The early move: roles off the box 8 days before its term ends. */
const MOVED = {
  ".door/config.json": { runner: "old-box", runners: ["old-box", "boat:door-runner"] },
  ".compute-fleet/machines.json": { roles: { "game-host": "build-box", "door-runner": "gcp-door" }, providers: { "api-vps": { id: "old-box" } } },
  ".openark/hosts.json": {},
};
/** After the cutover inside the window. */
const GONE = {
  ".door/config.json": { runner: "gcp-door", runners: ["gcp-door", "boat:door-runner"] },
  ".compute-fleet/machines.json": { roles: { "game-host": "build-box", "door-runner": "gcp-door" }, providers: { "api-vps": { id: "old-box" } } },
  ".openark/hosts.json": {},
};

function verdict(files, now, { vmRunning = false, selfStop = [], fleet = FLEET } = {}) {
  const h = home(files);
  try {
    const hosts = retiringHosts(HOSTS, SSH, fleet);
    const early = hosts.flatMap((x) => [
      ...movedHolds(x, h),
      ...(vmRunning ? [{ host: x.alias, why: "the paid replacement door-runner is RUNNING on GCP" }] : []),
      ...selfStop.map((s) => ({ host: x.alias, why: `a self-stop is armed on it: ${s}` })),
    ]);
    return judge(hosts, findPointers(hosts, pointerSources(h), { fleetNodes: fleet }), now, early);
  } finally {
    rmSync(h, { recursive: true, force: true });
  }
}

test("a retiring host's names, and its window: from 48 h to 24 h before the paid term ends", () => {
  const [h] = retiringHosts(HOSTS, SSH, FLEET);
  for (const n of ["old-box", "10.0.0.9", "4242", "node-ab12", "ark-old", "oldlabel"]) assert.ok(h.names.has(n), n);
  assert.ok(!h.names.has("game-host"));
  assert.equal(new Date(h.exitOpens).toISOString(), "2026-12-27T00:00:00.000Z");
  assert.equal(new Date(h.deadline).toISOString(), "2026-12-28T00:00:00.000Z");
  assert.deepEqual(sshAliasesByIp(SSH).get("10.0.0.1"), ["game-host"]);
});

test("a name counts as a whole token only", () => {
  const names = new Set(["old-box", "10.0.0.9"]);
  assert.ok(namesHost("old-box", names));
  assert.ok(namesHost("ubuntu@10.0.0.9", names));
  assert.ok(namesHost("old-box:door-runner", names));
  assert.ok(!namesHost("old-box-2", names));
  assert.ok(!namesHost("10.0.0.90", names));
  assert.ok(!namesHost("gold-box", names));
});

test("leaving 8 days early fails on each sign: moved roles, a running paid VM, an armed self-stop", () => {
  const v = verdict(MOVED, at("2026-12-21T17:00:00Z"), { vmRunning: true, selfStop: ["compute-worker-retire.timer"] });
  assert.equal(v.failing, true);
  assert.equal(v.rows[0].tooEarly, true);
  assert.deepEqual(v.rows[0].early.map((e) => e.why.replace(/ = .*$|: \/.*$/, "").replace(/: .*machines\.json.*$|: .*hosts\.json.*$/, "")), [
    "door-runner-role moved off it",
    "pool-box moved off it",
    "openark-offbox moved off it",
    "the paid replacement door-runner is RUNNING on GCP",
    "a self-stop is armed on it: compute-worker-retire.timer",
  ]);
  for (const one of [{ vmRunning: true }, { selfStop: ["compute-worker-retire.timer"] }]) assert.equal(verdict(STAYING, at("2026-12-21T17:00:00Z"), one).failing, true, JSON.stringify(one));
});

test("after the revert the same day passes: the box holds every job and nothing replaces it", () => {
  const v = verdict(STAYING, at("2026-12-21T17:30:00Z"));
  assert.equal(v.failing, false);
  assert.deepEqual(v.rows[0].early, []);
  assert.ok(v.rows[0].pointers.length >= 5, "its pointers are listed, not failed");
});

test("inside the window the cutover may run: moved roles, the paid VM and the self-stop all pass", () => {
  assert.equal(verdict(MOVED, at("2026-12-27T12:00:00Z"), { vmRunning: true, selfStop: ["marker:/home/u/.compute-worker/retired"] }).failing, false);
  assert.equal(verdict(GONE, at("2026-12-27T12:00:00Z"), { vmRunning: true }).failing, false);
});

test("from 24 h before the end, anything still pointing at the box fails; a finished cutover passes", () => {
  const late = verdict(STAYING, at("2026-12-28T00:00:01Z"));
  assert.equal(late.failing, true);
  assert.equal(late.rows[0].tooLate, true);
  assert.equal(verdict(GONE, at("2026-12-28T00:00:01Z"), { fleet: [{ ...FLEET[0], online: false }] }).failing, false);
  assert.equal(verdict(GONE, at("2026-12-28T00:00:01Z")).failing, true, "its fleet node still online");
});

test("the in-game proof host is a hold: ingame, else offbox; moving it early fails, its fallback to offbox does not", () => {
  const h = retiringHosts({ hosts: [{ ...HOSTS.hosts[1], holds: ["openark-ingame"] }] }, SSH, FLEET)[0];
  const moved = (hosts) => movedHolds(h, home({ ".openark/hosts.json": hosts }));
  assert.deepEqual(moved({ offbox: "ark-old" }), [], "no ingame key: OpenARK reads offbox");
  assert.deepEqual(moved({ ingame: "ark-old" }), []);
  assert.match(moved({ offbox: "ark-old", ingame: "ark-test" })[0].why, /openark-ingame moved off it: .*ingame \(else offbox\) = ark-test/);
  assert.match(moved({})[0].why, /openark-ingame moved off it/, "the old cutover's end state: no test host at all");
});

test("the telemetry prober's box is a hold before the window and a pointer after it; its targets never count", () => {
  const PROBER = ".local/share/fleet-telemetry/fleet.local.json";
  const h = retiringHosts({ hosts: [{ ...HOSTS.hosts[1], holds: ["fleet-prober"] }] }, SSH, FLEET)[0];
  assert.deepEqual(movedHolds(h, home({ [PROBER]: { prober: { ssh: "old-box" } } })), []);
  assert.match(movedHolds(h, home({ [PROBER]: { prober: { ssh: "gcp-door" } } }))[0].why, /fleet-prober moved off it: .*prober\.ssh = gcp-door/);
  const late = verdict({ ...GONE, [PROBER]: { prober: { ssh: "old-box", dir: "fleet-prober" }, targets: [{ address: "10.0.0.9" }] } }, at("2026-12-28T00:00:01Z"), { fleet: [{ ...FLEET[0], online: false }] });
  assert.equal(late.failing, true);
  assert.deepEqual(late.rows[0].pointers.map((p) => p.where.replace(/^.*fleet\.local\.json/, "fleet.local.json")), ["fleet.local.json prober.ssh"], "where it runs counts, what it watches does not");
});

test("t3-workers.json pointing at a retiring host is tracked as a pointer", () => {
  const late = verdict(
    { ...GONE, ".compute-fleet/t3-workers.json": { hosts: { worker1: { ssh: { host: "t3worker@10.0.0.9" } } } } },
    at("2026-12-28T00:00:01Z"),
    { fleet: [{ ...FLEET[0], online: false }] },
  );
  assert.equal(late.failing, true);
  assert.deepEqual(
    late.rows[0].pointers.map((p) => p.where.replace(/^.*t3-workers\.json/, "t3-workers.json")),
    ["t3-workers.json hosts.worker1.ssh.host"],
  );
});

test("the self-stop probe: timers and the marker are signs, an unreachable box is unknown", () => {
  assert.deepEqual(parseSelfStop("compute-worker-retire.timer\nprobe-ok\n"), ["compute-worker-retire.timer"]);
  assert.deepEqual(parseSelfStop("marker:/home/u/.compute-worker/retired\nprobe-ok"), ["marker:/home/u/.compute-worker/retired"]);
  assert.deepEqual(parseSelfStop("probe-ok\n"), []);
  assert.equal(parseSelfStop(""), null);
});
