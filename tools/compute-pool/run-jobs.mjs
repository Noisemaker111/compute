// A Codex app-server hosts many threads. A shell can exit before a worker it launched,
// and the server can outlive every thread. Tie each shell tree to the exact T3 run.
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { createRequire } from "node:module";
import { statePath } from "./state-dir.mjs";

const require = createRequire(import.meta.url);
const terminal = new Set(["completed", "interrupted", "cancelled", "failed"]);

export function runJobs(probe, file) {
  const jobs = new Map();
  let lastError = null;
  let released = 0;
  function read(fn) {
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const result = fn(db);
      lastError = null;
      return result;
    } finally {
      db.close();
    }
  }

  async function register(thread, native) {
    if (!thread || !native || thread.length > 512 || native.length > 512) return null;
    // Never infer an owner from the most recent run, a cwd or a process name.
    const rows = read((db) => db.prepare(`
      SELECT r.run_id FROM orchestration_v2_projection_runs r
      JOIN orchestration_v2_projection_provider_threads p USING (provider_thread_id, thread_id)
      WHERE r.thread_id=? AND r.status='running' AND r.completed_at IS NULL
        AND r.provider='codex' AND json_extract(p.payload_json,'$.nativeThreadRef.nativeId')=?
      LIMIT 2`).all(thread, native));
    if (rows.length !== 1) return null;
    const run = rows[0].run_id;
    // Codex gives successive commands different parent jobs. Windows can't nest
    // the same object under two parents, even when the first shell already exited.
    const scope = jobs.get(run) ?? { key: randomBytes(16).toString("hex"), ids: new Set() };
    const id = randomBytes(16).toString("hex");
    scope.ids.add(id);
    jobs.set(run, scope);
    const ok = await probe.hold(id);
    if (jobs.get(run) !== scope) return null;
    if (ok) return { id, key: scope.key };
    scope.ids.delete(id);
    if (!scope.ids.size) jobs.delete(run);
    lastError = "could not create Windows run job";
    return null;
  }

  function reconcile() {
    if (!jobs.size) return;
    try {
      read((db) => {
        const status = db.prepare("SELECT status,completed_at FROM orchestration_v2_projection_runs WHERE run_id=?");
        for (const [run, { ids, key }] of jobs) {
          const row = status.get(run);
          // Missing state, a locked DB and a queued follow-up are never stop signals.
          if (!row?.completed_at || !terminal.has(row.status)) continue;
          for (const id of ids) probe.drop(id);
          jobs.delete(run);
          released++;
          // The run's SSH daemon cannot unlink its private rendezvous file on a hard stop.
          rmSync(statePath(`ssh-mux-${key}.json`), { force: true });
        }
      });
    } catch (error) {
      lastError = error.message;
    }
  }

  function route(req, res) {
    if (req.method !== "POST" || req.url !== "/run-job") return false;
    const thread = req.headers["x-t3-thread"];
    const native = req.headers["x-codex-thread"];
    register(thread, native).then((job) => {
      res.writeHead(job ? 200 : 409, { "Cache-Control": "no-store" });
      res.end(job ? job.id + " " + job.key : "");
    }).catch((error) => {
      lastError = error.message;
      res.writeHead(503).end();
    });
    return true;
  }
  return { register, reconcile, route, status: () => ({ held: jobs.size, released, lastError }) };
}
