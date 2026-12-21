// guard-files — fails when the T3 guard's logs outgrow their cap.
//
//   node tools/compute-pool/guard-files.mjs [--dir <guard dir>] [--json]
//
// compute-supervise rotates telemetry.jsonl and work-cap.jsonl at 32 MB and keeps 3 old files (rotating_log.rs), so no
// log in ~/.compute-fleet/main-t3-guard should pass 40 MB and the folder should stay under 256 MB. 2026-12-21: the guard
// wrote every process every second to one never-rotated file, 1.24 GB and growing ~1.2 GB a day.
import { readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const FILE_CAP_MB = 40;
export const DIR_CAP_MB = 256;

/** Verdict over [{name, mb}] for the guard folder. */
export function judgeGuardFiles(files, { fileCapMb = FILE_CAP_MB, dirCapMb = DIR_CAP_MB } = {}) {
  const problems = [];
  const logs = files.filter((f) => /\.jsonl(\.\d+)?$/.test(f.name));
  for (const f of logs) if (f.mb > fileCapMb) problems.push(`${f.name} is ${Math.round(f.mb)} MB (cap ${fileCapMb} MB): it is not rotating`);
  const total = files.reduce((s, f) => s + f.mb, 0);
  if (total > dirCapMb) problems.push(`the guard folder holds ${Math.round(total)} MB (cap ${dirCapMb} MB)`);
  return { ok: problems.length === 0, problems, totalMb: Math.round(total * 10) / 10, largest: logs.sort((a, b) => b.mb - a.mb)[0] ?? null };
}

export function readGuardFiles(dir = path.join(os.homedir(), ".compute-fleet", "main-t3-guard")) {
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {}
  const files = names.flatMap((name) => {
    try {
      const st = statSync(path.join(dir, name));
      return st.isFile() ? [{ name, mb: st.size / 2 ** 20 }] : [];
    } catch {
      return [];
    }
  });
  return judgeGuardFiles(files);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const i = process.argv.indexOf("--dir");
  const v = readGuardFiles(i > 0 ? process.argv[i + 1] : undefined);
  if (process.argv.includes("--json")) console.log(JSON.stringify(v));
  else if (v.ok) console.log(`guard logs ok: ${v.totalMb} MB in the guard folder, largest ${v.largest?.name ?? "-"} ${Math.round((v.largest?.mb ?? 0) * 10) / 10} MB`);
  else console.log(`guard logs FAILING:\n  - ${v.problems.join("\n  - ")}`);
  process.exitCode = v.ok ? 0 : 1;
}
