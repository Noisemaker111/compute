// Stamps every network round trip a `compute` job makes before its command reaches the Linux box, measured from
// process start (performance.now() is relative to it in Node). Load it as a preload and read the table on stderr:
//
//   node --import ./scripts/start-trace.mjs tools/compute.mjs -- "echo hi"
//
// It wraps fetch (hub HTTP), WebSocket (the lease socket), http.request (the local compute-daemon), net sockets (the
// ssh-mux daemon on loopback) and child processes (ssh, git), and stops at the first ssh-mux START frame: that is the
// command being sent. Nothing here changes behaviour; it only times. COMPUTE_START_TRACE_JSON=<file> also writes rows.
import { writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import cp from "node:child_process";
import { createRequire, syncBuiltinESMExports } from "node:module";

const rows = [];
const t = () => performance.now();
let sentAt = null;
const add = (kind, what, start, end = t(), extra = "") => {
  if (sentAt == null) rows.push({ kind, what, start: Math.round(start), end: Math.round(end), ms: Math.round(end - start), extra });
};

const realFetch = globalThis.fetch;
globalThis.fetch = async function tracedFetch(url, init) {
  const s = t();
  const u = new URL(String(url?.url ?? url));
  try {
    const res = await realFetch(url, init);
    add("https", `${init?.method ?? "GET"} ${u.host}${u.pathname}`, s, t(), `HTTP ${res.status}`);
    return res;
  } catch (e) {
    add("https", `${init?.method ?? "GET"} ${u.host}${u.pathname}`, s, t(), `failed: ${e.message}`);
    throw e;
  }
};

const RealWS = globalThis.WebSocket;
if (RealWS) {
  globalThis.WebSocket = class TracedWebSocket extends RealWS {
    constructor(url, opts) {
      super(url, opts);
      const s = t();
      const u = new URL(String(url));
      let sent = null;
      this.addEventListener("open", () => add("wss", `open ${u.host}${u.pathname}`, s), { once: true });
      const send = this.send.bind(this);
      this.send = (data) => {
        sent = { at: t(), type: (() => { try { return JSON.parse(String(data)).type; } catch { return "?"; } })() };
        return send(data);
      };
      this.addEventListener("message", (ev) => {
        let type = "?";
        try { type = JSON.parse(String(ev.data)).type; } catch {}
        if (sent) add("wss", `${sent.type} -> ${type}`, sent.at);
        sent = null;
      });
    }
  };
}

const realRequest = http.request;
http.request = function tracedRequest(...args) {
  const s = t();
  const o = typeof args[0] === "object" && !(args[0] instanceof URL) ? args[0] : new URL(String(args[0]));
  const req = realRequest.apply(this, args);
  req.once("response", (res) => res.once("end", () => add("http", `${o.method ?? "GET"} ${o.hostname ?? o.host}:${o.port}${o.path ?? o.pathname}`, s, t(), `HTTP ${res.statusCode}`)));
  req.once("error", (e) => add("http", `${o.method ?? "GET"} ${o.hostname ?? o.host}:${o.port}${o.path ?? o.pathname}`, s, t(), `failed: ${e.code ?? e.message}`));
  return req;
};

const realConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function tracedConnect(...args) {
  const s = t();
  // net.createConnection hands connect() its normalized [options, cb] pair.
  const a0 = Array.isArray(args[0]) ? args[0][0] : args[0];
  const o = typeof a0 === "object" ? a0 : { port: a0, host: args[1] };
  if (o.port && (o.host === "127.0.0.1" || o.host === "localhost" || !o.host)) {
    this.once("connect", () => add("tcp", `connect 127.0.0.1:${o.port}`, s));
    this.__traceLoopback = true;
  }
  return realConnect.apply(this, args);
};
// An own `write` on the instance is bypassed by Node's stream internals, so the prototype is wrapped instead.
const realWrite = net.Socket.prototype.write;
net.Socket.prototype.write = function tracedWrite(chunk, ...rest) {
  if (sentAt == null && this.__traceLoopback && Buffer.isBuffer(chunk) && chunk.length >= 9 && chunk[0] === 1) {
    let argv = [];
    try {
      argv = JSON.parse(chunk.subarray(9).toString("utf8")).argv ?? [];
    } catch {}
    // The vps lease (box-lease.mjs) is its own small START on the same mux; the job's command is the next one.
    if (String(argv[2] ?? "").includes("LEASE_DIR")) {
      const s = t();
      this.once("data", () => add("mux", "box lease START -> first answer frame", s));
      return realWrite.call(this, chunk, ...rest);
    }
    add("mux", "START frame (command sent)", t(), t());
    sentAt = t();
    report();
  }
  return realWrite.call(this, chunk, ...rest);
};

for (const name of ["spawn", "execFile"]) {
  const real = cp[name];
  cp[name] = function tracedChild(cmd, ...rest) {
    const s = t();
    const args = Array.isArray(rest[0]) ? rest[0] : [];
    const child = real.call(this, cmd, ...rest);
    child.once("exit", (code) => add("proc", `${String(cmd).split(/[\\/]/).pop()} ${args.slice(0, 3).join(" ").slice(0, 60)}`, s, t(), `exit ${code}`));
    return child;
  };
}
syncBuiltinESMExports();
createRequire(import.meta.url); // keep CJS consumers on the patched builtins too

function report() {
  const lines = rows
    .sort((a, b) => a.start - b.start)
    .map((r) => `${String(r.start).padStart(5)} -> ${String(r.end).padStart(5)} ms ${String(r.ms).padStart(5)} ms  ${r.kind.padEnd(5)} ${r.what}${r.extra ? `  (${r.extra})` : ""}`);
  process.stderr.write(`start-trace: command sent at ${Math.round(sentAt)} ms after process start\n${lines.join("\n")}\n`);
  if (process.env.COMPUTE_START_TRACE_JSON) writeFileSync(process.env.COMPUTE_START_TRACE_JSON, JSON.stringify({ sentMs: Math.round(sentAt), rows }, null, 2));
}
