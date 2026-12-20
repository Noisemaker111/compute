import "./test-env.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { premise } from "../premise.mjs";
import { PC_PROBE, PcMeter, startProbe } from "./pc-top.mjs";
import { runJobs } from "./run-jobs.mjs";
import { defaultInfoFile } from "./ssh-mux.mjs";
import { statePath } from "./state-dir.mjs";

function fixture(t, probe) {
  const file = statePath(t.name.slice(0, 12) + ".sqlite");
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  db.exec(`CREATE TABLE orchestration_v2_projection_runs
    (run_id TEXT PRIMARY KEY, thread_id TEXT, provider_thread_id TEXT, provider TEXT, status TEXT, completed_at TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (thread_id TEXT, provider_thread_id TEXT, payload_json TEXT);
    INSERT INTO orchestration_v2_projection_provider_threads VALUES
      ('a','pa','{"nativeThreadRef":{"nativeId":"na"}}'), ('b','pb','{"nativeThreadRef":{"nativeId":"nb"}}');
    INSERT INTO orchestration_v2_projection_runs VALUES
      ('one','a','pa','codex','running',NULL), ('two','b','pb','codex','running',NULL);`);
  const runs = runJobs(probe, file);
  return { db, runs, end(run, status) {
    db.prepare("UPDATE orchestration_v2_projection_runs SET status=?, completed_at='now' WHERE run_id=?").run(status, run);
    runs.reconcile();
  }};
}

test("a run keeps ownership across missing state and a follow-up gets a separate job", async (t) => {
  const dropped = [];
  const { db, runs, end } = fixture(t, { hold: async () => true, drop: (id) => dropped.push(id) });
  assert.equal(await runs.register("a", "nb"), null);
  const id = await runs.register("a", "na");
  assert.ok(id);
  const other = await runs.register("a", "na");
  assert.ok(other);
  assert.notEqual(other.id, id.id);
  assert.equal(other.key, id.key);
  db.exec("BEGIN EXCLUSIVE");
  runs.reconcile();
  db.exec("ROLLBACK");
  assert.deepEqual(dropped, []);
  db.exec("UPDATE orchestration_v2_projection_runs SET status='completed' WHERE run_id='one'");
  runs.reconcile();
  assert.deepEqual(dropped, []);
  end("one", "interrupted");
  assert.deepEqual(dropped, [id.id, other.id]);
  assert.equal(await runs.register("a", "na"), null);
  db.exec("INSERT INTO orchestration_v2_projection_runs VALUES ('next','a','pa','codex','running',NULL)");
  const next = await runs.register("a", "na");
  assert.ok(next);
  assert.notEqual(next.id, id.id);
  assert.notEqual(defaultInfoFile({ COMPUTE_RUN_JOB: id.key }), defaultInfoFile({ COMPUTE_RUN_JOB: next.key }));
  end("next", "failed");
  assert.deepEqual(dropped, [id.id, other.id, next.id]);
});

const onWindows = premise("os=windows,cmd:pwsh", import.meta.url);
onWindows.gate(test)("profile install is idempotent and uninstall preserves existing content", () => {
  const profile = statePath("profile.ps1");
  const script = path.resolve(import.meta.dirname, "../compute/run-job.ps1");
  const original = "# existing profile\r\n";
  writeFileSync(profile, original);
  const run = (action) => execFileSync("pwsh", ["-NonInteractive", "-NoProfile", "-File", script, action, "-ProfilePath", profile], { windowsHide: true });
  run("-Install");
  run("-Install");
  const installed = readFileSync(profile, "utf8");
  assert.ok(installed.startsWith(original));
  assert.equal(installed.match(/# compute-run-job/g)?.length, 1);
  run("-Uninstall");
  assert.equal(readFileSync(profile, "utf8"), original);
});

onWindows.gate(test)("Windows job ends detached descendants after shell exit and isolates a sibling run", { timeout: 30000 }, async (t) => {
  const probe = startProbe(new PcMeter());
  const { runs, end } = fixture(t, probe);
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { probe.close(); server.close(); });
  async function worker(thread) {
    const job = await runs.register(thread, "n" + thread);
    const connection = once(server, "connection");
    const ps = spawn("pwsh", ["-NoProfile", "-NonInteractive", "-Command", `
      $ErrorActionPreference='Stop'
      $null=[Reflection.Assembly]::LoadFrom($env:PROBE)
      if (![ComputeRunJob]::Join($env:JOB)) { throw 'join failed' }
      $null=Start-Process -WindowStyle Hidden -FilePath $env:WORKER -ArgumentList ('-e "' + $env:SCRIPT + '"')
    `], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"],
      env: { ...process.env, PROBE: PC_PROBE, JOB: job.id, WORKER: process.execPath,
        SCRIPT: `const s=require('net').connect(${server.address().port},'127.0.0.1');s.on('data',b=>s.write(b));s.on('end',()=>process.exit());setTimeout(()=>process.exit(),30000).unref()` } });
    let err = "";
    ps.stderr.on("data", (b) => { err += b; });
    const [code] = await once(ps, "exit");
    assert.equal(code, 0, err);
    const [socket] = await connection;
    t.after(() => socket.destroy());
    socket.on("error", () => {});
    return socket;
  }
  const a = await worker("a");
  const other = await worker("a");
  const b = await worker("b");
  probe.ask(); // exercise idle-handle release with all three descendants still running
  const closed = (s) => new Promise((resolve) => s.once("close", resolve));
  const gone = Promise.all([closed(a), closed(other)]);
  end("one", "cancelled");
  await gone;
  const echoed = once(b, "data");
  b.write("still alive");
  assert.equal(String((await echoed)[0]), "still alive");
  const done = closed(b);
  end("two", "completed");
  await done;
  assert.deepEqual(runs.status(), { held: 0, released: 2, lastError: null });
});
