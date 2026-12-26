// A host marked `poolWork: false` in hosts.json (the box running live game servers) takes no routed pool job, Linux-only
// ones included; explicit pins (--here on the box, --node) still run there. Fixture names here are synthetic.
import "./test-env.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { placementSnapshot } from "../compute.mjs";
import { closedPlaceJobs, closedPlaces, closedVerdict, readClosedPlaces } from "./game-host.mjs";
import { parseWord } from "./colab-runner.mjs";
import { buildCandidates, cpuRoutingOrder, parseNeed, runnersFor } from "./place.mjs";

test("a Colab runner's word is its load and the folders it holds", () => {
  assert.deepEqual(parseWord("1.25 /srv/ark/server\n"), { load: 1.25, data: ["/srv/ark/server"] });
  assert.deepEqual(parseWord("0.10"), { load: 0.1, data: [] });
  assert.equal(parseWord("preparing"), null);
  assert.equal(parseWord(""), null);
});

const gameHostRow = { alias: "vps", sshHost: "vps", status: "active", poolWork: false };
const fleetGameRow = { alias: "game-box-b", sshHost: "game-box-b", status: "active", poolWork: false, fleetNodeId: "example-node-9" };
const vpsNode = { id: "box-node-1", label: "example-box", online: true, hardware: { hostname: "example-box", platform: "linux", cores: 16, ramTotalGb: 64, diskTotalGb: 400 }, limits: { enabled: true, maxCores: 16, maxRamGb: 48 } };
const linuxFriend = {
  id: "friend-1", label: "Friend PC", online: true, caps: ["workspace", "outs"],
  hardware: { hostname: "friend-pc", platform: "linux", cores: 16, ramTotalGb: 32, diskTotalGb: 500 },
  limits: { enabled: true, maxCores: 12, maxRamGb: 24, maxCpuPct: 90 },
  telemetry: { cpuPct: 4, ramFreeGb: 26, diskFreeGb: 300 },
};
const gameFleetNode = { ...linuxFriend, id: "example-node-9", label: "game box b", hardware: { ...linuxFriend.hardware, hostname: "game-box-b" } };
const reachableVps = { reachable: true, cores: 16, load1: 0.2, cpuPct: 3, ramAvailGb: 40, ramTotalGb: 64, diskFreeGb: 200, diskTotalGb: 400 };
const closed = closedPlaces([gameHostRow, fleetGameRow, { alias: "open-box", sshHost: "open-box", fleetNodeId: "open-1" }]);

test("closedPlaces: poolWork false closes the VPS alias and a fleet node id; other hosts stay open", () => {
  assert.deepEqual(Object.keys(closed).sort(), ["fleet:example-node-9", "vps"]);
  assert.match(closed.vps, /poolWork: false/);
  // The VPS is matched by the configured alias or job alias, never by a hostname baked into code.
  assert.deepEqual(Object.keys(closedPlaces([{ alias: "box-a", sshHost: "t3-box-a", poolWork: false }], { vpsAliases: ["box-a"] })), ["vps"]);
  assert.deepEqual(closedPlaces([{ alias: "box-a", poolWork: false }], { vpsAliases: ["other"] }), {});
  assert.deepEqual(closedPlaces({ hosts: [{ alias: "vps", poolWork: true }] }), {});
});

test("a Linux pool job (--need os=linux) is never placed on a host marked as the game host", () => {
  for (const text of ["os=linux", "cpu", "os=linux,tool=cargo", "os=linux,cpu:5g"]) {
    const r = buildCandidates(parseNeed(text), {
      vps: reachableVps, vpsNode, fleetNodes: [vpsNode, gameFleetNode, linuxFriend], closedPlaces: closed,
      colab: { available: false }, gcp: { available: false }, boat: { available: false }, pc: null,
    });
    const places = r.candidates.map((c) => c.place);
    assert.ok(!places.includes("vps"), `${text}: ${places.join(", ")}`);
    assert.ok(!places.includes("fleet:example-node-9"), `${text}: ${places.join(", ")}`);
    assert.ok(places.includes("fleet:friend-1"), `${text}: the open Linux machine still takes it (${places.join(", ")})`);
    assert.ok(r.notes.some((n) => /^vps: closed to pool work/.test(n)), r.notes.join("\n"));
    // Nor does the FleetHub queue offer it the closed boxes.
    assert.deepEqual(r.queueTargets.map((t) => t.place).sort(), ["fleet:friend-1"]);
  }
  // Without the mark the same snapshot does put it on the vps first: the mark is what keeps it off.
  const open = buildCandidates(parseNeed("os=linux"), { vps: reachableVps, vpsNode, fleetNodes: [vpsNode, linuxFriend], closedPlaces: {}, colab: { available: false }, gcp: { available: false }, boat: { available: false }, pc: null });
  assert.equal(open.candidates[0].place, "vps");
  assert.notEqual(cpuRoutingOrder({ closedPlaces: closed })[0], "vps");
});

test("an explicit --here pin on the game host itself still runs there", () => {
  const r = buildCandidates(parseNeed("os=linux"), { here: true, onVps: true, vps: reachableVps, vpsNode, closedPlaces: closed });
  assert.deepEqual(r.candidates.map((c) => c.place), ["vps"]);
});

test("placementSnapshot neither probes nor hops to a closed vps, and probes Boat and the PC instead", async () => {
  const calls = { vps: 0, hop: 0, boat: 0 };
  const probes = {
    vps: async () => { calls.vps++; return reachableVps; },
    fleet: async () => ({ configured: true, reachable: true, nodes: [vpsNode, linuxFriend], leases: [], routing: { cpuOrder: ["vps"], gpuOrder: [], disabled: [] } }),
    boat: async () => { calls.boat++; return { available: true, billing: {}, sandboxes: [] }; },
    pc: async () => null,
    hop: () => { calls.hop++; return null; },
  };
  const snap = await placementSnapshot(parseNeed("os=linux"), { probes, hop: true, closedPlaces: closed, costOrder: null });
  assert.equal(calls.vps, 0);
  assert.equal(calls.hop, 0);
  assert.equal(calls.boat, 1);
  assert.equal(snap.vps.reachable, false);
  assert.equal(snap.deferredPlaces, undefined);
});

test("readClosedPlaces reads hosts.json from COMPUTE_HOSTS_FILE", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "game-host-"));
  const file = path.join(dir, "hosts.json");
  writeFileSync(file, JSON.stringify({ version: 1, hosts: [gameHostRow] }));
  assert.deepEqual(Object.keys(readClosedPlaces({ ...process.env, COMPUTE_HOSTS_FILE: file })), ["vps"]);
  assert.deepEqual(readClosedPlaces({ ...process.env, COMPUTE_HOSTS_FILE: path.join(dir, "missing.json") }), {});
});

test("the live check fails on any pool job that landed on a closed host in the window", () => {
  const now = Date.parse("2026-12-21T12:00:00Z");
  const rows = [
    { src: "pool", place: "vps", ts: "2026-12-21T11:00:00Z", need: "os=linux" },
    { src: "pool", place: "fleet:example-node-9", ts: "2026-12-21T10:00:00Z", need: "cpu" },
    { src: "pool", place: "fleet:friend-1", ts: "2026-12-21T11:00:00Z", need: "cpu" },
    { src: "pool", place: "vps", ts: "2026-12-19T11:00:00Z", need: "cpu" }, // outside 24 h
    { src: "here", place: "vps", ts: "2026-12-21T11:30:00Z", need: "cpu" }, // not a pool job
  ];
  const jobs = closedPlaceJobs(rows, closed, now - 24 * 3600_000);
  assert.equal(jobs.length, 2);
  const bad = closedVerdict(jobs, closed, 24);
  assert.equal(bad.ok, false);
  assert.ok(bad.lines.includes("FAIL vps: 1 pool job(s) in the last 24 h"), bad.lines.join("\n"));
  assert.equal(closedVerdict([], closed, 24).ok, true);
  assert.match(closedVerdict([], {}, 24).lines[0], /nothing to check/);
});

test("a box serving live games is last, gets nothing while overloaded, and cross builds go to the Colab runner", () => {
  const runner = (name, load) => ({ name, host: name, ssh: [], load, cores: 8 });
  const colabRunners = [runner("door-runner", 2)];
  const places = (need, load1, extra = {}) => buildCandidates(parseNeed(need), {
    vps: { ...reachableVps, cores: 8, load1, gameServersRunning: 7 }, vpsNode, fleetNodes: [linuxFriend], closedPlaces: {},
    colabRunners, colab: { available: false }, gcp: { available: false }, boat: { available: false }, pc: null, ...extra,
  }).candidates.map((c) => c.place);
  assert.deepEqual(places("cpu", 1), ["fleet:friend-1", "colab:door-runner", "vps"]);
  assert.deepEqual(places("cpu", 9), ["fleet:friend-1", "colab:door-runner"]);
  const hot = { ...linuxFriend, telemetry: { ...linuxFriend.telemetry, cpuPct: 70 } };
  assert.deepEqual(places("cpu", 9, { fleetNodes: [hot] }), ["colab:door-runner", "fleet:friend-1"]);
  // A machine the job does not fit on still comes before the live box.
  const full = { ...linuxFriend, telemetry: { ...linuxFriend.telemetry, cpuPct: 78 } };
  assert.deepEqual(places("cpu", 1, { fleetNodes: [full], colabRunners: [] }), ["fleet:friend-1", "vps"]);
  const cross = "cross=x86_64-pc-windows-msvc";
  assert.deepEqual(places(cross, 1), ["colab:door-runner", "vps"]);
  const boxFriend = { ...linuxFriend, capabilities: { crossTargets: ["x86_64-pc-windows-msvc"] } };
  assert.deepEqual(places(cross, 1, { fleetNodes: [boxFriend] }), ["colab:door-runner", "fleet:friend-1", "vps"]);
  assert.deepEqual(places(cross, 9), ["colab:door-runner"]);
  assert.deepEqual(places(cross, 9, { colabRunners: [] }), []);
  assert.deepEqual(places(cross, 1, { cmd: "blood build --target x86_64-pc-windows-msvc" }), ["colab:door-runner", "vps"]);
  assert.deepEqual(places("cpu", 9, { colabRunners: [runner("a", 1), runner("b", 8.1)] }), ["fleet:friend-1", "colab:a"]);
  assert.deepEqual(places("os=windows", 1), []);
  // On a server over its core count, or with a full disk, the runners come first and the box itself stays the fallback.
  const own = { onVps: true, fleetNodes: [], vps: { ...reachableVps, cores: 12, load1: 40 } };
  assert.deepEqual(places("cpu", 0, own), ["colab:door-runner", "vps"]);
  assert.deepEqual(places("cpu", 0, { ...own, vps: { ...own.vps, load1: 1, diskFreeGb: 16 } }), ["colab:door-runner", "vps"]);
  assert.equal(places("cpu", 0, { ...own, vps: { ...own.vps, load1: 1 } })[0], "vps");
});

test("a checkout keeps to one Colab runner until that one is clearly busier", () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "sticky-"));
  const first = (a, b) => runnersFor([{ name: "a", load: a }, { name: "b", load: b }], cwd)[0].name;
  const own = first(1, 1);
  const other = own === "a" ? "b" : "a";
  const at = (mine, theirs) => (own === "a" ? first(mine, theirs) : first(theirs, mine));
  assert.equal(at(4, 1), own);
  assert.equal(at(7, 1), other);
});

test("a pin on a box whose live games already fill it waits", () => {
  const r = buildCandidates(parseNeed("cpu"), { here: true, onVps: true, vps: { ...reachableVps, cores: 8, load1: 9, gameServersRunning: 7 }, closedPlaces: {} });
  assert.deepEqual([r.candidates.length, r.waiting[0].place], [0, "vps"]);
});

test("a job that needs a file from its host goes to a rented machine only when that one says it holds it", () => {
  const ask = (load1, runner = {}) => buildCandidates(parseNeed("os=linux,data=/srv/ark/server"), {
    vps: { ...reachableVps, cores: 8, load1, gameServersRunning: 7 }, vpsNode, fleetNodes: [linuxFriend], closedPlaces: {},
    colabRunners: [{ name: "door-runner", host: "colab-door", ssh: [], load: 1, cores: 8, ...runner }], colab: { available: true, sessions: [] }, gcp: { available: false }, boat: { available: false }, pc: null,
  });
  const got = ask(1);
  assert.deepEqual(got.candidates.map((c) => c.place), ["fleet:friend-1", "vps"]);
  assert.ok(got.notes.some((n) => n.startsWith("colab:door-runner: lacks data /srv/ark/server")), got.notes.join("\n"));
  const holds = { data: ["/srv/ark/server"] };
  assert.ok(ask(1, holds).candidates.some((c) => c.place === "colab:door-runner"));
  // Busy places are waited for, but only those that could take the job.
  assert.deepEqual(ask(9, { load: 9 }).waiting.map((w) => w.place), ["vps"]);
  assert.deepEqual(ask(9, { load: 9, ...holds }).waiting.map((w) => w.place), ["colab:door-runner", "vps"]);
});

test("a --here job on a PC too busy beside a game waits for it", () => {
  const pc = { local: true, activeGames: [{ name: "Game" }], ramTotalGb: 64, ramFreeGb: 40, cpuPct: 99, cores: 16 };
  const r = buildCandidates(parseNeed("cpu"), { here: true, pc });
  assert.deepEqual([r.candidates.length, r.waiting?.[0]?.place], [0, "pc"]);
});
