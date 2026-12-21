import assert from "node:assert/strict";
import test from "node:test";
import { floorHosts, floorVerdict } from "./box-floor.mjs";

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
