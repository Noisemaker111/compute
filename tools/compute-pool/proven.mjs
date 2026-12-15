// Which commands are proven to give the same result off the local PC (~/.compute-fleet/remote-proven.json), written by `compute prove-remote` and read by the PreToolUse hook (hook.ts) before it moves a command.
//
// A command is proven for one repo once it exited 0 both here and in the cloud on two separate proofs. Only plain,
// side-effect-free commands can be proven: anything that deploys, pushes, publishes, deletes or reaches another machine
// is refused (UNSAFE), so the hook never moves it whatever the file says.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { statePath } from "./state-dir.mjs";

export const provenFile = () => process.env.COMPUTE_PROVEN_FILE || statePath("remote-proven.json");
export const PROVEN_MATCHES = 2;

/** Commands never moved or proven: they change something outside the working tree, or need this machine. */
export const UNSAFE =
  /(?<!--)\b(deploy|publish|release|push|upload|login|logout|ssh|scp|rsync|curl|wget|kubectl|terraform|docker|podman|gh|git\s+(?:commit|push|reset|checkout|switch|rebase|merge|clean|stash|tag)|rm|del|rmdir|mv|sudo|shutdown|reboot|taskkill|kill|pkill|compute|watch-run|browse|start|open|explorer|code|cursor)\b|--watch\b|\b(?:dev|serve|preview)\b/i;

const keyOf = (repo, sig) => `${String(repo ?? "").toLowerCase()}\u0000${sig}`;

export function readProven(file = provenFile()) {
  try {
    const j = JSON.parse(readFileSync(file, "utf8"));
    return j && typeof j.entries === "object" ? j : { entries: {} };
  } catch {
    return { entries: {} };
  }
}

/** The entry for this command in this repo when it is proven (2+ matching proofs), else null. */
export function provenEntry(all, repo, sig) {
  const e = all?.entries?.[keyOf(repo, sig)];
  return e && e.matches >= PROVEN_MATCHES ? e : null;
}

/** Record one proof: a match (both runs exited 0) adds one, a mismatch resets the count to 0. */
export function recordProof({ repo, sig, match, here, cloud }, file = provenFile()) {
  const all = readProven(file);
  const k = keyOf(repo, sig);
  const prev = all.entries[k] ?? { sig, repo: repo ?? null, matches: 0 };
  const e = { ...prev, matches: match ? prev.matches + 1 : 0, lastAt: new Date().toISOString(), last: { here, cloud } };
  all.entries[k] = e;
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(all, null, 1)}\n`);
  renameSync(tmp, file);
  return e;
}
