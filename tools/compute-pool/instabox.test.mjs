import "./test-env.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {
  INSTABOX_AUTO_SUSPEND,
  INSTABOX_DEFAULT_SNAPSHOT,
  INSTABOX_DEFAULT_TEMPLATE,
  deleteSandbox,
  instaboxGuard,
  instaboxLine,
  instaboxSpecFor,
  openInstabox,
  parseInstaboxJson,
  parseUsage,
  probeInstabox,
  resolveInstaboxApiKey,
} from "./instabox.mjs";
import { buildCandidates } from "./place.mjs";

const SAMPLE_USAGE_JSON = {
  machines: 2,
  snapshots: 1,
  limits: {
    maxMachines: 500,
    machineSpecs: [
      { vcpus: 4, memMiB: 8192, persistentDiskGiB: 20 },
      { vcpus: 2, memMiB: 4096, persistentDiskGiB: 20 },
      { vcpus: 8, memMiB: 16384, persistentDiskGiB: 20 },
    ],
  },
  cost: {
    periodEnd: "2027-01-01T00:00:00Z",
    running: 1,
    costUSD: 0.42,
    allowanceUSD: 5,
    creditRemainingUSD: 4.58,
    creditsUSD: 0,
    overageUSD: 0,
    autoTopUp: true,
    starts: {
      windows: [
        { window: "day", included: 500, used: 3, max: 500 },
        { window: "hour", included: 200, used: 2, max: 200 },
        { window: "minute", included: 30, used: 1, max: 30 },
      ],
      nextStartUSD: 0,
      extraStarts: "fail",
    },
  },
  org: { tier: "pro" },
};

test("parseUsage and instaboxSpecFor normalize Pro specs and size jobs cleanly", () => {
  const usage = parseUsage(SAMPLE_USAGE_JSON);
  assert.equal(usage.tier, "pro");
  assert.equal(usage.machines, 2);
  assert.equal(usage.creditRemainingUsd, 4.58);
  assert.equal(usage.startsDay.remaining, 497);
  assert.deepEqual(usage.machineSpecs.map((s) => s.vcpus), [2, 4, 8]);

  assert.equal(instaboxSpecFor({ cores: 2, ramGb: 2 }, usage).vcpus, 2);
  assert.equal(instaboxSpecFor({ cores: 4, ramGb: 6 }, usage).vcpus, 4);
  assert.equal(instaboxSpecFor({ cores: 8, ramGb: 12 }, usage).vcpus, 8);
  assert.equal(instaboxSpecFor({ quiet: true, cores: 1, ramGb: 2 }, usage).vcpus, 8);
  assert.equal(instaboxSpecFor({ cores: 2, ramGb: 32 }, usage), null);
});

test("instaboxGuard blocks low credit, overage, start burst fees, and quota exhaustion", () => {
  const usage = parseUsage(SAMPLE_USAGE_JSON);
  const spec = instaboxSpecFor({ cores: 4, ramGb: 4 }, usage);
  assert.equal(instaboxGuard(usage, { spec }).ok, true);

  // Low credit at or below reserve -> refused
  const lowCredit = { ...usage, creditRemainingUsd: 0.2, creditsUsd: 0 };
  const rLow = instaboxGuard(lowCredit, { spec });
  assert.equal(rLow.ok, false);
  assert.match(rLow.reason, /credit low/i);

  // Explicit overage cap allows running past included credit when under cap
  assert.equal(instaboxGuard(lowCredit, { spec, maxOverageUsd: 5 }).ok, true);

  // Existing overage above cap -> refused
  const over = { ...usage, overageUsd: 1.5 };
  assert.equal(instaboxGuard(over, { spec, maxOverageUsd: 1 }).ok, false);

  // Paid extra start -> refused with window detail
  const burst = { ...usage, nextStartUsd: 0.05, startsMinute: { max: 30, used: 30, remaining: 0 } };
  const rBurst = instaboxGuard(burst, { spec });
  assert.equal(rBurst.ok, false);
  assert.equal(rBurst.burst, true);
  assert.match(rBurst.reason, /30\/min start limit/i);

  // Quota full -> refused for new create, allowed for resume
  const full = { ...usage, machines: 500, maxMachines: 500 };
  assert.equal(instaboxGuard(full, { spec }).ok, false);
  assert.equal(instaboxGuard(full, { spec, isResume: true }).ok, true);
});

test("openInstabox boots from default snapshot t3os-base with auto-suspend and falls back cleanly", async () => {
  const calls = [];
  const run = async (args) => {
    calls.push(args);
    if (args[0] === "usage") return { ok: true, code: 0, out: JSON.stringify(SAMPLE_USAGE_JSON), err: "" };
    if (args[0] === "create" && args.includes("--snapshot")) {
      return {
        ok: true,
        code: 0,
        out: `Creating pool-abc123: queued\n  succeeded\n${JSON.stringify({ id: "m_test123", name: "pool-abc123", state: "running" })}`,
        err: "",
      };
    }
    return { ok: true, code: 0, out: "[]", err: "" };
  };

  const res = await openInstabox({ need: { cores: 4, ramGb: 4 }, id: "cj-abc123", run });
  assert.equal(res.ok, true);
  assert.equal(res.sandbox.id, "m_test123");
  assert.equal(res.from, INSTABOX_DEFAULT_SNAPSHOT);
  assert.equal(res.autoSuspend, INSTABOX_AUTO_SUSPEND);
  const createCall = calls.find((c) => c[0] === "create");
  assert.ok(createCall.includes("--snapshot") && createCall.includes("t3os-base"));
  assert.ok(createCall.includes("--auto-suspend") && createCall.includes("10m"));

  // Snapshot boot failure falls back to universal template
  const fbCalls = [];
  const fbRun = async (args) => {
    fbCalls.push(args);
    if (args[0] === "usage") return { ok: true, code: 0, out: JSON.stringify(SAMPLE_USAGE_JSON), err: "" };
    if (args[0] === "create" && args.includes("--snapshot")) return { ok: false, code: 4, out: "", err: "snapshot not found" };
    if (args[0] === "create" && args.includes("--template")) return { ok: true, code: 0, out: JSON.stringify({ id: "m_fb1", name: "pool-fb" }), err: "" };
    return { ok: true, code: 0, out: "[]", err: "" };
  };
  const fb = await openInstabox({ need: { cores: 2, ramGb: 2 }, id: "cj-fb", run: fbRun });
  assert.equal(fb.ok, true);
  assert.equal(fb.from, null);
  assert.ok(fbCalls.some((c) => c[0] === "create" && c.includes("--template") && c.includes(INSTABOX_DEFAULT_TEMPLATE)));
});

test("deleteSandbox confirms removal, parseInstaboxJson handles progress prefixes, and API key resolves from file", async () => {
  assert.deepEqual(parseInstaboxJson("Creating box...\n  succeeded\n{\"id\":\"m_1\"}"), { id: "m_1" });
  const key = resolveInstaboxApiKey({
    env: {},
    exists: (p) => p.endsWith("instabox-api-key.txt"),
    readFile: () => "ibk_synthetic_test_value\n",
    home: "/tmp/home",
  });
  assert.equal(key, "ibk_synthetic_test_value");

  const calls = [];
  const del = await deleteSandbox({
    id: "m_1",
    run: async (args) => {
      calls.push(args);
      if (args[0] === "rm") return { ok: true, code: 0, out: "deleted", err: "" };
      if (args[0] === "ls") return { ok: true, code: 0, out: "[]", err: "" };
      return { ok: false, code: 1, out: "", err: "" };
    },
  });
  assert.equal(del.gone, true);
  assert.deepEqual(calls[0], ["rm", "m_1", "--yes"]);
});

test("probeInstabox, instaboxLine, and buildCandidates wire InstaBox into compute placement", async () => {
  const p = await probeInstabox({
    bin: "/usr/local/bin/instabox",
    run: async (args) => {
      if (args[0] === "usage") return { ok: true, code: 0, out: JSON.stringify(SAMPLE_USAGE_JSON), err: "" };
      if (args[0] === "ls") return { ok: true, code: 0, out: JSON.stringify([{ id: "m_1", name: "t3-a", state: "suspended" }]), err: "" };
      return { ok: false, code: 1, out: "", err: "" };
    },
  });
  assert.equal(p.available, true);
  const line = instaboxLine(p);
  assert.match(line, /InstaBox \(pro\): \$4\.58 credit left/);
  assert.match(line, /0 running, 1 paused \(\$0\/h\)/);
  assert.match(line, /snapshot:t3os-base/);

  const { candidates } = buildCandidates(
    { cores: 4, ramGb: 4 },
    {
      vps: { reachable: false, error: "off" },
      boat: { available: false, error: "off" },
      instabox: { available: true, usage: parseUsage(SAMPLE_USAGE_JSON), snapshot: "t3os-base" },
      colab: { available: false, error: "off" },
      gcp: { available: false, error: "off" },
      fleetNodes: [],
      pc: null,
    },
  );
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].place, "instabox:new");
  assert.equal(candidates[0].kind, "instabox");
  assert.match(candidates[0].why, /snapshot:t3os-base/);
});
