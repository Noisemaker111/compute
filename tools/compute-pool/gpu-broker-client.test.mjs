// Unit tests for tools/compute-pool/gpu-broker-client.mjs using a loopback mock server (never touches :3778 or any GPU).
import "./test-env.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { acquireGpu, brokerStatus, releaseGpu, repointGpu } from "./gpu-broker-client.mjs";

function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        resolve(null);
      }
    });
  });
}

async function startMockBroker(handler) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    const body = req.method === "POST" ? await readJsonBody(req) : null;
    const call = { method: req.method, path: u.pathname, body };
    calls.push(call);
    const send = (status, data) => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    await handler(req, res, call, send);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  const url = `http://127.0.0.1:${addr.port}`;
  const close = () =>
    new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  return { url, calls, close };
}

test("acquireGpu sends wait: true by default and omits timeoutMs when unset or null", async (t) => {
  const broker = await startMockBroker((_req, _res, call, send) => {
    if (call.path === "/status") return send(200, { ok: true, holder: null, tenants: [] });
    if (call.path === "/acquire") return send(200, { ok: true, ms: 7, yielded: ["tenant-a"] });
    return send(404, { ok: false });
  });
  t.after(() => broker.close());

  const r1 = await acquireGpu(
    { jobId: "j1", label: "bench-1", pid: process.pid, summary: "run 1", graceMs: 2500 },
    { url: broker.url },
  );
  assert.deepEqual(r1, { state: "granted", ms: 7, yielded: ["tenant-a"] });

  const r2 = await acquireGpu(
    { jobId: "j2", label: "bench-2", pid: process.pid, timeoutMs: null },
    { url: broker.url },
  );
  assert.equal(r2.state, "granted");

  const acquires = broker.calls.filter((c) => c.path === "/acquire");
  assert.equal(acquires.length, 2);
  assert.deepEqual(acquires[0].body, {
    jobId: "j1",
    label: "bench-1",
    pid: process.pid,
    summary: "run 1",
    resource: "pc:gpu",
    graceMs: 2500,
    wait: true,
  });
  assert.equal("timeoutMs" in acquires[0].body, false);
  assert.equal(acquires[1].body.wait, true);
  assert.equal("timeoutMs" in acquires[1].body, false);
});

test("acquireGpu forwards timeoutMs (including 0) when waiting and omits it when wait is false", async (t) => {
  const broker = await startMockBroker((_req, _res, call, send) => {
    if (call.path === "/status") return send(200, { ok: true, holder: null, tenants: [] });
    if (call.path === "/acquire") {
      if (call.body.jobId === "j-timeout-0") {
        return send(408, { ok: false, reason: "wait-timeout", waitedMs: 0, error: "timed out waiting for GPU" });
      }
      if (call.body.jobId === "j-no-wait") {
        return send(409, { ok: false, reason: "held", holder: { label: "other-job" } });
      }
      return send(200, { ok: true, ms: 12, yielded: [] });
    }
    return send(404, { ok: false });
  });
  t.after(() => broker.close());

  const rWait = await acquireGpu(
    { jobId: "j-timeout", label: "wait-job", pid: process.pid, timeoutMs: 5000 },
    { url: broker.url },
  );
  assert.deepEqual(rWait, { state: "granted", ms: 12, yielded: [] });

  const rZero = await acquireGpu(
    { jobId: "j-timeout-0", label: "zero-job", pid: process.pid, timeoutMs: 0 },
    { url: broker.url },
  );
  assert.deepEqual(rZero, {
    state: "refused",
    status: 408,
    reason: "wait-timeout",
    detail: "timed out waiting for GPU",
  });

  const rNoWait = await acquireGpu(
    { jobId: "j-no-wait", label: "fast-fail", pid: process.pid, wait: false, timeoutMs: 5000 },
    { url: broker.url },
  );
  assert.deepEqual(rNoWait, {
    state: "refused",
    status: 409,
    reason: "held",
    detail: "other-job holds the local GPU",
  });

  const acquires = broker.calls.filter((c) => c.path === "/acquire");
  assert.equal(acquires[0].body.wait, true);
  assert.equal(acquires[0].body.timeoutMs, 5000);
  assert.equal(acquires[1].body.wait, true);
  assert.equal(acquires[1].body.timeoutMs, 0);
  assert.equal(acquires[2].body.wait, false);
  assert.equal("timeoutMs" in acquires[2].body, false);
});

test("acquireGpu formats FIFO wait and existing refusal reasons cleanly", async (t) => {
  const responses = new Map([
    ["owner", [409, { ok: false, reason: "owner-game", game: { name: "TestGame" } }]],
    ["queued", [409, { ok: false, reason: "queued", queueDepth: 2 }]],
    ["wait-to-no-err", [408, { ok: false, reason: "wait-timeout", waitedMs: 150 }]],
    ["exited", [410, { ok: false, reason: "holder-exited", error: "pid 42 exited while waiting" }]],
    ["yield-fail", [503, { ok: false, reason: "yield-failed", tenants: [{ id: "llm", error: "busy" }] }]],
    ["stopping", [503, { ok: false, reason: "broker-stopping", error: "gpu-broker stopped" }]],
  ]);
  const broker = await startMockBroker((_req, _res, call, send) => {
    if (call.path === "/status") return send(200, { ok: true, holder: null, tenants: [] });
    if (call.path === "/acquire") {
      const [status, body] = responses.get(call.body.jobId) ?? [500, { ok: false }];
      return send(status, body);
    }
    return send(404, { ok: false });
  });
  t.after(() => broker.close());

  const check = async (jobId, status, reason, detailPart) => {
    const r = await acquireGpu({ jobId, label: jobId, pid: process.pid }, { url: broker.url });
    assert.equal(r.state, "refused");
    assert.equal(r.status, status);
    assert.equal(r.reason, reason);
    assert.match(r.detail, detailPart);
  };

  await check("owner", 409, "owner-game", /TestGame/);
  await check("queued", 409, "queued", /2 waiting/);
  await check("wait-to-no-err", 408, "wait-timeout", /150 ms/);
  await check("exited", 410, "holder-exited", /pid 42 exited/);
  await check("yield-fail", 503, "yield-failed", /llm: busy/);
  await check("stopping", 503, "broker-stopping", /gpu-broker stopped/);
});

test("acquireGpu aborts a parked wait cleanly on signal and skips /status when already aborted", async (t) => {
  let sawClose = false;
  let resolveParked;
  const parked = new Promise((r) => (resolveParked = r));
  const broker = await startMockBroker((_req, res, call, send) => {
    if (call.path === "/status") return send(200, { ok: true, holder: { id: "busy", label: "holder" }, tenants: [] });
    if (call.path === "/acquire") {
      res.once("close", () => {
        if (!res.writableEnded) sawClose = true;
      });
      resolveParked();
      return;
    }
    return send(404, { ok: false });
  });
  t.after(() => broker.close());

  const already = new AbortController();
  already.abort();
  const rAlready = await acquireGpu({ jobId: "aborted-early", label: "early", pid: process.pid }, { url: broker.url, signal: already.signal });
  assert.deepEqual(rAlready, {
    state: "refused",
    status: 499,
    reason: "client-disconnected",
    detail: "stopped while waiting for the local GPU",
  });
  assert.equal(broker.calls.length, 0);

  const ac = new AbortController();
  const pending = acquireGpu({ jobId: "parked", label: "parked", pid: process.pid }, { url: broker.url, signal: ac.signal });
  await parked;
  ac.abort();
  const rAbort = await pending;
  assert.equal(rAbort.state, "refused");
  assert.equal(rAbort.status, 499);
  assert.equal(rAbort.reason, "client-disconnected");

  for (let i = 0; i < 40 && !sawClose; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(sawClose, true);
});

test("repointGpu stays non-waiting, releaseGpu preserves fields, brokerStatus and absent broker stay intact", async (t) => {
  const broker = await startMockBroker((_req, _res, call, send) => {
    if (call.path === "/status") {
      return send(200, {
        ok: true,
        holder: null,
        ownerGame: null,
        tenants: [
          { id: "model-a", parked: false, reachable: true, vramGb: 6.5 },
          { id: "model-b", parked: true, reachable: true, vramGb: 4 },
        ],
      });
    }
    if (call.path === "/acquire") return send(200, { ok: true, repointed: true });
    if (call.path === "/release") return send(200, { ok: true, revoked: null, cut: false, resumed: ["model-a"] });
    return send(404, { ok: false });
  });
  const closedUrl = broker.url;
  t.after(() => broker.close());

  const st = await brokerStatus(broker.url);
  assert.deepEqual(st, {
    holder: null,
    ownerGame: null,
    yieldableTenants: ["model-a"],
    yieldableVramGb: 6.5,
  });

  await repointGpu({ jobId: "j1", pid: 1234 }, { url: broker.url });
  const repointCall = broker.calls.find((c) => c.path === "/acquire");
  assert.deepEqual(repointCall.body, { jobId: "j1", pid: 1234, resource: "pc:gpu" });
  assert.equal("wait" in repointCall.body, false);
  assert.equal("timeoutMs" in repointCall.body, false);

  const rel = await releaseGpu({ jobId: "j1" }, { url: broker.url });
  assert.deepEqual(rel, { revoked: null, cut: false, resumed: ["model-a"] });

  await broker.close();
  assert.equal(await brokerStatus(closedUrl), null);
  const absent = await acquireGpu({ jobId: "j2", label: "j2", pid: process.pid }, { url: closedUrl });
  assert.equal(absent.state, "absent");
});
