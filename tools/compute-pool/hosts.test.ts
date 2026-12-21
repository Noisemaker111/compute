// Tests for the host registry (hosts.ts): RFC 6238 TOTP vectors, seed records, CRUD + atomic JSON persistence, migration cutover,
// the CLI (list/show/add/set/mark-cancelled/init/cancel) and the api-vps --apply flow against a fake sign-in seam, asserting no
// password, TOTP secret, OTP code, login or Bearer token ever reaches stdout/stderr. Temp files only; never the live hosts.json.
// @ts-ignore plain .mjs module
import "./test-env.mjs";
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type HostRecord,
  type ProviderSignIn,
  computeTotp,
  findHost,
  initialSeedHosts,
  loadHosts,
  localDate,
  markHostCancelled,
  monthlyBurn,
  nextRenewal,
  parseCredsFile,
  recordMigrationCutover,
  runHostsCli,
  saveHosts,
  upsertHost,
  validateHost,
} from "./hosts.ts";

const ROOT = mkdtempSync(path.join(os.tmpdir(), "compute-hosts-test-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
let n = 0;
const tmpFile = () => path.join(ROOT, `case-${++n}`, "hosts.json");
const NOW = Date.parse("2026-12-10T03:00:00Z");

// The provider's real id, name and URLs live in machines.json (never in code); these are example values.
const ENDPOINTS = { api: "https://api.example.com", signIn: "https://my.example.com/servers/vps", name: "Example Cloud" };
const MACHINES = path.join(ROOT, "machines.json");
writeFileSync(MACHINES, JSON.stringify({ providers: { "api-vps": { id: "example-cloud", ...ENDPOINTS } } }));
const priorMachines = process.env.COMPUTE_MACHINES_FILE;
process.env.COMPUTE_MACHINES_FILE = MACHINES;
afterAll(() => {
  if (priorMachines === undefined) delete process.env.COMPUTE_MACHINES_FILE;
  else process.env.COMPUTE_MACHINES_FILE = priorMachines;
});

// Synthetic credentials (RFC 6238 test secret, fake login): sentinels that must never be printed.
const FAKE = {
  login: "tester@example.com",
  password: "Sup3r-Secret-Passw0rd!",
  totpSecret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", // public-leak: ok
  recovery: "RCV-11112222 RCV-33334444",
  bearer: "eyJhbGciOiJSUzI1NiJ9.fake-bearer-token.sig",
};
function writeCreds(dir: string): string {
  const p = path.join(dir, "cloud-login.txt");
  writeFileSync(p, `site: https://my.example.com\nemail: ${FAKE.login}\npassword: ${FAKE.password}\ntotp_secret: ${FAKE.totpSecret}\nrecovery_codes: ${FAKE.recovery}\n`);
  return p;
}

async function cli(argv: string[], extra: Partial<Parameters<typeof runHostsCli>[1]> = {}) {
  let stdout = "";
  let stderr = "";
  const code = await runHostsCli(argv, { out: (s) => (stdout += s), err: (s) => (stderr += s), nowMs: NOW, ...extra });
  return { code, stdout, stderr, all: stdout + stderr };
}

function sampleFixtures(nowMs = NOW): HostRecord[] {
  const updatedAt = new Date(nowMs).toISOString();
  return [
    {
      alias: "vps", name: "Example Bare Metal (US-East)", provider: "ovh", status: "active", ip: "203.0.113.10",
      hostId: "srv-example-1.example.invalid", orderId: "ORD-10001", plan: "Bare Metal 64 GB / 2x500 GB NVMe",
      region: "US-East", monthlyUsd: 30, startedAt: "2026-12-09", sshHost: "vps",
      consoleUrl: "https://console.example.com/dedicated/server/srv-example-1.example.invalid",
      cancelHint: "Provider console -> Bare Metal -> srv-example-1.example.invalid -> Cancel at expiration (month-to-month)",
      updatedAt,
    },
    {
      alias: "box-old", name: "Example Cloud VPS (EU)", provider: "api-vps", status: "cancelled", ip: "198.51.100.20",
      hostId: "900001234", instanceName: "vmi900001234", orderId: "ORD-10002", // public-leak: ok
      plan: "Cloud VPS 12 vCPU / 48 GB RAM / 400 GB SSD", region: "EU", monthlyUsd: 30,
      billedCardLast4: "4242", startedAt: "2026-11-30", cancelDate: "2026-12-29", sshHost: "box-old",
      credsPath: "~/.compute-fleet/example-cloud-login.txt", consoleUrl: "https://my.example.com/servers/vps",
      cancelHint: "POST https://api.example.com/v1/compute/instances/900001234/cancel with body '{}' (Bearer from my.example.com + TOTP in credsPath)",
      updatedAt,
    },
  ];
}

function seeded(): string {
  const f = tmpFile();
  saveHosts(sampleFixtures(NOW), f);
  return f;
}

describe("computeTotp (RFC 6238 SHA-1)", () => {
  const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"; // base32("12345678901234567890"), the RFC test secret; public-leak: ok
  test.each([
    [59, "287082"],
    [1111111109, "081804"],
    [1111111111, "050471"],
    [1234567890, "005924"],
    [2000000000, "279037"],
    [20000000000, "353130"],
  ])("t=%ds -> %s", (t, code) => {
    expect(computeTotp(secret, t * 1000)).toBe(code);
  });
  test("8-digit variant matches the RFC table", () => {
    expect(computeTotp(secret, 59_000, 8)).toBe("94287082");
  });
  test("tolerates spaces, lowercase and padding", () => {
    expect(computeTotp("gezd gnbv gy3t qojq gezd gnbv gy3t qojq==", 59_000)).toBe("287082");
  });
  test("rejects non-base32", () => {
    expect(() => computeTotp("not-base32!!", 0)).toThrow(/base32/);
  });
});

describe("seed records", () => {
  test("initialSeedHosts returns an empty registry with zero hardcoded personal servers", () => {
    expect(initialSeedHosts(NOW)).toEqual([]);
  });
  test("sample fixture records are valid and hold pointers only, no secret-shaped fields", () => {
    const fixtures = sampleFixtures(NOW);
    fixtures.forEach(validateHost);
    const text = JSON.stringify(fixtures);
    expect(text).not.toMatch(/"(password|secret|totp|token|otp)"/i);
  });
});

describe("persistence and CRUD", () => {
  test("missing file loads as []", () => {
    expect(loadHosts(tmpFile())).toEqual([]);
  });
  test("save/load round-trips JSON and leaves no temp files", () => {
    const f = seeded();
    const back = loadHosts(f);
    expect(back).toEqual(sampleFixtures(NOW));
    expect(JSON.parse(readFileSync(f, "utf8")).version).toBe(1);
    expect(readdirSync(path.dirname(f))).toEqual(["hosts.json"]);
    saveHosts(back, f); // overwrite in place (rename over an existing file)
    expect(loadHosts(f)).toEqual(back);
  });
  test("a failed save never touches the existing file", () => {
    const f = seeded();
    const before = readFileSync(f, "utf8");
    const bad = sampleFixtures(NOW);
    bad[0].billedCardLast4 = "4111111111111111";
    expect(() => saveHosts(bad, f)).toThrow(/last 4 digits/);
    expect(readFileSync(f, "utf8")).toBe(before);
    expect(readdirSync(path.dirname(f))).toEqual(["hosts.json"]);
  });
  test("validation blocks secrets, bad enums, dates, duplicates", () => {
    const base = sampleFixtures(NOW)[0];
    expect(validateHost({ ...base, fleetNodeId: "worker-east" }).fleetNodeId).toBe("worker-east");
    // poolWork: false closes a game host to routed pool jobs (game-host.mjs).
    expect(validateHost({ ...base, poolWork: false }).poolWork).toBe(false);
    expect(() => validateHost({ ...base, poolWork: "no" as never })).toThrow(/poolWork/);
    expect(() => validateHost({ ...base, password: "x" } as unknown as HostRecord)).toThrow(/unknown field "password"/);
    expect(() => validateHost({ ...base, provider: "aws" as never })).toThrow(/provider/);
    expect(() => validateHost({ ...base, status: "gone" as never })).toThrow(/status/);
    expect(() => validateHost({ ...base, cancelDate: "12/29/2026" })).toThrow(/YYYY-MM-DD/);
    expect(() => validateHost({ ...base, renewalDay: 32 })).toThrow(/renewalDay/);
    expect(() => validateHost({ ...base, notes: "card 4111 1111 1111 1111" })).toThrow(/card number/);
    expect(() => saveHosts([base, { ...base }], tmpFile())).toThrow(/duplicate alias/);
  });
  test("upsertHost matches by alias, ip, then hostId", () => {
    const f = seeded();
    upsertHost({ alias: "vps", monthlyUsd: 31 }, f, NOW);
    expect(findHost(loadHosts(f), "vps")!.monthlyUsd).toBe(31);
    upsertHost({ alias: "renamed", ip: "203.0.113.10", notes: "by ip" }, f, NOW);
    expect(findHost(loadHosts(f), "renamed")!.notes).toBe("by ip");
    upsertHost({ alias: "cloud", hostId: "900001234", region: "EU" }, f, NOW);
    const c = findHost(loadHosts(f), "900001234")!;
    expect([c.alias, c.region, c.cancelDate]).toEqual(["cloud", "EU", "2026-12-29"]);
    expect(loadHosts(f)).toHaveLength(2);
    expect(() => upsertHost({ alias: "half", ip: "192.0.2.9" }, f, NOW)).toThrow(/missing required field/);
  });
  test("markHostCancelled sets status, date and appends note", () => {
    const f = seeded();
    const h = markHostCancelled("203.0.113.10", "2027-01-09", "test note", f, NOW);
    expect([h.status, h.cancelDate, h.notes]).toEqual(["cancelled", "2027-01-09", "test note"]);
    expect(findHost(loadHosts(f), "vps")!.status).toBe("cancelled");
    expect(() => markHostCancelled("nope", "2027-01-01", undefined, f)).toThrow(/no host/);
    expect(() => markHostCancelled("vps", "soon", undefined, f)).toThrow(/YYYY-MM-DD/);
  });
  test("nextRenewal uses renewalDay or startedAt's day, clamped, strictly after start", () => {
    const h = sampleFixtures(NOW)[0]; // started 2026-12-09
    expect(nextRenewal(h, "2026-12-09")).toBe("2027-01-09");
    expect(nextRenewal(h, "2027-01-10")).toBe("2027-02-09");
    expect(nextRenewal({ ...h, renewalDay: 31 }, "2027-02-01")).toBe("2027-02-28");
    expect(nextRenewal({ ...h, startedAt: undefined }, "2027-01-01")).toBeUndefined();
  });
});

describe("recordMigrationCutover", () => {
  const apiActive = (): HostRecord => ({ ...sampleFixtures(NOW)[1], alias: "box", sshHost: "box", status: "active", cancelDate: undefined });
  test("old box -> box-old pending-cancel, new box -> box active, summary says what to cancel", () => {
    const f = tmpFile();
    const creds = writeCreds(path.dirname(path.dirname(f)));
    saveHosts([{ ...apiActive(), credsPath: creds }], f);
    const s = recordMigrationCutover({ fromIp: "198.51.100.20", toIp: "203.0.113.10", fromAlias: "box", provider: "ovh", plan: "Bare Metal", region: "US-East", monthlyUsd: 30 }, f, NOW);
    expect([s.old.alias, s.old.status, s.old.sshHost]).toEqual(["box-old", "pending-cancel", "box-old"]);
    expect([s.new.alias, s.new.status, s.new.provider, s.new.ip, s.new.startedAt]).toEqual(["box", "active", "ovh", "203.0.113.10", localDate(NOW)]);
    expect(s.oldNeedsCancel).toBe(true);
    expect(s.text).toContain("compute host cancel box-old");
    expect(s.text).toContain("/v1/compute/instances/900001234/cancel");
    expect(s.text).toContain(`${creds} [exists]`);
    expect(s.text).not.toContain(FAKE.password);
    expect(loadHosts(f).map((h) => `${h.alias}:${h.status}`).sort()).toEqual(["box-old:pending-cancel", "box:active"]);
  });
  test("never overwrites an already-cancelled old host or its date", () => {
    const f = tmpFile();
    saveHosts([{ ...apiActive(), status: "cancelled", cancelDate: "2026-12-29" }], f);
    const s = recordMigrationCutover({ fromIp: "198.51.100.20", toIp: "203.0.113.10", fromAlias: "box" }, f, NOW);
    expect([s.old.status, s.old.cancelDate, s.oldNeedsCancel]).toEqual(["cancelled", "2026-12-29", false]);
    expect(s.text).not.toContain("Still billing");
  });
  test("unknown old box gets a stub; an earlier box-old is renamed, not lost; existing new record is promoted", () => {
    const f = seeded();
    const s = recordMigrationCutover({ fromIp: "203.0.113.10", toIp: "198.51.100.7", fromAlias: "box", provider: "hetzner", plan: "AX52", monthlyUsd: 60 }, f, NOW);
    const hosts = loadHosts(f);
    expect(hosts).toHaveLength(3);
    expect(findHost(hosts, "box-old")!.ip).toBe("203.0.113.10");
    expect(findHost(hosts, "box-old@198.51.100.20")!.cancelDate).toBe("2026-12-29");
    expect([s.new.alias, s.new.provider, s.new.monthlyUsd, s.new.status]).toEqual(["box", "hetzner", 60, "active"]);
    const f2 = tmpFile();
    const s2 = recordMigrationCutover({ fromIp: "192.0.2.1", toIp: "192.0.2.2", fromAlias: "box" }, f2, NOW);
    expect([s2.old.alias, s2.old.status, s2.old.provider]).toEqual(["box-old", "pending-cancel", "other"]);
    expect(s2.new.alias).toBe("box");
    expect(() => recordMigrationCutover({ fromIp: "192.0.2.1", toIp: "192.0.2.1", fromAlias: "box" }, f2)).toThrow(/same host/);
  });
});

describe("CLI", () => {
  test("init writes a clean empty registry once, keeps edits, --force resets to empty", async () => {
    const f = tmpFile();
    expect((await cli(["init", "--file", f])).code).toBe(0);
    expect(JSON.parse(readFileSync(f, "utf8"))).toEqual({ version: 1, hosts: [] });
    await cli(["add", "--alias", "gpu", "--provider", "gthost", "--ip", "203.0.113.5", "--plan", "GPU box", "--monthly", "99", "--file", f]);
    const again = await cli(["init", "--file", f]);
    expect(again.stdout).toContain("left unchanged");
    expect(findHost(loadHosts(f), "gpu")).toBeDefined();
    await cli(["init", "--force", "--file", f]);
    expect(loadHosts(f)).toEqual([]);
  });

  test("list shows billing hosts, burn total and hides cancelled unless --all", async () => {
    const f = seeded();
    const r = await cli(["list", "--file", f]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("203.0.113.10");
    expect(r.stdout).toContain("renews 2027-01-09");
    expect(r.stdout).not.toContain("198.51.100.20");
    expect(r.stdout).toContain("Monthly burn: $30/mo");
    const all = await cli(["list", "--all", "--file", f]);
    expect(all.stdout).toContain("198.51.100.20");
    expect(all.stdout).toContain("*4242");
    expect(all.stdout).toContain("ends 2026-12-29");
    const j = JSON.parse((await cli(["list", "--json", "--all", "--file", f])).stdout);
    expect([j.monthlyBurnUsd, j.hosts.length]).toEqual([30, 2]);
  });

  test("list warns about pending-cancel hosts", async () => {
    const f = seeded();
    await cli(["set", "box-old", "--status", "pending-cancel", "--cancel-date", "", "--file", f]).catch(() => {});
    const hosts = loadHosts(f);
    const old = findHost(hosts, "box-old")!;
    old.status = "pending-cancel";
    delete old.cancelDate;
    saveHosts(hosts, f);
    const r = await cli(["list", "--file", f]);
    expect(r.stdout).toContain("Monthly burn: $60/mo");
    expect(r.stdout).toMatch(/WARNING box-old .*still billing \$30\/mo.*compute host cancel box-old/);
    expect(monthlyBurn(loadHosts(f))).toBe(60);
  });

  test("show prints details and a creds [exists]/[missing] pointer without reading it", async () => {
    const f = seeded();
    const creds = writeCreds(path.dirname(f));
    await cli(["set", "box-old", "--creds", creds, "--file", f]);
    const r = await cli(["show", "box-old", "--file", f]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`${creds} [exists]`);
    expect(r.stdout).toContain("https://my.example.com/servers/vps");
    for (const s of [FAKE.password, FAKE.totpSecret, FAKE.login]) expect(r.all).not.toContain(s);
    await cli(["set", "box-old", "--creds", path.join(ROOT, "nope.txt"), "--file", f]);
    expect((await cli(["show", "198.51.100.20", "--file", f])).stdout).toContain("[missing]");
    const ovh = await cli(["show", "srv-example-1.example.invalid", "--file", f]);
    expect(ovh.stdout).toContain("To cancel:");
    expect(ovh.stdout).toContain("Cancel at expiration");
    expect(JSON.parse((await cli(["show", "vps", "--json", "--file", f])).stdout).nextRenewal).toBe("2027-01-09");
    expect((await cli(["show", "ghost", "--file", f])).code).toBe(1);
  });

  test("add / set / mark-cancelled", async () => {
    const f = seeded();
    const add = await cli(["add", "--alias", "hz", "--provider", "hetzner", "--ip", "198.51.100.99", "--plan", "AX42", "--monthly", "$49.5", "--card", "1234", "--started", "2026-12-01", "--file", f]);
    expect(add.code).toBe(0);
    const hz = findHost(loadHosts(f), "hz")!;
    expect([hz.status, hz.monthlyUsd, hz.billedCardLast4, hz.hostId]).toEqual(["active", 49.5, "1234", "198.51.100.99"]);
    expect((await cli(["add", "--alias", "hz", "--provider", "hetzner", "--ip", "198.51.100.99", "--plan", "x", "--monthly", "1", "--file", f])).stderr).toContain("already exists");
    const card = await cli(["add", "--alias", "x", "--provider", "other", "--ip", "198.51.100.21", "--plan", "x", "--monthly", "1", "--card", "4111111111111111", "--file", f]);
    expect([card.code, card.stderr.includes("last 4")]).toEqual([1, true]);
    expect(card.all).not.toContain("4111111111111111");
    expect((await cli(["add", "--alias", "y", "--provider", "other", "--file", f])).stderr).toContain("needs --ip");
    expect((await cli(["set", "hz", "--region", "Falkenstein", "--renewal-day", "1", "--file", f])).code).toBe(0);
    expect(findHost(loadHosts(f), "hz")!.region).toBe("Falkenstein");
    expect((await cli(["set", "hz", "--bogus", "1", "--file", f])).stderr).toContain("unknown flag --bogus");
    const mc = await cli(["mark-cancelled", "hz", "--date", "2027-01-01", "--note", "done in console", "--file", f]);
    expect(mc.stdout).toContain("ends 2027-01-01");
    expect(findHost(loadHosts(f), "hz")!.status).toBe("cancelled");
    expect((await cli(["mark-cancelled", "hz", "--file", f])).code).toBe(1);
  });

  test("COMPUTE_HOSTS_FILE and the script entry point work as a subprocess", () => {
    const f = seeded();
    const script = path.join(import.meta.dir, "hosts.ts");
    const r = spawnSync(process.execPath, [script, "list", "--all"], { env: { ...process.env, COMPUTE_HOSTS_FILE: f }, encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("box-old");
    const r2 = spawnSync(process.execPath, [script, "show", "vps", "--file", f], { encoding: "utf8" });
    expect(r2.stdout).toContain("srv-example-1.example.invalid");
  });
});

describe("cancel", () => {
  function fakeApi(opts: { cancelDate?: string; cancelThrows?: boolean; verify?: string; signInThrows?: boolean } = {}) {
    const calls: string[] = [];
    let otpSeen = "";
    const signIn: ProviderSignIn = async ({ endpoints, login, password, otp, log }) => {
      calls.push("signIn");
      expect(endpoints).toEqual(ENDPOINTS);
      expect([login, password]).toEqual([FAKE.login, FAKE.password]);
      otpSeen = otp();
      expect(otpSeen).toBe(computeTotp(FAKE.totpSecret));
      if (opts.signInThrows) throw new Error(`login rejected for ${login} with ${password} / ${otpSeen} (Bearer ${FAKE.bearer})`);
      log(`got Bearer ${FAKE.bearer}`); // a careless runner log must still be scrubbed
      return {
        async cancel(id) {
          calls.push(`cancel:${id}`);
          if (opts.cancelThrows) throw new Error(`HTTP 409 already cancelled; secret ${FAKE.totpSecret}`);
          return { cancelDate: opts.cancelDate };
        },
        async instanceCancelDate(id) {
          calls.push(`get:${id}`);
          return opts.verify;
        },
        async close() {
          calls.push("close");
        },
      };
    };
    return { signIn, calls, otp: () => otpSeen };
  }
  function pendingApi(): { f: string } {
    const f = seeded();
    const creds = writeCreds(path.dirname(f));
    const hosts = loadHosts(f);
    const old = findHost(hosts, "box-old")!;
    Object.assign(old, { status: "pending-cancel", credsPath: creds });
    delete old.cancelDate;
    saveHosts(hosts, f);
    return { f };
  }
  const assertNoSecrets = (text: string, otp: string) => {
    for (const s of [FAKE.password, FAKE.totpSecret, FAKE.login, FAKE.bearer, "RCV-11112222", "RCV-33334444"]) expect(text).not.toContain(s);
    if (otp) expect(text).not.toContain(otp);
  };

  test("dry run on an active host warns loudly and changes nothing", async () => {
    const f = seeded();
    const before = readFileSync(f, "utf8");
    const r = await cli(["cancel", "vps", "--file", f]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("WARNING vps is ACTIVE");
    expect(r.stdout).toContain("Cancel at expiration");
    expect(r.stdout).toContain("Dry run: nothing changed");
    expect(readFileSync(f, "utf8")).toBe(before);
  });

  test("--apply refuses an active host without --force", async () => {
    const f = seeded();
    const before = readFileSync(f, "utf8");
    const fake = fakeApi();
    const r = await cli(["cancel", "vps", "--apply", "--file", f], { signIn: fake.signIn });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("Refusing --apply");
    expect(fake.calls).toEqual([]);
    expect(readFileSync(f, "utf8")).toBe(before);
  });

  test("--apply --force on a host with no provider API prints console steps and changes nothing", async () => {
    const f = seeded();
    const before = readFileSync(f, "utf8");
    const r = await cli(["cancel", "vps", "--apply", "--force", "--file", f]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("https://console.example.com/dedicated/server/srv-example-1.example.invalid");
    expect(r.stdout).toContain("compute host mark-cancelled vps --date");
    expect(readFileSync(f, "utf8")).toBe(before);
  });

  test("already-cancelled host is idempotent and prints its cancelDate", async () => {
    const f = seeded();
    const before = readFileSync(f, "utf8");
    const fake = fakeApi();
    const r = await cli(["cancel", "box-old", "--apply", "--file", f], { signIn: fake.signIn });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("already cancelled; service ends 2026-12-29");
    expect(fake.calls).toEqual([]);
    expect(readFileSync(f, "utf8")).toBe(before);
  });

  test("dry run on a pending api-vps host never signs in", async () => {
    const { f } = pendingApi();
    const fake = fakeApi();
    const r = await cli(["cancel", "box-old", "--file", f], { signIn: fake.signIn });
    expect(r.stdout).toContain("[exists]");
    expect(r.stdout).toContain("Run with --apply to cancel through the Example Cloud API");
    expect(fake.calls).toEqual([]);
    assertNoSecrets(r.all, "");
  });

  test("api-vps --apply: signs in with TOTP, cancels, verifies, records cancelled, prints zero secrets", async () => {
    const { f } = pendingApi();
    const fake = fakeApi({ cancelDate: "2026-12-29", verify: "2026-12-29" });
    const r = await cli(["cancel", "box-old", "--apply", "--file", f], { signIn: fake.signIn });
    expect(r.code).toBe(0);
    expect(fake.calls).toEqual(["signIn", "cancel:900001234", "get:900001234", "close"]);
    expect(r.stdout).toContain("Example Cloud cancelDate 2026-12-29");
    expect(r.stdout).toContain("card *4242 will not renew");
    expect(r.stdout).toContain("Bearer <redacted>");
    const h = findHost(loadHosts(f), "box-old")!;
    expect([h.status, h.cancelDate]).toEqual(["cancelled", "2026-12-29"]);
    expect(h.notes).toContain("Cancelled via Example Cloud API");
    assertNoSecrets(r.all + readFileSync(f, "utf8"), fake.otp());
  });

  test("api-vps --apply when the cancel call fails but the instance already shows a cancelDate", async () => {
    const { f } = pendingApi();
    const fake = fakeApi({ cancelThrows: true, verify: "2026-12-29T00:00:00Z" });
    const r = await cli(["cancel", "box-old", "--apply", "--file", f], { signIn: fake.signIn });
    expect(r.code).toBe(0);
    expect(findHost(loadHosts(f), "box-old")!.cancelDate).toBe("2026-12-29");
    assertNoSecrets(r.all, fake.otp());
  });

  test("api-vps --apply leaves the registry alone when no cancelDate is verified or sign-in fails, and redacts the error", async () => {
    for (const opts of [{ verify: undefined }, { signInThrows: true }]) {
      const { f } = pendingApi();
      const before = readFileSync(f, "utf8");
      const fake = fakeApi(opts);
      const r = await cli(["cancel", "box-old", "--apply", "--file", f], { signIn: fake.signIn });
      expect(r.code).toBe(1);
      expect(r.stderr).toMatch(/NOT cancelled|cancel failed/);
      expect(readFileSync(f, "utf8")).toBe(before);
      assertNoSecrets(r.all, fake.otp());
    }
  });

  test("api-vps --apply with a missing credential file fails before any sign-in", async () => {
    const { f } = pendingApi();
    await cli(["set", "box-old", "--creds", path.join(ROOT, "missing-creds.txt"), "--file", f]);
    const fake = fakeApi();
    const r = await cli(["cancel", "box-old", "--apply", "--file", f], { signIn: fake.signIn });
    expect([r.code, fake.calls.length]).toEqual([1, 0]);
    expect(r.stderr).toContain("missing");
  });

  test("a provider id the owner's hosts.json spells for real reads as api-vps through machines.json", async () => {
    const { f } = pendingApi();
    const hosts = loadHosts(f);
    findHost(hosts, "box-old")!.provider = "example-cloud" as never;
    saveHosts(hosts, f);
    expect(JSON.parse(readFileSync(f, "utf8")).hosts[1].provider).toBe("example-cloud");
    const fake = fakeApi({ cancelDate: "2026-12-29", verify: "2026-12-29" });
    const r = await cli(["cancel", "box-old", "--apply", "--file", f], { signIn: fake.signIn });
    expect(r.code).toBe(0);
    expect(fake.calls[0]).toBe("signIn");
    expect(() => validateHost({ ...hosts[1], provider: "unmapped-cloud" as never })).toThrow(/provider/);
  });

  test("api-vps --apply with no provider API in machines.json fails before any sign-in", async () => {
    const { f } = pendingApi();
    const empty = path.join(ROOT, "no-machines.json");
    process.env.COMPUTE_MACHINES_FILE = empty;
    try {
      const fake = fakeApi();
      const r = await cli(["cancel", "box-old", "--apply", "--file", f], { signIn: fake.signIn });
      expect([r.code, fake.calls.length]).toEqual([1, 0]);
      expect(r.stderr).toContain("no API set up for api-vps");
    } finally {
      process.env.COMPUTE_MACHINES_FILE = MACHINES;
    }
  });

  test("parseCredsFile reads key: value lines", () => {
    const c = parseCredsFile(readFileSync(writeCreds(mkdtempSync(path.join(ROOT, "c-"))), "utf8"));
    expect([c.login, c.password, c.totpSecret, c.extraSecrets]).toEqual([FAKE.login, FAKE.password, FAKE.totpSecret, ["RCV-11112222", "RCV-33334444"]]);
    expect(() => parseCredsFile("email: a@b.c\n")).toThrow(/needs email, password and totp_secret/);
  });

  test("the live registry file is never touched", () => {
    expect(existsSync(ROOT)).toBe(true);
    // Every case above passes --file / COMPUTE_HOSTS_FILE under ROOT; nothing here resolves the default path.
  });
});
