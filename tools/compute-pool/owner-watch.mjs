// A remote job lives exactly as long as the compute run that owns it. A dropped connection still reconnects and
// collects (remote.mjs runOverSsh); but when the owning compute process itself dies, however it dies (SIGKILL,
// TerminateProcess, a closed terminal), this machine's compute-daemon stops the job and still collects its output.
//
// The event is the owner's own socket: compute opens POST /own on the daemon (127.0.0.1, tools/compute-daemon-blood/) before the
// job starts and keeps the request open; the kernel closes it the instant the process dies, whatever killed it. "D"
// on it first means compute has everything (or let the job go on purpose): nothing to do. A close with no D: the
// daemon attaches to the job's run dir with remote.mjs's collect (K: stop it), keeps its log, exit and outputs in
// collected/<id> (runs.mjs), sends them to the Fleet Hub, and lets a VM that was the job's alone go.
// 2026-12-14 (the owner, of a SIGKILLed compute leaving its remote job running): "i dont think this is a good idea".
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { boatRun, findBoat } from "./boat.mjs";
import { colabEnv, colabSshArgs, POOL_KEY } from "./colab.mjs";
import { gcpSshArgs } from "./gcp.mjs";
import { loadHubConfig } from "./hub.mjs";
import { PC_DAEMON_PORT } from "./pc-top.mjs";
import { runOverSsh } from "./remote.mjs";
import { bundleOf, JOB_ID, putRunBundle, saveCollected } from "./runs.mjs";
import { statePath } from "./state-dir.mjs";

/** Where this machine's compute-daemon listens: the PC meter on Windows, the box daemon elsewhere. */
export const ownerDaemonPort = (env = process.env, platform = process.platform) =>
  Number(env.COMPUTE_OWNER_DAEMON_PORT || (platform === "win32" ? PC_DAEMON_PORT() : env.COMPUTE_DAEMON_PORT || 3777));

const NAME = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,200}$/;
const IP = /^(\d{1,3}\.){3}\d{1,3}$/;

/**
 * Checks a registration and returns it trimmed to what the daemon uses, or throws. The daemon builds the connection
 * itself from the place (never runs an argv it was handed), so a local caller can only ask it to collect a job.
 *   { id, nonce, cache, place: { kind: "vps", host } | { kind: "gcp", ip } | { kind: "boat", sbx, del } | { kind: "colab", session } }
 */
export function checkRegistration(r) {
  if (!r || typeof r !== "object") throw new Error("not a registration");
  if (!JOB_ID.test(String(r.id))) throw new Error(`bad job id: ${r.id}`);
  if (!/^[0-9a-f]{8,64}$/.test(String(r.nonce))) throw new Error("bad nonce");
  if (typeof r.cache !== "string" || /["`\n\\]|\$\(/.test(r.cache) || !/^(\$HOME\/|\/)/.test(r.cache)) throw new Error("bad cache path");
  const p = r.place ?? {};
  const ok =
    (p.kind === "vps" && NAME.test(String(p.host))) ||
    (p.kind === "gcp" && IP.test(String(p.ip))) ||
    (p.kind === "boat" && NAME.test(String(p.sbx))) ||
    (p.kind === "colab" && NAME.test(String(p.session))) ||
    (p.kind === "test" && process.env.COMPUTE_OWNER_TEST === "1");
  if (!ok) throw new Error(`bad place: ${JSON.stringify(p).slice(0, 120)}`);
  return { id: r.id, nonce: r.nonce, cache: r.cache, place: p, label: String(r.label ?? "").slice(0, 120) };
}

/** How the daemon reaches a registered place: { transport, sshArgs, env, after, cleanup }. */
export function placeTransport(place) {
  const tmp = () => mkdtempSync(path.join(os.tmpdir(), "compute-kh-"));
  if (place.kind === "vps") return { transport: ["ssh"], sshArgs: ["-o", "BatchMode=yes", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=8", place.host] };
  if (place.kind === "gcp") {
    const kh = tmp();
    return { transport: ["ssh"], sshArgs: gcpSshArgs(place.ip, POOL_KEY.replace(/\\/g, "/"), path.join(kh, "known_hosts").replace(/\\/g, "/")), cleanup: () => rmSync(kh, { recursive: true, force: true }) };
  }
  if (place.kind === "boat") {
    const bin = findBoat() ?? "boat";
    return { transport: [bin, "ssh"], sshArgs: [place.sbx], env: { ...process.env, BOAT_NO_UPDATE: "1" }, after: place.del ? () => boatRun(["delete", place.sbx, "--yes"]) : null };
  }
  if (place.kind === "colab") {
    const kh = tmp();
    return { transport: ["ssh"], sshArgs: colabSshArgs(place.session, path.join(kh, "known_hosts").replace(/\\/g, "/")), env: colabEnv(), cleanup: () => rmSync(kh, { recursive: true, force: true }) };
  }
  throw new Error(`no transport for ${place.kind}`);
}

/**
 * The owner died: attach to the job, stop it (K), keep what comes back in collected/<id>, send it to the hub, and let
 * a VM that was the job's alone go. Returns { code, exited, dir, uploaded }.
 */
export async function reclaimJob(reg, { transportFor = placeTransport, root = statePath("collected"), hubCfg = loadHubConfig(), log = (l) => console.log(l), fetchImpl = fetch } = {}) {
  const t = transportFor(reg.place);
  const outLines = [];
  const errLines = [];
  const t0 = Date.now();
  log(`compute-daemon: owner of ${reg.id} (${reg.label || reg.place.kind}) is gone; stopping its job and collecting its output`);
  let res;
  try {
    res = await runOverSsh({
      id: reg.id,
      sshArgs: t.sshArgs,
      transport: t.transport,
      env: t.env,
      mux: false,
      out: (l) => outLines.push(l),
      err: (l) => errLines.push(l),
      collectOnly: { nonce: reg.nonce, cache: reg.cache, stop: true },
    });
  } finally {
    t.cleanup?.();
  }
  const exited = Boolean(res.exited);
  const meta = { id: reg.id, place: reg.place, label: reg.label, by: "compute-daemon", why: "owner died", at: new Date().toISOString(), ms: Date.now() - t0, exited, reached: Boolean(res.synced), gone: Boolean(res.gone) };
  const dir = saveCollected(reg.id, { outLines, errLines, code: exited ? res.code : null, outTgz: res.outTgz, kept: res.kept, meta }, root);
  let uploaded = false;
  if (hubCfg && !res.gone && (exited || outLines.length || errLines.length)) {
    try {
      await putRunBundle(hubCfg, reg.id, bundleOf(dir), { fetchImpl });
      uploaded = true;
    } catch (e) {
      log(`compute-daemon: ${reg.id}: could not send its output to the Fleet Hub (${e.message}); it is in ${dir}`);
    }
  }
  if (exited && t.after) await t.after().catch((e) => log(`compute-daemon: ${reg.id}: ending its place failed: ${e.message}`));
  log(`compute-daemon: ${reg.id} ${exited ? `stopped, exit ${res.code}` : res.gone ? "was already gone" : "could not be reached"}; ${outLines.length} log line(s)${res.outTgz?.length ? `, ${res.outTgz.length} B of outputs` : ""} in ${dir}${uploaded ? " and on the Fleet Hub" : ""}`);
  return { code: res.code, exited, dir, uploaded };
}

/**
 * The HTTP server every compute-daemon serves from, so POST /own can stay open for a job's life. Node closes a request
 * still open after `requestTimeout` (300 s by default, whatever the socket's own timeout says): it cut held jobs at
 * ~300 s as "owner died" (Dec 14, two GCP Ghidra runs). 0 turns that off; headers still have to arrive in time.
 */
export function daemonServer(handler, { connectionsCheckingInterval } = {}) {
  return http.createServer({ requestTimeout: 0, ...(connectionsCheckingInterval ? { connectionsCheckingInterval } : {}) }, handler);
}

/**
 * The daemon's POST /own: the request stays open for the job's life. Returns true when it handled the request.
 * reclaim(reg) runs when the request closes before "D".
 */
export function ownerRoute(req, res, { reclaim = (reg) => reclaimJob(reg), log = (l) => console.log(l) } = {}) {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  if (req.method !== "POST" || url.pathname !== "/own") return false;
  let buf = "";
  let reg = null;
  let released = false;
  req.setEncoding("utf8");
  req.on("data", (c) => {
    buf += c;
    if (!reg) {
      const i = buf.indexOf("\n");
      if (i < 0) return;
      try {
        reg = checkRegistration(JSON.parse(buf.slice(0, i)));
      } catch (e) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: e.message }));
        req.destroy();
        return;
      }
      buf = buf.slice(i + 1);
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.write("held\n");
    }
    if (buf.includes("D")) released = true;
  });
  req.on("end", () => res.end());
  // The request's socket closes when compute ends it after D, or when its process dies (the kernel closes its end).
  req.socket.once("close", () => {
    if (!reg || released) return;
    reclaim(reg).catch((e) => log(`compute-daemon: reclaiming ${reg.id} failed: ${e.message}`));
  });
  req.socket.setKeepAlive(true);
  req.socket.setTimeout(0);
  return true;
}

/**
 * compute's side: hold the job on this machine's daemon until release(). Resolves { held: true, release } once the
 * daemon has it, or { held: false, why, release } when no daemon answers (a line says so: the job then outlives a
 * killed compute, as before). The socket never keeps compute's event loop alive.
 */
export function holdOwnership(reg, { port = ownerDaemonPort(), host = "127.0.0.1" } = {}) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      resolve(v);
    };
    const req = http.request({ host, port, method: "POST", path: "/own", headers: { "Content-Type": "application/x-ndjson", "Transfer-Encoding": "chunked", Connection: "close" }, agent: false });
    const release = () => {
      if (req.destroyed || req.writableEnded) return;
      req.end("D\n");
    };
    // Held ref'd until the daemon answers (a process with nothing else to do would exit mid-await), then unref'd.
    let sock = null;
    req.on("socket", (s) => (sock = s));
    req.on("error", (e) => finish({ held: false, why: `no compute-daemon on 127.0.0.1:${port} (${e.code ?? e.message})`, release: () => {} }));
    req.on("response", (res) => {
      if (res.statusCode !== 200) {
        let t = "";
        res.on("data", (c) => (t += c));
        res.on("end", () => finish({ held: false, why: `compute-daemon refused it: HTTP ${res.statusCode} ${t.slice(0, 160)}`, release: () => {} }));
        return;
      }
      res.once("data", () => {
        sock?.unref();
        finish({ held: true, release });
      });
      res.on("error", () => {});
    });
    req.write(`${JSON.stringify(reg)}\n`);
  });
}
