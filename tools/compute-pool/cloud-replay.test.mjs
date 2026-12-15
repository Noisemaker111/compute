// --cloud is a no-op (compute.mjs parseRunArgs). Proof, two ways:
// 1. Replay every recorded decision that carried --cloud (fixtures/cloud-decisions.json, from the PC's and the vps's
//    decisions.jsonl) with the one place the flag took away, this PC, put back where today's routing ranks it. Every job
//    that landed on vps, Boat, Colab or a fleet machine lands on the same place.
// 2. The real buildCandidates, with an idle PC beside each of those places, ranks the same place first with and without it.
// Refresh the fixture (reads the ledgers, writes only place classes and order: no commands, paths or ids):
//   node tools/compute-pool/cloud-replay.test.mjs --refresh <decisions.jsonl>[=pc|vps] ...
import "./test-env.mjs";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { buildCandidates, orderedPlaceKeys, parseNeed, routingKeyOf } from "./place.mjs";

const FIXTURE = path.join(import.meta.dirname, "fixtures", "cloud-decisions.json");
const KEPT = new Set(["vps", "boat", "colab", "fleet"]);

/** One ledger row -> { from, need, places (anonymised, tried order), chosen (index or -1) }, or null. */
export function compactDecision(d, from) {
  if (!(d?.flags ?? []).includes("--cloud") || !Array.isArray(d.candidates)) return null;
  const real = d.candidates.map((c) => c.place);
  const names = new Map();
  const anon = (p) => {
    const [cls, rest] = [p.split(":")[0], p.split(":").slice(1).join(":")];
    if (!rest || rest === "new") return p;
    if (!names.has(p)) names.set(p, `${cls}:${cls[0]}${names.size + 1}`);
    return names.get(p);
  };
  const chosenRaw = d.chosen ? String(d.chosen).replace(/ \(.*\)$/, "") : null;
  let chosen = chosenRaw ? real.indexOf(chosenRaw) : -1;
  // A new VM gets its name only once it opens: `boat:new` is recorded as chosen `boat:bx_...`.
  if (chosen < 0 && chosenRaw) chosen = real.indexOf(`${chosenRaw.split(":")[0]}:new`);
  return { from, need: d.need, places: real.map(anon), chosen, chosenClass: chosenRaw ? chosenRaw.split(":")[0] : null };
}

/**
 * Where the job lands without --cloud: the recorded places, in the order the hub tried them, with this PC put back where
 * today's routing ranks it (before the first place ranked after it). Places tried before the recorded choice refused,
 * so the job lands on the first place in the new list that is not one of them.
 */
export function replayWithoutCloud(row) {
  const need = parseNeed(row.need);
  if (row.chosen < 0) return null;
  const refused = new Set(row.places.slice(0, row.chosen));
  const places = [...row.places];
  if (!need.gpu && !need.local && !places.includes("pc")) {
    const fleetNodes = places.filter((p) => p.startsWith("fleet:")).map((p) => ({ id: p.slice(6) }));
    const order = orderedPlaceKeys(need, { fleetNodes }, places.map(routingKeyOf));
    const rank = (p) => order.indexOf(routingKeyOf(p));
    const at = places.findIndex((p) => rank(p) > rank("pc"));
    places.splice(at < 0 ? places.length : at, 0, "pc");
  }
  return places.find((p) => !refused.has(p)) ?? null;
}

function loadFixture() {
  const { rows } = JSON.parse(readFileSync(FIXTURE, "utf8"));
  return rows.flatMap(({ n, ...row }) => Array.from({ length: n }, () => row));
}

test("every recorded --cloud decision that landed on vps, Boat, Colab or fleet lands there without the flag", () => {
  const rows = loadFixture();
  assert.ok(rows.length >= 700, `fixture has ${rows.length} decisions`);
  const tally = { same: 0, kept: 0, gcpToIdlePc: 0, nowhere: 0 };
  for (const row of rows) {
    if (row.chosen < 0) {
      tally.nowhere++;
      continue;
    }
    const was = row.places[row.chosen];
    const now = replayWithoutCloud(row);
    if (KEPT.has(row.chosenClass)) {
      tally.kept++;
      assert.equal(now, was, `${row.from} ${row.need}: ${row.places.join(" > ")} chose ${was}`);
    } else if (row.chosenClass === "gcp" && now === "pc") tally.gcpToIdlePc++;
    if (now === was) tally.same++;
  }
  // The flag's only effect: with vps, Boat and Colab all refusing, an idle PC goes before a GCP VM (minutes to boot, credit).
  assert.ok(tally.kept >= 600, JSON.stringify(tally));
  assert.equal(tally.same + tally.gcpToIdlePc + tally.nowhere, rows.length, JSON.stringify(tally));
});

test("buildCandidates: an idle PC never outranks a vps, Boat, fleet or Colab place, so --cloud changes nothing there", () => {
  const need = parseNeed("cpu");
  const idlePc = { local: true, cores: 16, cpuPct: 5, ramFreeGb: 40, ramTotalGb: 64, diskFreeGb: 500, activeGames: [] };
  const off = { available: false, error: "off" };
  const places = {
    vps: { vps: { reachable: true, cores: 8, cpuPct: 10, load1: 0.5, ramAvailGb: 50, diskFreeGb: 500 } },
    boat: { boat: { available: true, sandboxes: [], billing: {
      plan: "box_20", planEnd: "2030-06-01T14:30:00.000Z", planHoursLeft: 550, planHours: 555, cancelsAtEnd: true, walletUsd: 5, keepGoing: false,
      nextStartUsd: 0, canStart: true, blocked: null, startsLeftToday: 200, types: { small: true, default: true, large: true, xlarge: false },
    } } },
    fleet: { fleetNodes: [{ id: "friend", label: "friend", online: true, caps: ["workspace"], hardware: { cores: 8, ramTotalGb: 32 }, limits: { maxRamGb: 16 }, telemetry: { ramFreeGb: 20, diskFreeGb: 200 } }] },
    colab: { colab: { available: true, sessions: [] } },
  };
  for (const [name, extra] of Object.entries(places)) {
    const snap = { vps: { reachable: false }, boat: off, colab: off, gcp: off, fleetNodes: [], sync: true, now: Date.now(), ...extra, pc: idlePc };
    const plain = buildCandidates(need, snap).candidates.map((c) => c.place);
    const cloud = buildCandidates(need, { ...snap, cloud: true }).candidates.map((c) => c.place);
    assert.ok(plain.includes("pc"), `${name}: the idle PC is offered without --cloud (${plain.join(", ")})`);
    assert.equal(routingKeyOf(plain[0]).split(":")[0], name, `${name}: ${plain.join(" > ")}`);
    assert.equal(plain[0], cloud[0], `${name}: same first place with and without --cloud`);
  }
});

if (process.argv.includes("--refresh")) {
  const sources = process.argv.slice(process.argv.indexOf("--refresh") + 1);
  const seen = new Map();
  for (const src of sources) {
    const [file, from = "pc"] = src.split(/=(?=pc$|vps$)/);
    for (const line of readFileSync(file, "utf8").split("\n")) {
      let d;
      try {
        d = JSON.parse(line);
      } catch {
        continue;
      }
      const row = compactDecision(d, from);
      if (!row) continue;
      const key = JSON.stringify(row);
      seen.set(key, (seen.get(key) ?? 0) + 1);
    }
  }
  const rows = [...seen].map(([k, n]) => ({ n, ...JSON.parse(k) }));
  writeFileSync(FIXTURE, `${JSON.stringify({ about: "Every decisions.jsonl row that carried --cloud: place classes in the order the hub tried them, and which one ran. n = identical rows.", decisions: rows.reduce((s, r) => s + r.n, 0), rows }, null, 0).replace(/\{"n"/g, '\n{"n"')}\n`);
  console.log(`wrote ${rows.length} distinct rows (${rows.reduce((s, r) => s + r.n, 0)} decisions) to ${FIXTURE}`);
}
