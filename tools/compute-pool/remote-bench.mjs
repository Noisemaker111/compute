#!/usr/bin/env node
// Times the remote half of a pool job (receive, checkout, deps, change detection, return, cleanup) on the machine it
// runs on, through the real remoteScript and runOverSsh with a local bash as the transport: no network in the number.
//
//   node tools/compute-pool/remote-bench.mjs --store <bare repo> [--head <sha>] [--changed 3] [--runs 5] [--parallel 1]
//     [--cmd true] [--deps <dir>] [--oracle] [--json]
//
// The store is copied into a temp cache first (the "fresh clone"), so the real cache is never written; --deps points
// the temp cache at an existing deps cache so a package.json repo links instead of installing. Each run sends a tar of
// --changed tracked files (each with a line appended) plus one new file, like a real job with uncommitted edits.
// --oracle times remote-oracle.mjs (fresh checkout per job, before working-copy slots) through the same harness, with
// the same phase stamps added at the same places.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { remoteScript as currentScript, runOverSsh } from "./remote.mjs";
import { remoteScript as oracleScript } from "./fixtures/remote-oracle.mjs";
import { tarEntries } from "./workspace.mjs";

function args(argv) {
  const o = { changed: 3, runs: 5, parallel: 1, cmd: "true", json: false, oracle: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json" || a === "--oracle") o[a.slice(2)] = true;
    else if (a.startsWith("--")) o[a.slice(2)] = argv[++i];
  }
  for (const k of ["changed", "runs", "parallel"]) o[k] = Number(o[k]);
  return o;
}

const git = (gitDir, ...a) => execFileSync("git", [`--git-dir=${gitDir}`, ...a], { encoding: "buffer", maxBuffer: 1 << 30 });

const STAMP_FNS = [
  "TR=1; PH=; LAST=${EPOCHREALTIME//[.,]/}",
  'st() { local now=${EPOCHREALTIME//[.,]/}; PH+=" $1=$(( (now - LAST) / 100 ))"; LAST=$now; }',
];

/** The oracle with the current script's phase stamps added at the same places (stamps only, its logic untouched). */
export function stampOracle(script) {
  const out = [];
  for (const l of script.split("\n")) {
    const before = (name) => out.push(`st ${name}`);
    if (l.startsWith("printf '\\n%s %d %d")) out.push('echo "compute: remote phases (0.1 ms):$PH" >&2');
    if (l.startsWith("cd ") && l.includes("mkdir -p")) before("index0");
    if (l === "OUTN=0") before("unblock");
    if (l.startsWith('[ -s "$TAR" ]')) before("changed");
    out.push(l);
    if (l === "exec 3<&0") out.push(...STAMP_FNS);
    if (l === "NEED=0") out.push("st boot");
    if (l.startsWith("if [ ") && l.includes("head -c")) out.push("st recv");
    if (l.startsWith('  echo "compute: git: checked out')) out.push("st checkout");
    if (l.startsWith("printf '%s\\n' \"__CW_")) out.push("st untar");
    if (l.startsWith("dep_ms=")) out.push("st deps");
    if (l.startsWith("cmd_ms=")) out.push("st cmd");
    if (l.startsWith('[ -s "$TAR" ]')) out.push("st gzip");
  }
  return out.join("\n");
}

export async function benchOnce({ cache, key, head, tgz, cmd, back = true, oracle = false }) {
  const id = `cj-b${randomBytes(4).toString("hex")}`;
  const nonce = randomBytes(6).toString("hex");
  const opts = { id, nonce, tarBytes: tgz.length, cmd, back, git: { key, head, branch: "main", deleted: [] }, base: `${cache}/jobs`, cache, trace: true };
  const script = oracle ? stampOracle(oracleScript(opts)) : currentScript(opts);
  const lines = [];
  let phases = null;
  let phasesAt = null;
  const t0 = performance.now();
  let syncedAt = null;
  const r = await runOverSsh({
    id, sshArgs: [], script, tgz, env: process.env, transport: ["bash", "-c"], mux: false,
    out: (l) => lines.push(l),
    err: (l) => {
      const m = /^compute: remote phases \(0\.1 ms\):(.*)$/.exec(l);
      if (m) {
        phasesAt = performance.now();
        phases = Object.fromEntries(m[1].trim().split(/\s+/).map((kv) => kv.split("=")).map(([k, v]) => [k, Number(v) / 10]));
      } else lines.push(l);
    },
    onSynced: () => (syncedAt = performance.now()),
  });
  const end = performance.now();
  if (r.code !== 0) throw new Error(`bench job exited ${r.code}: ${lines.slice(-10).join("\n")}`);
  return { totalMs: end - t0, syncMs: syncedAt - t0, cleanupMs: phasesAt ? end - phasesAt : null, phases, backBytes: r.outTgz?.length ?? 0 };
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor((s.length - 1) / 2)] : null;
};
const ls = (d) => {
  try {
    return readdirSync(d);
  } catch {
    return [];
  }
};

async function main() {
  const o = args(process.argv.slice(2));
  if (!o.store) throw new Error("--store <bare repo> is required");
  const tmp = mkdtempSync(path.join(os.tmpdir(), "cw-bench-"));
  try {
    const key = path.basename(o.store).replace(/\.git$/, "");
    const cache = path.join(tmp, "cache");
    mkdirSync(path.join(cache, "git"), { recursive: true });
    cpSync(o.store, path.join(cache, "git", `${key}.git`), { recursive: true });
    if (o.deps) symlinkSync(o.deps, path.join(cache, "deps"));
    const store = path.join(cache, "git", `${key}.git`);
    const head = o.head ?? git(store, "for-each-ref", "--sort=-committerdate", "--count=1", "--format=%(objectname)", "refs/cw/").toString().trim();
    const tree = git(store, "ls-tree", "-r", "-l", head).toString().trim().split("\n").map((l) => {
      const [meta, p] = l.split("\t");
      const [mode, type, , size] = meta.split(/\s+/);
      return { mode, type, size: Number(size), path: p };
    });
    const picks = tree.filter((e) => e.type === "blob" && e.mode === "100644" && e.size > 0 && e.size < 200_000).slice(0, o.changed);
    const entries = picks.map((e) => ({ path: e.path, data: Buffer.concat([git(store, "cat-file", "blob", `${head}:${e.path}`), Buffer.from("\n// bench edit\n")]) }));
    entries.push({ path: "cw-bench-new.txt", data: Buffer.from("new file\n") });
    const tgz = gzipSync(tarEntries(entries));
    const one = () => benchOnce({ cache, key, head, tgz, cmd: o.cmd, oracle: o.oracle });
    const runs = [];
    const wt = path.join(cache, "wt", key);
    // Cleanup runs after each job returns: wait on the slots' own locks until it is done.
    const settle = () => {
      for (const f of ls(wt).filter((f) => f.endsWith(".lock"))) execFileSync("flock", [path.join(wt, f), "true"]);
    };
    // The first job makes a slot (a full checkout, what every job paid before).
    const first = await one();
    // Then as many slots as the measured rounds use, cleaned in a later second than their checkout: git rehashes a file
    // written in the same second as its index ("racily clean"), which a slot in use for more than a second never is.
    for (let w = 0; w < 2; w++) {
      settle();
      const sec = Math.ceil(Date.now() / 1000) * 1000;
      while (Date.now() <= sec) await new Promise((r) => setImmediate(r));
      await Promise.all(Array.from({ length: o.parallel + 1 }, one));
    }
    settle();
    for (let i = 0; i < o.runs; i++) runs.push(...(await Promise.all(Array.from({ length: o.parallel }, one))));
    settle();
    const leftover = ls(path.join(cache, "jobs")).filter((f) => !f.endsWith(".lock")).length;
    const slots = ls(wt).filter((f) => f.endsWith(".state")).map((f) => readFileSync(path.join(wt, f), "utf8").trim().split(" ")[0]);
    const names = [...new Set(runs.flatMap((r) => Object.keys(r.phases ?? {})))];
    const summary = {
      repo: key, script: o.oracle ? "oracle" : "current", files: tree.length, bytes: tree.reduce((s, e) => s + (e.size || 0), 0), changed: o.changed, runs: runs.length, parallel: o.parallel,
      firstMs: first.totalMs, totalMs: median(runs.map((r) => r.totalMs)), syncMs: median(runs.map((r) => r.syncMs)), cleanupMs: median(runs.map((r) => r.cleanupMs)),
      phases: Object.fromEntries(names.map((n) => [n, median(runs.map((r) => r.phases?.[n] ?? 0))])),
      leftoverJobDirs: leftover, slots,
    };
    if (o.json) console.log(JSON.stringify(summary));
    else {
      console.log(`${key} (${summary.script}): ${summary.files} files, ${(summary.bytes / 1e6).toFixed(1)} MB, ${o.changed} changed, ${runs.length} runs x${o.parallel}`);
      console.log(`  first job ${summary.firstMs.toFixed(1)} ms; then median ${summary.totalMs.toFixed(1)} ms (sync ${summary.syncMs.toFixed(1)}, after EXIT ${summary.cleanupMs?.toFixed(1)}), job dirs left ${leftover}, slots [${slots.join(" ")}]`);
      console.log(`  ${Object.entries(summary.phases).map(([k, v]) => `${k} ${v.toFixed(1)}`).join(", ")}`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e.stack || e.message);
    process.exit(1);
  });
}
