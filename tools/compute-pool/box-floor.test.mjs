import assert from "node:assert/strict";
import test from "node:test";
import { doorRunnerAliases, floorHosts, floorVerdict } from "./box-floor.mjs";

test("box-floor --door-runners: only the door's ssh runners, each with its hosts.json floor or the default", () => {
  assert.deepEqual(doorRunnerAliases({ runner: "r1", runners: ["r1", "boat:door-runner", "r2", "r1"] }), ["r1", "r2"]);
  assert.deepEqual(doorRunnerAliases({ runner: "r1" }), ["r1"]);
  assert.deepEqual(doorRunnerAliases({}), []);
  const hosts = [
    { alias: "box", sshHost: "box", status: "active" }, // not a runner: never asked
    { alias: "r1", sshHost: "r1", status: "cancelled", diskFloorGb: 50 },
  ];
  // r2 (a new runner hosts.json doesn't list yet) is still checked, over ssh by its alias, at the default floor.
  assert.deepEqual(floorHosts(hosts, 40, ["r1", "r2"]), [
    { alias: "r1", sshHost: "r1", floorGb: 50 },
    { alias: "r2", sshHost: "r2", floorGb: 40 },
  ]);
  assert.deepEqual(floorHosts(hosts, 40, []), []);
});

test("box-floor: a box under its floor fails; unreachable boxes are reported, not failed", () => {
  const hosts = [
    { alias: "a", sshHost: "a", status: "active" },
    { alias: "b", sshHost: "b", status: "cancelled", diskFloorGb: 60 },
    { alias: "c", status: "active" }, // no ssh: not checked
    { alias: "d", sshHost: "d", status: "gone" },
  ];
  const hs = floorHosts(hosts, 40);
  assert.deepEqual(hs.map((h) => [h.alias, h.floorGb]), [["a", 40], ["b", 60]]);
  // 2026-12-21: the fleet build box at 36 GB free against the parity runs' 40 GB floor.
  const bad = floorVerdict([{ ...hs[0], freeGb: 36 }, { ...hs[1], freeGb: 106 }]);
  assert.equal(bad.ok, false);
  assert.match(bad.lines[0], /^FAIL a: 36 GB free \(floor 40\)/);
  const good = floorVerdict([{ ...hs[0], freeGb: 106 }, { ...hs[1], freeGb: null, error: "timeout" }]);
  assert.equal(good.ok, true);
  assert.match(good.lines[1], /unreachable \(timeout\)/);
});
