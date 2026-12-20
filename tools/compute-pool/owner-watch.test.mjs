// A remote job lives exactly as long as the compute run that owns it (owner-watch.mjs), and its output is never lost
// when nobody is attached to take it (runs.mjs, remote.mjs upload): 2026-12-14, the owner on a SIGKILLed compute leaving
// its remote job running, and on a VM that finished, powered off and lost its output ("thats dumb").
import "./test-env.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, watch, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import { rmTree } from "./fixtures/settle.mjs";
import { checkRegistration, daemonServer, holdOwnership, ownerRoute, reclaimJob } from "./owner-watch.mjs";
import { collectRun } from "./runs.mjs";
import { premise } from "../premise.mjs";
// A job outlives its connection only where flock is (every Linux place; Git Bash has none); a place uploads with curl.
const on_bash_flock_curl = premise("bash,cmd:flock,cmd:setsid,cmd:curl", import.meta.url);

process.env.COMPUTE_OWNER_TEST = "1";
const HERE = import.meta.dirname;
const gitBash = process.platform === "win32" ? path.join(process.env.ProgramFiles || "C:\\Program Files", "Git", "bin", "bash.exe") : "bash";
const sh = (p) => (process.platform === "win32" ? p.replace(/\\/g, "/") : p);

const alive = (pid) => {
  try {
    execFileSync(gitBash, ["-c", `kill -0 ${pid}`], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

function lineFrom(stream, re) {
  return new Promise((resolve) => {
    let buf = "";
    stream.on("data", (c) => {
      buf += c;
      const hit = buf.split("\n").find((l) => re.test(l));
      if (hit) resolve(hit);
    });
  });
}

function fileAppears(file) {
  return new Promise((resolve) => {
    const w = watch(path.dirname(file), () => existsSync(file) && (w.close(), resolve()));
    if (existsSync(file)) (w.close(), resolve());
  });
}

/** A Fleet Hub that keeps run bundles: PUT /api/run-upload/<id> with `token` or the admin token, GET /api/runs/<id>. */
async function fakeHub(token = "cr_job") {
  const bundles = new Map();
  const puts = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const auth = req.headers.authorization ?? "";
      const up = /^\/api\/run-upload\/(cj-[a-z0-9]+)$/.exec(req.url);
      const get = /^\/api\/runs\/(cj-[a-z0-9]+)$/.exec(req.url);
      if (up && req.method === "PUT") {
        if (auth !== `Bearer ${token}` && auth !== "Bearer adm") return res.writeHead(401).end();
        bundles.set(up[1], Buffer.concat(chunks));
        puts.push({ id: up[1], auth, at: Date.now() });
        return res.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');
      }
      if (get && auth === "Bearer adm") return bundles.has(get[1]) ? res.writeHead(200).end(bundles.get(get[1])) : res.writeHead(404).end();
      res.writeHead(404).end();
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, cfg: { hubUrl: url, adminToken: "adm" }, bundles, puts, close: () => server.close() };
}

/** The names in a tar.gz (ustar headers only: the bundles here hold short names). */
function tarNames(tgz) {
  const tar = gunzipSync(tgz);
  const names = [];
  for (let o = 0; o + 512 <= tar.length; ) {
    const name = tar.subarray(o, o + 100).toString("utf8").replace(/\0.*$/s, "");
    if (!name) break;
    const size = parseInt(tar.subarray(o + 124, o + 136).toString("utf8").trim() || "0", 8);
    names.push(name);
    o += 512 + Math.ceil(size / 512) * 512;
  }
  return names;
}

test("a registration names a job and a place, never a command: the daemon builds the connection itself", () => {
  const ok = { id: "cj-1a2b3c", nonce: "0123abcd", cache: "$HOME/.cache/compute-pool" };
  assert.deepEqual(checkRegistration({ ...ok, place: { kind: "gcp", ip: "34.1.2.3" } }).place, { kind: "gcp", ip: "34.1.2.3" });
  assert.equal(checkRegistration({ ...ok, place: { kind: "vps", host: "build-box" } }).place.host, "build-box");
  for (const bad of [
    { ...ok, place: { kind: "vps", host: "-oProxyCommand=touch /tmp/x" } },
    { ...ok, place: { kind: "gcp", ip: "1.2.3.4; reboot" } },
    { ...ok, place: { kind: "argv", argv: ["sh", "-c", "id"] } },
    { ...ok, id: "../../etc", place: { kind: "vps", host: "h" } },
    { ...ok, cache: '$HOME/x"; reboot; "', place: { kind: "vps", host: "h" } },
    { ...ok, cache: "$(reboot)", place: { kind: "vps", host: "h" } },
  ]) assert.throws(() => checkRegistration(bad), undefined, JSON.stringify(bad));
});

test("with no compute-daemon to hold the job, compute is told so in one line rather than assuming", async () => {
  const s = http.createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const port = s.address().port;
  await new Promise((r) => s.close(r));
  const h = await holdOwnership({ id: "cj-1a2b3c", nonce: "0123abcd", cache: "/x", place: { kind: "test" } }, { port });
  assert.equal(h.held, false);
  assert.match(h.why, /^no compute-daemon on 127\.0\.0\.1:\d+ \(ECONNREFUSED\)$/);
});

test("a held job outlives Node's request timeout: a plain server cuts it as 'owner died', the daemon's server never does", async () => {
  // Node's default is 300 s; the plain server here gets 200 ms so the cut is seen. Both check every 50 ms.
  const reclaimed = [];
  const route = (name) => (req, res) => ownerRoute(req, res, { reclaim: async () => reclaimed.push(name), log: () => {} }) || res.writeHead(404).end();
  const plain = http.createServer({ requestTimeout: 200, connectionsCheckingInterval: 50 }, route("plain"));
  const daemon = daemonServer(route("daemon"), { connectionsCheckingInterval: 50 });
  await Promise.all([plain, daemon].map((s) => new Promise((r) => s.listen(0, "127.0.0.1", r))));
  const holds = [];
  try {
    const cut = new Promise((r) => plain.once("connection", (s) => s.once("close", r)));
    const reg = { id: "cj-1a2b3c", nonce: "0123abcd", cache: "/x", place: { kind: "test" } };
    holds.push(await holdOwnership(reg, { port: daemon.address().port }));
    holds.push(await holdOwnership(reg, { port: plain.address().port }));
    assert.ok(holds.every((h) => h.held));
    await cut;
    // The daemon's hold started first, so it has been open at least as long as the one Node just cut.
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(reclaimed, ["plain"]);
  } finally {
    for (const h of holds) h.release();
    plain.close();
    daemon.close();
  }
});

test("a job released with D is the owner's business: the daemon does nothing when its socket closes", async () => {
  const reclaimed = [];
  const server = http.createServer((req, res) => ownerRoute(req, res, { reclaim: async (r) => reclaimed.push(r.id), log: () => {} }) || res.writeHead(404).end());
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const closed = new Promise((r) => server.once("connection", (s) => s.once("close", r)));
    const h = await holdOwnership({ id: "cj-1a2b3c", nonce: "0123abcd", cache: "/x", place: { kind: "test" } }, { port: server.address().port });
    assert.equal(h.held, true);
    h.release();
    await closed;
    assert.deepEqual(reclaimed, []);
  } finally {
    server.close();
  }
});

on_bash_flock_curl.gate(test)("the compute that owns a job is SIGKILLed: its daemon stops the job, keeps its log, exit and outputs, sends them to the hub, and collect reads them from either", { timeout: 60000 }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-owner-"));
  const hub = await fakeHub();
  let done;
  const reclaimedP = new Promise((r) => (done = r));
  const collected = path.join(dir, "collected");
  const server = http.createServer((req, res) =>
    ownerRoute(req, res, {
      reclaim: (reg) => reclaimJob(reg, { transportFor: () => ({ transport: [gitBash, "-c"], sshArgs: [] }), root: collected, hubCfg: hub.cfg, log: () => {} }).then(done),
    }) || res.writeHead(404).end(),
  );
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const client = spawn(process.execPath, [path.join(HERE, "fixtures", "owner-client.mjs"), gitBash, sh(dir), String(server.address().port)], { stdio: ["ignore", "pipe", "inherit"] });
    const id = (await lineFrom(client.stdout, /^id /)).slice(3);
    await lineFrom(client.stdout, /^started$/);
    const jobPid = readFileSync(path.join(dir, "job.pid"), "utf8").trim();
    assert.ok(alive(jobPid), "the job runs while its owner does");
    // SIGKILL: no handler of the owner's runs; the kernel closes its socket to the daemon, and that is the event.
    client.kill("SIGKILL");
    const r = await reclaimedP;
    assert.equal(r.exited, true, "the daemon reached the job and got its exit");
    assert.equal(r.code, 143, "the job was stopped (TERM), not left to run");
    assert.equal(alive(jobPid), false, "nothing of the job runs on");
    assert.equal(r.uploaded, true);
    assert.deepEqual(hub.puts.map((p) => [p.id, p.auth]), [[id, "Bearer adm"]], "the daemon sent it with the owner's credentials");
    assert.deepEqual(tarNames(hub.bundles.get(id)).sort(), ["err.log", "exit", "meta.json", "out.log", "out.tgz"]);
    // Here: from this machine's copy. Elsewhere (an empty state dir): from the hub. The same log, exit and files.
    for (const root of [collected, path.join(dir, "elsewhere")]) {
      const out = [];
      const err = [];
      const c = await collectRun(id, { root, cfg: hub.cfg, out: (l) => out.push(l), err: (l) => err.push(l) });
      assert.match(c.from, root === collected ? /^this machine/ : /^the Fleet Hub$/);
      assert.equal(c.code, 143);
      assert.deepEqual(out, ["started"]);
      assert.ok(err.includes("e1"), err.join("\n"));
      assert.deepEqual(c.files, ["o.txt"]);
      assert.equal(readFileSync(path.join(c.dest, "o.txt"), "utf8"), "o\n");
      assert.equal(c.meta.why, "owner died");
    }
  } finally {
    server.close();
    hub.close();
    rmTree(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

on_bash_flock_curl.gate(test)("a place that goes with its job sends a run dir nobody collected to the hub with its job's token, before it ends", { timeout: 60000 }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-upload-"));
  const hub = await fakeHub("cr_job");
  try {
    // No daemon here ("-"): the owner dies and nobody is left to collect; the place must keep the output itself.
    const client = spawn(process.execPath, [path.join(HERE, "fixtures", "owner-client.mjs"), gitBash, sh(dir), "-", `${hub.url}/api/run-upload/PLACEHOLDER`, "cr_job", "go"], { stdio: ["ignore", "pipe", "inherit"] });
    const id = (await lineFrom(client.stdout, /^id /)).slice(3);
    await lineFrom(client.stdout, /^started$/);
    client.kill("SIGKILL");
    await new Promise((r) => client.once("exit", r));
    const ended = fileAppears(path.join(dir, "ended"));
    writeFileSync(path.join(dir, "go"), "go\n");
    await ended;
    assert.equal(hub.puts.length, 1, "uploaded once, before the place ended");
    assert.equal(hub.puts[0].auth, "Bearer cr_job", "with the job's own token");
    const c = await collectRun(hub.puts[0].id, { root: path.join(dir, "elsewhere"), cfg: hub.cfg, out: () => {}, err: () => {} });
    assert.equal(c.from, "the Fleet Hub");
    assert.equal(c.code, 0);
    assert.deepEqual(c.files, ["o.txt"]);
    assert.ok(readFileSync(path.join(c.dir, "out.log"), "utf8").includes("finished"));
    assert.ok(id.startsWith("cj-own"));
  } finally {
    hub.close();
    rmTree(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
