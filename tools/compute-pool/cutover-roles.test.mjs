import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { DOOR_HOME, LEGACY_USERS, cutoverRoles, sortUnits, survey, unrowed } from "./cutover-roles.mjs";

const gitBash = process.platform === "win32" ? path.join(process.env.ProgramFiles || "C:\\Program Files", "Git", "bin", "bash.exe") : "bash";
const OLD_IP = "10.0.0.9";
const HOSTS = {
  hosts: [
    { alias: "game-host", status: "active", ip: "10.0.0.1" },
    { alias: "old-box", status: "cancelled", cancelDate: "2026-12-29", ip: OLD_IP, fleetNodeId: "node-ab12", holds: ["door-runner", "door-runner-role", "pool-box", "openark-offbox", "openark-ingame", "fleet-prober"] },
  ],
};
const CADDY = `{\n  email ops@example.test\n}\n(common) {\n  encode gzip\n}\nsite.example.test {\n  import common\n  handle /api {\n    reverse_proxy 127.0.0.1:8080\n  }\n}\nsite.example.test:8443 {\n  reverse_proxy 127.0.0.1:8444\n}\nold.10-0-0-9.sslip.io {\n  redir https://site.example.test{uri}\n}\n`;
const UNITS = [
  "system caddy.service active running",
  "system cron.service active running",
  "system cloud-init.service failed failed",
  "system old-guard.service failed failed",
  "ark vigild.service active running",
  "ark ark-test-offpc.service active running",
  "ark winclient-1-17978.service active running",
  "ubuntu compute-worker.service active running",
  "ubuntu run-u13029.scope active running",
  "ubuntu app-org.chromium.Chromium-3264619.scope active running",
  "ubuntu fleet-prober.service active running",
  "ubuntu dbus.service active running",
  "t3 t3.service failed failed",
  "docker panel-1 exited -",
  "probe-ok",
].join("\n");

/** A fake world: `ssh[host]` answers (script -> out), the PC's files, DNS, HTTPS and the fleet hub. */
function ctx({ files, ssh = {}, dns = { "site.example.test": ["10.0.0.1"] }, https = { "https://site.example.test/": 200, "https://site.example.test:8443/": 401 }, nodes, ingameHostExit = 0, units = UNITS } = {}) {
  const answer = (host, script) => {
    const h = ssh[host];
    if (!h) return "";
    if (/list-units/.test(script)) return h.units ?? "";
    if (/fleet-prober\.service/.test(script)) return h.prober ?? "";
    if (/Caddyfile/.test(script)) return h.caddy != null ? `${h.caddy}\nprobe-ok` : "";
    if (/bo3pub/.test(script)) return h.bo3 ?? "";
    if (/7780/.test(script)) return h.vigil ?? "";
    if (/door-dir/.test(script)) return h.door ?? "";
    if (/arkbin/.test(script)) return h.offbox ?? "";
    return "";
  };
  return {
    ssh: async (host, script) => ({ status: 0, out: answer(host, script) }),
    json: (rel) => files[rel] ?? null,
    resolve: async (name) => dns[name] ?? [],
    https: async (url) => (url in https ? { status: https[url] } : { error: "ENOTFOUND" }),
    fleetNodes: async () => nodes,
    openark: () => ({ status: ingameHostExit, out: "" }),
    units,
  };
}
const PROBER_OK = "active active\nfresh\nprobe-ok";
const PROBER = ".local/share/fleet-telemetry/fleet.local.json";
const OLD_SSH = {
  "old-box": { units: UNITS, caddy: CADDY, door: "door-dir\nseats 0 3-11 3\nprobe-ok", bo3: "dir\nprobe-ok", prober: PROBER_OK },
  "ark-old": { vigil: "health ok\nadmin admin token required\nprobe-ok", offbox: "arkbin\nserver\nprobe-ok" },
};
const SSH_CONFIG = "Host old-box\n  HostName 10.0.0.9\nHost ark-old\n  HostName 10.0.0.9\n";
const BEFORE = {
  ".compute-fleet/hosts.json": HOSTS,
  ".door/config.json": { runner: "old-box", runners: ["old-box", "boat:door-runner"] },
  ".compute-fleet/machines.json": { roles: { "pool-box": "oldlabel", "door-runner": "old-box", "game-host": "game-host" } },
  ".openark/hosts.json": { offbox: "ark-old" },
  [PROBER]: { prober: { ssh: "old-box", dir: "fleet-prober" }, targets: [{ name: "site.example.test" }] },
};
const NODES_BEFORE = [{ id: "node-ab12", label: "oldlabel", online: true }, { id: "boat-1", online: true }];
const AFTER = {
  ".compute-fleet/hosts.json": HOSTS,
  ".door/config.json": { runner: DOOR_HOME, runners: [DOOR_HOME, "boat:door-runner"] },
  ".compute-fleet/machines.json": { roles: { "door-runner": DOOR_HOME, "game-host": "game-host" } },
  ".openark/hosts.json": {},
  [PROBER]: { prober: { ssh: DOOR_HOME, dir: "fleet-prober" } },
};
const NODES_AFTER = [{ id: "node-ab12", label: "oldlabel", online: false }, { id: "boat-1", online: true }];
const NEW_SSH = {
  "old-box": { units: UNITS, caddy: CADDY },
  [DOOR_HOME]: { door: "door-dir\nseats 0 0-7 3\nprobe-ok", vigil: "health ok\nadmin admin token required\nprobe-ok", bo3: "probe-ok", prober: PROBER_OK },
};
const run = (files, ssh, nodes, phase, extra = {}) => survey({ old: "old-box", phase, ctx: ctx({ files, ssh, nodes, ...extra }), sshConfig: SSH_CONFIG, gcpDisabled: extra.gcpDisabled ?? false });
const row = (s, id) => s.rows.find((r) => r.role.id === id);

test("the dry run: every role answers on the old box today (with ask 75 drops, bo3pub, and dormant users)", async () => {
  const s = await run(BEFORE, OLD_SSH, NODES_BEFORE, "before");
  assert.deepEqual(s.rows.filter((r) => !r.ok).map((r) => `${r.role.id}: ${r.saw}`), []);
  assert.equal(s.ok, true);
  assert.deepEqual(s.rows.map((r) => r.role.id), ["door-runner", "pool-box", "openark-offbox", "openark-ingame", "vigil-shadow", "bo3-release-runner", "fleet-prober", "ark-web-proxy"]);
  for (const r of s.rows) assert.ok(r.role.to && r.role.answers("before") && r.role.answers("after"), r.role.id);
  assert.match(row(s, "openark-ingame").role.to, /^DROP/);
  assert.match(row(s, "openark-offbox").role.to, /^DROP on cutover/);
  assert.match(row(s, "vigil-shadow").role.to, new RegExp(`^${DOOR_HOME}`));
  assert.match(row(s, "bo3-release-runner").role.to, /ubuntu-latest/);
  assert.match(row(s, "ark-web-proxy").saw, /old\.10-0-0-9\.sslip\.io: spells the old IP/);
  assert.deepEqual(LEGACY_USERS.map((u) => u.user), ["t3", "qwen4", "robrun"]);
});

test("a service running on the old box that no role moves fails the dry run", async () => {
  const units = `${UNITS.replace("probe-ok", "")}ark ark-panel.service active running\nprobe-ok`;
  const s = await run(BEFORE, { ...OLD_SSH, "old-box": { ...OLD_SSH["old-box"], units } }, NODES_BEFORE, "before");
  assert.equal(s.ok, false);
  assert.deepEqual(s.noHome.map((u) => u.unit), ["ark-panel.service"]);
});

test("a hold hosts.json names with no row fails, so a new job on the box cannot be left behind", async () => {
  assert.deepEqual(unrowed(["door-runner", "pool-box", "gpu-broker"], cutoverRoles({ old: "x" })), ["gpu-broker"]);
  const hosts = { hosts: [{ ...HOSTS.hosts[1], holds: [...HOSTS.hosts[1].holds, "gpu-broker"] }] };
  const s = await run({ ...BEFORE, ".compute-fleet/hosts.json": hosts }, OLD_SSH, NODES_BEFORE, "before");
  assert.deepEqual(s.unrowed, ["gpu-broker"]);
  assert.equal(s.ok, false);
});

test("after the move every role answers at its new home (vigil directly on gcp-door, no ark-test alias)", async () => {
  const s = await run(AFTER, NEW_SSH, NODES_AFTER, "after");
  assert.deepEqual(s.rows.filter((r) => !r.ok).map((r) => `${r.role.id}: ${r.saw}`), []);
  assert.equal(s.ok, true);
});

test("after the move: a dead Vigil, lingering bo3pub, offbox still on old or game host, site on old box, or live worker each fail their row", async () => {
  const broken = {
    ...NEW_SSH,
    [DOOR_HOME]: { ...NEW_SSH[DOOR_HOME], vigil: "health \nadmin \nprobe-ok", bo3: "active\nregistered\nprobe-ok" },
  };
  const s = await run({ ...AFTER, ".openark/hosts.json": { offbox: "game-host", ingame: "ark-test" } }, broken, [{ id: "node-ab12", online: true }], "after", { dns: { "site.example.test": [OLD_IP] } });
  assert.equal(row(s, "openark-ingame").ok, false);
  assert.equal(row(s, "openark-offbox").ok, false);
  assert.match(row(s, "openark-offbox").saw, /live game host/);
  assert.equal(row(s, "vigil-shadow").ok, false);
  assert.equal(row(s, "bo3-release-runner").ok, false);
  assert.match(row(s, "ark-web-proxy").saw, /THE OLD BOX/);
  assert.equal(row(s, "pool-box").ok, false);
  assert.equal(row(s, "door-runner").ok, true);
});

test("the telemetry prober left on the old box, or not writing on the new one, fails after the move", async () => {
  const stayed = await run({ ...AFTER, [PROBER]: { prober: { ssh: "old-box", dir: "fleet-prober" } } }, NEW_SSH, NODES_AFTER, "after");
  assert.equal(row(stayed, "fleet-prober").ok, false);
  const stale = await run(AFTER, { ...NEW_SSH, [DOOR_HOME]: { ...NEW_SSH[DOOR_HOME], prober: "active active\nprobe-ok" } }, NODES_AFTER, "after");
  assert.match(row(stale, "fleet-prober").saw, /NOT written in 5 min/);
  const none = await run({ ...AFTER, [PROBER]: undefined }, NEW_SSH, NODES_AFTER, "after");
  assert.equal(row(none, "fleet-prober").ok, true, "a PC with no prober has nothing to move");
});

test("the unit scan: OS plumbing is dropped, roles claim theirs, failed ones retire with the box", () => {
  const u = sortUnits(UNITS, cutoverRoles({ old: "old-box" }));
  assert.deepEqual(u.filter((x) => x.role).map((x) => `${x.unit}=${x.role}`), [
    "caddy.service=ark-web-proxy", "vigild.service=vigil-shadow", "ark-test-offpc.service=openark-ingame", "winclient-1-17978.service=openark-ingame",
    "compute-worker.service=pool-box", "run-u13029.scope=door-runner", "app-org.chromium.Chromium-3264619.scope=door-runner", "fleet-prober.service=fleet-prober",
  ]);
  assert.deepEqual(u.filter((x) => !x.role).map((x) => `${x.owner}:${x.unit} ${x.state}`), ["system:old-guard.service failed", "t3:t3.service failed", "docker:panel-1 exited"]);
});

test("with GCP disabled in code, after the move verifies live non-retiring homes and flags stale runners or t3-workers", async () => {
  const liveFiles = {
    ".compute-fleet/hosts.json": HOSTS,
    ".door/config.json": { runner: "live-runner", runners: ["live-runner", "boat:door-runner"] },
    ".compute-fleet/machines.json": { roles: { "door-runner": "live-runner", "game-host": "game-host" } },
    ".compute-fleet/t3-workers.json": { hosts: {} },
    ".openark/hosts.json": {},
    [PROBER]: { prober: { ssh: "live-runner", dir: "fleet-prober" }, gameHost: "game-host" },
  };
  const liveSsh = {
    "old-box": { units: UNITS, caddy: CADDY, bo3: "dir\nprobe-ok" },
    "live-runner": { door: "door-dir\nprobe-ok", prober: PROBER_OK },
    "game-host": { vigil: "health ok\nadmin admin token required\nprobe-ok" },
  };
  const ok = await run(liveFiles, liveSsh, NODES_AFTER.slice(0, 1), "after", { gcpDisabled: true, ingameHostExit: 2 });
  const okNoCmd = await survey({
    old: "old-box",
    phase: "after",
    gcpDisabled: true,
    sshConfig: SSH_CONFIG,
    ctx: { ...ctx({ files: liveFiles, ssh: liveSsh, nodes: NODES_AFTER.slice(0, 1) }), openark: () => ({ status: 2, out: 'openark: unknown command "ingame"' }) },
  });
  assert.equal(row(ok, "openark-ingame").ok, false, "unknown exit 2 without removed-command message still fails");
  assert.deepEqual(okNoCmd.rows.filter((r) => !r.ok).map((r) => `${r.role.id}: ${r.saw}`), []);
  assert.equal(okNoCmd.ok, true);

  const stale = await run(
    { ...liveFiles, ".door/config.json": { runner: "live-runner", runners: ["live-runner", "old-box"] }, ".compute-fleet/t3-workers.json": { hosts: { oldlabel: { ssh: { host: "w@10.0.0.9" } } }, defaultHost: "oldlabel" } },
    liveSsh,
    NODES_AFTER.slice(0, 1),
    "after",
    { gcpDisabled: true },
  );
  assert.equal(row(stale, "door-runner").ok, false);
  assert.equal(row(stale, "pool-box").ok, false);
});

