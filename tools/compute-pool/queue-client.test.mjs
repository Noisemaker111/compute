import "./test-env.mjs";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseRunArgs, routeArgs } from "../compute.mjs";
import { buildCandidates, DEFAULT_DISK_GB, parseNeed } from "./place.mjs";
import {
  enqueueAndWait,
  enqueueJob,
  formatTunnelCommand,
  gpuLeaseTunnelArgs,
  needToQueueNeed,
  parseGpuLeaseArgs,
  parseQueueArgs,
  runGpuLeaseCli,
  runGpuLeaseTunnel,
  runQueueCli,
  waitQueueJob,
} from "./queue-client.mjs";
import { vpsFiles } from "./vps.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const COMPUTE_CLI = path.resolve(__dirname, "..", "compute.mjs");
const gitBash = process.platform === "win32" ? path.join(process.env.ProgramFiles || "C:\\Program Files", "Git", "bin", "bash.exe") : "bash";

function listenLoopback(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const addr = server.address();
      resolve({ url: `http://127.0.0.1:${addr.port}`, port: addr.port });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
  });
}

function cliAgainstHub(root, url, args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [COMPUTE_CLI, ...args], {
      cwd: root, windowsHide: true, encoding: "utf8", env: {
        ...process.env, COMPUTE_STATE_DIR: root, COMPUTE_ALLOW_REAL_CLOUD: "0", COMPUTE_HUB_URL: url,
        COMPUTE_HUB_TOKEN: "test-admin-token", COMPUTE_DAEMON_PORT: new URL(url).port, ISSUES_OFF: "1",
        COMPUTE_VERBOSE: "1", // a non-terminal caller is quiet by default; these tests read the pool's own queue lines
      },
    }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }));
  });
}

test("the CLI queues a busy matching worker once, streams its tail, and returns the worker's actual exit", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "compute-queue-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, "compute.json"), JSON.stringify({ os: "linux", gpu: { api: "vulkan" }, envVerified: true }));
  const busy = {
    id: "busy-linux", label: "Linux worker", online: true, caps: ["workspace"], envVerify: { ok: true },
    capabilities: { gpuApis: ["vulkan"] },
    hardware: { platform: "linux", hostname: "other-worker", cores: 8, ramTotalGb: 32, diskTotalGb: 100, gpuName: "Example GPU", vramTotalGb: 8 },
    limits: { enabled: true, maxRamGb: 16 }, telemetry: { ramFreeGb: 10, activeGame: "Example Game" },
  };
  const wrong = { ...busy, id: "wrong-os", telemetry: { ramFreeGb: 10 }, hardware: { ...busy.hardware, platform: "win32" } };
  const jobs = new Map();
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const send = (body, code = 200) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (url.pathname === "/api/fleet") return send({ nodes: [wrong, busy] });
    if (url.pathname === "/api/leases") return send({ leases: [] });
    if (url.pathname === "/api/routing") return send({});
    if (req.method === "POST" && url.pathname === "/api/queue") {
      const body = await readJsonBody(req);
      requests.push(body);
      const job = { id: `qj-${jobs.size + 1}`, status: "queued", body, waited: false };
      jobs.set(job.id, job);
      return send({ job }, 201);
    }
    const match = /^\/api\/queue\/(qj-\d+)\/wait$/.exec(url.pathname);
    if (!match || req.method !== "GET" || url.search !== "?timeoutMs=25000") return send({ error: "unexpected request" }, 400);
    const job = jobs.get(match[1]);
    if (!job.waited) {
      job.waited = true;
      return send({ job: { id: job.id, status: "running" }, outputTail: ["started"] });
    }
    execFile(gitBash, ["-c", job.body.cmd], { cwd: os.tmpdir(), encoding: "utf8" }, (error, stdout) => {
      const exitCode = error?.code ?? 0;
      send({ job: { id: job.id, exitCode, status: exitCode === 0 ? "succeeded" : "failed", assignedNodeId: busy.id },
        outputTail: ["started", stdout.trimEnd()] });
    });
  });
  const { url } = await listenLoopback(server);
  t.after(() => closeServer(server));
  for (const expectedCode of [0, 1]) {
    busy.hardware.hostname = expectedCode === 0 ? os.hostname() : "other-worker";
    writeFileSync(path.join(root, "input.txt"), "payload\n");
    const args = expectedCode === 0 ? ["cat input.txt"] : ["--no-sync", "--", "printf 'payload\\n'; exit 1"];
    const r = await cliAgainstHub(root, url, ["run", ...args]);
    assert.equal(r.code, expectedCode, r.stderr);
    assert.equal(r.stdout, "started\npayload\n");
    assert.equal(r.stderr.match(/; waiting for FleetHub/g)?.length, 1);
    assert.equal(requests.at(-1).targetNodeId, busy.id);
  }
  const noWait = await cliAgainstHub(root, url, ["--no-sync", "--no-wait", "--", "true"]);
  assert.equal(noWait.code, 69, noWait.stderr);
  assert.doesNotMatch(noWait.stderr, /waiting for FleetHub/);
  // A flag `compute run` no longer takes exits 2 with one line, before any hub request.
  const removed = await cliAgainstHub(root, url, ["--queue", "--", "true"]);
  assert.equal(removed.code, 2, removed.stderr);
  assert.match(removed.stderr, /compute queue add/);
  assert.equal(requests.length, 2);
});

test("pick env --json chooses a verified Linux pool worker or the Windows T3 sandbox", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "compute-env-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "package.json");
  const nodes = [
    { id: "linux", label: "Linux runner", online: true, envVerify: { ok: true }, caps: ["workspace"],
      hardware: { platform: "linux", hostname: "linux-runner", cores: 8, ramTotalGb: 32 },
      limits: { maxRamGb: 16 }, telemetry: { ramFreeGb: 10 } },
    { id: "pc-sandbox", label: "PC Sandbox", online: true, caps: ["pc-sandbox"],
      hardware: { platform: "win32", gpuName: "Example GPU", vramTotalGb: 8 }, capabilities: { gpuApis: ["d3d12"] } },
  ];
  const server = http.createServer((req, res) => {
    const data = req.url === "/api/fleet" ? { nodes } : req.url === "/api/leases" ? { leases: [] }
      : req.url === "/status" ? { reachable: true, psiSource: "fixture", t3Active: false } : {};
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(data));
  });
  const { url } = await listenLoopback(server);
  t.after(() => closeServer(server));
  for (const [compute, target, api, how] of [
    [{ os: "linux", envVerified: true }, "linux-pool", null, "Select a matching linked Linux T3 environment"],
    [{ os: "windows", gpu: { api: "d3d12" } }, "pc-sandbox", "d3d12", "Select the linked pc-sandbox T3 environment"],
  ]) {
    writeFileSync(repo, JSON.stringify({ compute }));
    const r = await cliAgainstHub(root, url, ["pick", "env", "--cwd", root, "--json"]);
    assert.equal(r.code, 0, r.stderr || r.stdout);
    const { reason, ...decision } = JSON.parse(r.stdout);
    assert.deepEqual(decision, { target, os: compute.os, gpuApi: api, ready: true, how });
    assert.match(reason, target === "linux-pool" ? /fleet:linux/ : /Windows T3 sandbox is online/);
  }
});

test("queue wait aborts its open request and cancels the durable job without a blind delay", async (t) => {
  const abort = new AbortController();
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    if (req.url.includes("/wait?")) {
      abort.abort(new Error("stop waiting"));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ job: { id: "qj-abort" } }));
  });
  const { url } = await listenLoopback(server);
  t.after(() => closeServer(server));
  const cfg = { hubUrl: url, adminToken: "test-admin-token" };
  await assert.rejects(enqueueAndWait({ cfg, cmd: "true", signal: abort.signal }), /stop waiting/);
  assert.deepEqual(seen, ["/api/queue", "/api/queue/qj-abort/wait?timeoutMs=25000", "/api/queue/qj-abort/cancel"]);
  await assert.rejects(waitQueueJob({ ...cfg, hubUrl: "https://example.invalid" }, "qj-guard"), /blocked by COMPUTE_ALLOW_REAL_CLOUD=0/);
});

test("queue wait survives a redeploy and a connection reset after the job succeeds", async (t) => {
  const seen = [];
  let waits = 0;
  const job = { id: "qj-redeploy", status: "succeeded", exitCode: 0 };
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    if (req.url.includes("/wait?")) {
      if (++waits === 1) return res.writeHead(503).end("restarting");
      if (waits === 2) return req.socket.destroy();
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ job }));
  });
  const { url } = await listenLoopback(server);
  t.after(() => closeServer(server));
  assert.deepEqual(await enqueueAndWait({ cfg: { hubUrl: url, adminToken: "test" }, cmd: "true" }), job);
  assert.equal(waits, 3);
  assert.equal(seen.filter((route) => route.endsWith("/cancel")).length, 0);
});

test("older hubs deliver terminal queue status through the dashboard event stream", async (t) => {
  const seen = [];
  let socket;
  const job = { id: "qj-legacy", status: "running" };
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    if (req.url === "/api/queue") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jobs: [job] }));
      const event = Buffer.from(JSON.stringify({ type: "queue_state", queue: { jobs: [{ ...job, status: "failed", exitCode: 1 }] } }));
      socket.write(Buffer.concat([Buffer.from([0x81, event.length]), event]));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "Not found" }));
  });
  server.on("upgrade", (req, sock) => {
    socket = sock;
    seen.push(req.url);
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  });
  const { url } = await listenLoopback(server);
  t.after(() => {
    socket?.destroy();
    return closeServer(server);
  });
  const result = await waitQueueJob({ hubUrl: url, adminToken: "test-admin-token" }, job.id, { signal: AbortSignal.timeout(5000) });
  assert.deepEqual(result, { ...job, status: "failed", exitCode: 1 });
  assert.deepEqual(seen, ["/api/queue/qj-legacy/wait?timeoutMs=25000", "/ws/dashboard?token=test-admin-token", "/api/queue"]);
});

// ---- 1. First-class `disk` resource class in place.mjs ----

test("parseNeed parses bare disk, disk:<N>g, cpu+disk, and gpu+disk combinations", () => {
  const bare = parseNeed("disk");
  assert.equal(bare.disk, true);
  assert.equal(bare.diskGb, DEFAULT_DISK_GB);
  assert.equal(bare.gpu, false);

  const d25 = parseNeed("disk:25g");
  assert.equal(d25.disk, true);
  assert.equal(d25.diskGb, 25);

  const comboCpu = parseNeed("cpu,disk:30g");
  assert.equal(comboCpu.disk, true);
  assert.equal(comboCpu.diskGb, 30);
  assert.equal(comboCpu.gpu, false);

  const comboGpu = parseNeed("gpu:8g,disk:15g");
  assert.equal(comboGpu.gpu, true);
  assert.equal(comboGpu.vramGb, 8);
  assert.equal(comboGpu.disk, true);
  assert.equal(comboGpu.diskGb, 15);

  assert.throws(() => parseNeed("disk:0g"), /disk need must be > 0 GB/);
  assert.deepEqual(needToQueueNeed(bare), { kind: "disk", ramGb: 2, gpu: false, diskGb: 10 });
  assert.deepEqual(needToQueueNeed(comboGpu), { kind: "gpu", ramGb: 2, gpu: true, vramGb: 8, diskGb: 15 });
});

test("buildCandidates enforces diskFreeGb across VPS, fleet nodes (respecting minFreeDiskGb), and local PC", () => {
  const pcTight = { local: true, cores: 16, cpuPct: 5, ramFreeGb: 32, diskFreeGb: 12, activeGames: [], gpu: { name: "RTX 3070", utilPct: 2, vramUsedMb: 400, vramTotalMb: 8192, tempC: 42 } };
  const pcRoomy = { ...pcTight, diskFreeGb: 80 };
  const vpsTight = { reachable: true, cores: 12, load1: 1, ramAvailGb: 24, diskFreeGb: 22 };
  const vpsRoomy = { ...vpsTight, diskFreeGb: 90 };
  const fleetTight = {
    id: "worker-tight",
    label: "worker-tight",
    online: true,
    caps: ["workspace"],
    hardware: { cores: 8, ramTotalGb: 32, gpuName: "RTX 4070", vramTotalGb: 12 },
    telemetry: { ramFreeGb: 20, diskFreeGb: 35, gpuUtilPct: 5, gpuTempC: 45 },
    limits: { enabled: true, maxCores: 8, maxRamGb: 16, maxDiskGb: 50, minFreeDiskGb: 20, gpuMode: "always", maxVramGb: 12, maxGpuPct: 100 },
  };
  const fleetRoomy = {
    ...fleetTight,
    id: "worker-roomy",
    label: "worker-roomy",
    telemetry: { ramFreeGb: 20, diskFreeGb: 80, gpuUtilPct: 5, gpuTempC: 45 },
  };

  // Need 25 GB disk:
  // - vpsTight has 22 GB free -> skipped
  // - fleetTight has 35 GB free - 20 GB minFreeDiskGb = 15 GB usable -> skipped
  // - fleetRoomy has 80 - 20 = 60 GB usable -> kept
  // - pcTight has 12 GB free -> skipped
  const r1 = buildCandidates(parseNeed("cpu,disk:25g"), {
    vps: vpsTight,
    fleetNodes: [fleetTight, fleetRoomy],
    colab: { available: false },
    pc: pcTight,
  });
  assert.deepEqual(r1.candidates.map((c) => c.place), ["fleet:worker-roomy"]);
  assert.ok(r1.notes.some((n) => /vps: only 22 GB disk free, need 25 GB/.test(n)), r1.notes.join("\n"));
  assert.ok(r1.notes.some((n) => /fleet worker-tight: only 15 GB disk free .*need 25 GB/.test(n)), r1.notes.join("\n"));
  assert.ok(r1.notes.some((n) => /pc: only 12 GB disk free, need 25 GB/.test(n)), r1.notes.join("\n"));

  // With roomy VPS and roomy PC, both pass disk filtering:
  const r2 = buildCandidates(parseNeed("cpu,disk:25g"), {
    vps: vpsRoomy,
    fleetNodes: [fleetRoomy],
    colab: { available: false },
    pc: pcRoomy,
  });
  assert.deepEqual(r2.candidates.map((c) => c.place), ["vps", "fleet:worker-roomy", "pc"]);

  // Local explicit need also enforces PC diskFreeGb:
  const rLocalTight = buildCandidates(parseNeed("local,disk:20g"), { pc: pcTight });
  assert.deepEqual(rLocalTight.candidates, []);
  assert.ok(rLocalTight.notes.some((n) => /pc: only 12 GB disk free, need 20 GB/.test(n)));

  // GPU + disk combination enforces fleet GPU node disk free minus minFreeDiskGb:
  const rGpuDisk = buildCandidates(parseNeed("gpu:8g,disk:20g"), {
    fleetNodes: [fleetTight, fleetRoomy],
    colab: { available: false },
    pc: null,
  });
  assert.deepEqual(rGpuDisk.candidates.map((c) => c.place), ["fleet:worker-roomy"]);
  assert.ok(rGpuDisk.notes.some((n) => /fleet worker-tight: only 15 GB disk free .*need 20 GB/.test(n)));
});

// ---- 2. CLI routing, arg parsing, vps bundling, and --help ----

test("compute CLI routes queue and gpu-lease, sends --queue/--priority to `queue add`, bundles queue-client.mjs on VPS", () => {
  assert.equal(routeArgs(["queue", "ls"]).sub, "queue");
  assert.equal(routeArgs(["gpu-lease", "ls"]).sub, "gpu-lease");

  // Queueing is `compute queue add`; `compute run` names it instead of taking the flags.
  assert.throws(() => parseRunArgs(["--queue", "--need", "disk:20g", "--", "cargo", "build"]), /compute queue add -- <cmd>/);
  assert.throws(() => parseRunArgs(["--priority", "high", "echo", "hi"]), /compute queue add --priority/);
  const add = parseQueueArgs(["add", "--priority", "high", "--need", "disk:20g", "--", "cargo", "build"]);
  assert.equal(add.priority, "high");
  assert.equal(add.need.diskGb, 20);
  assert.deepEqual(add.cmdParts, ["cargo", "build"]);

  assert.ok(vpsFiles().includes("compute-pool/queue-client.mjs"), "vpsFiles() should automatically include queue-client.mjs");

  const helpOut = execFileSync(process.execPath, [COMPUTE_CLI, "help", "all"], { encoding: "utf8" });
  assert.match(helpOut, /compute queue/);
  assert.match(helpOut, /compute gpu-lease/);
  assert.doesNotMatch(helpOut, /--queue/);
  assert.match(helpOut, /disk:20g/);
});

// ---- 3. End-to-end Queue & GPU Lease CLI against a real loopback HTTP FleetHub stub ----

function createStubHubServer() {
  const jobs = new Map();
  const leases = new Map();
  let nextJob = 1;
  let nextLease = 1;
  const requests = [];

  const summarize = () => {
    const all = [...jobs.values()];
    return {
      queued: all.filter((j) => j.status === "queued").length,
      running: all.filter((j) => j.status === "running").length,
      cpu: all.filter((j) => j.need?.kind === "cpu").length,
      gpu: all.filter((j) => j.need?.kind === "gpu").length,
      disk: all.filter((j) => j.need?.kind === "disk").length,
    };
  };

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    const body = req.method === "POST" || req.method === "PUT" ? await readJsonBody(req) : null;
    requests.push({ method: req.method, path: u.pathname, query: u.search, auth: req.headers.authorization, body });

    const send = (status, data) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };

    if (req.headers.authorization !== "Bearer test-admin-token") {
      return send(401, { error: "unauthorized" });
    }

    if (req.method === "GET" && u.pathname === "/api/queue") {
      const kind = u.searchParams.get("kind");
      const list = [...jobs.values()].filter((j) => !kind || j.need?.kind === kind);
      return send(200, { jobs: list, summary: summarize() });
    }
    if (req.method === "POST" && u.pathname === "/api/queue") {
      const id = `qj-${nextJob++}`;
      const dispatched = body.priority === "high";
      const job = {
        id,
        cmd: body.cmd,
        cwd: body.cwd ?? null,
        repo: body.repo ?? null,
        need: body.need,
        priority: body.priority || "normal",
        maxRetries: body.maxRetries ?? 2,
        requestedBy: body.requestedBy ?? null,
        targetNodeId: body.targetNodeId ?? null,
        status: dispatched ? "running" : "queued",
      };
      jobs.set(id, job);
      return send(201, { job, dispatched });
    }
    let m;
    if (req.method === "POST" && (m = /^\/api\/queue\/([^/]+)\/(cancel|promote|retry)$/.exec(u.pathname))) {
      const id = decodeURIComponent(m[1]);
      const action = m[2];
      const job = jobs.get(id);
      if (!job) return send(404, { error: "job not found" });
      if (action === "cancel") {
        job.status = "cancelled";
        return send(200, { job });
      }
      if (action === "promote") {
        job.priority = "high";
        job.status = "running";
        return send(200, { job, dispatched: true });
      }
      if (action === "retry") {
        job.status = "queued";
        return send(200, { job, dispatched: false });
      }
    }

    if (req.method === "GET" && u.pathname === "/api/gpu-leases") {
      return send(200, { leases: [...leases.values()] });
    }
    if (req.method === "POST" && u.pathname === "/api/gpu-leases") {
      const id = `gl-${nextLease++}`;
      const activated = body.nodeId !== "busy-gpu";
      const lease = {
        id,
        nodeId: body.nodeId || "pc-gpu-1",
        lesseeHost: body.lesseeHost,
        serviceCmd: body.serviceCmd,
        localPort: body.localPort,
        remotePort: body.remotePort ?? body.localPort,
        vramGb: body.vramGb ?? null,
        status: activated ? "active" : "queued",
        waitingReason: activated ? null : "owner game active",
      };
      leases.set(id, lease);
      return send(201, { lease, activated });
    }
    if (req.method === "POST" && (m = /^\/api\/gpu-leases\/([^/]+)\/yield$/.exec(u.pathname))) {
      const id = decodeURIComponent(m[1]);
      const lease = leases.get(id);
      if (!lease) return send(404, { error: "lease not found" });
      lease.status = "yielded";
      return send(200, { lease });
    }
    if (req.method === "DELETE" && (m = /^\/api\/gpu-leases\/([^/]+)$/.exec(u.pathname))) {
      const id = decodeURIComponent(m[1]);
      const lease = leases.get(id);
      if (!lease) return send(404, { error: "lease not found" });
      lease.status = "stopped";
      return send(200, { lease });
    }

    send(404, { error: "not found" });
  });

  return { server, requests, jobs, leases };
}

test("compute queue add/ls/promote/cancel/retry and enqueueJob work end-to-end against loopback FleetHub", async () => {
  const stub = createStubHubServer();
  const { url } = await listenLoopback(stub.server);
  const hubCfg = { hubUrl: url, adminToken: "test-admin-token" };

  try {
    const capture = async (argv) => {
      const lines = [];
      const errs = [];
      const code = await runQueueCli(argv, { hubCfg, out: (l) => lines.push(l), err: (l) => errs.push(l), requestedBy: "test-host" });
      return { code, out: lines.join("\n"), err: errs.join("\n") };
    };

    // Add disk job via CLI
    const add1 = await capture(["add", "--need", "disk:20g", "--priority", "low", "--max-retries", "4", "--json", "--", "tar", "-czf", "out.tgz", "data"]);
    assert.equal(add1.code, 0, add1.err);
    const parsedAdd1 = JSON.parse(add1.out);
    assert.equal(parsedAdd1.job.id, "qj-1");
    assert.equal(parsedAdd1.job.need.kind, "disk");
    assert.equal(parsedAdd1.job.need.diskGb, 20);
    assert.equal(parsedAdd1.job.priority, "low");
    assert.equal(parsedAdd1.job.maxRetries, 4);
    assert.equal(parsedAdd1.dispatched, false);

    // Add GPU job via enqueueJob helper (used by `compute --queue`)
    const add2 = await enqueueJob({
      cfg: hubCfg,
      cmdParts: ["python", "train.py"],
      need: parseNeed("gpu:12g"),
      priority: "high",
      targetNodeId: "gpu-box-1",
      requestedBy: "vps-host",
    });
    assert.equal(add2.job.id, "qj-2");
    assert.equal(add2.job.need.kind, "gpu");
    assert.equal(add2.job.need.vramGb, 12);
    assert.equal(add2.job.targetNodeId, "gpu-box-1");
    assert.equal(add2.dispatched, true);

    // List all + filter by --kind disk
    const lsAll = await capture(["ls"]);
    assert.equal(lsAll.code, 0);
    assert.match(lsAll.out, /Queue: 1 queued, 1 running/);
    assert.match(lsAll.out, /qj-1/);
    assert.match(lsAll.out, /qj-2/);

    const lsDisk = await capture(["ls", "--kind", "disk", "--json"]);
    assert.equal(lsDisk.code, 0);
    const diskJson = JSON.parse(lsDisk.out);
    assert.deepEqual(diskJson.jobs.map((j) => j.id), ["qj-1"]);

    // Promote qj-1
    const prom = await capture(["promote", "qj-1", "--json"]);
    assert.equal(prom.code, 0);
    assert.equal(JSON.parse(prom.out).job.priority, "high");
    assert.equal(JSON.parse(prom.out).dispatched, true);

    // Cancel qj-1
    const cancel = await capture(["cancel", "qj-1"]);
    assert.equal(cancel.code, 0);
    assert.match(cancel.out, /Cancelled qj-1/);

    // Retry qj-1
    const retry = await capture(["retry", "qj-1", "--json"]);
    assert.equal(retry.code, 0);
    assert.equal(JSON.parse(retry.out).job.status, "queued");

    // Bad flags exit 2 without touching hub
    const bad = await capture(["add", "--priority", "bogus", "--", "echo", "hi"]);
    assert.equal(bad.code, 2);
    assert.throws(() => parseQueueArgs(["cancel"]), /needs a job <id>/);
  } finally {
    await closeServer(stub.server);
  }
});

test("compute gpu-lease start/ls/yield/stop and loopback SSH tunnel guard work end-to-end against loopback FleetHub", async () => {
  const stub = createStubHubServer();
  const { url } = await listenLoopback(stub.server);
  const hubCfg = { hubUrl: url, adminToken: "test-admin-token" };

  try {
    const capture = async (argv, extra = {}) => {
      const lines = [];
      const errs = [];
      const code = await runGpuLeaseCli(argv, { hubCfg, lesseeHost: "remote-vps", out: (l) => lines.push(l), err: (l) => errs.push(l), ...extra });
      return { code, out: lines.join("\n"), err: errs.join("\n") };
    };

    // Dry-run prints payload + tunnel command without hitting hub
    const dry = await capture(["start", "--port", "8080", "--remote-port", "9090", "--vram", "8", "--ssh", "home-pc", "--dry-run", "--json", "--", "python", "-m", "vllm"]);
    assert.equal(dry.code, 0);
    const dryJson = JSON.parse(dry.out);
    assert.equal(dryJson.dryRun, true);
    assert.equal(dryJson.request.localPort, 8080);
    assert.equal(dryJson.request.remotePort, 9090);
    assert.equal(dryJson.request.vramGb, 8);
    assert.equal(dryJson.tunnelCmd, "ssh -N -L 127.0.0.1:8080:127.0.0.1:9090 home-pc");
    assert.equal(stub.requests.length, 0, "dry-run must not call hub");

    // Start activated lease with --ssh under COMPUTE_ALLOW_REAL_CLOUD=0 (never spawns real SSH)
    const startOk = await capture(["start", "--port", "8000", "--vram", "6", "--ssh", "home-pc", "--", "llama-server", "--port", "8000"]);
    assert.equal(startOk.code, 0, startOk.err);
    assert.match(startOk.out, /GPU lease gl-1 activated/);
    assert.match(startOk.out, /Tunnel skipped \(COMPUTE_ALLOW_REAL_CLOUD=0\)/);
    assert.match(startOk.out, /ssh -N -L 127\.0\.0\.1:8000:127\.0\.0\.1:8000 home-pc/);

    // Start queued lease when node is busy (reports waitingReason)
    const startQueued = await capture(["start", "--port", "8001", "--node", "busy-gpu", "--", "python", "serve.py"]);
    assert.equal(startQueued.code, 0);
    assert.match(startQueued.out, /GPU lease gl-2 queued \(owner game active\)/);

    // List leases
    const ls = await capture(["ls", "--json"]);
    assert.equal(ls.code, 0);
    assert.deepEqual(JSON.parse(ls.out).leases.map((l) => l.id), ["gl-1", "gl-2"]);

    // Yield lease
    const yld = await capture(["yield", "gl-1", "--json"]);
    assert.equal(yld.code, 0);
    assert.equal(JSON.parse(yld.out).lease.status, "yielded");

    // Stop lease
    const stp = await capture(["stop", "gl-1"]);
    assert.equal(stp.code, 0);
    assert.match(stp.out, /Stopped GPU lease gl-1/);

    // Tunnel helper args + clean AbortSignal teardown (using fake spawn, zero real SSH)
    assert.deepEqual(gpuLeaseTunnelArgs({ localPort: 8000, remotePort: 9000, sshHost: "my-pc" }).slice(-3), [
      "-L",
      "127.0.0.1:8000:127.0.0.1:9000",
      "my-pc",
    ]);
    assert.equal(formatTunnelCommand({ localPort: 8000, remotePort: 9000, sshHost: "my-pc" }), "ssh -N -L 127.0.0.1:8000:127.0.0.1:9000 my-pc");

    const skippedReal = await runGpuLeaseTunnel({ localPort: 8000, sshHost: "my-pc" });
    assert.equal(skippedReal.skipped, true);

    const ac = new AbortController();
    let killedSig = null;
    const fakeSpawn = () => {
      const proc = new EventEmitter();
      proc.kill = (sig) => {
        killedSig = sig;
        queueMicrotask(() => proc.emit("close", null, sig));
      };
      queueMicrotask(() => ac.abort());
      return proc;
    };
    const managed = await runGpuLeaseTunnel({ localPort: 8000, remotePort: 8000, sshHost: "my-pc", signal: ac.signal, spawnImpl: fakeSpawn });
    assert.equal(managed.skipped, false);
    assert.equal(managed.stopped, true);
    assert.equal(managed.code, 0);
    assert.equal(killedSig, "SIGTERM");

    assert.throws(() => parseGpuLeaseArgs(["start", "--", "echo", "hi"]), /needs --port/);
  } finally {
    await closeServer(stub.server);
  }
});

// ---- 4. compute-worker.mjs native gpu-broker integration against a real loopback mock broker ----

function createMockBrokerServer(modeRef) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    const body = req.method === "POST" ? await readJsonBody(req) : null;
    calls.push({ method: req.method, path: u.pathname, body });

    const send = (status, data) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };

    if (req.method === "GET" && u.pathname === "/status") {
      return send(200, { ok: true, resource: "pc:gpu", holder: null, tenants: [] });
    }
    if (req.method === "POST" && u.pathname === "/acquire") {
      if (modeRef.mode === "game-409") {
        return send(409, { ok: false, reason: "owner-game", game: { pid: 999, name: "Factorio" } });
      }
      if (modeRef.mode === "locked-423") {
        return send(423, { ok: false, reason: "owner-game", error: "GPU locked for owner game" });
      }
      return send(200, { ok: true, ms: 3, yielded: ["local-llm"] });
    }
    if (req.method === "POST" && u.pathname === "/release") {
      if (modeRef.mode === "revoke-mid-run") {
        return send(200, { ok: true, revoked: "Owner started Factorio", resumed: [] });
      }
      return send(200, { ok: true, revoked: null, resumed: ["local-llm"] });
    }
    send(404, { ok: false });
  });
  return { server, calls };
}

test("compute-worker.mjs yields on broker refusal and preserves a completed command's exit on revocation", async () => {
  const W = await import("../../compute-fleet/worker-agent/compute-worker.mjs");
  globalThis.WebSocket ??= { OPEN: 1 };

  const modeRef = { mode: "grant" };
  const broker = createMockBrokerServer(modeRef);
  const { url: brokerUrl } = await listenLoopback(broker.server);

  W.setLimits(null);
  W.setGpuProbe(async () => ({ name: "Mock GPU", utilPct: 0, vramUsedMb: 0, vramUsedGb: 0, vramTotalGb: 8, tempC: 40 }));

  const makeWs = () => {
    const sent = [];
    return {
      sent,
      ws: { readyState: 1, send: (s) => sent.push(JSON.parse(s)) },
    };
  };

  try {
    // URL resolution defaults to 127.0.0.1:3778 in live runs, respects COMPUTE_GPU_BROKER_URL, and stays isolated under COMPUTE_ALLOW_REAL_CLOUD=0
    assert.equal(W.resolveGpuBrokerUrl(undefined, {}), "http://127.0.0.1:3778");
    assert.equal(W.resolveGpuBrokerUrl(undefined, { COMPUTE_GPU_BROKER_URL: brokerUrl }), brokerUrl);
    assert.equal(W.resolveGpuBrokerUrl(undefined, { COMPUTE_ALLOW_REAL_CLOUD: "0" }), null);

    // Direct helper acquire + repoint + release
    const acq = await W.acquireGpuBroker({ jobId: "direct-1", label: "test-job", pid: process.pid }, { url: brokerUrl });
    assert.equal(acq.state, "granted");
    assert.deepEqual(acq.yielded, ["local-llm"]);
    const rel = await W.releaseGpuBroker({ jobId: "direct-1" }, { url: brokerUrl });
    assert.equal(rel.revoked, null);
    assert.deepEqual(rel.resumed, ["local-llm"]);

    // 1. GPU job granted: acquires broker, runs command, releases broker in finally, exits 0
    broker.calls.length = 0;
    const run1 = makeWs();
    const entry1 = await W.runWorkerJob(
      { jobId: "gpu-ok-1", name: "gpu-test", kind: "gpu", cmd: "echo gpu-ok" },
      run1.ws,
      null,
      null,
      { gpuBrokerUrl: brokerUrl },
    );
    await entry1.done;
    assert.equal(run1.sent.find((m) => m.type === "job_exit")?.code, 0);
    assert.ok(broker.calls.some((c) => c.path === "/acquire" && c.body?.jobId === "gpu-ok-1"));
    assert.ok(broker.calls.some((c) => c.path === "/release" && c.body?.jobId === "gpu-ok-1"));

    // 2. Broker denies 409 (owner gaming) -> exits 75 immediately without spawning command
    modeRef.mode = "game-409";
    broker.calls.length = 0;
    const run2 = makeWs();
    const entry2 = await W.runWorkerJob(
      { jobId: "gpu-preempt-409", name: "gpu-test", kind: "gpu", cmd: "echo should-not-run" },
      run2.ws,
      null,
      null,
      { gpuBrokerUrl: brokerUrl },
    );
    assert.equal(entry2, undefined);
    assert.equal(run2.sent.find((m) => m.type === "job_exit")?.code, 75);
    assert.equal(run2.sent.find((m) => m.type === "job_exit")?.yielded, true);
    assert.ok(!run2.sent.some((m) => m.type === "job_chunk" && m.stream === "stdout" && m.data.includes("should-not-run")));

    // 3. Broker denies 423 (locked) on gpu_service_start -> emits gpu_service_exit + job_exit code 75
    modeRef.mode = "locked-423";
    const run3 = makeWs();
    await W.startGpuService(
      { type: "gpu_service_start", leaseId: "gl-423", lesseeHost: "remote-vps", serviceCmd: "echo nope", localPort: 8000 },
      run3.ws,
      null,
      { gpuBrokerUrl: brokerUrl },
    );
    assert.equal(run3.sent.find((m) => m.type === "gpu_service_exit")?.code, 75);
    assert.equal(run3.sent.find((m) => m.type === "job_exit")?.code, 75);

    // 4. The command exits cleanly before the broker reports a revocation on release.
    modeRef.mode = "revoke-mid-run";
    broker.calls.length = 0;
    const run4 = makeWs();
    const entry4 = await W.startGpuService(
      { type: "gpu_service_start", leaseId: "gl-revoked", lesseeHost: "remote-vps", serviceCmd: "echo running-service", localPort: 8000, remotePort: 8000 },
      run4.ws,
      null,
      { gpuBrokerUrl: brokerUrl },
    );
    await entry4.done;
    assert.ok(run4.sent.some((m) => m.type === "gpu_service_started" && m.leaseId === "gl-revoked"));
    assert.equal(run4.sent.find((m) => m.type === "gpu_service_exit")?.code, 0);
    assert.equal(run4.sent.find((m) => m.type === "job_exit")?.code, 0);
    assert.ok(broker.calls.some((c) => c.path === "/release" && c.body?.jobId === "gl-revoked"));

    // 5. Broker NOT running (closed port) -> falls back cleanly without breaking GPU jobs
    await closeServer(broker.server);
    const run5 = makeWs();
    const entry5 = await W.runWorkerJob(
      { jobId: "gpu-no-broker", name: "gpu-fallback", kind: "gpu", cmd: "echo fallback-ok" },
      run5.ws,
      null,
      null,
      { gpuBrokerUrl: brokerUrl },
    );
    await entry5.done;
    assert.equal(run5.sent.find((m) => m.type === "job_exit")?.code, 0);
  } finally {
    W.setGpuProbe(null);
    W.setLimits(null);
    try {
      await closeServer(broker.server);
    } catch {}
  }
});

test("needToQueueNeed forwards capability fields natively and does not pin targetNodeId for os/gpuApi/crossTarget", () => {
  const fromStr = needToQueueNeed("os=linux,gpu=vulkan,env-verified,cross=x86_64-pc-windows-msvc");
  assert.equal(fromStr.os, "linux");
  assert.equal(fromStr.gpuApi, "vulkan");
  assert.equal(fromStr.requireEnvVerified, true);
  assert.equal(fromStr.crossTarget, "x86_64-pc-windows-msvc");

  const fromObj = needToQueueNeed({ kind: "gpu", os: "windows", gpuApi: "d3d12", requireEnvVerified: true });
  assert.deepEqual(fromObj, { kind: "gpu", os: "windows", gpuApi: "d3d12", requireEnvVerified: true });
});
