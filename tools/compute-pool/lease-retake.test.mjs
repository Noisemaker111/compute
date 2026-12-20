// A lease socket that drops (hub restart, deploy, blip, silence) takes its lease back as it was (hub.mjs openLease).
// The hub here is a script behind a fake global WebSocket that speaks the FleetHub lease protocol
// (compute-fleet/worker/index.ts; that side is tested in worker/index.test.ts). Waits are on what the hub sees.
import "./test-env.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { openLease } from "./hub.mjs";

const CFG = { hubUrl: "http://hub.invalid", adminToken: "t" };
const X = { place: "boat:sbx1", exclusive: true };
// A client that never takes its lease back would leave these waiting on the hub forever: fail instead.
const GUARD = { timeout: 10_000 };
const FAST = { connectMs: 500, placeMs: 500, retakeMs: [1, 4] };

/** A FleetHub stand-in: leases kept across restarts, dropped sockets leave theirs for the runner, pings answered. */
function fakeHub() {
  const hub = { up: true, leases: new Map(), sockets: new Set(), seen: [], connects: 0, silent: false, listeners: [] };
  // Resolves on the first message the hub sees that `match` accepts.
  hub.sees = (match) => new Promise((resolve) => {
    const hit = hub.seen.find(match);
    if (hit) return resolve(hit);
    hub.listeners.push({ match, resolve });
  });
  const answer = (sock, msg) => setImmediate(() => sock.deliver(msg));
  hub.handle = (sock, msg) => {
    hub.seen.push(msg);
    for (const l of hub.listeners.splice(0)) (l.match(msg) ? l.resolve(msg) : hub.listeners.push(l));
    if (msg.type === "ping") return hub.silent ? null : answer(sock, { type: "pong" });
    if (msg.type === "update") return answer(sock, { type: "updated" });
    if (msg.type !== "place") return;
    const id = msg.job.id;
    const prior = hub.leases.get(id);
    if (prior && (msg.resume || !prior.sock)) {
      prior.sock = sock;
      sock.leaseId = id;
      return answer(sock, { type: "placed", lease: prior.lease, chosen: msg.candidates[0], skipped: [], resumed: true, heartbeat: true });
    }
    const c = msg.candidates[0];
    const holder = [...hub.leases.values()].find((l) => l.lease.place === c.place && (l.lease.exclusive || c.exclusive));
    if (holder) return answer(sock, { type: "full", skipped: [{ place: c.place, reason: "taken", holder: { id: holder.lease.id } }] });
    const lease = { id, place: c.place, exclusive: c.exclusive };
    hub.leases.set(id, { lease, sock });
    sock.leaseId = id;
    answer(sock, { type: "placed", lease, chosen: c, skipped: [], heartbeat: true });
  };
  hub.closed = (sock, code) => {
    hub.sockets.delete(sock);
    const l = sock.leaseId && hub.leases.get(sock.leaseId);
    if (!l || l.sock !== sock) return;
    if (code === 1000) hub.leases.delete(sock.leaseId);
    else l.sock = null;
  };
  /** A restart or deploy: every socket drops; with `forget`, an old hub that lost every lease. */
  hub.restart = ({ forget = false, downFor = 0 } = {}) => {
    hub.downLeft = downFor;
    for (const s of [...hub.sockets]) s.drop(1012);
    if (forget) hub.leases.clear();
  };
  class FakeWebSocket {
    constructor() {
      this.listeners = new Map();
      this.closed = false;
      hub.connects++;
      setImmediate(() => {
        if (!hub.up || hub.downLeft > 0) {
          hub.downLeft = Math.max(0, (hub.downLeft ?? 0) - 1);
          this.emit("error", { message: "connect failed" });
          return this.drop(1006);
        }
        hub.sockets.add(this);
        this.emit("open", {});
      });
    }
    addEventListener(type, fn) {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
    }
    emit(type, ev) {
      for (const fn of this.listeners.get(type) ?? []) fn(ev);
    }
    deliver(msg) {
      if (!this.closed) this.emit("message", { data: JSON.stringify(msg) });
    }
    send(data) {
      if (!this.closed) hub.handle(this, JSON.parse(data));
    }
    /** The client's own close. */
    close(code) {
      if (this.closed) return;
      this.closed = true;
      hub.closed(this, code);
      setImmediate(() => this.emit("close", { code }));
    }
    /** The hub's side going away. */
    drop(code) {
      if (this.closed) return;
      this.closed = true;
      hub.closed(this, code);
      setImmediate(() => this.emit("close", { code }));
    }
  }
  hub.WebSocket = FakeWebSocket;
  return hub;
}

async function withHub(fn) {
  const hub = fakeHub();
  const prev = globalThis.WebSocket;
  globalThis.WebSocket = hub.WebSocket;
  try {
    await fn(hub);
  } finally {
    globalThis.WebSocket = prev;
  }
}

test("after a hub restart the runner takes its lease back as it was, exclusive, retrying until the hub answers", GUARD, async () => {
  // Replays the bad sequence: the hub restarts while a job holds exclusive X and does not answer at once. The old
  // client re-took once, with exclusive: false, and a failed connect ended it.
  await withHub(async (hub) => {
    const lease = await openLease(CFG, FAST);
    assert.equal((await lease.place({ id: "cj-a", need: "cpu" }, [X])).type, "placed");
    const before = hub.connects;
    hub.restart({ downFor: 2 });
    const queued = await lease.update({ detail: "after restart" });
    const back = await hub.sees((m) => m.type === "place" && m.job.id === "cj-a" && hub.seen.indexOf(m) > 0);
    assert.equal(back.candidates[0].exclusive, true, "taken back exclusive");
    assert.equal(back.candidates[0].place, X.place);
    assert.ok(hub.connects - before >= 3, `retried past the failed connects (${hub.connects - before} tries)`);
    assert.equal(queued.type, "queued", "an update while the socket is down waits for it");
    assert.equal((await hub.sees((m) => m.type === "update")).detail, "after restart");
    // Another runner cannot take X while a holds it.
    const b = await openLease(CFG, FAST);
    assert.equal((await b.place({ id: "cj-b", need: "cpu" }, [X])).type, "full");
    lease.close();
    b.close();
  });
});

test("a re-take the hub refuses (its lease is gone and another job holds the place) says the lease is lost", GUARD, async () => {
  await withHub(async (hub) => {
    const lease = await openLease(CFG, FAST);
    await lease.place({ id: "cj-a", need: "cpu" }, [X]);
    const lost = new Promise((resolve) => lease.onLost(resolve));
    hub.restart({ forget: true });
    // Before a is back, b took X on the hub that forgot a's lease.
    hub.leases.set("cj-b", { lease: { id: "cj-b", place: X.place, exclusive: true }, sock: null });
    const info = await lost;
    assert.equal(info.exclusive, true);
    assert.match(info.reason, /job cj-b holds boat:sbx1/);
    lease.close();
  });
});

test("out of touch with the hub past the hold time, an exclusive lease is lost before the hub could let it go", GUARD, async () => {
  await withHub(async (hub) => {
    const lease = await openLease(CFG, { ...FAST, holdMs: 30 });
    await lease.place({ id: "cj-a", need: "cpu" }, [X]);
    const lost = new Promise((resolve) => lease.onLost(resolve));
    hub.up = false;
    hub.restart();
    const info = await lost;
    assert.match(info.reason, /has not answered/);
    lease.close();
  });
});

test("a hub that goes silent without closing (half-open) is dropped and the lease taken back", GUARD, async () => {
  await withHub(async (hub) => {
    const lease = await openLease(CFG, { ...FAST, pingMs: 5, silentMs: 25 });
    await lease.place({ id: "cj-a", need: "cpu" }, [X]);
    await hub.sees((m) => m.type === "ping");
    hub.silent = true;
    const back = await hub.sees((m) => m.type === "place" && m.resume === true);
    hub.silent = false;
    assert.equal(back.candidates[0].exclusive, true);
    lease.close();
  });
});
