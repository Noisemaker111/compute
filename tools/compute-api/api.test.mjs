// The typed command API: one spec drives the CLI parser, help, docs/cli.md and the MCP server, every typed operation has
// a handler and every untyped verb a runner, and `compute node add` does its steps against a stand-in box and hub.
import "../compute-pool/test-env.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkInput, docsBlock, fullUsage, parseInput, renderDocs, synopsis, UsageError } from "./cli.ts";
import { handlers } from "./handlers.ts";
import { handle, toolList } from "./mcp.ts";
import { validate } from "./schema.ts";
import { LEGACY, OPS, resolve } from "./spec.ts";

const op = (name) => OPS.find((o) => o.name === name);
const parse = (name, argv) => checkInput(op(name), parseInput(op(name), argv));

test("every typed operation has a handler, and every handler an operation", () => {
  assert.deepEqual(Object.keys(handlers).sort(), OPS.map((o) => o.name).sort());
});

test("every untyped verb in the spec has a runner in compute.mjs, and every runner a spec entry", async () => {
  const { LEGACY_RUN } = await import("../compute.mjs");
  assert.deepEqual(Object.keys(LEGACY_RUN).sort(), LEGACY.map((l) => l.name).sort());
});

test("node run passes literal arguments to the worker shell and preserves single shell lines", async () => {
  const { nodeCommand } = await import("./handlers.ts");
  const args = ["node", "--help", "two words", "A&B", ""];
  assert.equal(await nodeCommand(args, false), "node --help 'two words' 'A&B' ''");
  assert.equal(await nodeCommand(args, true), 'node --help "two words" "A&B" ""');
  assert.equal(await nodeCommand(["echo ok | tail -1"], false), "echo ok | tail -1");
  await assert.rejects(nodeCommand(["echo", "%PATH%"], true), /cmd.exe/);
  assert.deepEqual(parse("node.run", ["friend-1", "--", ...args]).cmd, args);
});

test("command lines resolve to the longest matching path, old verbs included", () => {
  const name = (argv) => resolve(argv)?.entry.name;
  assert.equal(name(["routing"]), "routing.get");
  assert.equal(name(["priority", "set", "cpu", "vps"]), "routing.set");
  assert.equal(name(["priority", "--json"]), "routing.get");
  assert.equal(name(["node", "limits", "set", "x"]), "node.limits.set");
  assert.equal(name(["node", "limits", "x"]), "node.limits.get");
  assert.equal(name(["node", "run", "friend-1", "--", "ipconfig"]), "node.run");
  assert.equal(name(["pair", "mint"]), "pair.mint");
  assert.equal(name(["pair", "list"]), "pair.list");
  assert.equal(name(["pair", "revoke", "friend-1"]), "pair.revoke");
  assert.equal(name(["pick", "env"]), "pick-env");
  assert.equal(name(["pick", "gpu"]), "pick");
  assert.equal(name(["top", "start"]), "top-meter");
  assert.equal(name(["top", "vps"]), "top");
  assert.equal(resolve(["cargo", "build"]), null);
});

test("argv parses into the typed input: positionals, lists, numbers, --no-, JSON, old spellings", () => {
  assert.deepEqual(parse("routing.set", ["cpu", "boat", "vps"]), { kind: "cpu", places: ["boat", "vps"] });
  assert.deepEqual(parse("routing.move", ["gpu", "fleet:x", "1", "--json"]), { kind: "gpu", place: "fleet:x", position: 1, json: true });
  assert.deepEqual(parse("node.limits.set", ["cloud-box", "--dedicated", "--max-cpu-pct=90"]), { node: "cloud-box", dedicated: true, maxCpuPct: 90 });
  assert.deepEqual(parse("node.add", ["old-server", "--no-bake"]), { host: "old-server", bake: false });
  assert.deepEqual(parse("node.add", ["old-server"]), { host: "old-server", bake: true });
  assert.deepEqual(parse("node.run", ["friend-1", "--host-access", "--", "ipconfig", "/all"]), { node: "friend-1", hostAccess: true, timeoutSec: 120, cmd: ["ipconfig", "/all"] });
  assert.deepEqual(parse("pair.revoke", ["friend-1"]), { device: "friend-1" });
  assert.deepEqual(parse("credits.set", ["boat-plan", "--json", '{"remaining":10}']), { id: "boat-plan", row: { remaining: 10 } });
  assert.deepEqual(parse("why", []), { job: "last" });
  assert.throws(() => parse("routing.set", ["ram", "vps"]), /must be one of cpu, gpu/);
  assert.throws(() => parse("routing.set", ["cpu"]), /input.places: required/);
  assert.throws(() => parse("stop", []), /input.job: required/);
  assert.throws(() => parse("node.limits.set", ["x", "--max-cores", "lots"]), UsageError);
  assert.throws(() => parse("ps", ["--node", "x"]), /unknown flag --node/);
  assert.throws(() => parse("status", ["extra"]), /unexpected "extra"/);
});

test("help all is generated: every entry once, with the run notes; synopses come from the schema", () => {
  const all = fullUsage();
  for (const o of OPS) assert.ok(all.includes(synopsis(o)), o.name);
  for (const l of LEGACY) for (const u of l.usage) assert.ok(all.includes(u), u);
  assert.equal(synopsis(op("routing.set")), "compute routing set <cpu|gpu> <places...> [--json]");
  assert.equal(synopsis(op("node.add")), "compute node add <host> [--dedicated] [--name <name>] [--no-bake] [--dry-run] [--json]");
});

test("docs/cli.md holds exactly the generated command tables", () => {
  const file = path.join(import.meta.dirname, "..", "..", "docs", "cli.md");
  const now = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
  assert.equal(renderDocs(now), now, "run: node tools/compute-api/docs.ts");
  assert.ok(docsBlock().includes("`routing.set`"));
});

test("MCP: initialize, tools with JSON Schema in and out, calls validated before they run", async () => {
  const init = await handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.equal(await handle({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
  const tools = toolList();
  assert.equal(tools.length, OPS.length);
  for (const t of tools) {
    assert.match(t.name, /^[A-Za-z0-9_.-]{1,64}$/);
    assert.equal(t.inputSchema.type, "object");
    assert.equal(t.outputSchema.type, "object", `${t.name}: MCP outputSchema must be an object`);
    assert.ok(!("json" in t.inputSchema.properties), `${t.name} exposes the CLI's --json`);
    assert.equal(JSON.stringify(t).includes("Symbol"), false);
  }
  const bad = await handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "routing.set", arguments: { kind: "ram", places: ["vps"] } } });
  assert.equal(bad.result.isError, true);
  assert.match(bad.result.content[0].text, /cpu, gpu/);
  const none = await handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "nope" } });
  assert.equal(none.error.code, -32602);
});

test("schema validation names each problem by path", () => {
  const s = op("node.limits.set").input;
  assert.deepEqual(validate(s, { node: "x", maxCpuPct: 101, bogus: 1 }), ["input.maxCpuPct: must be at most 100", "input.bogus: unknown field (known: node, dedicated, enabled, maxCores, maxRamGb, maxCpuPct, maxDiskGb, minFreeDiskGb, json)"]);
});

/** A stand-in Fleet Hub: /api/fleet and PATCH /api/nodes/<id>/limits, recording what it was sent. */
async function fakeHub(nodes) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      seen.push(`${req.method} ${req.url} ${body}`);
      const m = /^\/api\/nodes\/([^/]+)\/limits$/.exec(req.url);
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/fleet") return res.end(JSON.stringify({ nodes }));
      if (m && req.method === "PATCH") {
        const n = nodes.find((x) => x.id === decodeURIComponent(m[1]));
        if (JSON.parse(body).dedicated) n.limits = { ...n.limits, maxCores: n.hardware.cores, maxRamGb: 42, maxCpuPct: 100 };
        return res.end(JSON.stringify({ ok: true, node: n }));
      }
      res.statusCode = 404;
      res.end("{}");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, seen, close: () => server.close() };
}

test("node add: probe, bake, the hub's install.sh with secrets on stdin, the whole machine, idempotent", async (t) => {
  const node = { id: "worker-east", label: "old-server", online: true, hardware: { hostname: "cloud-box", platform: "linux", arch: "x64", cores: 12, ramTotalGb: 47, diskTotalGb: 386, gpuName: null, vramTotalGb: 0 }, limits: { enabled: true, maxCores: 6, maxRamGb: 18, maxDiskGb: 38, minFreeDiskGb: 30, gpuMode: "off", maxVramGb: 0, maxGpuTempC: 75, maxCpuPct: 50 } };
  const hub = await fakeHub([node]);
  t.after(hub.close);
  const dir = mkdtempSync(path.join(os.tmpdir(), "enrol-"));
  writeFileSync(path.join(dir, "hub.json"), JSON.stringify({ hubUrl: hub.url, adminToken: "a", joinToken: "join-secret" }));
  process.env.COMPUTE_HUB_CONFIG = path.join(dir, "hub.json");
  const { enrol, PROBE } = await import("./enrol.ts");
  const sent = [];
  const exec = async (host, script, env = {}) => {
    sent.push({ host, script, env });
    if (script === PROBE) return { code: 0, out: "user=root\nhostname=cloud-box\nthreads=12\nnode=v24.1.0\nsystemd_user=yes\nlinger=yes\nworker_id=worker-east\nservice=active\n", err: "" };
    if (script.includes("install.sh")) return { code: 0, out: "Connected to x\nNODE_ID=worker-east\n", err: "" };
    return { code: 0, out: "", err: "" };
  };
  const bakes = [];
  const bake = async (host, o) => (bakes.push([host, o.apply]), { ok: true, detail: "bake vps: done, 0 missing" });
  const ctx = { say: () => {} };
  const out = await enrol({ host: "old-server", dedicated: true, bake: true }, ctx, { exec, bake });
  assert.deepEqual(out.steps.filter((s) => !s.ok), [], JSON.stringify(out.steps));
  assert.deepEqual(bakes, [["old-server", true]]);
  const install = sent.find((s) => s.script.includes("install.sh"));
  assert.equal(install.env.COMPUTE_TOKEN, "join-secret");
  assert.equal(install.env.COMPUTE_NODE_NAME, "old-server");
  assert.equal(install.env.COMPUTE_DEDICATED, "1");
  assert.ok(!install.script.includes("join-secret"), "the token rides in the env exports, never the command");
  assert.ok(hub.seen.some((s) => s === 'PATCH /api/nodes/worker-east/limits {"dedicated":true}'));
  assert.equal(out.node.limits.maxCores, 12);
  // Again: the same node, the same limits.
  const again = await enrol({ host: "old-server", dedicated: true, bake: true }, ctx, { exec, bake });
  assert.equal(again.node.id, "worker-east");
  assert.equal(again.node.limits.maxCores, 12);
  // A dry run changes nothing: no install, no PATCH, the bake only says what it would do.
  const before = hub.seen.length;
  const dry = await enrol({ host: "old-server", dedicated: true, bake: true, dryRun: true }, ctx, { exec, bake });
  assert.equal(sent.filter((s) => s.script.includes("install.sh")).length, 2);
  assert.ok(hub.seen.slice(before).every((s) => s.startsWith("GET")));
  assert.equal(bakes.at(-1)[1], false);
  assert.ok(dry.steps.every((s) => s.ok));
  delete process.env.COMPUTE_HUB_CONFIG;
});

test("compute call: JSON in, JSON out, and a bad input exits 2 naming the field", async () => {
  const cli = path.join(import.meta.dirname, "..", "compute.mjs");
  const r = await new Promise((resolve) => {
    const c = spawn(process.execPath, [cli, "call", "routing.set", '{"kind":"ram","places":["vps"]}'], { env: { ...process.env } });
    let err = "";
    c.stderr.on("data", (d) => (err += d));
    c.on("close", (code) => resolve({ code, err }));
  });
  assert.equal(r.code, 2);
  assert.match(r.err, /input.kind: must be one of cpu, gpu/);
});

test("compute collect: a kept run's log on stdout, its story on stderr, and the job's own exit code", async () => {
  const id = "cj-test42";
  const dir = path.join(process.env.COMPUTE_STATE_DIR, "collected", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "out.log"), "tick 1\ntick 2\n");
  writeFileSync(path.join(dir, "exit"), "143\n");
  writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ by: "compute-daemon", why: "owner died" }));
  const cli = path.join(import.meta.dirname, "..", "compute.mjs");
  const run = (args) =>
    new Promise((resolve) => {
      const c = spawn(process.execPath, [cli, "collect", ...args], { env: { ...process.env, COMPUTE_HUB_CONFIG: path.join(dir, "no-hub.json") } });
      let out = "";
      let err = "";
      c.stdout.on("data", (d) => (out += d));
      c.stderr.on("data", (d) => (err += d));
      c.on("close", (code) => resolve({ code, out, err }));
    });
  const r = await run([id]);
  assert.equal(r.code, 143);
  assert.equal(r.out, "tick 1\ntick 2\n");
  assert.match(r.err, /cj-test42 from this machine .*\(compute-daemon: owner died\): exit 143/);
  const missing = await run(["cj-gone00"]);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /cj-gone00: not on this machine, and no Fleet Hub is configured/);
});
