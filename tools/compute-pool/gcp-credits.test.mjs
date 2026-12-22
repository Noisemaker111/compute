// Proof tests for replacing the flat $2.35/day GCP credit guess with the official customize-hub billing figure
// (/api/usage/gcp-credits), showing reading age, refusing missing/stale/$0 readings, and enforcing dailyCapUsd
// across pool jobs, the Dec 27 door runner, and cloud T3 workers.
import "./test-env.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { gcpBalance, gcpBalanceLines, gcpRows, creditLines, warnings } from "./capacity.mjs";
import { costLines } from "./cost.mjs";
import { costOrder } from "./cost-order.mjs";
import { checkGcpStartGuards, creditGuard, dailyCapGuard, DEFAULT_GCP, FALLBACK_PRICES, gcpInventoryLines, openGcp } from "./gcp.mjs";
import { fetchOfficialGcpCredits, GCP_CREDIT_MAX_AGE_MS, officialCreditSummary, parseHubGcpCredits } from "./gcp-credits.mjs";
import { doorVmKeeper, doorVmUp, doorVmUsdDay, DOOR_VM_DEFAULTS, startDoorVm } from "./gcp-door.mjs";
import { parseNeed } from "./place.mjs";

// Tonight's exact real state (2026-12-22T01:38:13Z / 8:38 PM EST):
// - Old compute state: console read $89.76 on Dec 20 06:14Z, $0.3201 metered since, prior read $107.18 on Dec 14 04:30Z
//   ($3.16 metered between reads -> flat $2.35/day guess -> old code printed "$85.19"!).
// - Official customize hub /api/usage/gcp-credits (Google Cloud Billing Pub/Sub budgets): $0.00 left as of 8:15 PM
//   (2026-12-22T01:15:37.506Z), $167.38 gross / $7.38 net real money already billed.
const TONIGHT_NOW = Date.parse("2026-12-22T01:38:13.781Z");
const TONIGHT_AS_OF = "2026-12-22T01:15:37.506Z";
const TONIGHT_HUB_PAYLOAD = {
  version: 1,
  accounts: [
    {
      id: "grant-2027-12-07-100",
      label: "Google Developer Program credit · expires Dec 7, 2027",
      windows: [{ id: "balance", kind: "other", label: "$0 of $100 left · as of 8:15 PM", usedPercent: 100 }],
    },
  ],
};
const TONIGHT_ENRICHMENT = {
  asOf: TONIGHT_AS_OF,
  grossUsd: 167.38,
  realSpendUsd: 7.38,
  lastPullAt: "2026-12-22T01:38:38.272Z",
};
const TONIGHT_OLD_ANCHORS = [
  { usd: 107.18, asOf: "2026-12-14T04:30:00.000Z", meteredSincePrev: null },
  { usd: 89.76, asOf: "2026-12-20T06:14:20.000Z", meteredSincePrev: 3.16 },
];

test("tonight's real numbers: old flat-rate guess gave $85.19; new official hub reading reports $0.00 with age and refuses every GCP start", async () => {
  const official = parseHubGcpCredits(TONIGHT_HUB_PAYLOAD, {
    now: TONIGHT_NOW,
    enrichment: TONIGHT_ENRICHMENT,
    url: "http://127.0.0.1:3775/api/usage/gcp-credits",
  });
  assert.equal(official.status, "ok");
  assert.equal(official.remainingUsd, 0);
  assert.equal(official.realSpendUsd, 7.38);
  assert.equal(official.asOf, TONIGHT_AS_OF);
  assert.ok(official.ageMs > 20 * 60_000 && official.ageMs < 25 * 60_000, `ageMs=${official.ageMs}`);

  // Even when gcp.json still carries the stale Dec 20 $89.76 console read and $107.18/$89.76 anchors,
  // capacity/cost/inventory MUST report $0.00 (never $85.19 or $89.44) and show how old the reading is.
  const gcpSnap = {
    available: true,
    project: "example-compute-proj",
    creditUsd: 89.76,
    creditAsOf: "2026-12-20T06:14:20.000Z",
    spentUsd: 0.3201,
    spentAtProbeUsd: 0.3201,
    remainingUsd: 0,
    usableUsd: 0,
    floorUsd: 5,
    burnUsdH: 0.0017,
    onCreditAccount: true,
    officialCredits: official,
    vms: [],
    disks: [],
    addresses: [],
    buckets: [],
    snapshots: [],
    images: [],
    spendParts: { vms: 0.3, disks: 0, ips: 0, storage: 0.02, egress: 0 },
  };
  const bal = gcpBalance(gcpSnap, TONIGHT_OLD_ANCHORS, TONIGHT_NOW);
  assert.equal(bal.status, "ok");
  assert.equal(bal.remainingUsd, 0, "must report $0.00, NEVER $85.19");
  assert.equal(bal.estimate, undefined, "no flat-rate estimate field");

  const rows = gcpRows(gcpSnap, { rows: [], gcp: { anchors: TONIGHT_OLD_ANCHORS } }, { now: TONIGHT_NOW });
  assert.equal(rows[0].remaining, 0);
  assert.match(rows[0].source, /official billing \(23m ago\)/);

  const creditsText = creditLines({ rows }, TONIGHT_NOW).join("\n");
  assert.doesNotMatch(creditsText, /85\.19|89\.44|2\.35\/day/);
  assert.match(creditsText, /\$0\.00 left .*23m ago/);
  assert.match(creditsText, /REAL MONEY BILLED: \$7\.38/);

  const costText = costLines({ gcp: gcpSnap, gcpPrices: FALLBACK_PRICES, rows: [], capacity: { rows }, now: TONIGHT_NOW }).join("\n");
  assert.doesNotMatch(costText, /85\.19|89\.44|84\.44|2\.35\/day/);
  assert.match(costText, /\$0\.00 credit left \(23m ago/);

  const invText = gcpInventoryLines(gcpSnap, { now: TONIGHT_NOW }).join("\n");
  assert.doesNotMatch(invText, /89\.44|89\.76/);
  assert.match(invText, /\$0\.00 credit left \(23m ago/);

  const order = costOrder({ rows }, { now: TONIGHT_NOW });
  assert.equal(order.cpu.gcp.cls, "last");
  assert.match(order.cpu.gcp.why, /\$0\.00 GCP free credit left/);

  const w = warnings({ rows }, TONIGHT_NOW).join("\n");
  assert.match(w, /\$7\.38 real money/);

  // Every GCP start path refuses unconditionally (even if credit were reported):
  const cfg = { ...DEFAULT_GCP, project: "example-compute-proj", dailyCapUsd: 4.43, doorRunner: {} };
  const guard = checkGcpStartGuards({ cfg, official, proposedStandingUsdDay: 1.43, worstUsd: 0.06, now: TONIGHT_NOW });
  assert.equal(guard.ok, false);
  assert.equal(guard.blockedBy, "disabled");
  assert.match(guard.reason, /permanently disabled in code/i);

  // Door runner (Dec 27 cutover) MUST refuse without calling gcloud create/start/address:
  const gcloudCalls = [];
  const fakeRun = async (args) => {
    gcloudCalls.push(args);
    return { ok: true, out: "[]", err: "" };
  };
  await assert.rejects(
    doorVmUp({ cfg, run: fakeRun, officialCredits: official, now: TONIGHT_NOW, log: () => {} }),
    /refused to start door-runner:.*permanently disabled in code/i,
  );
  assert.ok(!gcloudCalls.some((c) => c[2] === "create" || c[2] === "start"), "no IP/VM create or start");

  const started = await startDoorVm({ d: DOOR_VM_DEFAULTS, cfg, run: fakeRun, officialCredits: official, now: TONIGHT_NOW, log: () => {} });
  assert.equal(started, false);
});

test("tonight's 62-min skewed Pub/Sub readings (03:32Z gross $172.24 vs 04:34Z net $18.85) never fabricate $6.61 credit", () => {
  const skewed = parseHubGcpCredits(
    {
      version: 1,
      accounts: [
        {
          id: "grant-2027-12-07-100",
          label: "Google Developer Program credit · expires Dec 7, 2027",
          windows: [{ id: "balance", kind: "other", label: "$6.61 of $100 left · as of Dec 21, 10:32 PM", usedPercent: 93.39 }],
        },
      ],
    },
    {
      now: Date.parse("2026-12-22T04:48:00Z"),
      enrichment: {
        asOf: "2026-12-22T03:32:24.004Z",
        grossPublishedAt: "2026-12-22T03:32:24.004Z",
        netPublishedAt: "2026-12-22T04:34:37.485Z",
        skewMs: 62 * 60_000 + 13_481,
        grossUsd: 172.24,
        realSpendUsd: 18.85,
      },
    },
  );
  assert.equal(skewed.status, "unknown");
  assert.equal(skewed.remainingUsd, null);
  assert.match(skewed.reason, /skewed by 62m/);

  // Same-timestamp reading with realSpendUsd > 0 MUST force remainingUsd: 0 even if payload claims $6.61 left.
  const billed = parseHubGcpCredits(
    {
      version: 1,
      accounts: [
        {
          id: "grant-2027-12-07-100",
          label: "Google Developer Program credit · expires Dec 7, 2027",
          windows: [{ id: "balance", kind: "other", label: "$6.61 of $100 left · as of Dec 21, 11:34 PM", usedPercent: 93.39 }],
        },
      ],
    },
    {
      now: Date.parse("2026-12-22T04:48:00Z"),
      enrichment: {
        asOf: "2026-12-22T04:34:37.485Z",
        grossPublishedAt: "2026-12-22T04:34:37.485Z",
        netPublishedAt: "2026-12-22T04:34:37.485Z",
        skewMs: 0,
        grossUsd: 178.85,
        realSpendUsd: 18.85,
      },
    },
  );
  assert.equal(billed.status, "ok");
  assert.equal(billed.remainingUsd, 0);
  assert.equal(billed.realSpendUsd, 18.85);
});

test("missing or unreachable customize hub reading says 'unknown' everywhere and refuses every GCP start", async () => {
  const unreachable = await fetchOfficialGcpCredits({
    url: "http://127.0.0.1:1/api/usage/gcp-credits",
    fetchImpl: async () => {
      throw new Error("ECONNREFUSED");
    },
    now: TONIGHT_NOW,
  });
  assert.equal(unreachable.status, "unknown");
  assert.equal(unreachable.remainingUsd, null);
  assert.match(officialCreditSummary(unreachable, TONIGHT_NOW), /GCP credit: unknown .*new GCP starts refused/);

  const waiting = parseHubGcpCredits(
    { version: 1, accounts: [{ id: "waiting", label: "Waiting for Google's first budget update", windows: [] }] },
    { now: TONIGHT_NOW },
  );
  assert.equal(waiting.status, "unknown");
  assert.equal(waiting.remainingUsd, null);

  for (const off of [unreachable, waiting, null]) {
    const g = creditGuard({ official: off, floorUsd: 5, worstUsd: 0.1, now: TONIGHT_NOW });
    assert.equal(g.ok, false);
    assert.match(g.reason, /unknown.*refusing to start anything on Google/i);

    const rows = gcpRows({ available: true, creditUsd: 89.76, officialCredits: off }, { rows: [] }, { now: TONIGHT_NOW });
    assert.equal(rows[0].remaining, null);
    assert.match(creditLines({ rows }, TONIGHT_NOW).join("\n"), /unknown/);
  }

  // openGcp refuses when hub is unreachable (even with high legacy creditUsd in gcp.json):
  const calls = [];
  const run = async (args) => {
    calls.push(args);
    if (args[0] === "billing") return { ok: true, out: JSON.stringify({ billingEnabled: true, billingAccountName: "billingAccounts/FREE" }), err: "" };
    if (args[2] === "describe") return { ok: true, out: JSON.stringify({ quotas: [] }), err: "" };
    return { ok: true, out: "[]", err: "" };
  };
  const r = await openGcp({
    need: parseNeed("cpu"),
    id: "cj-missing",
    hours: 1,
    liveJobIds: null,
    pubKey: "ssh-ed25519 AAA",
    run,
    cfg: { ...DEFAULT_GCP, project: "p", billingAccount: "billingAccounts/FREE", creditUsd: 89.76, creditAsOf: "2026-12-20T06:14:20Z" },
    officialCredits: unreachable,
  });
  assert.equal(r.ok, false);
  assert.match(r.reason, /permanently disabled in code/i);
  assert.ok(!calls.some((c) => c[2] === "create"));
});

test("stale customize hub reading (>24h old or hub-flagged) says 'unknown (stale)' and refuses every GCP start", async () => {
  // 48h old reading that still claimed $89.76 — MUST be treated as stale/unknown and refused!
  const staleByAge = parseHubGcpCredits(
    {
      version: 1,
      accounts: [
        {
          id: "grant-2027-12-07-100",
          label: "Google Developer Program credit · expires Dec 7, 2027",
          windows: [{ id: "balance", kind: "other", label: "$89.76 of $100 left · as of Dec 19, 8:00 PM", usedPercent: 10.24 }],
        },
      ],
    },
    { now: TONIGHT_NOW, maxAgeMs: GCP_CREDIT_MAX_AGE_MS },
  );
  assert.equal(staleByAge.status, "stale");
  assert.equal(staleByAge.stale, true);
  assert.equal(staleByAge.remainingUsd, null);
  assert.match(officialCreditSummary(staleByAge, TONIGHT_NOW), /unknown \(stale:.*old\).*refused/);

  // Explicit hub stale note:
  const staleByNote = parseHubGcpCredits(
    {
      version: 1,
      accounts: [
        {
          id: "grant-2027-12-07-100",
          label: "Google Developer Program credit · expires Dec 7, 2027",
          windows: [{ id: "balance", kind: "other", label: "$50 of $100 left · as of 8:15 PM (Google has not updated it since)", usedPercent: 50 }],
        },
      ],
    },
    { now: TONIGHT_NOW },
  );
  assert.equal(staleByNote.status, "stale");
  assert.equal(staleByNote.remainingUsd, null);

  // Guard refuses unconditionally and doorVmKeeper returns null when GCP is disabled in code:
  const cfg = { ...DEFAULT_GCP, project: "p", dailyCapUsd: 4.43, doorRunner: {} };
  const g = checkGcpStartGuards({ cfg, official: staleByAge, proposedStandingUsdDay: 1.43, worstUsd: 0.06, now: TONIGHT_NOW });
  assert.equal(g.ok, false);
  assert.equal(g.blockedBy, "disabled");
  assert.equal(creditGuard({ official: staleByAge, floorUsd: 5, worstUsd: 0.06, now: TONIGHT_NOW }).ok, false);
  assert.equal(doorVmKeeper({ cfg, run: async () => ({ ok: true, out: "tok", err: "" }), fetchImpl: async () => { throw new Error("should never fetch"); }, fetchOfficial: async () => staleByAge, log: () => {}, now: () => TONIGHT_NOW }), null);
});

test("dailyCapGuard math: $4.43/day cap allows door ($2.64) + 1 worker ($1.43), refuses a second worker or overrun; checkGcpStartGuards stays disabled", () => {
  const freshCredit = { status: "ok", remainingUsd: 80, asOf: new Date(TONIGHT_NOW - 600_000).toISOString(), ageMs: 600_000, stale: false };
  const cfg = { ...DEFAULT_GCP, dailyCapUsd: 4.43, floorUsd: 5 };
  const doorVm = { name: "door-runner", status: "RUNNING", labels: { "door-runner": "1" }, usdH: { total: 2.64 / 24 } };
  const workerVm = { name: "t3-worker", status: "RUNNING", labels: { "t3-worker": "1" }, usdH: { total: 1.43 / 24 } };

  // Hard kill-switch always overrides even a fresh credit reading:
  const killed = checkGcpStartGuards({ cfg, official: freshCredit, vms: [doorVm], proposedStandingUsdDay: 1.43, worstUsd: 0.06, now: TONIGHT_NOW });
  assert.equal(killed.ok, false);
  assert.equal(killed.blockedBy, "disabled");

  // Underlying guard math stays intact:
  assert.equal(dailyCapGuard({ capUsd: 4.43, vms: [doorVm], proposedStandingUsdDay: 1.43, worstUsd: 0.06 }).ok, true);
  const breachWorker = dailyCapGuard({ capUsd: 4.43, vms: [doorVm, workerVm], proposedStandingUsdDay: 1.43, worstUsd: 0.06 });
  assert.equal(breachWorker.ok, false);
  assert.match(breachWorker.reason, /over GCP's \$4\.43\/day cap/);

  const breachFloor = creditGuard({ official: { ...freshCredit, remainingUsd: 5.5 }, floorUsd: 5, worstUsd: 1.0, now: TONIGHT_NOW });
  assert.equal(breachFloor.ok, false);
  assert.match(breachFloor.reason, /below the \$5 floor/);

  const breachUnbilled = creditGuard({ official: { ...freshCredit, remainingUsd: 10.0 }, spentUsd: 5.5, floorUsd: 5, worstUsd: 0.06, now: TONIGHT_NOW });
  assert.equal(breachUnbilled.ok, false);
  assert.match(breachUnbilled.reason, /below the \$5 floor/);

  const doorDay = doorVmUsdDay(DOOR_VM_DEFAULTS, { core: { c3d: 0.00707 }, ramGb: { c3d: 0.000951 }, diskGbMonth: { "pd-balanced": 0.1 }, ip: { spotVmH: 0.0025 } });
  assert.equal(dailyCapGuard({ capUsd: 4.43, vms: [], proposedStandingUsdDay: doorDay }).ok, true);
});
