// Fast reads (stage 4.3): `--fast` status/cost must never wait on the slow live probes — the PC's 300 ms
// CPU sample + GPU broker, Boat's two CLI starts, or Cloudflare's live GraphQL read. Boat shows its cached
// display answer while fresh (never placement or the spend guard); placement snapshotting overlaps its
// file-only prep with the probe network wait.
import "./test-env.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { cachedBoatStatus, placementSnapshot, probePc, writeBoatStatusCache } from "../compute.mjs";
import { probeCloudflare } from "./cost.mjs";
import { parseNeed } from "./place.mjs";
import { premise } from "../premise.mjs";
// What each gated test needs from the machine (premise.mjs): where it does not hold, the test is reported not run.
const on_os_windows = premise("os=windows", import.meta.url);

const boatAnswer = { available: true, planHoursLeft: 489.8, sandboxes: [{ id: "sbx-1" }], guard: { ok: true }, type: "large" };

test("boat cache: a live answer is shown to --fast reads while fresh, marked cached with its readAt", () => {
  const t0 = Date.parse("2026-12-12T12:00:00Z");
  writeBoatStatusCache(boatAnswer, t0);
  const shown = cachedBoatStatus({ now: t0 + 30_000 });
  assert.equal(shown.available, true);
  assert.equal(shown.cached, true);
  assert.equal(shown.readAt, new Date(t0).toISOString());
  assert.equal(shown.planHoursLeft, boatAnswer.planHoursLeft);
});

test("boat cache: a stale answer is honestly skipped with its age, and an absent cache skips plainly", () => {
  const t0 = Date.parse("2026-12-12T12:00:00Z");
  writeBoatStatusCache(boatAnswer, t0);
  const stale = cachedBoatStatus({ now: t0 + 10 * 60_000 });
  assert.equal(stale.available, false);
  assert.match(stale.error, /^skipped \(--fast; last Boat read 10m ago\)$/);
  writeBoatStatusCache(null);
  writeBoatStatusCache({ available: false, error: "boat down" });
  // The stale cache on disk is untouched by non-available writes, so it still reads as stale, not live.
  assert.equal(cachedBoatStatus({ now: t0 + 11 * 60_000 }).available, false);
});

test("boat cache: no cache file at all => plain --fast skip, never a live read", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-boat-cache-"));
  const prev = process.env.COMPUTE_STATE_DIR;
  process.env.COMPUTE_STATE_DIR = dir;
  try {
    assert.deepEqual(cachedBoatStatus(), { available: false, error: "skipped (--fast)" });
  } finally {
    process.env.COMPUTE_STATE_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("probeCloudflare cachedOnly: returns the cache without any network, even with a valid token", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-cf-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cacheFile = path.join(dir, "cloudflare.json");
  const readAt = "2026-12-12T00:30:21.650Z";
  writeFileSync(cacheFile, JSON.stringify({ available: true, accountId: "acct-1", cycle: { start: "2026-11-20", end: "2026-12-20", days: 30 }, dos: { rows: 5, byDay: {} }, d1: { rows: 7, byDay: {} }, readAt }));
  const configFile = path.join(dir, "default.toml");
  writeFileSync(configFile, `oauth_token = \"tok\"\nexpiration_time = \"2999-01-01T00:00:00Z\"\n`);
  const out = await probeCloudflare({
    cachedOnly: true,
    cacheFile,
    configFile,
    fetchImpl: () => assert.fail("cachedOnly must never fetch"),
  });
  assert.equal(out.cached, true);
  assert.equal(out.readAt, readAt);
  assert.equal(out.dos.rows, 5);
});

on_os_windows.gate(test)("probePc --fast: no 300 ms CPU sample and no broker read (fields null), other readings kept", async () => {
  const pc = await probePc({ fast: true });
  assert.equal(pc.local, true);
  assert.equal(pc.cpuPct, null);
  assert.equal(pc.gpuBroker, null);
  // RAM/disk are in-process reads and stay.
  assert.ok(pc.ramTotalGb > 0);
});

on_os_windows.gate(test)("probePc --here: reads fresh host-load.json CPU%, else samples live CPU% instead of returning null", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-here-cpu-"));
  const prev = process.env.COMPUTE_STATE_DIR;
  process.env.COMPUTE_STATE_DIR = dir;
  t.after(() => {
    if (prev === undefined) delete process.env.COMPUTE_STATE_DIR;
    else process.env.COMPUTE_STATE_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(path.join(dir, "host-load.json"), JSON.stringify({ at: Date.now(), cpuPct: 31, cores: 24 }));
  const t0 = performance.now();
  const cached = await probePc({ here: true, gpu: false });
  assert.equal(cached.cpuPct, 31);
  assert.equal(cached.gpuBroker, null);
  assert.ok(performance.now() - t0 < 2500, "uses fresh host-load.json without waiting on nvidia-smi or slow probes");

  rmSync(path.join(dir, "host-load.json"));
  const sampled = await probePc({ here: true, gpu: false });
  assert.equal(typeof sampled.cpuPct, "number", "falls back to live sampleCpuPct when host-load.json is absent");
  assert.ok(sampled.cpuPct >= 0 && sampled.cpuPct <= 100);
});

const vpsNode = { id: "game-host-1", label: "game-host", online: true, hardware: { hostname: "game-host", platform: "linux", cores: 16, ramTotalGb: 64 }, limits: { enabled: true } };
test("placementSnapshot tier-1 still carries colab and gcp after the prep/probe overlap", async () => {
  const reachableVps = { reachable: true, cores: 16, load1: 1, ramAvailGb: 40, ramTotalGb: 64, diskFreeGb: 200, diskTotalGb: 400 };
  const probes = {
    vps: async () => reachableVps,
    fleet: async () => ({ configured: true, reachable: true, nodes: [vpsNode], leases: [], routing: { cpuOrder: [], gpuOrder: [], disabled: [] } }),
    boat: async () => assert.fail("tier-1 must not probe boat"),
    pc: async () => assert.fail("tier-1 must not probe pc"),
  };
  const snap = await placementSnapshot(parseNeed("cpu"), { probes });
  assert.ok("colab" in snap && "gcp" in snap, JSON.stringify(Object.keys(snap)));
  assert.equal(snap.vps.reachable, true);
  assert.deepEqual(snap.deferredPlaces, ["boat", "pc"]);
});
