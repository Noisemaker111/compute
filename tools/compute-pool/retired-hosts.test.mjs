import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { findPointers, judge, namesHost, pointerSources, retiringHosts, sshAliasesByIp } from "./retired-hosts.mjs";

const HOSTS = {
  hosts: [
    { alias: "game-host", status: "active", ip: "10.0.0.1" },
    { alias: "old-box", status: "cancelled", cancelDate: "2026-12-29", ip: "10.0.0.9", sshHost: "old-box", hostId: "4242", fleetNodeId: "node-ab12" },
  ],
};
const SSH = "Host old-box\n  HostName 10.0.0.9\nHost ark-old\n  HostName 10.0.0.9\nHost game-host\n  HostName 10.0.0.1\nHost *\n  ServerAliveInterval 5\n";

function home(files) {
  const h = mkdtempSync(path.join(os.tmpdir(), "retired-hosts-"));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(h, rel)), { recursive: true });
    writeFileSync(path.join(h, rel), JSON.stringify(body));
  }
  return h;
}

test("a retiring host's names come from hosts.json, ssh aliases on its IP and its fleet node's label", () => {
  const [h] = retiringHosts(HOSTS, SSH, [{ id: "node-ab12", label: "oldlabel" }]);
  assert.equal(h.alias, "old-box");
  assert.equal(new Date(h.deadline).toISOString(), "2026-12-27T00:00:00.000Z");
  for (const n of ["old-box", "10.0.0.9", "4242", "node-ab12", "ark-old", "oldlabel"]) assert.ok(h.names.has(n), n);
  assert.ok(!h.names.has("game-host"));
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

test("a planted door runner fails the check after the deadline and only lists it before", () => {
  const h = home({
    ".door/config.json": { runners: ["gcp-door", "old-box", "boat:door-runner"] },
    ".compute-fleet/machines.json": { roles: { "door-runner": "gcp-door" }, providers: { "api-vps": { id: "old-box" } } },
    ".openark/hosts.json": { offbox: "ark-old" },
    "Projects/some-repo/door.json": { after: ["bun test"] },
  });
  try {
    const hosts = retiringHosts(HOSTS, SSH);
    const pointers = findPointers(hosts, pointerSources(h), { fleetNodes: [{ id: "node-ab12", online: true }, { id: "other", online: true }] });
    const where = pointers.map((p) => p.where.replace(h, "~").replaceAll("\\", "/"));
    assert.deepEqual(where, ["~/.door/config.json runners[1]", "~/.openark/hosts.json offbox", "fleet hub: online node node-ab12 ()"]);
    assert.equal(judge(hosts, pointers, Date.parse("2026-12-21T12:00:00Z")).failing, false, "9 days out: listed, no failure");
    assert.equal(judge(hosts, pointers, Date.parse("2026-12-27T00:00:01Z")).failing, true);
  } finally {
    rmSync(h, { recursive: true, force: true });
  }
});

test("nothing pointing at the box passes after the deadline; an offline node and the provider API do not count", () => {
  const h = home({
    ".door/config.json": { runners: ["gcp-door", "boat:door-runner"] },
    ".compute-fleet/machines.json": { roles: { "door-runner": "gcp-door" }, providers: { "api-vps": { id: "old-box" } } },
  });
  try {
    const hosts = retiringHosts(HOSTS, SSH);
    const pointers = findPointers(hosts, pointerSources(h), { fleetNodes: [{ id: "node-ab12", online: false }] });
    assert.deepEqual(pointers, []);
    assert.equal(judge(hosts, pointers, Date.parse("2026-12-28T00:00:00Z")).failing, false);
  } finally {
    rmSync(h, { recursive: true, force: true });
  }
});
