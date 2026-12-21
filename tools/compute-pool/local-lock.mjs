// Cross-process locks and slots on this machine, held as a listening local socket: a Windows named pipe, a Linux
// abstract socket. Only one process can listen on a name at a time (the second gets EADDRINUSE), and the name is let
// go the moment its holder releases it or dies (SIGKILL included): there is no lock file to go stale, no pid to check
// and no timer. A waiter connects to the holder and wakes on that connection's close, which is the release itself.
//
// Used where two `compute` processes on one machine must not both act on the same reading:
//   - the GCP spend guard and the VM create (gcp.mjs openGcp: "gcp-budget"),
//   - the warm-VM keep decisions (job.mjs, gcp.mjs and colab.mjs warm caps),
//   - the owner's PC slots, counted on the PC itself whether or not the hub answers (job.mjs, "pc-slot").
// Names are scoped to the state dir (COMPUTE_STATE_DIR), so a test's locks never meet the machine's real ones.
import { createHash } from "node:crypto";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { statePath } from "./state-dir.mjs";

/** The endpoint a lock name listens on (exported for tests). */
export function lockEndpoint(name, { platform = process.platform } = {}) {
  const id = createHash("sha256").update(statePath("locks", String(name))).digest("hex").slice(0, 24);
  if (platform === "win32") return `\\\\.\\pipe\\compute-lock-${id}`;
  // The abstract namespace (leading NUL): no file, so nothing is left behind when the holder dies.
  if (platform === "linux") return `\0compute-lock-${id}`;
  return path.join(os.tmpdir(), `compute-lock-${id}.sock`);
}

/** Listens on `ep`: the server, or null when someone already holds it. */
function listenOn(ep) {
  return new Promise((resolve, reject) => {
    const conns = new Set();
    const server = net.createServer((sock) => {
      conns.add(sock);
      sock.unref();
      sock.on("error", () => {});
      sock.on("close", () => conns.delete(sock));
    });
    server.once("error", (e) => (e.code === "EADDRINUSE" ? resolve(null) : reject(e)));
    server.listen(ep, () => {
      server.unref();
      resolve({ server, conns });
    });
  });
}

/** Resolves once the holder of `ep` lets go (its connection to us closes), or at once when nobody answers there. */
function holderGone(ep, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("lock wait cancelled"));
    const sock = net.connect(ep);
    const onAbort = () => (sock.destroy(), reject(new Error("lock wait cancelled")));
    signal?.addEventListener("abort", onAbort, { once: true });
    const done = () => (signal?.removeEventListener("abort", onAbort), resolve());
    sock.on("error", () => {}); // ECONNREFUSED/ENOENT: released between our listen and this connect; close follows
    sock.on("close", done);
  });
}

function held(name, h) {
  let released = false;
  return {
    name,
    release() {
      if (released) return;
      released = true;
      h.server.close();
      for (const s of h.conns) s.destroy();
    },
  };
}

/** Takes the lock now: { name, release() }, or null when another holder (another process, or this one) has it. */
export async function tryLocalLock(name) {
  const h = await listenOn(lockEndpoint(name));
  return h ? held(name, h) : null;
}

/**
 * Takes the lock, waiting for whoever holds it: the wait ends on the holder's release or death, never on a timer.
 * onWait() is called once, the first time the lock is found held (to say why this job is waiting).
 */
export async function localLock(name, { signal, onWait } = {}) {
  const ep = lockEndpoint(name);
  let told = false;
  for (;;) {
    if (signal?.aborted) throw new Error("lock wait cancelled");
    const h = await listenOn(ep);
    if (h) return held(name, h);
    if (!told) {
      told = true;
      onWait?.();
    }
    await holderGone(ep, signal);
  }
}

/** Runs fn while holding the lock (released however fn ends). */
export async function withLocalLock(name, fn, opts = {}) {
  const lock = await localLock(name, opts);
  try {
    return await fn();
  } finally {
    lock.release();
  }
}

/**
 * Takes one of `slots` slots (`<name>-0` .. `<name>-<slots-1>`) now: { name, slot, release() }, or null when every one
 * is held. A slot is a lock: it is free again the moment its process releases it or ends.
 */
export async function tryLocalSlot(name, slots) {
  for (let i = 0; i < Math.max(0, Math.floor(slots)); i++) {
    const lock = await tryLocalLock(`${name}-${i}`);
    if (lock) return { ...lock, slot: i };
  }
  return null;
}

/**
 * Takes one of `slots` slots, waiting while every one is held: the wait ends when any holder releases or dies (its
 * connection closes), never on a timer. onWait() is called once, the first time all are found held.
 */
export async function localSlot(name, slots, { signal, onWait } = {}) {
  const n = Math.max(1, Math.floor(slots));
  let told = false;
  for (;;) {
    if (signal?.aborted) throw new Error("slot wait cancelled");
    const got = await tryLocalSlot(name, n);
    if (got) return got;
    if (!told) {
      told = true;
      onWait?.();
    }
    const ac = new AbortController();
    const stop = () => ac.abort();
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) ac.abort(); // cancelled while the slots were being tried: an abort event will not come again
    try {
      // The first holder to go wakes this waiter; the other watches are dropped (their rejections are expected).
      await Promise.race(Array.from({ length: n }, (_, i) => holderGone(lockEndpoint(`${name}-${i}`), ac.signal).catch(() => {})));
    } finally {
      signal?.removeEventListener("abort", stop);
      ac.abort();
    }
  }
}
