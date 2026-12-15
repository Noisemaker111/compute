// Tests for the history read: the history index (historyRows) answers like the full read through rebuild, catch-up,
// fold, rotation, a broken or unwritable index and four concurrent jobs; readLedgerFiltered (its fallback) matches the
// unfiltered readLedger; the one-time hostname lookup; no raw-substring drop.
// Run: node --test <this file>; COMPUTE_HISTORY_REAL=1 adds the differential over the real ~/.compute-fleet ledgers.
import "./test-env.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mock } from "node:test";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  _historyIndexForTest, _indexLimitsForTest, _resetHostnameCacheForTest, appendLedger, historyRows, makeRow, readLedger, readLedgerFiltered,
} from "./ledger.mjs";

const tmp = mkdtempSync(path.join(os.tmpdir(), "history-speed-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));

const REPO = "C:/work/main";
const OTHER = "C:/work/other";
const line = (o) => `${JSON.stringify(o)}\n`;

// A small mixed ledger/history/usage fixture covering: v2 pool rows (with/without repo, invalid),
// shim rows (no repo, other repo, invalid, no cmd) and v1 usage rows (deduped by id, gcp rental).
// ids let us compare row identity across the two reads.
function buildFixture() {
  const base = path.join(tmp, `fx-${Math.random().toString(36).slice(2)}`);
  mkdirSync(base, { recursive: true });
  const ledger = path.join(base, "ledger.jsonl");
  const history = path.join(base, "cmd-history.jsonl");
  const usage = path.join(base, "usage.jsonl");
  const j = (r) => line(r);
  writeFileSync(
    ledger,
    j(makeRow({ id: "L1", ts: "2026-12-08T10:00:00Z", place: "vps", repo: REPO, cmd: "cargo build --release", wallMs: 2800, cpuUserS: 20, cpuKernelS: 2, exit: 0 })) +
      j(makeRow({ id: "L2", ts: "2026-12-08T11:00:00Z", place: "pc", cmd: "bun test", wallMs: 500, exit: 0 })) +
      // stored v2 must pass through as-is, even an odd-looking one (naming check: sig ignored if row invalid)
      j({ v: 2, id: "L3bad", ts: "2026-12-08T12:00:00Z", src: "pool", place: "vps", repo: REPO, sig: "cargo build --release", cmd: "cargo build --release", wallMs: -5, exit: 0, exitClass: "ok" }) +
      j({ t: "2026-12-08T09:00:00Z", id: "v1inledger", place: "vps", code: 0, ms: 1000, cmd: "cargo build --release" }) +
      "not json\n",
  );
  const shim = (id, extra) =>
    j({ v: 2, ts: "2026-12-08T13:00:00Z", src: "git-bash-shim", cwd: "C:\\x", wallMs: 100, exit: 0, ...extra, id });
  writeFileSync(
    history,
    shim("S1", { repo: REPO, cmd: "cargo build --release", wallMs: 2000, userS: 8, kernelS: 1, procs: 4, peakRamMb: 900 }) +
      shim("S2", { repo: OTHER, cmd: "cargo build --release", wallMs: 3000 }) +
      shim("S3", { cmd: "cargo build --release", wallMs: 4000 }) + // no repo: matches any repo query
      shim("S4", { repo: REPO, cmd: "bun test", wallMs: 100 }) +
      shim("S5", { repo: REPO, cmd: "", wallMs: 100 }) + // no cmd: dropped before makeRow
      shim("S6", { repo: REPO, // invalid: negative wall makes validateRow drop it
        cmd: "cargo build --release",
        wallMs: -1,
      }) +
      shim("S7", { repo: REPO, cmd: "cd C:/work/main && cargo build --release", wallMs: 5000 }) + // sig via core()
      "not json\n",
  );
  writeFileSync(
    usage,
    line({ t: "2026-12-08T08:00:00Z", id: "U1", place: "vps", code: 0, ms: 7000, cmd: "cargo build --release" }) +
      line({ t: "2026-12-08T08:30:00Z", id: "L1", place: "vps", code: 0, ms: 1, cmd: "cargo build --release" }) + // dup of ledger id
      line({ t: "2026-12-08T08:45:00Z", id: "v1inledger", place: "vps", code: 0, ms: 1, cmd: "cargo build --release" }) + // dup of ledger v1 id
      line({ t: "2026-12-08T08:15:00Z", id: "U2", kind: "gcp-up", place: "gcp", code: 0, ms: 5, cmd: "cargo build --release" }) +
      line({ t: "2026-12-08T08:20:00Z", place: "pc", code: 1, ms: 50, cmd: "bun test" }), // no repo (upgradeV1: null)
  );
  return { ledger, history, usage };
}

// The old historyFor logic, verbatim in spirit, over the unfiltered read.
function expectedRows(sig, repo, files) {
  const same = (a, b) => path.normalize(String(a)).toLowerCase() === path.normalize(String(b)).toLowerCase();
  return readLedger(files).filter((r) => r.sig === sig && (!repo || !r.repo || same(r.repo, repo)));
}

test("readLedgerFiltered returns exactly the unfiltered read filtered by sig and repo", () => {
  const files = buildFixture();
  const all = readLedger(files);
  assert.ok(all.length >= 8, "fixture must be non-trivial");
  for (const [sig, repo] of [
    ["cargo build --release", REPO],
    ["cargo build --release", OTHER],
    ["cargo build --release", null],
    ["bun test", REPO],
    ["bun test", OTHER],
    ["no such sig xyz", REPO],
    ["cargo build --release", "C:\\WORK\\MAIN"], // normalized compare
  ]) {
    const got = readLedger({ ...files, filter: { sig, repo } });
    assert.deepEqual(got, expectedRows(sig, repo, files), `sig=${sig} repo=${repo}`);
  }
  // Repo-less filter (sig only) and sig-less filter (repo only) also match the unfiltered read.
  assert.deepEqual(
    readLedger({ ...files, filter: { sig: "cargo build --release" } }),
    expectedRows("cargo build --release", null, files),
  );
  assert.deepEqual(
    readLedger({ ...files, filter: { repo: REPO } }),
    readLedger(files).filter((r) => !r.repo || path.normalize(String(r.repo)).toLowerCase() === path.normalize(REPO).toLowerCase()),
  );
  // No filter at all is the original behaviour, order included.
  assert.deepEqual(readLedger(files), all);
});

// What the index keeps of a row: the fields history reads (JSON round trip, so an absent field stays absent).
const HISTORY_KEYS = ["ts", "place", "repo", "sig", "wallMs", "cpuUserS", "cpuKernelS", "procs", "peakRamMb", "peakVramMb", "exitClass"];
const historyFields = (rows) => rows.map((r) => JSON.parse(JSON.stringify(Object.fromEntries(HISTORY_KEYS.map((k) => [k, r[k]])))));
const QUERIES = [
  ["cargo build --release", REPO],
  ["cargo build --release", OTHER],
  ["cargo build --release", null],
  ["cargo build --release", "C:\\WORK\\MAIN"],
  ["bun test", REPO],
  ["bun test", null],
  ["no such sig xyz", OTHER],
];
const sameAsFullRead = (files, label) => {
  for (const [sig, repo] of QUERIES) {
    assert.deepEqual(historyRows({ ...files, sig, repo }), historyFields(readLedgerFiltered({ ...files, sig, repo })), `${label}: sig=${sig} repo=${repo}`);
  }
};
const liveGen = (files) => _historyIndexForTest(files).dir;

test("historyRows answers like the full read: fresh, warm, after every source grows, after a fold, a rotation and a broken index", () => {
  const files = buildFixture();
  sameAsFullRead(files, "fresh (rebuild)");
  const gen = liveGen(files);
  sameAsFullRead(files, "warm");
  assert.equal(liveGen(files), gen, "a warm read reuses the generation");

  // Every source grows: a pool job (ledger + its usage row, dropped as a duplicate), a usage row of a job with no ledger
  // row (kept), shim rows, and a shim line still being written (no newline yet: counted now, indexed once whole).
  const job = makeRow({ id: "N1", ts: "2026-12-09T10:00:00Z", place: "vps", repo: REPO, cmd: "cargo build --release", wallMs: 1500, cpuUserS: 9, exit: 0 });
  writeFileSync(files.ledger, line(job), { flag: "a" });
  writeFileSync(files.usage, line({ t: "2026-12-09T10:00:01Z", id: "N1", place: "vps", code: 0, ms: 1500, cmd: "cargo build --release" }) + line({ t: "2026-12-09T10:05:00Z", id: "N2", place: "boat", code: 1, ms: 99, cmd: "cargo build --release" }), { flag: "a" });
  const shim = (o) => JSON.stringify({ v: 2, src: "git-bash-shim", exit: 0, ...o });
  writeFileSync(files.history, `${shim({ ts: "2026-12-09T11:00:00Z", repo: REPO, cmd: "cargo build --release", wallMs: 2100, userS: 7 })}\n${shim({ ts: "2026-12-09T11:30:00Z", repo: REPO, cmd: "cargo build --release", wallMs: 2200 })}`, { flag: "a" });
  sameAsFullRead(files, "grown, with a partial last line");
  const n = historyRows({ ...files, sig: "cargo build --release", repo: REPO }).length;
  writeFileSync(files.history, `\n${shim({ ts: "2026-12-09T12:00:00Z", repo: REPO, cmd: "cargo build --release", wallMs: 2300 })}\n`, { flag: "a" });
  sameAsFullRead(files, "partial line finished");
  assert.equal(historyRows({ ...files, sig: "cargo build --release", repo: REPO }).length, n + 1, "the finished line counts once");

  // A usage row whose ledger row an earlier read already indexed is still dropped (found by the ledger byte search).
  writeFileSync(files.ledger, line(makeRow({ id: "N3", ts: "2026-12-09T13:00:00Z", place: "vps", repo: REPO, cmd: "cargo build --release", wallMs: 1400, exit: 0 })), { flag: "a" });
  sameAsFullRead(files, "ledger row indexed");
  writeFileSync(files.usage, line({ t: "2026-12-09T13:00:01Z", id: "N3", place: "vps", code: 0, ms: 1400, cmd: "cargo build --release" }), { flag: "a" });
  sameAsFullRead(files, "its usage row a read later");

  // Fold: the journal's rows move into the buckets and a new journal starts; the answer does not change.
  const before = JSON.parse(readFileSync(_historyIndexForTest(files).loc.curFile, "utf8"));
  _indexLimitsForTest.foldBytes = 1;
  try {
    writeFileSync(files.history, `${shim({ ts: "2026-12-09T14:00:00Z", repo: REPO, cmd: "bun test", wallMs: 90 })}\n`, { flag: "a" });
    sameAsFullRead(files, "folding on every read");
  } finally {
    _indexLimitsForTest.foldBytes = 256 * 1024;
  }
  const after = JSON.parse(readFileSync(_historyIndexForTest(files).loc.curFile, "utf8"));
  assert.equal(after.gen, before.gen);
  assert.ok(after.j > before.j, "the journal moved on");
  sameAsFullRead(files, "after folds");

  // Rotation (the shim renames cmd-history.jsonl to .1 past 64 MB): a new generation, same answers.
  renameSync(files.history, `${files.history}.1`);
  writeFileSync(files.history, `${shim({ ts: "2026-12-09T15:00:00Z", repo: REPO, cmd: "cargo build --release", wallMs: 2400 })}\n`);
  sameAsFullRead(files, "rotated");
  assert.notEqual(liveGen(files), gen, "a rotation rebuilds");

  // A missing bucket or an unreadable pointer rebuilds rather than answering short.
  const dir = liveGen(files);
  for (const name of readdirSync(dir)) if (name.startsWith("b")) rmSync(path.join(dir, name));
  sameAsFullRead(files, "buckets deleted");
  writeFileSync(_historyIndexForTest(files).loc.curFile, "{not json");
  sameAsFullRead(files, "pointer garbled");
});

test("historyRows with no source files is empty and builds no index", () => {
  const none = { ledger: path.join(tmp, "none", "ledger.jsonl"), history: path.join(tmp, "none", "h.jsonl"), usage: path.join(tmp, "none", "u.jsonl") };
  assert.deepEqual(historyRows({ ...none, sig: "x", repo: null }), []);
  assert.equal(existsSync(path.join(tmp, "none", "history-index")), false);
});

test("an index that cannot be written still answers, from memory or the full read", () => {
  const files = buildFixture();
  // A file where the index directory would go: every index write fails.
  writeFileSync(path.join(path.dirname(files.ledger), "history-index"), "not a directory");
  sameAsFullRead(files, "unwritable index");
});

test("four jobs reading and writing at once lose no row and count none twice", async () => {
  const files = buildFixture();
  const WORKERS = 4;
  const ROUNDS = 40;
  const ledgerUrl = new URL("./ledger.mjs", import.meta.url).href;
  const worker = `
    const { appendLedger, historyRows, _indexLimitsForTest } = await import(${JSON.stringify(ledgerUrl)});
    const { appendFileSync } = await import("node:fs");
    _indexLimitsForTest.foldBytes = 4096; // fold often, so folds race reads and appends
    const [ledger, history, usage, w] = process.argv.slice(1);
    for (let i = 0; i < ${ROUNDS}; i++) {
      const ts = new Date(Date.UTC(2026, 11, 10, 0, 0, 0, Number(w) * 1000 + i)).toISOString();
      appendLedger({ id: "w" + w + "-" + i, ts, place: "vps", cmd: "echo worker", wallMs: i, exit: 0 }, ledger);
      appendFileSync(usage, JSON.stringify({ t: ts, id: "w" + w + "-" + i, place: "vps", code: 0, ms: i, cmd: "echo worker" }) + "\\n");
      appendFileSync(usage, JSON.stringify({ t: ts, id: "u" + w + "-" + i, place: "boat", code: 0, ms: i, cmd: "echo worker" }) + "\\n");
      appendFileSync(history, JSON.stringify({ v: 2, ts, src: "git-bash-shim", cmd: "echo worker", wallMs: i, exit: 0 }) + "\\n");
      historyRows({ ledger, history, usage, sig: "echo worker", repo: null });
    }`;
  const { spawn } = await import("node:child_process");
  await Promise.all(Array.from({ length: WORKERS }, (_, w) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", worker, files.ledger, files.history, files.usage, String(w)], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`worker ${w} exited ${code}: ${err}`))));
  })));
  // The index on disk, without a catch-up: every worker row below its checkpoint is in it.
  const { ck, rows } = _historyIndexForTest(files);
  const parts = [files.ledger, files.history, files.usage].flatMap((f) => [`${f}.1`, f]);
  let checked = 0;
  parts.forEach((file, part) => {
    if (!ck[part]) return;
    const buf = readFileSync(file);
    for (let s = 0; s < ck[part].s;) {
      const e = buf.indexOf(10, s);
      const text = buf.toString("utf8", s, e);
      // A usage row of a job that is in the ledger is dropped by design; every other worker row must be indexed.
      if (text.includes("echo worker") && !(part >= 4 && text.includes('"id":"w'))) {
        assert.ok(rows.has(`${part}:${s}`), `row at ${path.basename(file)}:${s} is missing from the index`);
        checked++;
      }
      s = e + 1;
    }
  });
  assert.ok(checked > 0, "the checkpoint covers worker rows");
  const got = historyRows({ ...files, sig: "echo worker", repo: null });
  assert.equal(got.length, WORKERS * ROUNDS * 3, "ledger + shim + the usage row with no ledger row, each once");
  assert.deepEqual(got, historyFields(readLedgerFiltered({ ...files, sig: "echo worker", repo: null })));
});

// Opt-in (COMPUTE_HISTORY_REAL=1): every distinct command in the real ledgers answers the same through the index as
// through today's full read, and the warm read time. Works on copies; the real ~/.compute-fleet is only read.
test("real ledgers: the index gives today's history for every distinct command", { skip: process.env.COMPUTE_HISTORY_REAL !== "1" && "set COMPUTE_HISTORY_REAL=1" }, async (t) => {
  const { historyFor } = await import("./history.mjs");
  const real = process.env.COMPUTE_HISTORY_REAL_DIR || path.join(os.homedir(), ".compute-fleet");
  const dir = mkdtempSync(path.join(tmp, "real-"));
  const files = { ledger: path.join(dir, "ledger.jsonl"), history: path.join(dir, "cmd-history.jsonl"), usage: path.join(dir, "usage.jsonl") };
  // Hold the last 1,000 lines of each file back: the first read builds the index without them, then they arrive and
  // every query after that also exercises the catch-up.
  const held = {};
  for (const [k, name] of [["ledger", "ledger.jsonl"], ["history", "cmd-history.jsonl"], ["usage", "usage.jsonl"]]) {
    for (const suffix of [".1", ""]) {
      const src = path.join(real, name + suffix);
      if (!existsSync(src)) continue;
      const text = readFileSync(src, "utf8");
      if (suffix) {
        writeFileSync(files[k] + suffix, text);
        continue;
      }
      const lines = text.split("\n");
      const cut = Math.max(0, lines.length - 1001);
      writeFileSync(files[k], lines.slice(0, cut).join("\n") + (cut ? "\n" : ""));
      held[k] = lines.slice(cut).join("\n");
    }
  }
  historyRows({ ...files, sig: "echo hi", repo: null });
  for (const [k, text] of Object.entries(held)) writeFileSync(files[k], text, { flag: "a" });

  const all = readLedger(files);
  const bySig = new Map();
  for (const r of all) {
    let list = bySig.get(r.sig);
    if (!list) bySig.set(r.sig, (list = []));
    list.push(r);
  }
  const queries = new Map();
  const commands = new Set();
  for (const r of all) {
    commands.add(r.cmd);
    queries.set(`${r.sig}\u0000${r.repo ?? ""}`, [r.sig, r.repo ?? null]);
    queries.set(`${r.sig}\u0000`, [r.sig, null]);
  }
  const ms = [];
  let differ = 0;
  for (const [sig, repo] of queries.values()) {
    const t0 = performance.now();
    const rows = historyRows({ ...files, sig, repo });
    ms.push(performance.now() - t0);
    const viaIndex = historyFor({ sig, repo, rows });
    const today = historyFor({ sig, repo, rows: bySig.get(sig) });
    if (JSON.stringify(viaIndex) !== JSON.stringify(today)) differ++;
    assert.deepEqual(viaIndex, today, `sig=${sig} repo=${repo}`);
  }
  // And against the full filtered read itself, for a spread of queries.
  const list = [...queries.values()];
  for (let i = 0; i < list.length; i += Math.ceil(list.length / 60)) {
    const [sig, repo] = list[i];
    assert.deepEqual(historyRows({ ...files, sig, repo }), historyFields(readLedgerFiltered({ ...files, sig, repo })), `filtered sig=${sig} repo=${repo}`);
  }
  ms.sort((a, b) => a - b);
  t.diagnostic(`rows ${all.length}, distinct commands ${commands.size}, (sig, repo) queries ${queries.size}, differing ${differ}; warm historyRows ms p50 ${ms[ms.length >> 1].toFixed(2)} p90 ${ms[Math.floor(ms.length * 0.9)].toFixed(2)} max ${ms.at(-1).toFixed(2)}`);
});

test("historyFor over files matches historyFor over the unfiltered rows", async () => {
  // historyFor reads the real files only via env seams (ledgerFile/historyFile/usageFile); set them
  // to the fixture so the comparison is against the same bytes through the production entry point.
  const { historyFor } = await import("./history.mjs");
  const files = buildFixture();
  const saved = {
    COMPUTE_LEDGER_FILE: process.env.COMPUTE_LEDGER_FILE,
    CC_CMD_HISTORY: process.env.CC_CMD_HISTORY,
    COMPUTE_USAGE_FILE: process.env.COMPUTE_USAGE_FILE,
  };
  process.env.COMPUTE_LEDGER_FILE = files.ledger;
  process.env.CC_CMD_HISTORY = files.history;
  process.env.COMPUTE_USAGE_FILE = files.usage;
  try {
    for (const repo of [REPO, OTHER]) {
      const viaFiles = historyFor({ cmd: "cargo build --release", cwd: repo });
      const viaRows = historyFor({ cmd: "cargo build --release", cwd: repo, rows: readLedger(files) });
      assert.ok(viaFiles && viaFiles.n > 0, "fixture must have history");
      assert.deepEqual(viaFiles, viaRows, `historyFor(path=${JSON.stringify(repo)}) must match the rows path`);
    }
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("makeRow resolves the hostname once, not once per row", () => {
  _resetHostnameCacheForTest();
  const m = mock.method(os, "hostname", () => "CountingHost");
  try {
    const rows = Array.from({ length: 50 }, () => makeRow({ cmd: "bun test", wallMs: 1, exit: 0 }));
    assert.equal(m.mock.calls.length, 1, "50 rows must not mean 50 hostname syscalls");
    assert.ok(rows.every((r) => r.host === "countinghost"));
  } finally {
    m.mock.restore();
    _resetHostnameCacheForTest();
  }
});

test("a \\u-escaped cmd is still matched (no raw-substring pre-filter)", () => {
  const files = buildFixture();
  // "cargo build --release" with every 'c' escaped: the raw line has no "cargo", but JSON.parse
  // recovers the cmd and the old code matched it.
  const escaped = line({ v: 2, ts: "2026-12-08T14:00:00Z", src: "git-bash-shim", repo: REPO, cmd: "\u0063argo build --release", wallMs: 1234, exit: 0 });
  const history = files.history + ".esc";
  writeFileSync(history, escaped);
  const got = readLedgerFilteredIds(files, "cargo build --release", REPO, history);
  assert.ok(got.includes(1234), "escaped cmd row must be returned");
});

function readLedgerFilteredIds(files, sig, repo, historyOverride) {
  const rows = readLedger({ ledger: files.ledger, history: historyOverride ?? files.history, usage: files.usage, filter: { sig, repo } });
  return rows.map((r) => r.wallMs);
}

test("appendLedger still validates and writes through the cached hostname", () => {
  const f = path.join(tmp, "append.jsonl");
  const r = appendLedger({ cmd: "bun test", wallMs: 3, exit: 0 }, f);
  assert.equal(r.host, os.hostname().toLowerCase());
});
