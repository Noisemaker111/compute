// Unit and real loopback end-to-end tests for the persistent multiplexed SSH relay (ssh-mux.mjs) and remote.mjs fallback.
import "./test-env.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  connectToDaemon,
  createMuxDaemon,
  decodeJsonPayload,
  encodeChunked,
  encodeFrame,
  extractPlainSshHost,
  FRAME,
  FrameDecoder,
  HEADER_BYTES,
  MAX_CHUNK,
  muxExec,
  readDaemonInfo,
  spawnViaMux,
  stopDaemon,
  writeFrames,
  runningGroupPids,
} from "./ssh-mux.mjs";
import { extractOutputs, remoteScript, runOverSsh, windowsBash } from "./remote.mjs";
import { rmTree } from "./fixtures/settle.mjs";

const MUX_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "ssh-mux.mjs");

function spawnLocalRelay(extraArgs = []) {
  return spawn(process.execPath, [MUX_SCRIPT, "--relay", ...extraArgs], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
}

// A zombie still answers signal 0 until its parent collects it, so on Linux "alive" is read from /proc's state.
function isPidAlive(pid) {
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
      return state !== "Z" && state !== "X";
    } catch {
      return false;
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function getUnusedPort() {
  const srv = net.createServer();
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

// ---- 1. Binary frame codec ----

test("frame codec: header layout, split TCP chunks (1-byte & uneven), coalesced frames, and >64 KiB binary payloads", () => {
  // Exact 9-byte header layout: [kind u8][id u32 LE][len u32 LE][payload]
  const raw = encodeFrame(FRAME.STDOUT, 0x12345678, Buffer.from("abc"));
  assert.equal(raw.length, HEADER_BYTES + 3);
  assert.equal(raw.readUInt8(0), FRAME.STDOUT);
  assert.equal(raw.readUInt32LE(1), 0x12345678);
  assert.equal(raw.readUInt32LE(5), 3);
  assert.deepEqual(raw.subarray(HEADER_BYTES), Buffer.from("abc"));

  // >64 KiB binary payload (200 KiB with arbitrary binary bytes including NUL/0xFF)
  const big = randomBytes(200 * 1024 + 37);
  const chunkedFrames = encodeChunked(FRAME.STDIN, 42, big);
  assert.equal(chunkedFrames.length, 4);
  for (const f of chunkedFrames) {
    assert.ok(f.length <= HEADER_BYTES + MAX_CHUNK, `frame exceeded MAX_CHUNK: ${f.length}`);
  }

  // Coalesce mixed frames (JSON, empty EOF, PING/PONG, CANCEL, >64 KiB chunked binary)
  const framesIn = [
    encodeFrame(FRAME.HELLO, 0, { v: 1, token: "tok" }),
    encodeFrame(FRAME.START, 7, { host: "t3", argv: ["bash", "-s"] }),
    ...chunkedFrames,
    encodeFrame(FRAME.STDIN, 42, null), // empty = EOF
    encodeFrame(FRAME.PING, 9, Buffer.from([1, 2, 3])),
    encodeFrame(FRAME.PONG, 9, Buffer.from([1, 2, 3])),
    encodeFrame(FRAME.CANCEL, 7, null),
    encodeFrame(FRAME.EXIT, 7, { code: 0 }),
    encodeFrame(FRAME.QUIT, 0, null),
  ];
  const combined = Buffer.concat(framesIn);

  // Decode all coalesced frames in one push
  const decAll = new FrameDecoder();
  const decodedAll = decAll.push(combined);
  assert.equal(decodedAll.length, framesIn.length);
  assert.equal(decodedAll[0].kind, FRAME.HELLO);
  assert.deepEqual(decodeJsonPayload(decodedAll[0].payload), { v: 1, token: "tok" });
  const reassembledAll = Buffer.concat(decodedAll.slice(2, 6).map((f) => f.payload));
  assert.ok(reassembledAll.equals(big), "coalesced >64 KiB payload must match byte-for-byte");
  assert.equal(decodedAll[6].kind, FRAME.STDIN);
  assert.equal(decodedAll[6].payload.length, 0);

  // Decode the same stream split into 1-byte chunks at the start and uneven prime-sized chunks across the rest
  const decodedSplit = [];
  const decSplit = new FrameDecoder((f) => decodedSplit.push(f));
  let pos = 0;
  for (let i = 0; i < 64 && pos < combined.length; i++, pos++) {
    decSplit.push(combined.subarray(pos, pos + 1));
  }
  const stepSizes = [2, 3, 5, 7, 13, 29, 101, 4099, 17, 1];
  let si = 0;
  while (pos < combined.length) {
    const step = stepSizes[si++ % stepSizes.length];
    decSplit.push(combined.subarray(pos, Math.min(pos + step, combined.length)));
    pos += step;
  }
  assert.equal(decodedSplit.length, framesIn.length);
  const reassembledSplit = Buffer.concat(decodedSplit.slice(2, 6).map((f) => f.payload));
  assert.ok(reassembledSplit.equals(big), "split-chunk >64 KiB payload must match byte-for-byte");
  assert.equal(decodedSplit[decodedSplit.length - 1].kind, FRAME.QUIT);

  // Guard against corrupt oversized frame length
  const bad = Buffer.alloc(HEADER_BYTES);
  bad.writeUInt8(FRAME.STDOUT, 0);
  bad.writeUInt32LE(1, 1);
  bad.writeUInt32LE(1024 * 1024, 5);
  const strictDec = new FrameDecoder(null, { maxFrameLen: 1024 });
  assert.throws(() => strictDec.push(bad), /exceeds max/);
});

// ---- 2. Plain SSH host eligibility ----

test("extractPlainSshHost allows plain SSH hosts (t3) and rejects Colab, GCP, and custom-flag invocations", () => {
  assert.equal(extractPlainSshHost(["-o", "BatchMode=yes", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=8", "t3"]), "t3");
  assert.equal(extractPlainSshHost(["game-host"]), "game-host");
  assert.equal(extractPlainSshHost(["-oBatchMode=yes", "ubuntu@1.2.3.4"]), "ubuntu@1.2.3.4");
  assert.equal(extractPlainSshHost([]), null);
  assert.equal(extractPlainSshHost(["-o", "UserKnownHostsFile=/tmp/kh", "t3"]), null);
  assert.equal(extractPlainSshHost(["-oUserKnownHostsFile=/tmp/kh", "t3"]), null);
  assert.equal(extractPlainSshHost(["-o", "ProxyCommand=colab ssh --proxy-mode", "root@colab-x"]), null);
  assert.equal(extractPlainSshHost(["-i", "/tmp/key", "t3"]), null);
  assert.equal(extractPlainSshHost(["-p", "2222", "t3"]), null);
  assert.equal(extractPlainSshHost(["-J", "bastion", "t3"]), null);
  assert.equal(extractPlainSshHost(["-F", "/tmp/ssh_config", "t3"]), null);
});

// How a relay ends itself: on Linux it kills itself, because process.exit could deadlock and leave it running.
const LEFT = process.platform === "linux" ? "SIGKILL" : 0;

// ---- 3. Real loopback daemon + local --relay: 5 concurrent jobs over ONE relay ----

test("real loopback daemon + local relay: 5 concurrent jobs share ONE relay with binary stdin/stdout/stderr and exact exit codes", async () => {
  let spawnCount = 0;
  const daemon = await createMuxDaemon({
    writeInfo: false,
    spawnRelay: () => {
      spawnCount++;
      return spawnLocalRelay();
    },
  });

  try {
    // Node script that reads full binary stdin, writes SHA-256 + raw binary to stdout, marker to stderr, exits with code
    const workerCode = `
      const crypto = require("node:crypto");
      const chunks = [];
      process.stdin.on("data", (c) => chunks.push(c));
      process.stdin.on("end", () => {
        const buf = Buffer.concat(chunks);
        const hex = crypto.createHash("sha256").update(buf).digest("hex");
        process.stderr.write("err-job-" + process.argv[1] + ":" + hex + "\\n");
        process.stdout.write(buf);
        process.exit(Number(process.argv[2]));
      });
    `;

    const exitCodes = [0, 1, 7, 42, 99];
    const payloads = exitCodes.map(() => randomBytes(80 * 1024 + 19)); // >64 KiB each

    const results = await Promise.all(
      exitCodes.map((code, idx) =>
        muxExec({
          host: "game-host",
          argv: [process.execPath, "-e", workerCode, String(idx), String(code)],
          stdinChunks: [payloads[idx].subarray(0, 10_000), payloads[idx].subarray(10_000)],
          daemonInfo: daemon.info,
        }),
      ),
    );

    assert.equal(spawnCount, 1, "all 5 concurrent jobs must multiplex over ONE relay");
    assert.equal(daemon.getStats().totalDials, 1);
    assert.equal(daemon.getStats().links, 1);

    for (let i = 0; i < exitCodes.length; i++) {
      const r = results[i];
      const expectedHash = createHash("sha256").update(payloads[i]).digest("hex");
      assert.equal(r.code, exitCodes[i], `job ${i} exit code`);
      assert.ok(r.stdout.equals(payloads[i]), `job ${i} >64 KiB binary stdout must match byte-for-byte`);
      assert.equal(r.stderr.toString("utf8"), `err-job-${i}:${expectedHash}\n`);
    }
  } finally {
    await daemon.close();
  }
});

// ---- 4. CANCEL kills child + grandchild with 0 survivors ----

test("CANCEL kills a long-running child and its grandchild with 0 survivors while keeping the relay alive", async () => {
  const daemon = await createMuxDaemon({
    writeInfo: false,
    spawnRelay: () => spawnLocalRelay(),
  });

  try {
    const sleeperCode = `
      const { spawn } = require("node:child_process");
      const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { stdio: "ignore", windowsHide: true });
      process.stdout.write("PIDS " + process.pid + " " + grand.pid + "\\n");
      setInterval(() => {}, 60000);
    `;

    const ac = new AbortController();
    const child = spawnViaMux({
      host: "game-host",
      argv: [process.execPath, "-e", sleeperCode],
      signal: ac.signal,
      daemonInfo: daemon.info,
    });

    let pids = null;
    const closedPromise = new Promise((resolve) => child.on("close", (code) => resolve(code)));
    await new Promise((resolve, reject) => {
      let buf = "";
      child.on("error", reject);
      child.stdout.on("data", (c) => {
        buf += c.toString("utf8");
        const m = /PIDS (\d+) (\d+)/.exec(buf);
        if (m) {
          pids = [Number(m[1]), Number(m[2])];
          resolve();
        }
      });
    });

    assert.ok(pids && isPidAlive(pids[0]) && isPidAlive(pids[1]), "both child and grandchild must be alive before CANCEL");
    ac.abort();
    const code = await closedPromise;
    assert.notEqual(code, 0, "cancelled job must exit non-zero");

    // Both parent and grandchild must be gone immediately upon CANCEL completion
    assert.equal(isPidAlive(pids[0]), false, `child pid ${pids[0]} survived CANCEL`);
    assert.equal(isPidAlive(pids[1]), false, `grandchild pid ${pids[1]} survived CANCEL`);

    // The same relay must remain alive and serve the next job without redialing
    const next = await muxExec({
      host: "game-host",
      argv: [process.execPath, "-e", "process.stdout.write('still-alive')"],
      daemonInfo: daemon.info,
    });
    assert.equal(next.code, 0);
    assert.equal(next.stdout.toString("utf8"), "still-alive");
    assert.equal(daemon.getStats().totalDials, 1, "relay must stay open after CANCEL");
  } finally {
    await daemon.close();
  }
});

// ---- 5. Auto-redial after relay dies + keepalive ping timeout ----

test("daemon auto-redials cleanly after the relay dies or hangs past keepalive ping timeout", async () => {
  const relays = [];
  const daemon = await createMuxDaemon({
    writeInfo: false,
    keepaliveMs: 80,
    pingTimeoutMs: 120,
    spawnRelay: () => {
      let proc;
      if (relays.length === 1) {
        // 2nd relay sends HELLO once, then freezes (never answers PING) to prove keepalive timeout + redial
        const frozenScript = `
          const hdr = Buffer.alloc(9);
          const body = Buffer.from(JSON.stringify({ v: 1, pid: process.pid }));
          hdr.writeUInt8(0, 0);
          hdr.writeUInt32LE(0, 1);
          hdr.writeUInt32LE(body.length, 5);
          process.stdout.write(Buffer.concat([hdr, body]));
          setInterval(() => {}, 60000);
        `;
        proc = spawn(process.execPath, ["-e", frozenScript], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      } else {
        proc = spawnLocalRelay();
      }
      relays.push(proc);
      return proc;
    },
  });

  try {
    // 1. Initial job succeeds on relay #1
    const r1 = await muxExec({
      host: "game-host",
      argv: [process.execPath, "-e", "process.stdout.write('one')"],
      daemonInfo: daemon.info,
    });
    assert.equal(r1.code, 0);
    assert.equal(r1.stdout.toString("utf8"), "one");
    assert.equal(daemon.getStats().totalDials, 1);

    // 2. Kill relay #1 and wait for its close event
    const r1Closed = new Promise((resolve) => relays[0].once("close", resolve));
    relays[0].kill("SIGKILL");
    await r1Closed;

    // 3. Next dial hits frozen relay #2: keepalive ping times out after ~200 ms and tears down relay #2
    const r2Closed = new Promise((resolve) => {
      // Trigger dial of relay #2 with a job that won't receive EXIT before ping timeout kills the link
      muxExec({
        host: "game-host",
        argv: [process.execPath, "-e", "process.stdout.write('never')"],
        daemonInfo: daemon.info,
      }).then((res) => resolve(res));
    });
    const frozenRes = await r2Closed;
    assert.equal(frozenRes.code, 255);
    assert.match(frozenRes.error || "", /ping timeout/i);
    assert.equal(daemon.getStats().totalDials, 2);
    assert.equal(daemon.getStats().links, 0);

    // 4. Subsequent job automatically dials fresh relay #3 and succeeds
    const r3 = await muxExec({
      host: "game-host",
      argv: [process.execPath, "-e", "process.stdout.write('three')"],
      daemonInfo: daemon.info,
    });
    assert.equal(r3.code, 0);
    assert.equal(r3.stdout.toString("utf8"), "three");
    assert.equal(daemon.getStats().totalDials, 3);
  } finally {
    await daemon.close();
  }
});

// ---- 6. Auth token security & 0600 info file ----

test("daemon rejects wrong auth tokens and unauthenticated frames without spawning a relay, and writes 32-byte token info file", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ssh-mux-auth-"));
  const infoFile = path.join(tmpDir, "ssh-mux.json");
  const daemon = await createMuxDaemon({
    infoFile,
    writeInfo: true,
    spawnRelay: () => spawnLocalRelay(),
  });

  try {
    // Info file has valid port, pid, and 32-byte hex token (64 hex chars)
    const disk = readDaemonInfo(infoFile);
    assert.equal(disk.port, daemon.port);
    assert.equal(disk.pid, process.pid);
    assert.match(disk.token, /^[0-9a-f]{64}$/);
    if (process.platform !== "win32") {
      assert.equal(statSync(infoFile).mode & 0o777, 0o600);
    }

    // Wrong token is rejected
    await assert.rejects(
      muxExec({
        host: "game-host",
        argv: [process.execPath, "-e", "process.stdout.write('nope')"],
        daemonInfo: { port: daemon.port, token: "0".repeat(64) },
      }),
      /unauthorized/i,
    );

    // Raw socket sending START before HELLO is rejected and closed
    const rejection = await new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: "127.0.0.1", port: daemon.port });
      const frames = [];
      const dec = new FrameDecoder((f) => frames.push(f));
      sock.on("connect", () => {
        writeFrames(sock, FRAME.START, 1, { host: "game-host", argv: ["echo", "hi"] });
      });
      sock.on("data", (c) => dec.push(c));
      sock.on("close", () => resolve(frames));
      sock.on("error", reject);
    });
    assert.equal(rejection.length, 1);
    assert.equal(rejection[0].kind, FRAME.EXIT);
    assert.match(decodeJsonPayload(rejection[0].payload)?.error || "", /unauthorized/i);
    assert.equal(daemon.getStats().totalDials, 0, "unauthenticated clients must never spawn a relay");
  } finally {
    await daemon.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---- 7. Relay idle exit & daemon idle link close ----

test("relay exits cleanly on dead-caller idle timeout and daemon closes idle links", async () => {
  // Relay standalone dead-caller guard
  const relay = spawnLocalRelay(["--idle-ms", "150"]);
  const gotHello = new Promise((resolve) => {
    const dec = new FrameDecoder((f) => {
      if (f.kind === FRAME.HELLO) resolve(f);
    });
    relay.stdout.on("data", (c) => dec.push(c));
  });
  const relayExited = new Promise((resolve) => relay.once("close", (code, signal) => resolve(signal ?? code)));
  const hello = await gotHello;
  assert.equal(hello.kind, FRAME.HELLO);
  assert.equal(await relayExited, LEFT, "relay should be gone after idle timeout");

  // Daemon closes idle link after linkIdleMs, then exits after daemonIdleMs with zero links and removes infoFile
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ssh-mux-idle-"));
  const infoFile = path.join(tmpDir, "ssh-mux.json");
  const relays = [];
  let shutdownCalled = false;
  let resolveShutdown;
  const shutdownDone = new Promise((r) => (resolveShutdown = r));
  const daemon = await createMuxDaemon({
    infoFile,
    writeInfo: true,
    linkIdleMs: 120,
    daemonIdleMs: 120,
    onShutdown: () => {
      shutdownCalled = true;
      resolveShutdown();
    },
    spawnRelay: () => {
      const p = spawnLocalRelay();
      relays.push(p);
      return p;
    },
  });
  try {
    const r = await muxExec({
      host: "game-host",
      argv: [process.execPath, "-e", "process.stdout.write('ok')"],
      daemonInfo: daemon.info,
    });
    assert.equal(r.code, 0);
    assert.equal(daemon.getStats().links, 1);
    await new Promise((resolve) => relays[0].once("close", resolve));
    assert.equal(daemon.getStats().links, 0, "idle link should close automatically");
    await shutdownDone;
    assert.equal(shutdownCalled, true, "daemon should auto-exit after daemonIdleMs with zero links");
    assert.equal(existsSync(infoFile), false, "daemon auto-exit should remove infoFile");
  } finally {
    await daemon.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("abrupt SSH stdin pipe close kills all relay child + grandchild processes with 0 survivors", async () => {
  const relay = spawnLocalRelay();
  const sleeperCode = `
    const { spawn } = require("node:child_process");
    const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { stdio: "ignore", windowsHide: true });
    process.stdout.write("PIDS " + process.pid + " " + grand.pid + "\\n");
    setInterval(() => {}, 60000);
  `;

  let pids = null;
  const relayClosed = new Promise((resolve) => relay.once("close", (code) => resolve(code)));
  await new Promise((resolve, reject) => {
    let out = "";
    const dec = new FrameDecoder((f) => {
      if (f.kind === FRAME.HELLO) {
        writeFrames(relay.stdin, FRAME.START, 1, { argv: [process.execPath, "-e", sleeperCode] });
      } else if (f.kind === FRAME.STDOUT) {
        out += f.payload.toString("utf8");
        const m = /PIDS (\d+) (\d+)/.exec(out);
        if (m) {
          pids = [Number(m[1]), Number(m[2])];
          resolve();
        }
      }
    });
    relay.stdout.on("data", (c) => dec.push(c));
    relay.once("error", reject);
  });

  assert.ok(pids && isPidAlive(pids[0]) && isPidAlive(pids[1]), "child and grandchild must be alive before pipe close");
  relay.stdin.end();
  await relayClosed;
  assert.equal(isPidAlive(pids[0]), false, `child pid ${pids[0]} survived relay stdin close`);
  assert.equal(isPidAlive(pids[1]), false, `grandchild pid ${pids[1]} survived relay stdin close`);
});

// ---- 8. Auto-started detached daemon CLI lifecycle ----

test("connectToDaemon lazily auto-starts detached --daemon via IPC, reuses it, and stopDaemon cleans it up", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ssh-mux-cli-"));
  const infoFile = path.join(tmpDir, "ssh-mux.json");
  try {
    const c1 = await connectToDaemon({ infoFile });
    c1.socket.destroy();
    const info1 = readDaemonInfo(infoFile);
    assert.ok(info1 && info1.port > 0 && info1.pid > 0, "daemon info file must exist after auto-start");

    const c2 = await connectToDaemon({ infoFile });
    c2.socket.destroy();
    const info2 = readDaemonInfo(infoFile);
    assert.equal(info2.pid, info1.pid, "second connect must reuse the running daemon");

    const stopped = await stopDaemon({ infoFile });
    assert.equal(stopped, true);
    assert.equal(existsSync(infoFile), false, "stopDaemon should remove ssh-mux.json");
  } finally {
    await stopDaemon({ infoFile });
    // No retry: the daemon's cwd is the home folder (ssh-mux.mjs), so nothing it leaves running pins this dir.
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---- 9. remote.mjs runOverSsh mux integration & transparent fallback ----

test("remote.mjs runOverSsh runs end-to-end through ssh-mux and falls back silently to direct transport when mux is broken or disabled", async () => {
  const bash = process.platform === "win32" ? windowsBash() : "bash";
  assert.ok(bash, "bash (Git Bash on Windows) is required for remote.mjs test");

  const setsidShim = `command -v setsid >/dev/null || setsid() { "$@"; }\n`;
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ssh-mux-remote-"));
  const baseUnix = tmpDir.replace(/\\/g, "/");

  // 9a. End-to-end runOverSsh through real loopback daemon + local relay (including --out tar stream)
  const daemon = await createMuxDaemon({
    writeInfo: false,
    spawnRelay: () => spawnLocalRelay(),
  });
  try {
    const outLines = [];
    const errLines = [];
    let syncedMs = null;
    const id = "mux-e2e-1";
    const script =
      setsidShim +
      remoteScript({
        id,
        nonce: "abc12345",
        tarBytes: 0,
        cmd: "echo hello-from-mux; echo err-from-mux >&2; printf 'payload-bytes' > result.txt",
        outs: ["result.txt"],
        base: `${baseUnix}/jobs`,
        cache: `${baseUnix}/cache`,
      });
    const res = await runOverSsh({
      id,
      sshArgs: [],
      script,
      env: process.env,
      out: (l) => outLines.push(l),
      err: (l) => errLines.push(l),
      onSynced: (ms) => (syncedMs = ms),
      transport: [bash, "-c"],
      mux: { host: "game-host", daemonInfo: daemon.info, bash },
    });
    assert.equal(res.code, 0);
    assert.ok(syncedMs !== null && syncedMs >= 0, "onSynced must fire");
    assert.ok(outLines.includes("hello-from-mux"), `expected stdout line, got: ${JSON.stringify(outLines)}`);
    assert.ok(errLines.includes("err-from-mux"), `expected stderr line, got: ${JSON.stringify(errLines)}`);
    assert.ok(res.outTgz && res.outTgz.length > 0, "--out tar.gz must stream back over mux");
    assert.equal(daemon.getStats().totalDials, 1, "must have run through mux daemon");
    const extractDir = path.join(tmpDir, "out-extract");
    mkdirSync(extractDir, { recursive: true });
    const extracted = await extractOutputs(res.outTgz, extractDir);
    assert.deepEqual(extracted, ["result.txt"]);
    assert.equal(readFileSync(path.join(extractDir, "result.txt"), "utf8"), "payload-bytes");
  } finally {
    await daemon.close();
  }

  // 9b. Unreachable daemon -> silent fallback to direct transport
  const closedPort = await getUnusedPort();
  {
    const outLines = [];
    const errLines = [];
    const id = "mux-fb-dead-daemon";
    const script =
      setsidShim +
      remoteScript({
        id,
        nonce: "fb111111",
        tarBytes: 0,
        cmd: "echo fallback-ok-1",
        base: `${baseUnix}/jobs`,
        cache: `${baseUnix}/cache`,
      });
    const res = await runOverSsh({
      id,
      sshArgs: [],
      script,
      env: process.env,
      out: (l) => outLines.push(l),
      err: (l) => errLines.push(l),
      transport: [bash, "-c"],
      mux: { host: "game-host", daemonInfo: { port: closedPort, token: "dead" }, bash },
    });
    assert.equal(res.code, 0);
    assert.ok(outLines.includes("fallback-ok-1"));
    assert.deepEqual(errLines, [], "fallback must be silent with zero mux error noise");
  }

  // 9c. Relay fails before SYNCED (e.g. remote host missing node/ssh-mux.mjs) -> silent fallback to direct transport
  const brokenRelayDaemon = await createMuxDaemon({
    writeInfo: false,
    spawnRelay: () => spawn(process.execPath, ["-e", "process.stderr.write('MODULE_NOT_FOUND\\n'); process.exit(1)"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true }),
  });
  try {
    const outLines = [];
    const errLines = [];
    const id = "mux-fb-broken-relay";
    const script =
      setsidShim +
      remoteScript({
        id,
        nonce: "fb222222",
        tarBytes: 0,
        cmd: "echo fallback-ok-2",
        base: `${baseUnix}/jobs`,
        cache: `${baseUnix}/cache`,
      });
    const res = await runOverSsh({
      id,
      sshArgs: [],
      script,
      env: process.env,
      out: (l) => outLines.push(l),
      err: (l) => errLines.push(l),
      transport: [bash, "-c"],
      mux: { host: "game-host", daemonInfo: brokenRelayDaemon.info, bash },
    });
    assert.equal(res.code, 0);
    assert.ok(outLines.includes("fallback-ok-2"));
    assert.deepEqual(errLines, [], "pre-SYNCED relay failure must fall back silently");
    assert.equal(brokenRelayDaemon.getStats().totalDials, 1, "must have attempted mux first");
  } finally {
    await brokenRelayDaemon.close();
  }

  // 9d. COMPUTE_SSH_MUX=0 skips mux completely
  const unusedDaemon = await createMuxDaemon({
    writeInfo: false,
    spawnRelay: () => spawnLocalRelay(),
  });
  try {
    const outLines = [];
    const errLines = [];
    const id = "mux-disabled";
    const script =
      setsidShim +
      remoteScript({
        id,
        nonce: "fb333333",
        tarBytes: 0,
        cmd: "echo direct-only",
        base: `${baseUnix}/jobs`,
        cache: `${baseUnix}/cache`,
      });
    const res = await runOverSsh({
      id,
      sshArgs: [],
      script,
      env: { ...process.env, COMPUTE_SSH_MUX: "0" },
      out: (l) => outLines.push(l),
      err: (l) => errLines.push(l),
      transport: [bash, "-c"],
      mux: { host: "game-host", daemonInfo: unusedDaemon.info, bash },
    });
    assert.equal(res.code, 0);
    assert.ok(outLines.includes("direct-only"));
    assert.equal(unusedDaemon.getStats().totalDials, 0, "COMPUTE_SSH_MUX=0 must bypass mux completely");
  } finally {
    await unusedDaemon.close();
    rmTree(tmpDir); // its jobs' cleanup runs after they answer
  }
});

test("runningGroupPids lists only running members of a process group: zombies, other groups and vanished pids are left out", () => {
  const stats = {
    100: "100 (node) S 1 100 100 0 -1",
    101: "101 (my (odd) name) R 100 100 100 0 -1",
    102: "102 (node) Z 100 100 100 0 -1",
    200: "200 (bash) S 1 200 200 0 -1",
  };
  const seams = {
    list: () => ["100", "101", "102", "103", "200", "self", "cpuinfo"],
    read: (pid) => {
      if (!stats[pid]) throw new Error("ENOENT");
      return stats[pid];
    },
  };
  assert.deepEqual(runningGroupPids(100, seams), [100, 101]);
  assert.deepEqual(runningGroupPids(200, seams), [200]);
  assert.deepEqual(runningGroupPids(999, seams), []);
  assert.deepEqual(runningGroupPids(100, { list: () => { throw new Error("no /proc"); } }), []);
});

// ---- 9. A busy job is never mistaken for a dead caller ----

test("a relay that still runs a job never idle-exits, however long its caller sends nothing", async () => {
  // idle 150 ms; the job prints every 20 ms for ~700 ms and the caller sends no frame after START.
  const relay = spawnLocalRelay(["--idle-ms", "150"]);
  const talker = "let i=0;const t=setInterval(()=>{console.log('tick',++i);if(i>=35)clearInterval(t)},20)";
  let out = "";
  const exit = await new Promise((resolve, reject) => {
    const dec = new FrameDecoder((f) => {
      if (f.kind === FRAME.HELLO) writeFrames(relay.stdin, FRAME.START, 1, { argv: [process.execPath, "-e", talker] });
      else if (f.kind === FRAME.STDOUT) out += f.payload.toString("utf8");
      else if (f.kind === FRAME.EXIT) resolve(decodeJsonPayload(f.payload));
    });
    relay.stdout.on("data", (c) => dec.push(c));
    relay.once("error", reject);
    relay.once("close", () => reject(new Error(`relay exited before the job did; job printed ${out.trim().split("\n").length} of 35 lines`)));
  });
  assert.equal(exit.code, 0);
  assert.equal(out.trim().split("\n").length, 35, "the job ran to its end");
  // With no job left, the same idle timer ends the relay on its own.
  assert.equal(await new Promise((resolve) => relay.once("close", (code, signal) => resolve(signal ?? code))), LEFT);
});

test("the daemon pings on schedule while a job prints steadily, and a busy relay's output answers the ping", async () => {
  // A stand-in relay that counts PINGs, never answers one with a PONG, and prints a line every 10 ms for ~1.5 s.
  // The ping timeout is 300 ms, 5x shorter than the job; it was 100 ms, and a door runner busy with 12 test files
  // stalled the fake relay past it (the link went down, exit 255, 2026-12-21).
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ssh-mux-ping-"));
  const fake = path.join(tmpDir, "fake-relay.mjs");
  const src = `
    import { FRAME, FrameDecoder, writeFrames } from ${JSON.stringify(new URL("./ssh-mux.mjs", import.meta.url).href)};
    let pings = 0;
    const dec = new FrameDecoder((f) => {
      if (f.kind === FRAME.PING) pings++;
      if (f.kind === FRAME.START) {
        let i = 0;
        const t = setInterval(() => {
          writeFrames(process.stdout, FRAME.STDOUT, f.id, Buffer.from("line\\n"));
          if (++i >= 150) {
            clearInterval(t);
            writeFrames(process.stdout, FRAME.STDOUT, f.id, Buffer.from("PINGS " + pings + "\\n"));
            writeFrames(process.stdout, FRAME.EXIT, f.id, { code: 0 });
          }
        }, 10);
      }
    });
    process.stdin.on("data", (c) => dec.push(c));
    process.stdin.on("end", () => process.exit(0));
    writeFrames(process.stdout, FRAME.HELLO, 0, { v: 1, pid: process.pid });
  `;
  writeFileSync(fake, src);
  const daemon = await createMuxDaemon({
    writeInfo: false,
    keepaliveMs: 100,
    pingTimeoutMs: 300, // far shorter than the job: an unanswered ping would tear the link down if output did not count
    spawnRelay: () => spawn(process.execPath, [fake], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true }),
  });
  try {
    const r = await muxExec({ host: "game-host", argv: ["talk"], daemonInfo: daemon.info });
    assert.equal(r.code, 0, `the link survived pings the busy relay never ponged: ${r.error ?? ""} ${r.stderr?.toString() ?? ""}`);
    const pings = Number(/PINGS (\d+)/.exec(r.stdout.toString())?.[1]);
    assert.ok(pings >= 4, `expected a ping about every 100 ms over ~1.5 s of steady output, saw ${pings}`);
  } finally {
    await daemon.close();
    rmTree(tmpDir);
  }
});
