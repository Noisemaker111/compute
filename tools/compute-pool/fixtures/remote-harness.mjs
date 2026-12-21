// Shared by remote.tests.mjs and remote-differential.test.mjs: a throwaway git repo, one pool job through a real bash
// (the current remoteScript or the oracle), and what the client got back in a form two scripts can be compared on.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { extractOutputs, runOverSsh } from "../remote.mjs";
import { rmTree } from "./settle.mjs";

export const gitBash = process.platform === "win32" ? path.join(process.env.ProgramFiles || "C:\\Program Files", "Git", "bin", "bash.exe") : "bash";
// Slots need flock, which every Linux place has (Git Bash has none, so there a job gets a fresh dir as before): the
// slot tests' premise is os=linux,cmd:flock,cmd:setsid.
export const sh = (p) => (process.platform === "win32" ? p.replace(/\\/g, "/") : p);
// Waits for the after-exit cleanup of every job that used the folder (2026-12-12: a plain rmSync here raced the
// second job's cleanup, ENOTEMPTY in about 1 pool run in 4).
export const rm = (...ds) => ds.forEach((d) => rmTree(d));

export function makeRepo(files, branch = "feat/x") {
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-repo-"));
  const git = (...a) => execFileSync("git", ["-C", dir, "-c", "user.email=t@t", "-c", "user.name=t", ...a], { stdio: "ignore" });
  execFileSync("git", ["init", "-q", "-b", branch, dir]);
  git("config", "core.autocrlf", "false");
  git("remote", "add", "origin", "https://example.test/o/r.git");
  write(dir, files);
  git("add", "-A");
  git("commit", "-qm", "base");
  return { dir, git };
}

export function write(dir, files) {
  for (const [p, body] of Object.entries(files)) {
    const f = path.join(dir, p);
    if (body === null) rmSync(f, { force: true });
    else {
      mkdirSync(path.dirname(f), { recursive: true });
      writeFileSync(f, body);
    }
  }
}

/**
 * One job through `script` (the current remoteScript or the oracle) and a real bash; output split as the client sees
 * it. `ws` null: a job without a workspace (a fresh dir). `base`: where fresh dirs go (default <cache>/jobs).
 * `prefix`: bash run before the script (fault injection). `env`, `limits`: as a pool job gets them.
 */
export async function run(script, ws, cmd, { cache, base = `${cache}/jobs`, outs = [], nonce = "n0", transport = [gitBash, "-c"], prefix = "", env = process.env, limits = null, endHost = "", startAck = false, inputs = null } = {}) {
  const id = `cj-t${process.pid}${Math.random().toString(36).slice(2, 8)}`;
  const body = script({
    id, nonce, tarBytes: ws?.tgz.length ?? 0, cmd, rel: ws?.rel ?? "", outs, limits, endHost, startAck, inputs,
    git: ws && { key: ws.key, head: ws.head, branch: ws.branch, origin: ws.origin, user: ws.user, deleted: ws.deleted },
    base: sh(base), cache: sh(cache),
  });
  const out = [];
  const err = [];
  const r = await runOverSsh({
    id, sshArgs: [], script: `command -v setsid >/dev/null || setsid() { "$@"; }\n${prefix}\n${body}`,
    tgz: inputs?.tgz ? Buffer.concat([ws.tgz, inputs.tgz]) : ws?.tgz, env,
    out: (l) => out.push(l), err: (l) => err.push(l), onNeed: (tips) => ws.packFor(tips).pack, transport,
  });
  return { id, code: r.code, out, err, outTgz: r.outTgz, lost: r.lost, poolFailure: r.poolFailure, runDir: r.runDir };
}

export function readdirIf(d) {
  try {
    return readdirSync(d);
  } catch {
    return [];
  }
}

/** What the client got, in a form two scripts can be compared on: exit code, lines, and every returned file's bytes. */
export async function returned(r) {
  const files = {};
  let manifest = [];
  if (r.outTgz?.length) {
    const dest = mkdtempSync(path.join(os.tmpdir(), "compute-back-"));
    try {
      for (const f of await extractOutputs(r.outTgz, dest)) {
        const body = readFileSync(path.join(dest, f));
        if (f === ".cw-auto.manifest") manifest = body.toString("utf8").split("\n").filter(Boolean).sort();
        else files[f] = createHash("sha256").update(body).digest("hex");
      }
    } finally {
      rm(dest);
    }
  }
  // Timings and the checkout line (it names the slot) differ by design, and the old script never said what it left
  // behind (git-ignored paths, package installs not kept); everything else must match.
  const err = r.err.filter((l) => !/^compute: (git: checked out|git: stored|deps: |\d+ git-ignored path|\d+ package install\(s\) the job made)/.test(l)).map((l) => l.replace(/; kept on this place in \S+ for 14 days/, ""));
  return { code: r.code, out: r.out, err, files, manifest };
}

export const BASE = {
  ".gitignore": "target/\n*.log\nnode_modules/\n",
  "a.txt": "a\n", "b.txt": "b\n", "keep.txt": "k\n", "sp ace.txt": "same\n", "ünï.txt": "u\n", "run.sh": "echo hi\n", "sub/c.txt": "c\n",
};
