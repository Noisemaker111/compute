// A remote job's output when nobody was attached to take it: a run bundle (its log, exit, pack lines, kept note and
// packed outputs as one tar.gz) kept where `compute collect <id>` finds it from anywhere.
//   - On the Fleet Hub (compute-fleet/worker/runs.ts, 14 days): a place that goes with its job uploads its run dir with
//     a per-job token before it goes (remote.mjs upload), and a compute-daemon that collected a job whose owner died
//     uploads its copy with the owner's credentials (owner-watch.mjs).
//   - In this machine's state dir, collected/<id>/: what this machine's compute-daemon collected.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { serviceTokenHeaders } from "./hub.mjs";
import { extractOutputs } from "./remote.mjs";
import { jobLogFile } from "./live.mjs";
import { statePath } from "./state-dir.mjs";
import { tarEntries } from "./workspace.mjs";

/** A job id as job.mjs makes them; nothing else names a run dir, a bundle or a hub key. */
export const JOB_ID = /^cj-[a-z0-9]{4,32}$/;
/** The files a run bundle may carry, in its run dir's names. */
export const BUNDLE_FILES = ["out.log", "err.log", "exit", "pack.log", "kept", "out.tgz", "meta.json"];

export const collectedDir = (id, root = statePath("collected")) => path.join(root, id);

/** The bundle of a run dir: its BUNDLE_FILES that exist, as a tar.gz. */
export function bundleOf(dir) {
  const entries = BUNDLE_FILES.filter((n) => existsSync(path.join(dir, n))).map((n) => ({ path: n, data: readFileSync(path.join(dir, n)) }));
  return gzipSync(tarEntries(entries));
}

const hubBase = (cfg) => cfg.hubUrl.replace(/\/$/, "");
const ownerHeaders = (cfg) => ({ ...serviceTokenHeaders(cfg), Authorization: `Bearer ${cfg.adminToken}` });

/** A token that lets one job's place upload that job's bundle and nothing else: { url, token }. */
export async function runUploadToken(cfg, id, { fetchImpl = fetch } = {}) {
  if (!JOB_ID.test(id)) throw new Error(`not a job id: ${id}`);
  const res = await fetchImpl(`${hubBase(cfg)}/api/runs/${id}/token`, { method: "POST", headers: ownerHeaders(cfg), signal: AbortSignal.timeout(8000) });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.token) throw new Error(`hub /api/runs/${id}/token: HTTP ${res.status} ${body?.error ?? ""}`.trim());
  return { url: `${hubBase(cfg)}${body.uploadPath}`, token: body.token };
}

/** Stores a bundle on the hub with the owner's credentials (a daemon that collected it). */
export async function putRunBundle(cfg, id, bundle, { fetchImpl = fetch } = {}) {
  if (!JOB_ID.test(id)) throw new Error(`not a job id: ${id}`);
  const res = await fetchImpl(`${hubBase(cfg)}/api/run-upload/${id}`, { method: "PUT", headers: { ...ownerHeaders(cfg), "Content-Type": "application/gzip" }, body: bundle });
  if (!res.ok) throw new Error(`hub /api/run-upload/${id}: HTTP ${res.status} ${(await res.text().catch(() => "")).slice(0, 160)}`);
}

/** The hub's bundle of a job, or null when it has none. */
export async function fetchRunBundle(cfg, id, { fetchImpl = fetch } = {}) {
  if (!JOB_ID.test(id)) throw new Error(`not a job id: ${id}`);
  const res = await fetchImpl(`${hubBase(cfg)}/api/runs/${id}`, { headers: ownerHeaders(cfg) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`hub /api/runs/${id}: HTTP ${res.status} ${(await res.text().catch(() => "")).slice(0, 160)}`);
  return Buffer.from(await res.arrayBuffer());
}

/** The exit line of a run dir or bundle ("rc outBytes ..."): the command's exit code, or null when there is none. */
export function exitCodeOf(dir) {
  try {
    const n = Number(readFileSync(path.join(dir, "exit"), "utf8").trim().split(/\s+/)[0]);
    return Number.isInteger(n) ? n : null;
  } catch {
    return null;
  }
}

/**
 * `compute collect <id>`: a job's log, exit and outputs from wherever they were kept: this machine's collected/<id>
 * (its compute-daemon took them when the job's owner died), else the Fleet Hub. The log goes to out/err, --out files
 * and changed files unpack into `to` (default collected/<id>/files). Returns { code, from, files, dir } or { missing }.
 */
export async function collectRun(id, { to = null, cfg = null, out = (l) => process.stdout.write(`${l}\n`), err = (l) => process.stderr.write(`${l}\n`), root = statePath("collected"), fetchImpl = fetch } = {}) {
  if (!JOB_ID.test(id)) throw new Error(`not a job id: ${id} (ids look like cj-1a2b3c)`);
  const dir = collectedDir(id, root);
  let from = null;
  if (existsSync(path.join(dir, "exit")) || existsSync(path.join(dir, "out.log"))) from = `this machine (${dir})`;
  else if (cfg) {
    const bundle = await fetchRunBundle(cfg, id, { fetchImpl });
    if (bundle) {
      mkdirSync(dir, { recursive: true });
      await extractOutputs(bundle, dir);
      from = "the Fleet Hub";
    }
  }
  if (!from && existsSync(jobLogFile(id))) {
    return { missing: "no recovery bundle for " + id + ". Read its local log with compute tail " + id + " and exit status with compute why " + id };
  }
  if (!from) return { missing: cfg ? "not on this machine and not on the Fleet Hub" : "not on this machine, and no Fleet Hub is configured (~/.compute-fleet/hub.json)" };
  for (const [name, sink] of [["out.log", out], ["err.log", err], ["pack.log", err]]) {
    const f = path.join(dir, name);
    if (!existsSync(f)) continue;
    const text = readFileSync(f, "utf8");
    for (const l of text.replace(/\n$/, "").split("\n")) if (text) sink(l);
  }
  let files = [];
  const tgz = path.join(dir, "out.tgz");
  const dest = to ?? path.join(dir, "files");
  if (existsSync(tgz)) {
    mkdirSync(dest, { recursive: true });
    files = await extractOutputs(readFileSync(tgz), dest);
  }
  const kept = existsSync(path.join(dir, "kept")) ? readFileSync(path.join(dir, "kept"), "utf8").trim() : null;
  let meta = null;
  try {
    meta = JSON.parse(readFileSync(path.join(dir, "meta.json"), "utf8"));
  } catch {}
  return { code: exitCodeOf(dir), from, files, dest: files.length ? dest : null, kept, meta, dir };
}

/** Writes what a collect brought back into collected/<id>: the run dir's layout, so a bundle of it reads the same. */
export function saveCollected(id, { outLines, errLines, code, outTgz, kept, meta }, root = statePath("collected")) {
  const dir = collectedDir(id, root);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "out.log"), outLines.length ? `${outLines.join("\n")}\n` : "");
  writeFileSync(path.join(dir, "err.log"), errLines.length ? `${errLines.join("\n")}\n` : "");
  if (code != null) writeFileSync(path.join(dir, "exit"), `${code} ${outTgz?.length ?? 0}\n`);
  if (outTgz?.length) writeFileSync(path.join(dir, "out.tgz"), outTgz);
  if (kept) writeFileSync(path.join(dir, "kept"), `${kept}\n`);
  writeFileSync(path.join(dir, "meta.json"), `${JSON.stringify(meta)}\n`);
  return dir;
}

/** Ids this machine holds collected output for. */
export function listCollected(root = statePath("collected")) {
  try {
    return readdirSync(root).filter((n) => JOB_ID.test(n));
  } catch {
    return [];
  }
}
