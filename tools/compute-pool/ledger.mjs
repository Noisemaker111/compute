// Ledger v2: one row per command an agent ran, anywhere (local PC through the Git Bash shim, or a pool place),
// with what the router needs to predict the next run of the same command: repo, command signature, the
// open/sync/deps/run split, CPU-s, peak RAM/VRAM, IO and an exit class.
//   ~/.compute-fleet/ledger.jsonl       v2 rows written by the pool (COMPUTE_LEDGER_FILE overrides)
//   ~/.compute-fleet/cmd-history.jsonl  rows the Git Bash shim writes for every agent command on the PC
//                                       (~/.claude/tools/git-bash-shim; CC_CMD_HISTORY overrides, `off` stops it)
//   ~/.compute-fleet/usage.jsonl        v1 rows from cost.mjs, upgraded on read
// The signature comes from tools/command-family.ts (the same parser wait-audit uses), derived on read, so the
// shim stores the raw command and a better parser re-keys all history for free.
// Exit classes follow sysexits: 69 a precondition is missing (127 command not found counts too), 75 the job
// yielded (a game started) and can be retried, 137 killed for memory, anything else non-zero a real failure.
// Test: tools/compute-pool/v2-foundation.test.mjs.
import {
  appendFileSync, closeSync, constants as fsConstants, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync,
  writeFileSync, writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { signature } from "../command-family.ts";
import { computeStateDir } from "./state-dir.mjs";

const fleetDir = () => computeStateDir();
export const ledgerFile = () => process.env.COMPUTE_LEDGER_FILE || path.join(fleetDir(), "ledger.jsonl");
export const historyFile = () => {
  const v = process.env.CC_CMD_HISTORY;
  return v && v !== "off" ? v : path.join(fleetDir(), "cmd-history.jsonl");
};
export const usageFile = () => process.env.COMPUTE_USAGE_FILE || path.join(fleetDir(), "usage.jsonl");

export const EXIT_CLASSES = ["ok", "unavailable", "yielded", "oom", "failure"];

/** 0 ok, 69/127 unavailable (precondition missing), 75 yielded, 137 oom, else failure; null if unknown. */
export function exitClass(code) {
  if (code === null || code === undefined || Number.isNaN(Number(code))) return null;
  switch (Number(code)) {
    case 0: return "ok";
    case 69: case 127: return "unavailable";
    case 75: return "yielded";
    case 137: return "oom";
    default: return "failure";
  }
}

const repoCache = new Map();
/** The repo a directory belongs to; a git worktree maps back to its main checkout (same rule as the shim). */
export function repoOf(dir) {
  if (!dir) return null;
  if (repoCache.has(dir)) return repoCache.get(dir);
  let repo = null;
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    const git = path.join(d, ".git");
    let st = null;
    try { st = statSync(git); } catch {}
    if (st?.isDirectory()) { repo = d; break; }
    if (st?.isFile()) {
      const line = readFileSync(git, "utf8").trim();
      const w = line.indexOf("/.git/worktrees/");
      repo = line.startsWith("gitdir: ") && w > 8 ? path.normalize(line.slice(8, w)) : d;
      break;
    }
    if (path.dirname(d) === d) break;
  }
  repoCache.set(dir, repo);
  return repo;
}

// os.hostname() is a syscall and shim rows carry no host, so resolving it per row cost ~1.2 s on
// Windows over 24k rows. Resolve it once, lazily, and reuse it for every row this process builds.
let cachedHostname;
const localHostname = () => (cachedHostname ??= os.hostname().toLowerCase());
/** Test seam: forget the cached hostname so a counting mock can observe the lazy one-time lookup. */
export function _resetHostnameCacheForTest() {
  cachedHostname = undefined;
}

const num = (v) => (v === null || v === undefined || v === "" || Number.isNaN(Number(v)) ? null : Number(v));
const round = (v, d = 3) => (v === null ? null : Math.round(v * 10 ** d) / 10 ** d);

/** A v2 row from whatever a caller knows; missing numbers stay null, never 0, so averages aren't dragged down. */
export function makeRow(r) {
  const cmd = String(r.cmd ?? "").slice(0, 300);
  const exit = num(r.exit);
  const split = r.split
    ? { openMs: num(r.split.openMs), readyMs: num(r.split.readyMs), syncMs: num(r.split.syncMs), depsMs: num(r.split.depsMs), runMs: num(r.split.runMs), closeMs: num(r.split.closeMs) }
    : null;
  return {
    v: 2,
    id: r.id ?? null,
    ts: r.ts ?? new Date().toISOString(),
    src: r.src ?? "pool",
    place: r.place ?? "pc",
    host: r.host ?? localHostname(),
    repo: r.repo ?? (r.cwd ? repoOf(r.cwd) : null),
    sig: r.sig ?? (cmd ? signature(cmd) : null),
    cmd,
    need: r.need ?? null,
    split,
    wallMs: round(num(r.wallMs), 1),
    cpuUserS: round(num(r.cpuUserS)),
    cpuKernelS: round(num(r.cpuKernelS)),
    procs: num(r.procs),
    peakRamMb: round(num(r.peakRamMb), 1),
    peakVramMb: round(num(r.peakVramMb), 1),
    ioReadMb: round(num(r.ioReadMb)),
    ioWriteMb: round(num(r.ioWriteMb)),
    exit,
    exitClass: exitClass(exit),
  };
}

/** Problems that make a row unusable for prediction; [] when it is valid. */
export function validateRow(r) {
  const bad = [];
  if (!r || typeof r !== "object") return ["not an object"];
  if (r.v !== 2) bad.push("v must be 2");
  if (!r.ts || Number.isNaN(Date.parse(r.ts))) bad.push("ts is not a date");
  if (!r.place) bad.push("place missing");
  if (!r.sig) bad.push("sig missing");
  if (!(r.wallMs >= 0)) bad.push("wallMs must be >= 0");
  for (const k of ["cpuUserS", "cpuKernelS", "procs", "peakRamMb", "peakVramMb", "ioReadMb", "ioWriteMb"])
    if (r[k] !== null && r[k] !== undefined && !(r[k] >= 0)) bad.push(`${k} must be >= 0 or null`);
  if (r.split) {
    const parts = ["openMs", "readyMs", "syncMs", "depsMs", "runMs", "closeMs"].map((k) => r.split[k]).filter((v) => v != null);
    if (parts.some((v) => !(v >= 0))) bad.push("split parts must be >= 0");
    else if (r.wallMs >= 0 && parts.reduce((a, b) => a + b, 0) > r.wallMs * 1.05 + 50) bad.push("split adds up to more than wallMs");
  }
  if (r.exit !== null && r.exitClass !== exitClass(r.exit)) bad.push("exitClass does not match exit");
  return bad;
}

/** Appends a validated row; returns the row, or throws with what is wrong so a bad writer fails loudly in tests. */
export function appendLedger(row, file = ledgerFile()) {
  const r = row.v === 2 && row.exitClass !== undefined ? row : makeRow(row);
  const bad = validateRow(r);
  if (bad.length) throw new Error(`ledger row rejected: ${bad.join("; ")}`);
  mkdirSync(path.dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(r)}\n`);
  return r;
}

function readJsonl(file) {
  const rows = [];
  for (const f of [`${file}.1`, file]) {
    if (!existsSync(f)) continue;
    for (const line of readFileSync(f, "utf8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { rows.push(JSON.parse(line)); } catch {}
    }
  }
  return rows;
}

/** A v1 usage row (cost.mjs: {t,place,code,ms,cmd,need,host}) as v2; CPU, RAM and IO were never measured. `sigHint` is a precomputed signature (see readLedgerFiltered). */
export function upgradeV1(u, sigHint) {
  return makeRow({ id: u.id ?? null, ts: u.t, src: "usage-v1", place: u.place || "?", host: u.host, cmd: u.cmd, need: u.need, wallMs: u.ms, exit: u.code, sig: sigHint });
}

/** A Git Bash shim row as v2: it ran on this PC, in the job the shim measured. `sigHint` is a precomputed signature (see readLedgerFiltered). */
export function fromShim(h, sigHint) {
  return makeRow({
    ts: h.ts, src: h.src || "git-bash-shim", place: "pc", host: h.host, repo: h.repo ?? null, cmd: h.cmd,
    wallMs: h.wallMs, cpuUserS: h.userS, cpuKernelS: h.kernelS, procs: h.procs, peakRamMb: h.peakRamMb,
    ioReadMb: h.ioReadB == null ? null : h.ioReadB / 1048576, ioWriteMb: h.ioWriteB == null ? null : h.ioWriteB / 1048576, exit: h.exit, sig: sigHint,
  });
}

export function readCmdHistory(file = historyFile()) {
  // `.map(fromShim)` would pass (row, index) and the index would land in fromShim's sigHint slot.
  return readJsonl(file).filter((h) => h.cmd && h.src !== "compute-guard").map((h) => fromShim(h));
}

/** Every row from all three sources as v2, oldest first (a usage row whose job id is already in the ledger is dropped); rows that can't be keyed (no command) are dropped. */
export function readLedger({ ledger = ledgerFile(), history = historyFile(), usage = usageFile(), filter, sig, repo } = {}) {
  const f = filter ?? (sig !== undefined || repo !== undefined ? { sig, repo } : null);
  if (f) return readLedgerFiltered({ ledger, history, usage, sig: f.sig, repo: f.repo });
  const v2 = readJsonl(ledger).map((r) => (r.v === 2 ? r : upgradeV1(r)));
  // A pool job since v2 wrote both a ledger row and a usage row with one id; count it once.
  const seen = new Set(v2.map((r) => r.id).filter(Boolean));
  const rows = [
    ...v2,
    ...readCmdHistory(history),
    // gcp-up/gcp-down rows (`compute gcp record`) are VM rentals, not commands: they feed cost, not prediction.
    ...readJsonl(usage).filter((u) => (!u.id || !seen.has(u.id)) && !String(u.kind || "").startsWith("gcp-")).map((u) => upgradeV1(u)),
  ].filter((r) => validateRow(r).length === 0);
  return rows.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
}

const jsonlParts = (file) => [`${file}.1`, file];
const readText = (f) => (existsSync(f) ? readFileSync(f, "utf8") : null);

/**
 * The `readLedger` subset `historyFor` needs, by reading every source: valid v2 rows whose sig matches and whose repo
 * matches (repo unknown on the row always matches), in the same oldest-first order the unfiltered read gives. Each raw
 * line is judged on its stored sig / raw repo / cached command signature BEFORE any row is built or validated, and only
 * the matches are sorted. No raw-substring pre-filter: a JSON string escape (cargo) would make it drop rows the
 * unfiltered read matches. ~100-150 ms on the real files: historyRows answers from the index instead and uses this
 * only when the index can't be read or written.
 */
export function readLedgerFiltered({ ledger = ledgerFile(), history = historyFile(), usage = usageFile(), sig, repo } = {}) {
  const lines = function* (file) {
    for (const f of jsonlParts(file)) {
      const t = readText(f);
      if (t != null) for (const line of t.split(/\r?\n/)) if (line) yield line;
    }
  };
  const hasSig = sig !== undefined && sig !== null;
  const matchesRepo = repoMatcher(repo);
  const sigForCmd = sigCache();
  const out = [];
  const pushValid = (r) => {
    if (validateRow(r).length === 0) out.push(r);
  };
  // Pool ledger: v2 rows carry their sig (and are returned as stored); v1 rows are upgraded on read. Every pool id
  // feeds the usage dedupe below, matching the unfiltered read (which dedupes before it validates).
  const seen = new Set();
  for (const line of lines(ledger)) {
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (r.id) seen.add(r.id);
    if (r.v === 2) {
      if (hasSig && r.sig !== sig) continue;
      if (!matchesRepo(r.repo)) continue;
      pushValid(r);
    } else {
      let s;
      if (hasSig && (s = sigForCmd(r.cmd)) !== sig) continue;
      pushValid(upgradeV1(r, hasSig ? s : undefined));
    }
  }
  // Shim history: repo is stored on the row (null when the shim didn't know it), the sig is derived from cmd.
  for (const line of lines(history)) {
    let h;
    try { h = JSON.parse(line); } catch { continue; }
    if (!h.cmd) continue;
    if (!matchesRepo(h.repo ?? null)) continue;
    let s;
    if (h.src === "compute-guard") continue;
    if (hasSig && (s = sigForCmd(h.cmd)) !== sig) continue;
    pushValid(fromShim(h, hasSig ? s : undefined));
  }
  // v1 usage: never in a repo, sig derived from cmd; rows whose job id already reached the ledger, and gcp rental
  // rows, are dropped exactly as unfiltered.
  for (const line of lines(usage)) {
    let u;
    try { u = JSON.parse(line); } catch { continue; }
    if (u.id && seen.has(u.id)) continue;
    if (String(u.kind || "").startsWith("gcp-")) continue;
    let s;
    if (hasSig && (s = sigForCmd(u.cmd)) !== sig) continue;
    pushValid(upgradeV1(u, hasSig ? s : undefined));
  }
  return out.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
}

/** A command's signature, once per distinct (300-char) command string. */
function sigCache() {
  const cache = new Map();
  return (rawCmd) => {
    const cmd = String(rawCmd ?? "").slice(0, 300);
    let s = cache.get(cmd);
    if (s === undefined) cache.set(cmd, (s = cmd ? signature(cmd) : null));
    return s;
  };
}

/** historyFor's repo test (a row with no repo always matches), normalizing each distinct row repo once. */
function repoMatcher(repo) {
  const verdicts = new Map();
  const want = repo ? path.normalize(String(repo)).toLowerCase() : null;
  return (rowRepo) => {
    if (!repo || !rowRepo) return true;
    const key = String(rowRepo);
    let v = verdicts.get(key);
    if (v === undefined) verdicts.set(key, (v = path.normalize(key).toLowerCase() === want));
    return v;
  };
}

// ---- History index: one command's rows without parsing every ledger -------------------------------------------
//
// The sig of a shim row exists only once its command is parsed, so answering "the rows of this sig" from the sources
// means parsing all ~30k rows (~100-150 ms) for a few dozen. The index keeps each source row built, validated and
// keyed by sig, beside the ledger in history-index/:
//   <P>-<K>.json        {gen, j, why}: the live generation and journal for these source paths (P) and this code (K)
//   <P>-<K>-<id>/bXX    256 buckets of folded rows (XX: the first byte of the sig hash), a line per row:
//                       `<8-hex sig hash> [part, byte offset, row]`
//   <P>-<K>-<id>/jN     the journal: rows indexed since the last fold, and `~ {"parts":[...]}` checkpoints, each the
//                       size and file id each source part was indexed up to
// A read stats the six source parts (each file and its rotated `.1`), indexes only the bytes past the journal's last
// checkpoint, appends those rows and a new checkpoint to the journal in one write, and decodes only the lines that
// carry its sig hash. A row is keyed by (part, byte offset), so a row two jobs both appended counts once; a
// checkpoint is written after the rows it covers, in the same write, so two jobs reading at once lose no row. Once
// the journal passes 256 KB its rows are appended to their buckets and a fresh journal starts from the folding job's
// checkpoint. A source that shrank or was replaced (rotation), or an index file that is missing or unreadable,
// rebuilds a new generation from the sources; a change to this file or command-family.ts is a new K. Any other
// failure answers from readLedgerFiltered. A usage row is dropped when its job id is in the ledger: job.mjs writes the
// ledger row first, and a read stats usage before ledger, so a usage row it indexes has its ledger row in view.
// Test: tools/compute-pool/history-speed.test.mjs.

const STALE_GEN_MS = 60_000;
const UNUSED_KEY_MS = 864e5; // each code version (checkout) keeps its own ~9 MB index; one unused for a day goes
const indexLimits = { foldBytes: 256 * 1024 };
/** Test seam: fold the journal sooner. */
export const _indexLimitsForTest = indexLimits;

// Part numbers: 0 ledger.1, 1 ledger, 2 cmd-history.1, 3 cmd-history, 4 usage.1, 5 usage (the concat order of the full
// read, so (part, offset) is its stable sort order). Usage is statted first: see above.
const STAT_ORDER = [4, 5, 0, 1, 2, 3];
const ROW_KEYS = ["ts", "place", "repo", "sig", "wallMs", "cpuUserS", "cpuKernelS", "procs", "peakRamMb", "peakVramMb", "exitClass"];

const fnv1a = (s) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
};
const sigTag = (sig) => fnv1a(String(sig)).toString(16).padStart(8, "0");
const bucketName = (tag) => `b${tag.slice(0, 2)}`;
const ckLine = (parts) => `~ ${JSON.stringify({ parts })}\n`;

let codeKey;
/** Changes when the code that builds a row or a sig changes, so an index never outlives its builder. */
const indexCodeKey = () =>
  (codeKey ??= [new URL("../command-family.ts", import.meta.url), new URL(import.meta.url)].map((f) => sigTag(readFileSync(f, "utf8"))).join(""));

/** The index files for these source paths and this code. */
function indexLocation(files) {
  const parts = [files.ledger, files.history, files.usage].flatMap(jsonlParts).map((f) => path.resolve(f));
  const root = path.join(path.dirname(parts[1]), "history-index");
  const prefix = `${sigTag(JSON.stringify(parts))}-${indexCodeKey()}`;
  return { parts, root, prefix, curFile: path.join(root, `${prefix}.json`) };
}

/**
 * historyFor's rows: the valid rows of `sig` whose repo matches `repo`, oldest first, from the history index (see
 * above). Rows carry only what history reads: ts, place, repo, sig, wallMs, CPU-s, procs, peak RAM/VRAM, exitClass.
 */
export function historyRows({ ledger = ledgerFile(), history = historyFile(), usage = usageFile(), sig, repo } = {}) {
  const files = { ledger, history, usage };
  try {
    return readIndex(files, sig, repo);
  } catch {
    return readLedgerFiltered({ ...files, sig, repo });
  }
}

function readIndex(files, sig, repo) {
  const tag = sigTag(sig);
  const loc = indexLocation(files);
  const gen = openGen(loc, tag);
  const stats = statParts(loc.parts);
  if (!gen && stats.every((st) => !st)) return []; // no history yet: nothing to index
  if (!gen) return rebuild(loc, files, tag, sig, repo, "no readable index");
  if (!sameSources(gen.ck, stats)) return rebuild(loc, files, tag, sig, repo, "a source shrank or was replaced");
  const pass = indexTails(files, loc.parts, stats, gen.ck);
  let journalBytes = gen.journalBytes;
  if (pass.moved) {
    const add = pass.text + ckLine(pass.ck);
    appendExisting(gen.journal, add);
    journalBytes += Buffer.byteLength(add);
    if (journalBytes > indexLimits.foldBytes) fold(loc, gen, pass.ck);
  }
  return answer([...gen.entries, ...pass.entries], tag, sig, repo);
}

/** The live generation: its last checkpoint and every row line carrying `tag` (bucket and journal); null if unusable. */
function openGen(loc, tag) {
  let cur;
  try {
    cur = JSON.parse(readFileSync(loc.curFile, "utf8"));
  } catch {
    return null;
  }
  const dir = path.join(loc.root, cur.gen);
  const journal = path.join(dir, `j${cur.j}`);
  let jBuf, bBuf;
  try {
    jBuf = readFileSync(journal);
    bBuf = readFileSync(path.join(dir, bucketName(tag)));
  } catch {
    return null;
  }
  const entries = [];
  // Only whole lines (one another job is still writing has no newline yet), and only those starting with the tag are
  // decoded: a bucket can hold a busy hook command's thousands of rows.
  const needle = Buffer.from(`${tag} `);
  const take = (buf) => {
    const end = buf.lastIndexOf(10) + 1;
    for (let at = buf.indexOf(needle); at !== -1 && at < end; at = buf.indexOf(needle, at + 1)) {
      if (at === 0 || buf[at - 1] === 10) entries.push(buf.toString("utf8", at, buf.indexOf(10, at)));
    }
    return end;
  };
  take(bBuf);
  const jEnd = take(jBuf);
  // The last whole checkpoint. Any checkpoint is safe to resume from (its rows were written before it); one a little
  // behind another job's only means re-indexing rows that then count once.
  const at = jBuf.lastIndexOf("\n~ ", jEnd - 2);
  const start = at !== -1 ? at + 1 : jBuf[0] === 0x7e ? 0 : -1;
  if (start === -1 || jEnd === 0) return null;
  let ck;
  try {
    ck = JSON.parse(jBuf.toString("utf8", start + 2, jBuf.indexOf(10, start))).parts;
  } catch {
    return null;
  }
  return { cur, dir, journal, journalBytes: jBuf.length, ck, entries };
}

/** Per part, the checkpoint that reaches furthest. */
function newestParts(a, b) {
  if (!a) return b;
  return a.map((p, i) => (!p ? b[i] : !b[i] ? p : b[i].s > p.s ? b[i] : p));
}

function statParts(parts) {
  const stats = new Array(parts.length);
  for (const i of STAT_ORDER) stats[i] = statSync(parts[i], { throwIfNoEntry: false }) ?? null;
  return stats;
}

/** Each part still the file the checkpoint indexed, and no shorter (a rotation or truncation fails this). */
function sameSources(ck, stats) {
  return ck.length === stats.length && ck.every((c, i) => !c || (stats[i] ? stats[i].ino === c.i && stats[i].size >= c.s : c.s === 0));
}

/** Bytes [from, to) of a file, checked to be the file that was statted. */
function readRange(file, st, from) {
  const fd = openSync(file, "r");
  try {
    if (fstatSync(fd).ino !== st.ino) throw new Error(`${file} was replaced while it was read`);
    const buf = Buffer.allocUnsafe(st.size - from);
    let n = 0;
    while (n < buf.length) {
      const got = readSync(fd, buf, n, buf.length - n, from + n);
      if (got === 0) break;
      n += got;
    }
    return buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

/**
 * Indexes each part past its checkpoint (from 0 for a part the checkpoint lacks). Returns the row lines to append
 * (`text`, whole lines only), every row as an index line (`entries`, including an unterminated last line, which counts
 * for this answer and is indexed once it ends), and the checkpoint the appended lines reach (`ck`).
 */
function indexTails(files, parts, stats, ck0) {
  const sigOf = sigCache();
  const ids = new Set();
  const ledgerWhole = !ck0[0]?.s && !ck0[1]?.s;
  let ledgerBufs;
  // Is this job id in the pool ledger? Ids seen in this pass first, then a byte search of the ledger, checked by parse.
  const inLedger = (id) => {
    if (ids.has(id)) return true;
    if (ledgerWhole) return false;
    ledgerBufs ??= jsonlParts(files.ledger).map((f) => (existsSync(f) ? readFileSync(f) : null));
    const needle = Buffer.from(`"id":${JSON.stringify(id)}`);
    for (const buf of ledgerBufs) {
      for (let at = buf ? buf.indexOf(needle) : -1; at !== -1; at = buf.indexOf(needle, at + 1)) {
        const end = buf.indexOf(10, at);
        try {
          if (JSON.parse(buf.toString("utf8", buf.lastIndexOf(10, at) + 1, end === -1 ? buf.length : end)).id === id) return true;
        } catch {}
      }
    }
    return false;
  };
  const build = (part, o) => {
    if (!o || typeof o !== "object") return null;
    if (part < 2) {
      if (o.id) ids.add(o.id);
      return o.v === 2 ? o : upgradeV1(o, sigOf(o.cmd));
    }
    if (part < 4) return o.cmd && o.src !== "compute-guard" ? fromShim(o, sigOf(o.cmd)) : null;
    if ((o.id && inLedger(o.id)) || String(o.kind || "").startsWith("gcp-")) return null;
    return upgradeV1(o, sigOf(o.cmd));
  };
  const ck = ck0.map((c, i) => (stats[i] ? { i: stats[i].ino, s: c?.s ?? 0 } : null));
  const entries = [];
  let text = "";
  for (let part = 0; part < parts.length; part++) {
    const st = stats[part];
    const from = ck[part]?.s ?? 0;
    if (!st || st.size <= from) continue;
    const buf = readRange(parts[part], st, from);
    for (let s = 0; s < buf.length;) {
      let e = buf.indexOf(10, s);
      const whole = e !== -1;
      if (!whole) e = buf.length;
      if (e > s) {
        let row = null;
        try {
          row = build(part, JSON.parse(buf.toString("utf8", s, e)));
        } catch {}
        if (row && validateRow(row).length === 0) {
          const line = `${sigTag(row.sig)} ${JSON.stringify([part, from + s, Object.fromEntries(ROW_KEYS.map((k) => [k, row[k]]))])}`;
          entries.push(line);
          if (whole) text += `${line}\n`;
        }
      }
      if (!whole) break;
      s = e + 1;
      ck[part].s = from + s;
    }
  }
  const moved = ck.some((c, i) => c && c.s !== (ck0[i]?.s ?? 0));
  return { entries, text, ck, moved };
}

/** Appends to a file that must already exist (a generation removed under this job is an error, never a half index). */
function appendExisting(file, text) {
  const fd = openSync(file, fsConstants.O_WRONLY | fsConstants.O_APPEND);
  try {
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
}

/** The rows of `tag` among index lines, once per (part, offset), filtered by sig and repo, oldest first. */
function answer(lines, tag, sig, repo) {
  const matchesRepo = repoMatcher(repo);
  const seen = new Set();
  const rows = [];
  for (const line of lines) {
    if (!line.startsWith(tag)) continue;
    let e;
    try {
      e = JSON.parse(line.slice(9));
    } catch {
      continue;
    }
    const key = `${e[0]}:${e[1]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (e[2].sig === sig && matchesRepo(e[2].repo)) rows.push(e);
  }
  rows.sort((a, b) => Date.parse(a[2].ts) - Date.parse(b[2].ts) || a[0] - b[0] || a[1] - b[1]);
  return rows.map((e) => e[2]);
}

/** Moves the journal's rows into their buckets and starts the next journal from the newest checkpoint. */
function fold(loc, gen, ck) {
  const text = readFileSync(gen.journal, "utf8");
  const byBucket = new Map();
  for (const line of text.slice(0, text.lastIndexOf("\n") + 1).split("\n")) {
    if (line.length < 10 || line[8] !== " " || line.startsWith("~")) continue;
    const b = bucketName(line.slice(0, 8));
    let list = byBucket.get(b);
    if (!list) byBucket.set(b, (list = []));
    list.push(line);
  }
  for (const [b, lines] of byBucket) appendExisting(path.join(gen.dir, b), `${lines.join("\n")}\n`);
  const next = gen.cur.j + 1;
  try {
    writeFileSync(path.join(gen.dir, `j${next}`), ckLine(ck), { flag: "wx" });
  } catch (e) {
    if (e.code === "EEXIST") return; // another job folded this journal first
    throw e;
  }
  writeJsonAtomic(loc.curFile, { ...gen.cur, j: next });
}

/**
 * A new generation from every source byte (~300 ms on the real files); the answer comes from memory, so a failed write
 * only costs the next read. The pointer records why it was rebuilt.
 */
function rebuild(loc, files, tag, sig, repo, why) {
  const stats = statParts(loc.parts);
  const pass = indexTails(files, loc.parts, stats, stats.map(() => null));
  try {
    const gen = `${loc.prefix}-${process.pid.toString(36)}${Date.now().toString(36)}`;
    const dir = path.join(loc.root, gen);
    mkdirSync(dir, { recursive: true });
    const buckets = new Map(Array.from({ length: 256 }, (_, b) => [bucketName(b.toString(16).padStart(2, "0")), []]));
    for (const line of pass.text.split("\n")) if (line.length > 9) buckets.get(bucketName(line)).push(line);
    for (const [name, lines] of buckets) writeFileSync(path.join(dir, name), lines.length ? `${lines.join("\n")}\n` : "");
    writeFileSync(path.join(dir, "j0"), ckLine(pass.ck));
    writeJsonAtomic(loc.curFile, { gen, j: 0, why, at: new Date().toISOString() });
    removeStaleGens(loc, gen);
  } catch {}
  return answer(pass.entries, tag, sig, repo);
}

/**
 * Removes generations nothing points at (older than a minute, so a rebuild in flight keeps its own), and the
 * generations of code keys whose journal has not moved for a day.
 */
function removeStaleGens(loc, live) {
  const pathsKey = loc.prefix.split("-")[0];
  const now = Date.now();
  const names = readdirSync(loc.root);
  const pointed = new Set([live]);
  for (const name of names) {
    if (!name.startsWith(`${pathsKey}-`) || !name.endsWith(".json") || name === path.basename(loc.curFile)) continue;
    const file = path.join(loc.root, name);
    try {
      const cur = JSON.parse(readFileSync(file, "utf8"));
      if (now - statSync(path.join(loc.root, cur.gen, `j${cur.j}`)).mtimeMs < UNUSED_KEY_MS) pointed.add(cur.gen);
      else rmSync(file, { force: true });
    } catch {
      rmSync(file, { force: true });
    }
  }
  for (const name of names) {
    if (!name.startsWith(`${pathsKey}-`) || name.endsWith(".json") || name.endsWith(".tmp") || pointed.has(name)) continue;
    const dir = path.join(loc.root, name);
    try {
      if (now - statSync(dir).mtimeMs > STALE_GEN_MS) rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(value));
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Test seam: the live generation's checkpoint and the (part, offset) of every row it holds, read without catching up. */
export function _historyIndexForTest(files) {
  const loc = indexLocation(files);
  const cur = JSON.parse(readFileSync(loc.curFile, "utf8"));
  const dir = path.join(loc.root, cur.gen);
  let ck = null;
  const rows = new Set();
  for (const name of readdirSync(dir)) {
    if (!name.startsWith("b") && name !== `j${cur.j}`) continue;
    const text = readFileSync(path.join(dir, name), "utf8");
    for (const line of text.slice(0, text.lastIndexOf("\n") + 1).split("\n")) {
      if (line.startsWith("~ ")) ck = newestParts(ck, JSON.parse(line.slice(2)).parts);
      else if (line.length > 9) {
        const e = JSON.parse(line.slice(9));
        rows.add(`${e[0]}:${e[1]}`);
      }
    }
  }
  return { ck, rows, dir, loc };
}

/** Where a place sits for prediction: pc, vps, fleet, colab, gcp, boat (the part before ":"). */
export const placeClass = (place) => String(place || "?").split(":")[0];

const pct = (xs, p) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
};
const median = (xs) => pct(xs, 0.5);

/**
 * History per (repo, sig, place class): runs, wall p50/p90, CPU-s p50, parallelism P = CPU-s / wall-s
 * (the L5 speed model's P), processes spawned per second, peak RAM p90 and how runs ended.
 * Only ok runs feed the timing numbers, so a command that fails fast doesn't look cheap.
 */
/** How long a start failure counts against a place: past it, the place is tried again (its box or PATH may be fixed). */
export const START_FAIL_WINDOW_MS = 6 * 3600_000;
/** A run that never got going: command not found / not executable, or a precondition (exit 69) that failed inside 5 s. */
const startFailed = (r) => r.exitClass === "unavailable" && (r.exit === 127 || r.exit === 126 || ((r.split?.runMs ?? r.wallMs) ?? 0) < 5000);

export function summarize(rows, { since = 0, now = Date.now() } = {}) {
  const groups = new Map();
  for (const r of rows) {
    if (Date.parse(r.ts) < since) continue;
    const key = `${r.repo ?? "-"}\u0000${r.sig}\u0000${placeClass(r.place)}`;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { repo: r.repo ?? null, sig: r.sig, place: placeClass(r.place), rows: [] }));
    g.rows.push(r);
  }
  return [...groups.values()].map(({ rows: rs, ...g }) => {
    const ok = rs.filter((r) => r.exitClass === "ok");
    const wall = ok.map((r) => r.wallMs);
    const withCpu = ok.filter((r) => r.cpuUserS !== null && r.wallMs > 0);
    const cpu = withCpu.map((r) => r.cpuUserS + (r.cpuKernelS ?? 0));
    const exits = Object.fromEntries(EXIT_CLASSES.map((c) => [c, rs.filter((r) => r.exitClass === c).length]));
    // Start failures in a row since the last run that got going, inside the window. All-time "never ran ok" refused a
    // command at every place forever: a refused command never runs, so it never earns the ok that would clear it
    // (vp test run, 2026-12-21: refused everywhere after exit-127 runs from one scratch checkout).
    let startFails = 0;
    for (const r of [...rs].sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts))) {
      if (now - Date.parse(r.ts) > START_FAIL_WINDOW_MS || !startFailed(r)) break;
      startFails++;
    }
    return {
      ...g,
      n: rs.length,
      wallMsP50: median(wall),
      wallMsP90: pct(wall, 0.9),
      cpuSP50: round(median(cpu)),
      // Over the command's own run time when the row has it: a remote job's wall also holds its open and sync, where
      // the command used no CPU (a 3.5 s, 4.7 CPU-s build in a 19.5 s job is 1.3 cores, not 0.2).
      parallelism: round(median(withCpu.map((r) => (r.cpuUserS + (r.cpuKernelS ?? 0)) / ((r.split?.runMs > 0 ? r.split.runMs : r.wallMs) / 1000))), 2),
      spawnPerS: round(median(withCpu.filter((r) => r.procs !== null).map((r) => r.procs / (r.wallMs / 1000))), 1),
      peakRamMbP90: pct(ok.map((r) => r.peakRamMb).filter((v) => v !== null), 0.9),
      peakVramMbP90: pct(ok.map((r) => r.peakVramMb).filter((v) => v !== null), 0.9),
      exits,
      startFails,
    };
  }).sort((a, b) => b.n - a.n);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const json = process.argv.includes("--json");
  const top = summarize(readLedger()).slice(0, 25);
  if (json) console.log(JSON.stringify(top, null, 1));
  else for (const s of top)
    console.log(`${String(s.n).padStart(4)}  ${s.place.padEnd(5)} p50 ${String(s.wallMsP50 ?? "-").padStart(8)} ms  P ${String(s.parallelism ?? "-").padStart(5)}  ${s.sig}  (${s.repo ?? "-"})`);
}
