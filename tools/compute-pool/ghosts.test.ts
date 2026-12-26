import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { findGhosts, type Proc, type Thread } from "./ghosts.ts";

const NOW = 1_800_000_000_000;
const min = (n: number) => NOW - n * 60_000;
const thread = (over: Partial<Thread> = {}): Thread => ({ title: "t", running: false, parked: false, since: min(10), ...over });
const threads = new Map([["run", thread({ running: true })], ["idle", thread()], ["long", thread({ since: min(60) })], ["gone", thread({ parked: true, since: min(2) })]]);
const p = (pid: number, ppid: number, name: string, cmd: string, over: Partial<Proc> = {}): Proc => ({ pid, ppid, name, cmd, mb: 1, born: min(90) + pid, ...over });
const claude = (pid: number, tag: string) => p(pid, 1, "claude.exe", "claude.exe --output-format stream-json", { thread: tag });
const ids = (procs: Proc[]) => findGhosts(procs, threads, NOW).ghosts.map((g) => g.pid).sort((a, b) => a - b);

test("a running thread keeps everything, however detached", () => {
  expect(ids([claude(10, "run"), p(11, 999, "bun.exe", "bun server.ts", { thread: "run" })])).toEqual([]);
});

test("between turns the session stays, what a shell left behind goes", () => {
  const tree = [claude(10, "idle"), p(11, 10, "bun.exe", "bun run mcp", { thread: "idle" }), p(12, 10, "bash.exe", "bash -c serve", { thread: "idle" }), p(13, 12, "node.exe", "node server.js", { thread: "idle" }), p(14, 999, "ssh.exe", "ssh box tail -f x", { thread: "idle" })];
  expect(ids(tree)).toEqual([12, 13, 14]);
});

test("a session T3 did not reap, and everything of a settled thread, goes", () => {
  expect(ids([claude(10, "long")])).toEqual([10]);
  expect(ids([claude(20, "gone"), p(21, 20, "bun.exe", "bun run mcp", { thread: "gone" })])).toEqual([20, 21]);
});

test("never: services, hq's scorer, games, what Explorer or a launcher started, ark, untagged, unknown threads", () => {
  const tag = { thread: "gone" };
  const procs = [
    p(1, 999, "codex.exe", "codex.exe app-server daemon pid-update-loop", tag),
    p(2, 999, "hq.exe", "hq.exe score \"Hyper MC\"", tag), p(3, 2, "bun.exe", "bun score.ts", tag),
    p(4, 999, "ShooterGame.exe", "ShooterGame.exe", tag),
    p(5, 999, "explorer.exe", "explorer.exe", tag), p(6, 5, "notepad.exe", "notepad.exe", tag),
    p(7, 999, "ShooterGameServer", "./ShooterGameServer TheIsland", { ...tag, user: "ark" }),
    p(8, 999, "node.exe", "node mine.js"),
    p(9, 999, "node.exe", "node theirs.js", { thread: "elsewhere" }),
  ];
  expect(ids(procs)).toEqual([]);
});

test("what a closed ssh login left behind goes without a tag", () => {
  expect(ids([p(1, 0, "tail", "tail -F log", { closedLogin: true }), p(2, 0, "kache-engine", "kache-engine daemon run", { closedLogin: true })])).toEqual([1]);
});

// The real thing: an orphan whose launcher has exited is found by the tag it was born with, and ended. The stand-in
// home holds a store with one archived thread, so nothing else on this PC can be judged.
test.skipIf(process.platform !== "win32")("ends a real orphan of an archived thread", async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "ghosts-"));
  const tag = `ghost-test-${process.pid}`;
  mkdirSync(path.join(home, ".t3", "userdata"), { recursive: true });
  const db = new Database(path.join(home, ".t3", "userdata", "statev2.sqlite"));
  db.run("create table orchestration_v2_projection_threads (thread_id, title, archived_at, deleted_at, updated_at, payload_json)");
  db.run("create table orchestration_v2_projection_runs (thread_id, status, completed_at, ordinal)");
  db.run("create table orchestration_v2_projection_nodes (thread_id, status, kind)");
  db.run("create table orchestration_v2_projection_provider_threads (thread_id, payload_json)");
  db.run("insert into orchestration_v2_projection_threads values (?, 'test', '2020-01-01T00:00:00Z', null, '2020-01-01T00:00:00Z', '{}')", [tag]);
  db.close();
  const launch = `const c=require("child_process").spawn(process.execPath,["-e","setInterval(()=>{},1e6)"],{detached:true,stdio:"ignore"});console.log(c.pid);c.unref()`;
  // born just now, and the grace is a minute: the sweep below runs with its clock two minutes on
  const pid = Number(spawnSync(process.execPath, ["-e", launch], { env: { ...process.env, T3CODE_THREAD_ID: tag }, encoding: "utf8" }).stdout);
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  try {
    expect(alive()).toBe(true);
    const later = `const g=await import(${JSON.stringify(path.join(import.meta.dir, "ghosts.ts"))});const n=Date.now;Date.now=()=>n()+120000;console.log(JSON.stringify(await g.sweep({kill:true})))`;
    const r = JSON.parse(spawnSync(process.execPath, ["-e", later], { env: { ...process.env, USERPROFILE: home }, encoding: "utf8" }).stdout);
    expect(r.ended.map((g: Proc) => g.pid)).toEqual([pid]);
    expect(alive()).toBe(false);
  } finally {
    if (alive()) process.kill(pid);
    rmSync(home, { recursive: true, force: true });
  }
});
