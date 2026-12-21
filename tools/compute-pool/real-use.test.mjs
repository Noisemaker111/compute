// Tests for the real-use report (real-use.mjs): every job is counted once, failures land in one class each, a tail is
// only used for the run it came from, retry loops and before/after segments are right. Run: node --test <this file>.
import "./test-env.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { classify, formatReport, realUseReport, tailFor } from "./real-use.mjs";

test("classify: tail causes first, then pool exits, then the command's shape", () => {
  const c = (o) => classify({ exitClass: o.exit === 0 ? "ok" : "failure", ...o }).cls;
  assert.equal(c({ exit: 0, cmd: "cargo test" }), "ok");
  assert.equal(c({ exit: 1, cmd: "bunx tsc --noEmit", tail: "error TS2688: Cannot find type definition file for 'bun'." }), "caller: dependency the repo never declares");
  assert.equal(c({ exit: 101, cmd: "cargo test --profile fast", tail: "error: profile `fast` is not defined" }), "caller: cargo profile not defined in that workspace");
  assert.equal(c({ exit: 1, cmd: "bunx tsc --noEmit", tail: "You can learn about all of the compiler options at https://aka.ms/tsc" }), "caller: tsc run with no tsconfig (printed its help)");
  assert.equal(c({ exit: 1, cmd: "sh -c 'cargo test'", tail: "sh: 1: cargo: not found" }), "place lacks a tool");
  assert.equal(c({ exit: 69, cmd: "node -e 0" }), "pool: no place could take it");
  assert.equal(c({ exit: 127, cmd: "cargo test" }), "place lacks a tool");
  assert.equal(c({ exit: 137, cmd: "cargo test" }), "killed (out of memory or SIGKILL)");
  assert.equal(classify({ exit: 1, exitClass: "oom", cmd: "x" }).cls, "killed (out of memory or SIGKILL)");
  assert.equal(c({ exit: 3, cmd: "echo boom 1>&2; exit 3" }), "caller: the command's own exit code");
  assert.equal(c({ exit: 1, cmd: "bun run check" }), "caller: repo check, lint or format failed");
  assert.equal(c({ exit: 1, cmd: "cargo fmt -- --check" }), "caller: repo check, lint or format failed");
  assert.equal(c({ exit: 1, cmd: "COMPUTE_ALLOW_REAL_CLOUD=0 node --test a.test.mjs" }), "caller: tests failed");
  assert.equal(c({ exit: 101, cmd: "cargo test --lib" }), "caller: tests failed");
  assert.equal(c({ exit: 101, cmd: "cargo build -p x" }), "caller: build or type errors");
  assert.equal(c({ exit: 2, cmd: "make" }), "caller: other non-zero exit");
});

test("a failure tail belongs only to the run that was the issue's latest occurrence", () => {
  const issues = [{ repo: "game", where: "compute run › cargo test --lib (cwd C:\\x\\game)", lastSeen: "2026-12-12T10:00:30Z", how: "exit 101\nerror: profile `fast` is not defined" }];
  const row = (ts, cmd = "cargo test --lib") => ({ ts, cmd, repo: "C:\\Users\\dev\\Projects\\game" }); // public-leak: ok
  assert.match(tailFor(row("2026-12-12T10:00:00Z"), issues), /profile/);
  assert.equal(tailFor(row("2026-12-12T09:00:00Z"), issues), null, "an earlier occurrence of the same fingerprint has no tail of its own");
  assert.equal(tailFor(row("2026-12-12T10:00:00Z", "cargo test --release"), issues), null, "same program, other command");
  assert.equal(tailFor({ ...row("2026-12-12T10:00:00Z"), repo: "C:\\Users\\dev\\Projects\\otherrepo" }, issues), null); // public-leak: ok
});

const L = (id, ts, o = {}) => ({ v: 2, id, ts, repo: "C:\\p\\repo", cmd: "bun test", place: "vps", exit: 0, exitClass: "ok", wallMs: 1000, split: { openMs: 0, syncMs: 200, depsMs: 10, runMs: 700, closeMs: 5 }, ...o });
const D = (id, ts, o = {}) => ({ id, ts, cmd: "bun test", cwd: "C:\\p\\repo", flags: [], chosen: "vps", exit: 0, ms: 1000, ...o });

test("every job in the window counts once: decisions joined to ledger rows, plus either one alone", () => {
  const ledger = [
    L("cj-old", "2026-12-11T00:00:00Z"),
    L("cj-a", "2026-12-12T01:00:00Z"),
    L("cj-b", "2026-12-12T01:05:00Z", { exit: 1, exitClass: "failure", wallMs: 3000 }),
    L("cj-c", "2026-12-12T01:06:00Z", { exit: 1, exitClass: "failure", wallMs: 2000 }),
    L("cj-nodec", "2026-12-12T02:00:00Z", { place: "boat:bx_1", wallMs: 20000, split: { openMs: 8000, syncMs: 9000, runMs: 1000 } }),
    L("cj-late", "2026-12-13T05:00:00Z"),
  ];
  const decisions = [
    D("cj-old", "2026-12-11T00:00:00Z"),
    D("cj-a", "2026-12-12T01:00:00Z"),
    D("cj-b", "2026-12-12T01:05:00Z", { exit: 1 }),
    D("cj-c", "2026-12-12T01:06:00Z", { exit: 1 }),
    D("cj-69", "2026-12-12T03:00:00Z", { chosen: undefined, exit: 69, exitWhy: "no place can take need \"cpu\"", ms: 50, cmd: "node -e 0" }),
  ];
  const rep = realUseReport({ ledger, decisions, since: "2026-12-12T00:00:00Z", until: "2026-12-13T00:00:00Z", splits: [{ at: "2026-12-12T01:30:00Z", label: "fix" }] });
  assert.deepEqual(rep.rows.map((r) => r.id), ["cj-a", "cj-b", "cj-c", "cj-nodec", "cj-69"]);
  assert.equal(rep.total, 5);
  assert.equal(rep.failed, 3);
  assert.deepEqual(rep.retryLoops, { n: 1, s: 2 }, "cj-c re-ran the command cj-b had just failed, in the same checkout");
  const tests = rep.groups.find((g) => g.cls === "caller: tests failed");
  assert.equal(tests.n, 2);
  assert.equal(tests.s, 5);
  assert.deepEqual(tests.seg, { start: { n: 2, s: 5 }, fix: { n: 0, s: 0 } });
  const pool = rep.groups.find((g) => g.cls === "pool: no place could take it");
  assert.deepEqual(pool.seg, { start: { n: 0, s: 0 }, fix: { n: 1, s: 0.1 } });
  assert.equal(rep.groups[0].cls, "caller: tests failed", "ranked by seconds lost");
  const boat = rep.sinks.find((s) => s.place === "boat");
  assert.deepEqual([boat.n, boat.openS, boat.syncS, boat.runS, boat.overheadS, boat.otherS], [1, 8, 9, 1, 19, 2]);
  const vps = rep.sinks.find((s) => s.place === "vps");
  // wall - run per job: 0.3 + 2.3 + 1.3; other = that minus 0.215 s of named phases each.
  assert.deepEqual([vps.n, vps.overheadS, vps.otherS], [3, 3.9, 3.3]);
  assert.match(formatReport(rep), /^5 pool jobs from 2026-12-12T00:00:00.000Z to 2026-12-13T00:00:00.000Z: 3 failed/);
});

test("a pass in between ends a retry loop", () => {
  const ledger = [
    L("cj-1", "2026-12-12T01:00:00Z", { exit: 1, exitClass: "failure" }),
    L("cj-2", "2026-12-12T01:01:00Z"),
    L("cj-3", "2026-12-12T01:02:00Z", { exit: 1, exitClass: "failure" }),
    L("cj-4", "2026-12-12T01:20:00Z", { exit: 1, exitClass: "failure" }),
  ];
  const rep = realUseReport({ ledger, decisions: ledger.map((r) => D(r.id, r.ts, { exit: r.exit })), since: "2026-12-12T00:00:00Z" });
  assert.equal(rep.retryLoops.n, 0, "cj-3 follows a pass and cj-4 comes 18 min later");
});

test("a failed job's decision row keeps its last 3 error lines, and the report classes by them", async () => {
  const { failureTail } = await import("./job.mjs");
  const out = ["running 12 tests", "test a ... ok", "\x1b[31merror[E0425]: cannot find value `x`\x1b[0m", "  --> src/lib.rs:3:5", "error: could not compile `foo` (lib test) due to 1 previous error", "warning: build failed, waiting for other jobs to finish...", "  summary line"];
  assert.deepEqual(failureTail(out, []), ["error[E0425]: cannot find value `x`", "error: could not compile `foo` (lib test) due to 1 previous error", "warning: build failed, waiting for other jobs to finish..."]);
  assert.deepEqual(failureTail(["a", "b", "c", "d"], ["only stderr 1", "only stderr 2"]), ["only stderr 1", "only stderr 2"], "no error words: the last stderr lines");
  assert.deepEqual(failureTail(["a", "", "b", "c", "d"], []), ["b", "c", "d"], "no stderr: the last lines of output");
  assert.deepEqual(failureTail([], []), []);
  assert.equal(failureTail(["error " + "x".repeat(400)])[0].length, 300);
  // The report prefers the row's own tail to the issue ledger's (which only the latest occurrence of a fingerprint has).
  const rep = realUseReport({
    ledger: [L("cj-t", "2026-12-12T02:00:00Z", { exit: 1, exitClass: "failure", cmd: "bunx tsc --noEmit" })],
    decisions: [D("cj-t", "2026-12-12T02:00:00Z", { exit: 1, cmd: "bunx tsc --noEmit", tail: ["error TS2688: Cannot find type definition file for 'bun'."] })],
    since: "2026-12-12T00:00:00Z",
  });
  assert.equal(rep.rows[0].cls, "caller: dependency the repo never declares");
  assert.equal(rep.rows[0].by, "tail");
});
