// The remote half of a pool job through a real bash (the same script ssh runs): working-copy slots against the old
// fresh-checkout script (remote-oracle.mjs) byte for byte, slots never shared or left dirty, a SIGKILLed session
// still cleaned up and its command stopped, and what killed jobs left behind pruned.
import "./test-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AUTO_BACK_MAX_FILES, applyOutputs, extractOutputs, remoteScript, runOverSsh, shQuote } from "./remote.mjs";
import { remoteScript as oracleScript } from "./fixtures/remote-oracle.mjs";
import { rmTree, settle } from "./fixtures/settle.mjs";
import { gitSnapshot } from "./workspace.mjs";
import { workspaceInputs } from "./workspace-inputs.mjs";
import { premise } from "../premise.mjs";
// What each gated test needs from the machine (premise.mjs): where it does not hold, the test is reported not run.
const on_bash = premise("bash", import.meta.url);
const on_os_linux_cmd_flock_cmd_setsid = premise("os=linux,cmd:flock,cmd:setsid", import.meta.url);
const on_os_linux_cmd_flock_systemd_user = premise("os=linux,cmd:flock,systemd-user", import.meta.url);

const gitBash = process.platform === "win32" ? path.join(process.env.ProgramFiles || "C:\\Program Files", "Git", "bin", "bash.exe") : "bash";
// Slots need flock, which every Linux place has (Git Bash has none, so there a job gets a fresh dir as before): the
// slot tests' premise is os=linux,cmd:flock,cmd:setsid.
const sh = (p) => (process.platform === "win32" ? p.replace(/\\/g, "/") : p);
// Waits for the after-exit cleanup of every job that used the folder (2026-12-12: a plain rmSync here raced the
// second job's cleanup, ENOTEMPTY in about 1 pool run in 4).
const rm = (...ds) => ds.forEach((d) => rmTree(d));

function makeRepo(files, branch = "feat/x") {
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

function write(dir, files) {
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
async function run(script, ws, cmd, { cache, base = `${cache}/jobs`, outs = [], nonce = "n0", transport = [gitBash, "-c"], prefix = "", env = process.env, limits = null, endHost = "", startAck = false, inputs = null } = {}) {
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

on_bash.gate(test)("the remote sees sibling working files and ignored inputs and returns ignored scratch changes", async (t) => {
  const { dir, git } = makeRepo({ ".gitignore": ".runs/\n", "src/main.js": "import '../../sibling/helper.js';\n" });
  const sibling = path.join(path.dirname(dir), path.basename(dir) + "-sibling");
  const cache = mkdtempSync(path.join(os.tmpdir(), "compute-overlay-"));
  t.after(() => rm(dir, sibling, cache));
  write(dir, {
    "src/main.js": `import '../../${path.basename(sibling)}/helper.js';\n`,
    ".runs/input.txt": "ignored input",
  });
  mkdirSync(sibling);
  write(sibling, { "helper.js": "sibling source", ".env": "fixture secret" });
  const ws = await gitSnapshot(path.join(dir, "src"));
  const plan = await workspaceInputs(ws, path.join(dir, "src"), "node main.js ../.runs/input.txt");
  assert.equal(plan.count, 2);
  const cmd = `cat ../../${path.basename(sibling)}/helper.js ../.runs/input.txt; test ! -e ../../${path.basename(sibling)}/.env && printf output > ../.runs/new.txt`;
  const result = await run(remoteScript, ws, cmd, { cache, inputs: plan });
  assert.equal(result.code, 0, result.err.join("\n"));
  assert.match(result.out.join("\n"), /sibling sourceignored input/);
  const outputs = await applyOutputs(result.outTgz, { root: dir, dest: path.join(dir, "src") });
  assert.deepEqual(outputs.auto, [".runs/new.txt"]);
  assert.equal(readFileSync(path.join(dir, ".runs/new.txt"), "utf8"), "output");
  assert.equal(readFileSync(path.join(dir, ".runs/input.txt"), "utf8"), "ignored input");
});

function readdirIf(d) {
  try {
    return readdirSync(d);
  } catch {
    return [];
  }
}

/** What the client got, in a form two scripts can be compared on: exit code, lines, and every returned file's bytes. */
async function returned(r) {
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
  // behind (git-ignored paths); everything else must match.
  const err = r.err.filter((l) => !/^compute: (git: checked out|git: stored|deps: |\d+ git-ignored path)/.test(l)).map((l) => l.replace(/; kept on this place in \S+ for 14 days/, ""));
  return { code: r.code, out: r.out, err, files, manifest };
}

const MESSY = [
  "echo job >> a.txt; echo fresh > n2.txt; mkdir -p d/e && echo deep > d/e/f.txt; echo ign > x.log; mkdir -p target && echo t > target/o",
  "chmod +x run.sh; ln -s a.txt link.txt; touch keep.txt; cp keep.txt k.tmp && mv k.tmp keep.txt; printf 'same\\n' > 'sp ace.txt'",
  "echo uni >> 'ünï.txt'; mkdir -p node_modules/.vite && echo c > node_modules/.vite/x",
  "git status --porcelain | sort; git log --oneline | wc -l; git branch --show-current; git remote get-url origin",
].join("; ");

const BASE = {
  ".gitignore": "target/\n*.log\nnode_modules/\n",
  "a.txt": "a\n", "b.txt": "b\n", "keep.txt": "k\n", "sp ace.txt": "same\n", "ünï.txt": "u\n", "run.sh": "echo hi\n", "sub/c.txt": "c\n",
};

on_bash.gate(test)("differential: the same jobs return the same exit code, lines, files and manifest as the fresh-checkout script", async () => {
  const cases = [
    { name: "edits, new files, deletes, modes, links, ignored, unicode, --out", outs: ["d/**", "x.log", "missing.txt"], cmd: MESSY, local: { "a.txt": "mine\n", "n1.txt": "new\n", "b.txt": null, "ünï.txt": "u2\n" } },
    { name: "from a subfolder, failing", cwd: "sub", outs: ["out.txt"], cmd: "echo o > out.txt; echo s >> ../a.txt; echo n > c2.txt; exit 7", local: { "sub/c.txt": "c2\n" } },
    { name: "nothing changed", cmd: "cat a.txt", local: {} },
    { name: "over the auto-back limit", cmd: `mkdir many; for i in $(seq 1 ${AUTO_BACK_MAX_FILES + 1}); do echo $i > many/$i.txt; done; echo one > a.txt`, local: {} },
  ];
  for (const c of cases) {
    const repo = makeRepo(BASE);
    const caches = [mkdtempSync(path.join(os.tmpdir(), "compute-cache-")), mkdtempSync(path.join(os.tmpdir(), "compute-cache-"))];
    try {
      write(repo.dir, c.local);
      const ws = await gitSnapshot(path.join(repo.dir, c.cwd ?? ""));
      const was = await returned(await run(oracleScript, ws, c.cmd, { cache: caches[0], outs: c.outs }));
      // Twice on the new script: a fresh slot, then the same slot kept from the first job.
      for (const pass of ["fresh slot", "kept slot"]) {
        const now = await returned(await run(remoteScript, ws, c.cmd, { cache: caches[1], outs: c.outs }));
        assert.deepEqual(now, was, `${c.name} (${pass})`);
        settle(caches[1]);
      }
      assert.ok(Object.keys(was.files).length > 0 || c.name === "nothing changed" || c.name.startsWith("over"), `${c.name}: the case brings something back`);
    } finally {
      rm(repo.dir, ...caches);
    }
  }
});

on_bash.gate(test)("a job over the auto-back limit keeps every changed file on the place at its own path: nested, odd names, and a folder past one mv's worth of names", async () => {
  const repo = makeRepo(BASE);
  const cache = mkdtempSync(path.join(os.tmpdir(), "compute-cache-"));
  // 70-letter names: many/ holds about 41 KB of names, so keep moves it in more than one mv (one per ~30 KB).
  const long = "n".repeat(70);
  const cmd = [
    `mkdir -p many 'sp ace/-d'; for i in $(seq 1 ${AUTO_BACK_MAX_FILES}); do echo $i > many/${long}$i.txt; done`,
    "echo s > 'sp ace/-d/-x y.txt'; echo r > root.txt; echo one > a.txt",
  ].join("; ");
  try {
    const ws = await gitSnapshot(repo.dir);
    const r = await run(remoteScript, ws, cmd, { cache });
    assert.equal(r.code, 0, r.err.join("\n"));
    const said = r.err.filter((l) => /changed files/.test(l));
    assert.match(said.join("\n"), new RegExp(`^compute: ${AUTO_BACK_MAX_FILES + 3} changed files .* not brought back .*; kept on this place in .* for 14 days; name what you need with --out$`));
    const kept = path.join(cache, "kept", r.id);
    assert.equal(readdirSync(path.join(kept, "many")).length, AUTO_BACK_MAX_FILES);
    for (const i of [1, 2, 363, AUTO_BACK_MAX_FILES]) assert.equal(readFileSync(path.join(kept, "many", `${long}${i}.txt`), "utf8"), `${i}\n`);
    assert.equal(readFileSync(path.join(kept, "sp ace", "-d", "-x y.txt"), "utf8"), "s\n");
    assert.equal(readFileSync(path.join(kept, "root.txt"), "utf8"), "r\n");
    assert.equal(readFileSync(path.join(kept, "a.txt"), "utf8"), "one\n");
  } finally {
    rm(repo.dir, cache);
  }
});

on_bash.gate(test)("differential: after a job that commits, branches, tags, configures and litters, the next job sees what a fresh checkout shows", async () => {
  const repo = makeRepo(BASE);
  const caches = [mkdtempSync(path.join(os.tmpdir(), "compute-cache-")), mkdtempSync(path.join(os.tmpdir(), "compute-cache-"))];
  const litter = [
    "echo x > a.txt; echo u > untracked.txt; mkdir -p target node_modules/p && echo o > target/o && echo m > node_modules/p/i.js",
    "git add -A && git -c user.name=j -c user.email=j@j commit -qm job; git branch side; git tag v9; git config alias.zz status; git config user.name Other",
    "git checkout -q -b other; mkdir -p .git/info && echo '*.txt' > .git/info/exclude; git stash list; chmod -w run.sh; mkdir ro && echo r > ro/f && chmod a-w ro",
  ].join("; ");
  const look = [
    "git status --porcelain -uall --ignored; git log --oneline | wc -l; git branch -a; git tag; git stash list",
    "git config --get-regexp '^(user|remote|alias)\\.' | sort; ls -A | sort; cat a.txt; git rev-parse HEAD; git branch --show-current; test -w run.sh && echo writable",
  ].join("; ");
  try {
    write(repo.dir, { "a.txt": "caller\n" });
    const ws = await gitSnapshot(repo.dir);
    const seen = [];
    for (const [i, script] of [oracleScript, remoteScript].entries()) {
      await run(script, ws, litter, { cache: caches[i] });
      settle(caches[i]);
      const after = await returned(await run(script, ws, look, { cache: caches[i] }));
      settle(caches[i]);
      // A new commit: a kept slot moves to it (only what differs is written) and still shows the fresh tree.
      write(repo.dir, { "b.txt": "b2\n", "sub/c.txt": null, "new/dir.txt": "n\n" });
      repo.git("add", "-A");
      repo.git("commit", "-qm", "two");
      write(repo.dir, { "a.txt": "caller2\n" });
      const ws2 = await gitSnapshot(repo.dir);
      const moved = await returned(await run(script, ws2, look.replace("git rev-parse HEAD", "git log -1 --format=%s"), { cache: caches[i] }));
      settle(caches[i]);
      repo.git("reset", "-q", "--hard", "HEAD~1");
      seen.push({ after, moved });
    }
    assert.deepEqual(seen[1], seen[0]);
    assert.ok(seen[0].after.out.includes("caller"), "the caller's edit is there");
  } finally {
    for (const c of caches) {
      try {
        execFileSync(gitBash, ["-c", `chmod -R u+w '${sh(c)}' 2>/dev/null; true`]);
      } catch {}
    }
    rm(repo.dir, ...caches);
  }
});

on_os_linux_cmd_flock_cmd_setsid.gate(test)("a git job leases a working copy kept between jobs, moved to its commit in place, and clean again after", async () => {
  const repo = makeRepo(BASE);
  const cache = mkdtempSync(path.join(os.tmpdir(), "compute-cache-"));
  try {
    const ws = await gitSnapshot(repo.dir);
    const first = await run(remoteScript, ws, "echo junk > j.txt; echo 1 > a.txt", { cache });
    assert.equal(first.code, 0, first.err.join("\n"));
    assert.ok(first.err.some((l) => /checked out .* \(slot 0\)$/.test(l)), first.err.join("\n"));
    settle(cache);
    const wt = path.join(cache, "wt", ws.key);
    assert.equal(readFileSync(path.join(wt, "0.state"), "utf8").trim(), `clean ${ws.head}`);
    assert.equal(existsSync(path.join(wt, "0", "j.txt")), false, "the job's files are gone");
    assert.equal(readFileSync(path.join(wt, "0", "a.txt"), "utf8"), "a\n");
    assert.deepEqual(readdirIf(path.join(cache, "jobs")), [], "no per-job dir");
    const again = await run(remoteScript, ws, "cat a.txt; ls j.txt 2>&1 | wc -l", { cache });
    assert.deepEqual(again.out, ["a", "1"]);
    assert.ok(again.err.some((l) => new RegExp(`\\(slot 0, kept from ${ws.head.slice(0, 9)}\\)$`).test(l)), again.err.join("\n"));
  } finally {
    rm(repo.dir, cache);
  }
});

on_os_linux_cmd_flock_cmd_setsid.gate(test)("two jobs on one repo at once each lease their own slot and never see the other's files", async () => {
  const repo = makeRepo(BASE);
  const cache = mkdtempSync(path.join(os.tmpdir(), "compute-cache-"));
  const bar = mkdtempSync(path.join(os.tmpdir(), "compute-bar-"));
  try {
    const ws = await gitSnapshot(repo.dir);
    await run(remoteScript, ws, "true", { cache }); // slot 0 exists and is clean
    settle(cache);
    // Each writes its id, waits until the other has written too, then reads back the tree.
    const cmd = `echo $COMPUTE_JOB_ID > who.txt; echo $COMPUTE_JOB_ID >> a.txt; touch ${sh(bar)}/$COMPUTE_JOB_ID; until [ $(ls ${sh(bar)} | wc -l) -ge 2 ]; do sleep 0.01; done; cat who.txt; tail -1 a.txt; ls | grep -c who`;
    const [r1, r2] = await Promise.all([run(remoteScript, ws, cmd, { cache, nonce: "n1" }), run(remoteScript, ws, cmd, { cache, nonce: "n2" })]);
    for (const r of [r1, r2]) {
      assert.equal(r.code, 0, r.err.join("\n"));
      assert.deepEqual(r.out, [r.id, r.id, "1"]);
    }
    const slot = (r) => r.err.map((l) => /\(slot (\d+)/.exec(l)?.[1]).find(Boolean);
    assert.notEqual(slot(r1), slot(r2));
    settle(cache);
    const wt = path.join(cache, "wt", ws.key);
    for (const s of [slot(r1), slot(r2)]) assert.equal(readFileSync(path.join(wt, `${s}.state`), "utf8").split(" ")[0], "clean");
  } finally {
    rm(repo.dir, cache, bar);
  }
});

// The job's shell is the supervisor's parent: $PPID of the command is the supervisor, its parent the job's shell.
const JOB_SHELL_GROUP = `$(ps -o pgid= $(ps -o ppid= $PPID | tr -d ' ') | tr -d ' ')`;
const fakeSsh = [process.execPath, path.join(import.meta.dirname, "fixtures", "fake-ssh.mjs")];

on_bash.gate(test)("the SSH payload cannot start before the caller acknowledges SYNCED", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-start-ack-"));
  t.after(() => rm(dir));
  const started = path.join(dir, "started");
  const script = remoteScript({
    id: `cj-ack${process.pid}`, nonce: "ack", tarBytes: 0, cmd: `touch ${shQuote(sh(started))}`,
    base: sh(`${dir}/jobs`), cache: sh(dir), startAck: true,
  });
  const payload = path.join(dir, "payload.sh");
  writeFileSync(payload, script);
  assert.throws(() => execFileSync(gitBash, [sh(payload)], { input: "", stdio: ["pipe", "pipe", "pipe"] }), (error) => {
    assert.equal(error.status, 69);
    assert.match(String(error.stdout), /__CW_ack_SYNCED/);
    return true;
  });
  assert.equal(existsSync(started), false);
});

test("repeated post-sync drops leave the same remote job available for collection", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-collect-drops-"));
  t.after(() => rm(dir));
  const calls = path.join(dir, "calls");
  const peer = path.join(dir, "peer.cjs");
  writeFileSync(peer, `
const fs = require("node:fs");
const calls = process.argv[2];
fs.appendFileSync(calls, "connection\\n");
const count = fs.readFileSync(calls, "utf8").trim().split("\\n").length;
process.stdout.write("__CW_drop_SYNCED\\n", () => {
  if (count < 5) process.exit(255);
  else process.stdout.write("__CW_drop_EXIT 0 0\\n", () => process.exit(0));
});
`);
  const err = [];
  const r = await runOverSsh({
    id: "cj-drop", sshArgs: [], script: "N='drop'\n", mux: false,
    transport: [process.execPath, peer, calls], out: () => {}, err: (line) => err.push(line),
  });
  assert.equal(r.code, 69);
  assert.equal(r.lost, true);
  assert.equal(r.poolFailure, false);
  assert.equal(r.exited, false);
  assert.equal(r.reattached.length, 3);
  assert.equal(r.runDir, "~/.cache/compute-pool/runs/cj-drop");
  assert.match(err.at(-1), /cj-drop.*runs\/cj-drop/);
});

on_os_linux_cmd_flock_cmd_setsid.gate(test)("a session SIGKILLed mid-job (as the ssh mux cancels) leaves the command running; its log, exit and outputs still come back and the slot is cleaned", async () => {
  const repo = makeRepo(BASE);
  const cache = mkdtempSync(path.join(os.tmpdir(), "compute-cache-"));
  try {
    const ws = await gitSnapshot(repo.dir);
    // Kill the job's shell's whole process group (what the mux does on a dropped session), then keep running.
    const cmd = `echo before; echo junk > junk.txt; kill -KILL -- -${JOB_SHELL_GROUP}; sleep 0.5; echo after; echo late >&2; echo o > o.txt; exit 5`;
    // Its own process group, as the mux daemon spawns it (detached), so the kill stays inside the job.
    const r = await run(remoteScript, ws, cmd, { cache, outs: ["o.txt"], transport: ["setsid", "bash", "-c"] });
    assert.equal(r.code, 5, r.err.join("\n"));
    assert.deepEqual(r.out, ["before", "after"]);
    assert.ok(r.err.includes("late"), r.err.join("\n"));
    assert.ok(r.err.some((l) => /closed before it finished; reconnecting|closed before it finished \(/.test(l)), r.err.join("\n"));
    const back = (await returned(r)).files;
    assert.ok(back["o.txt"] && back[".cw-auto/junk.txt"], JSON.stringify(back));
    settle(cache);
    const wt = path.join(cache, "wt", ws.key);
    assert.equal(readFileSync(path.join(wt, "0.state"), "utf8").trim(), `clean ${ws.head}`);
    assert.equal(existsSync(path.join(wt, "0", "junk.txt")), false);
    assert.deepEqual(readdirIf(path.join(cache, "runs")), [], "the run dir goes once collected");
  } finally {
    rm(repo.dir, cache);
  }
});

on_os_linux_cmd_flock_cmd_setsid.gate(test)("a dropped connection (the ssh client killed) mid-job: the client reconnects and gets the rest of the log once, the true exit and the --out files", async () => {
  const cache = mkdtempSync(path.join(os.tmpdir(), "compute-cache-"));
  try {
    const cmd = `echo start; echo e1 >&2; kill -KILL $CW_FAKE_SSH_PID; sleep 0.5; echo end; echo e2 >&2; echo o > o.txt; exit 7`;
    const r = await run(remoteScript, null, cmd, { cache, outs: ["o.txt"], transport: fakeSsh });
    assert.equal(r.code, 7, r.err.join("\n"));
    assert.deepEqual(r.out, ["start", "end"]);
    assert.deepEqual(r.err.filter((l) => !l.startsWith("compute:")), ["e1", "e2"]);
    assert.equal(r.err.filter((l) => /reconnecting to collect/.test(l)).length, 1, r.err.join("\n"));
    assert.ok((await returned(r)).files["o.txt"]);
    settle(cache);
    assert.deepEqual(readdirIf(path.join(cache, "runs")), []);
  } finally {
    rm(cache);
  }
});

on_os_linux_cmd_flock_cmd_setsid.gate(test)("a place that exists only for its job (endHost) stays up while a collect is attached and ends once it has the caller's D", async () => {
  const cache = mkdtempSync(path.join(os.tmpdir(), "compute-cache-"));
  const ended = path.join(cache, "ended");
  try {
    // The job outlives the drop by 0.5 s; the collect attaches long before it ends, so the place must wait for it.
    const cmd = `echo start; kill -KILL $CW_FAKE_SSH_PID; sleep 0.5; echo end; exit 4`;
    const r = await run(remoteScript, null, cmd, { cache, transport: fakeSsh, endHost: `date +%s%N > ${shQuote(sh(ended))}` });
    const got = Date.now();
    assert.equal(r.code, 4, r.err.join("\n"));
    assert.deepEqual(r.out, ["start", "end"]);
    settle(cache);
    const { watch } = await import("node:fs");
    if (!existsSync(ended)) await new Promise((ok) => { const w = watch(cache, () => existsSync(ended) && (w.close(), ok())); if (existsSync(ended)) (w.close(), ok()); });
    assert.ok(Number(readFileSync(ended, "utf8")) / 1e6 >= got - 50, "the place ended only after the caller had everything");
  } finally {
    rm(cache);
  }
});

test("the ssh client's own last words on a dropped connection are not counted as the job's stderr", async () => {
  const { ErrStream } = await import("./remote.mjs");
  const lines = [];
  const es = new ErrStream("x", (l) => lines.push(l));
  es.push(Buffer.from("deps noise\n__CW_x_RUN\njob err 1\njob err 2\nConnection to 1.2.3.4 closed by remote host.\r\npart"));
  es.cut();
  assert.equal(es.bodyBytes, "job err 1\njob err 2\n".length);
  assert.deepEqual(lines, ["deps noise", "job err 1", "job err 2", "Connection to 1.2.3.4 closed by remote host."]);
});

on_os_linux_cmd_flock_cmd_setsid.gate(test)("a connection that cannot be reached again leaves the job's log, exit and outputs in its run dir on the place", async () => {
  const cache = mkdtempSync(path.join(os.tmpdir(), "compute-cache-"));
  const flag = path.join(cache, "dropped");
  try {
    // The first connection runs through fake-ssh; every reconnect fails the way an unreachable host does (exit 255).
    const transport = ["bash", "-c", `if [ -e ${shQuote(sh(flag))} ]; then echo 'ssh: connect: Connection refused' >&2; exit 255; fi; exec ${fakeSsh.map(shQuote).join(" ")} "$0"`];
    const cmd = `touch ${shQuote(sh(flag))}; echo start; kill -KILL $CW_FAKE_SSH_PID; sleep 0.3; echo end; echo o > o.txt; exit 3`;
    const r = await run(remoteScript, null, cmd, { cache, outs: ["o.txt"], transport, startAck: true });
    assert.equal(r.code, 69, "the pool's failure, not the command's");
    assert.equal(r.lost, true);
    assert.equal(r.poolFailure, false);
    assert.equal(r.runDir, `${sh(cache)}/runs/${r.id}`);
    assert.ok(r.err.some((l) => /could not reach the place to collect .* stay in .*runs\//.test(l)), r.err.join("\n"));
    settle(cache);
    const [dir] = readdirIf(path.join(cache, "runs"));
    const runDir = path.join(cache, "runs", dir);
    assert.equal(readFileSync(path.join(runDir, "out.log"), "utf8"), "start\nend\n");
    assert.equal(readFileSync(path.join(runDir, "exit"), "utf8").split(" ")[0], "3");
    assert.ok(existsSync(path.join(runDir, "out.tgz")));
  } finally {
    rm(cache);
  }
});

on_os_linux_cmd_flock_cmd_setsid.gate(test)("a stop (K) mid-job still brings back the log so far, the --out files and the stopped command's exit", async () => {
  const cache = mkdtempSync(path.join(os.tmpdir(), "compute-cache-"));
  try {
    const id = `cj-t${process.pid}stop`;
    const ac = new AbortController();
    const out = [];
    const r = await runOverSsh({
      id, sshArgs: [], transport: [gitBash, "-c"], env: process.env, signal: ac.signal, err: () => {},
      out: (l) => (out.push(l), l === "ready" && ac.abort()),
      script: remoteScript({ id, nonce: "k1", tarBytes: 0, cmd: "echo part > o.txt; echo ready; sleep 30", outs: ["o.txt"], base: sh(`${cache}/jobs`), cache: sh(cache) }),
    });
    assert.equal(r.exited, true);
    assert.equal(r.code, 143, "the command's own exit after TERM");
    assert.deepEqual(out, ["ready"]);
    assert.ok((await returned({ ...r, err: [] })).files["o.txt"]);
  } finally {
    rm(cache);
  }
});

on_bash.gate(test)("pipefail: a failing pipeline fails the job (false | tail -1 is 1, not 0)", async () => {
  const cache = mkdtempSync(path.join(os.tmpdir(), "compute-cache-"));
  try {
    assert.equal((await run(remoteScript, null, "false | tail -1", { cache })).code, 1);
    assert.equal((await run(remoteScript, null, "echo ok | tail -1", { cache })).code, 0);
  } finally {
    rm(cache);
  }
});

on_os_linux_cmd_flock_cmd_setsid.gate(test)("git-ignored paths a job wrote are named in one line and kept on the place, never dropped in silence", async () => {
  const repo = makeRepo(BASE);
  const cache = mkdtempSync(path.join(os.tmpdir(), "compute-cache-"));
  try {
    const ws = await gitSnapshot(repo.dir);
    const id = `cj-t${process.pid}ign`;
    const err = [];
    const r = await runOverSsh({
      id, sshArgs: [], transport: [gitBash, "-c"], env: process.env, out: () => {}, err: (l) => err.push(l), onNeed: (tips) => ws.packFor(tips).pack,
      script: remoteScript({ id, nonce: "i1", tarBytes: ws.tgz.length, cmd: "mkdir -p target && echo t > target/o; echo l > x.log; echo l2 > y.log", outs: ["y.log"], git: { key: ws.key, head: ws.head, branch: ws.branch, deleted: ws.deleted }, base: sh(`${cache}/jobs`), cache: sh(cache) }),
      tgz: ws.tgz,
    });
    assert.equal(r.code, 0, err.join("\n"));
    const line = err.filter((l) => /git-ignored/.test(l));
    assert.equal(line.length, 1, err.join("\n"));
    assert.match(line[0], /^compute: 2 git-ignored path\(s\) the job wrote not brought back \(target, x\.log\); kept on this place in .*kept\/cj-.* for 14 days/);
    assert.equal(r.kept, path.join(cache, "kept", id));
    assert.equal(readFileSync(path.join(r.kept, "target", "o"), "utf8"), "t\n");
  } finally {
    rm(repo.dir, cache);
  }
});

on_os_linux_cmd_flock_cmd_setsid.gate(test)("a slot left dirty by a job killed before its watcher started is cleaned by the next job to lease it", async () => {
  const repo = makeRepo(BASE);
  const cache = mkdtempSync(path.join(os.tmpdir(), "compute-cache-"));
  try {
    const ws = await gitSnapshot(repo.dir);
    await run(remoteScript, ws, "true", { cache });
    settle(cache);
    const wt = path.join(cache, "wt", ws.key);
    writeFileSync(path.join(wt, "0", "left.txt"), "x\n");
    writeFileSync(path.join(wt, "0", "a.txt"), "half-written\n");
    writeFileSync(path.join(wt, "0.state"), "busy cj-dead\n");
    const r = await run(remoteScript, ws, "cat a.txt; ls left.txt 2>&1 | grep -c 'No such'", { cache });
    assert.deepEqual(r.out, ["a", "1"]);
  } finally {
    rm(repo.dir, cache);
  }
});

on_os_linux_cmd_flock_cmd_setsid.gate(test)("what killed jobs left is pruned: dead fresh dirs, pre-lock dirs a day old, slots idle 14 days; live and new ones stay", async () => {
  const repo = makeRepo(BASE);
  const cache = mkdtempSync(path.join(os.tmpdir(), "compute-cache-"));
  try {
    const ws = await gitSnapshot(repo.dir);
    const jobs = path.join(cache, "jobs");
    const old = (p, hours) => {
      const t = Date.now() / 1000 - hours * 3600;
      utimesSync(p, t, t);
    };
    for (const d of ["cj-deadlock", "cj-legacy", "cj-young", "cj-legacy-new"]) mkdirSync(path.join(jobs, d, "x"), { recursive: true });
    writeFileSync(path.join(jobs, "cj-deadlock.lock"), "");
    old(path.join(jobs, "cj-deadlock"), 2);
    old(path.join(jobs, "cj-legacy"), 30);
    old(path.join(jobs, "cj-legacy-new"), 2);
    // A slot of another repo nobody has used for 15 days.
    const idle = path.join(cache, "wt", "other-key");
    mkdirSync(path.join(idle, "0"), { recursive: true });
    writeFileSync(path.join(idle, "0.state"), "clean abc\n");
    old(path.join(idle, "0.state"), 15 * 24);
    const r = await run(remoteScript, ws, "true", { cache });
    assert.equal(r.code, 0, r.err.join("\n"));
    settle(cache);
    assert.deepEqual(readdirIf(jobs).sort(), ["cj-legacy-new", "cj-young"]);
    assert.equal(existsSync(path.join(idle, "0")), false);
    assert.ok(existsSync(path.join(cache, "wt", ws.key, "0")), "the slot just used stays");
  } finally {
    rm(repo.dir, cache);
  }
});

test("returned files with non-ASCII names land under their own names (Windows tar prints them in the console code page)", async () => {
  const { gzipSync } = await import("node:zlib");
  const { tarEntries } = await import("./workspace.mjs");
  const dest = mkdtempSync(path.join(os.tmpdir(), "compute-out-names-"));
  try {
    const tgz = gzipSync(tarEntries([{ path: "ünï/é x.txt", data: Buffer.from("u\n") }, { path: "plain.txt", data: Buffer.from("p\n") }]));
    assert.deepEqual((await extractOutputs(tgz, dest)).sort(), ["plain.txt", "ünï/é x.txt"]);
    assert.equal(readFileSync(path.join(dest, "ünï", "é x.txt"), "utf8"), "u\n");
  } finally {
    rm(dest);
  }
});

on_os_linux_cmd_flock_cmd_setsid.gate(test)("in a kept slot a file the caller sent is newer than anything an earlier job built (cargo's target dir is shared)", async () => {
  const repo = makeRepo(BASE);
  const cache = mkdtempSync(path.join(os.tmpdir(), "compute-cache-"));
  try {
    write(repo.dir, { "a.txt": "edited long ago\n" });
    utimesSync(path.join(repo.dir, "a.txt"), 978307200, 978307200); // 2001: older than any build output
    const ws = await gitSnapshot(repo.dir);
    await run(remoteScript, ws, "true", { cache });
    settle(cache);
    const before = Math.floor(Date.now() / 1000) - 1;
    const r = await run(remoteScript, ws, "stat -c %Y a.txt; cat a.txt", { cache });
    assert.equal(r.out[1], "edited long ago");
    assert.ok(Number(r.out[0]) >= before, `a.txt dated ${r.out[0]}, not before this job (${before})`);
  } finally {
    rm(repo.dir, cache);
  }
});

/** Live processes carrying CW_TEST_TAG=<tag> in their environment: everything a job started, watcher included. */
function tagged(tag) {
  return readdirIf("/proc").filter((p) => {
    if (!/^\d+$/.test(p)) return false;
    try {
      return readFileSync(`/proc/${p}/environ`, "latin1").split("\0").includes(`CW_TEST_TAG=${tag}`);
    } catch {
      return false;
    }
  });
}

// Test timeouts in this file are hang backstops only: every wait inside ends on an event (exit, line, port, file), and pass/fail comes from those events, never from the clock.
on_os_linux_cmd_flock_cmd_setsid.gate(test)("once a job's locks are free nothing of it is left running: settling waits out the cleanup and the prune after it", { timeout: 30000 }, async () => {
  // The real layout: fresh dirs in $HOME/.compute-pool/jobs, the cache in $HOME/.cache/compute-pool (not made yet).
  const home = mkdtempSync(path.join(os.tmpdir(), "compute-home-"));
  const tag = `settle${process.pid}${Math.random().toString(36).slice(2, 8)}`;
  const gate = path.join(home, "gate");
  execFileSync("mkfifo", [gate]);
  try {
    // Fault injection: when the watcher takes prune.lock (after the job's lock is let go) it says so on the gate, then
    // takes 0.3 s; the prune's first find takes 0.3 s too. Whatever still runs then is caught below.
    const prefix = [
      `flock() { if [ "$*" = "-n 7" ] && [ -z "\${GATED:-}" ]; then GATED=1; : > ${shQuote(sh(gate))}; sleep 0.3; fi; command flock "$@"; }`,
      `find() { [ "$1" = /tmp ] && sleep 0.3; command find "$@"; }`,
    ].join("\n");
    const r = await run(remoteScript, null, "echo hi", {
      cache: `${home}/.cache/compute-pool`, base: `${home}/.compute-pool/jobs`, prefix, env: { ...process.env, CW_TEST_TAG: tag },
    });
    assert.equal(r.code, 0, r.err.join("\n"));
    readFileSync(gate); // returns once the watcher is in its tail (opened, written, closed)
    settle(home);
    assert.deepEqual(tagged(tag), [], "settled, yet the job's cleanup is still running");
    rmTree(home);
    assert.equal(existsSync(home), false);
  } finally {
    rmTree(home);
  }
});

on_os_linux_cmd_flock_systemd_user.gate(test)("a process that left the job's process group dies with the job's scope before the slot is cleaned", { timeout: 30000 }, async () => {
  const repo = makeRepo(BASE);
  const cache = mkdtempSync(path.join(os.tmpdir(), "compute-cache-"));
  const mark = mkdtempSync(path.join(os.tmpdir(), "compute-mark-"));
  const slice = `cwtest${process.pid}.slice`;
  const pidFile = path.join(mark, "pid");
  let pid = 0;
  try {
    const ws = await gitSnapshot(repo.dir);
    // Its own session (as a daemon makes), writing into the slot until something kills it; the job ends once it runs.
    const cmd = `setsid bash -c 'echo $$ > ${pidFile}; trap "" TERM HUP; while :; do echo x >> esc.txt; done' >/dev/null 2>&1 </dev/null & until [ -s ${pidFile} ]; do :; done`;
    const r = await run(remoteScript, ws, cmd, { cache, limits: { slice, cores: null, ramGb: null, cpuWeight: 100, ioWeight: 100 } });
    assert.equal(r.code, 0, r.err.join("\n"));
    pid = Number(readFileSync(pidFile, "utf8"));
    settle(cache);
    assert.throws(() => process.kill(pid, 0), "the escaped writer still runs after the job's slot was let go");
    const wt = path.join(cache, "wt", ws.key);
    assert.equal(readFileSync(path.join(wt, "0.state"), "utf8").trim(), `clean ${ws.head}`);
    assert.equal(existsSync(path.join(wt, "0", "esc.txt")), false, "the slot holds a file written after it was cleaned");
  } finally {
    try {
      if (pid) process.kill(pid, "SIGKILL");
    } catch {}
    try {
      execFileSync("systemctl", ["--user", "stop", slice], { stdio: "ignore" });
    } catch {}
    rm(repo.dir, cache, mark);
  }
});

on_bash.gate(test)("default-ceiling scope guards cpu/memory/io controllers, sets CG for reap, passes --working-directory, and fails loudly on bad rel cwd or silent scope death", async () => {
  const cache = mkdtempSync(path.join(os.tmpdir(), "compute-cache-"));
  try {
    // 1. Only cpu + memory delegated (like some VPS kernels: no io) -> emits MemoryHigh (no CPU cap), omits IOWeight, sets CG & --working-directory.
    const body = remoteScript({
      id: "cj-scope1",
      nonce: "sc1",
      tarBytes: 0,
      cmd: "echo ok",
      base: sh(`${cache}/jobs`),
      cache: sh(cache),
    });
    assert.doesNotMatch(body, /grep -qw cpu "\$_cw_sc"|CPUQuota=/, "no CPU cap in the default scope");
    assert.match(body, /if grep -qw memory "\$_cw_sc"/);
    assert.match(body, /if grep -qw io "\$_cw_sc"/);
    assert.match(body, /CG="\/sys\/fs\/cgroup\/user\.slice\/user-\$UID\.slice\/user@\$UID\.service\/app\.slice\/\$UNIT\.scope"/);
    assert.match(body, /--slice=app\.slice --working-directory="\$PWD"/);

    // 2. Mock systemd-run with only cpu+memory delegated: IOWeight must not be passed; silent scope death surfaces journalctl.
    const prefix = `
setsid() { "$@"; }
systemctl() { [ "$1" = "--user" ] && [ "$2" = "show-environment" ] && return 0; return 0; }
grep() {
  if [ "$1" = "-qw" ]; then
    [ "$2" = "cpu" ] || [ "$2" = "memory" ]
    return $?
  fi
  command grep "$@"
}
systemd-run() {
  local args=()
  while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do args+=("$1"); shift; done
  shift
  printf 'SCOPE_ARGS:%s\\n' "\${args[*]}"
  "$@"
}
`;
    const ok = await run(remoteScript, null, "echo alive", { cache, prefix });
    assert.equal(ok.code, 0, ok.err.join("\n"));
    const scopeLine = ok.out.find((l) => l.startsWith("SCOPE_ARGS:")) || "";
    assert.match(scopeLine, /--slice=app\.slice/);
    assert.match(scopeLine, /--working-directory=/);
    assert.doesNotMatch(scopeLine, /CPUQuota=/);
    assert.match(scopeLine, /MemoryHigh=/);
    assert.doesNotMatch(scopeLine, /IOWeight=/);

    // 3. Silent scope crash (exit 1 with 0 bytes stdout/stderr) pulls journalctl diagnostic instead of dying silently.
    const crashPrefix = `
setsid() { "$@"; }
systemctl() { return 0; }
grep() { [ "$1" = "-qw" ] && return 1; command grep "$@"; }
systemd-run() { return 1; }
journalctl() { echo "Failed to execute /srv/bin: No such file or directory"; }
`;
    const died = await run(remoteScript, null, "echo never-reached", { cache, prefix: crashPrefix });
    assert.equal(died.code, 1);
    assert.ok(died.err.some((l) => l.includes("exited 1 with no output: Failed to execute /srv/bin")), died.err.join("\n"));

    // 4. Failed cd into rel (path is an existing regular file) fails loudly with exit 70 instead of running in parent dir.
    const badSubScript = remoteScript({
      id: "cj-badcd",
      nonce: "bc1",
      tarBytes: 0,
      cmd: "echo should-not-run",
      rel: "blocked-subdir",
      base: sh(`${cache}/jobs`),
      cache: sh(cache),
    });
    const out = [];
    const err = [];
    const badSub = await runOverSsh({
      id: "cj-badcd",
      sshArgs: [],
      script: `command -v setsid >/dev/null || setsid() { "$@"; }\n${badSubScript.replace("cd 'blocked-subdir'", "touch 'blocked-subdir' && cd 'blocked-subdir'")}`,
      env: process.env,
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      transport: [gitBash, "-c"],
    });
    assert.equal(badSub.code, 70, err.join("\n"));
    assert.deepEqual(out, []);
    assert.ok(err.some((l) => l.includes("failed to enter working directory blocked-subdir")), err.join("\n"));
  } finally {
    rm(cache);
  }
});

on_os_linux_cmd_flock_cmd_setsid.gate(test)("folded boxLease in remoteScript START acquires lease in the same channel, rejects full with exit 69 + boxFull, and cleans up after exit", async () => {
  const cache = mkdtempSync(path.join(os.tmpdir(), "compute-cache-"));
  const leaseDir = mkdtempSync(path.join(os.tmpdir(), "compute-box-lease-"));
  const fifo = path.join(leaseDir, "go");
  execFileSync("mkfifo", [fifo]);
  try {
    const env = { ...process.env, LEASE_DIR: leaseDir };
    const leasedEvents = [];
    const runOne = (id, cmd, boxLease) => {
      const script = remoteScript({
        id,
        nonce: `bl-${id}`,
        tarBytes: 0,
        cmd,
        base: sh(`${cache}/jobs`),
        cache: sh(cache),
        boxLease,
      });
      const out = [];
      const err = [];
      return runOverSsh({
        id,
        sshArgs: [],
        script,
        env,
        out: (l) => out.push(l),
        err: (l) => err.push(l),
        onLeased: (info) => leasedEvents.push({ id, ...info }),
        transport: ["bash", "-c"],
      }).then((r) => ({ ...r, out, err }));
    };

    // First job takes 2 of 2 cores and blocks on the fifo while holding its lease file.
    const firstP = runOne("cj-bl1", `read -r _ < ${fifo}; echo first-ok`, { cores: 2, ramGb: 2, capacityCores: 2, capacityGb: 16 });
    const deadline = Date.now() + 5000;
    while (!readdirIf(leaseDir).includes("cj-bl1.lease") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 15));
    assert.ok(readdirIf(leaseDir).includes("cj-bl1.lease"), "lease file written at remote START");

    // Second job asks for 1 core -> rejected at remote START with exit 69 and boxFull, never executes command.
    const second = await runOne("cj-bl2", "echo should-not-run", { cores: 1, ramGb: 1, capacityCores: 2, capacityGb: 16 });
    assert.equal(second.code, 69);
    assert.match(second.boxFull || "", /2 cores leased \+ 1 cores > 2 cores/);
    assert.deepEqual(second.out, []);

    // Release first job; its cleanup removes cj-bl1.lease, so a third job immediately succeeds.
    execFileSync("bash", ["-c", `echo go > ${fifo}`]);
    const first = await firstP;
    assert.equal(first.code, 0, first.err.join("\n"));
    assert.deepEqual(first.out, ["first-ok"]);
    assert.equal(leasedEvents.length, 1);
    assert.equal(leasedEvents[0].id, "cj-bl1");
    settle(cache);
    const waitGone = Date.now() + 5000;
    while (readdirIf(leaseDir).includes("cj-bl1.lease") && Date.now() < waitGone) await new Promise((r) => setTimeout(r, 15));
    assert.equal(readdirIf(leaseDir).includes("cj-bl1.lease"), false, "lease file removed on cleanup");

    const third = await runOne("cj-bl3", "echo third-ok", { cores: 2, ramGb: 2, capacityCores: 2, capacityGb: 16 });
    assert.equal(third.code, 0, third.err.join("\n"));
    assert.deepEqual(third.out, ["third-ok"]);
    assert.equal(leasedEvents.length, 2);
  } finally {
    rm(cache, leaseDir);
  }
});

// ---- a box lease lives as long as the job it admitted (tla-scratch box-crash.tla.ts, box-crash-inline.tla.ts) ----

/** Lets a job blocked on `read < fifo` go, and never blocks itself (a FIFO opened read-write opens at once). */
const letGo = (fifo) => execFileSync("bash", ["-c", `exec 3<>${fifo}; echo go >&3`]);

/** One remote job through a real bash, with a promise per line the command prints. */
function startJob({ id, cmd, cache, env, boxLease = null, boxLeaseHeld = false }) {
  const out = [];
  const err = [];
  const waiters = [];
  const script = remoteScript({ id, nonce: `bc-${id}`, tarBytes: 0, cmd, base: sh(`${cache}/jobs`), cache: sh(cache), boxLease, boxLeaseHeld });
  const done = runOverSsh({
    id, sshArgs: [], script, env, transport: ["bash", "-c"],
    out: (l) => { out.push(l); for (const w of waiters.splice(0)) w(); },
    err: (l) => err.push(l),
  }).then((r) => ({ ...r, out, err }));
  const printed = (line) => new Promise((resolve, reject) => {
    const check = () => (out.includes(line) ? resolve() : waiters.push(check));
    check();
    done.then(() => !out.includes(line) && reject(new Error(`job ended before printing ${line}: ${err.join("\n")}`)));
  });
  return { done, printed };
}

on_os_linux_cmd_flock_cmd_setsid.gate(test)("a holder's box lease moves to the job's supervisor: the runner and its holder killed mid-job, the job stays counted until it ends", async () => {
  const { localHolder, takeBoxLease } = await import("./box-lease.mjs");
  const cache = mkdtempSync(path.join(os.tmpdir(), "compute-cache-"));
  const leaseDir = mkdtempSync(path.join(os.tmpdir(), "compute-box-lease-"));
  const fifo = path.join(leaseDir, "go");
  execFileSync("mkfifo", [fifo]);
  let holderChild;
  let job;
  try {
    const env = { ...process.env, LEASE_DIR: leaseDir };
    const holder = (e, signal) => (holderChild = localHolder({ ...e, LEASE_DIR: leaseDir }, signal));
    const lease = await takeBoxLease({ id: "cj-hold1", cores: 2, ramGb: 1, capacityCores: 2 }, { holder });
    assert.equal(lease.type, "placed");
    job = startJob({ id: "cj-hold1", cmd: `echo started; read -r _ < ${fifo}; echo done`, cache, env, boxLeaseHeld: true });
    await job.printed("started");
    // The agent is killed: the mux cancels its holder (SIGKILL, no handler). The job's supervisor runs on.
    const gone = new Promise((r) => holderChild.once("close", r));
    holderChild.kill("SIGKILL");
    await gone;
    const second = await takeBoxLease({ id: "cj-hold2", cores: 1, ramGb: 1, capacityCores: 2 }, { holder: (e, s) => localHolder({ ...e, LEASE_DIR: leaseDir }, s) });
    if (second.type === "placed") second.release();
    assert.equal(second.type, "full", "the running job was no longer counted once its holder died");
    letGo(fifo);
    const r = await job.done;
    assert.equal(r.code, 0, r.err.join("\n"));
    assert.deepEqual(r.out, ["started", "done"]);
    const third = await takeBoxLease({ id: "cj-hold3", cores: 2, ramGb: 1, capacityCores: 2 }, { holder: (e, s) => localHolder({ ...e, LEASE_DIR: leaseDir }, s) });
    assert.equal(third.type, "placed", "the ended job still held its cores");
    third.release();
  } finally {
    holderChild?.kill("SIGKILL");
    // The job must end and hear its D before settle() blocks this thread on its locks.
    letGo(fifo);
    await job?.done.catch(() => {});
    settle(cache);
    rm(cache, leaseDir);
  }
});

on_os_linux_cmd_flock_cmd_setsid.gate(test)("a supervisor whose box lease is already gone does not start the command (it would run counted by nobody)", async () => {
  const cache = mkdtempSync(path.join(os.tmpdir(), "compute-cache-"));
  const leaseDir = mkdtempSync(path.join(os.tmpdir(), "compute-box-lease-"));
  try {
    // No lease file: its holder ended and an admission pruned it before the supervisor could take it over.
    const job = startJob({ id: "cj-pruned", cmd: "echo should-not-run", cache, env: { ...process.env, LEASE_DIR: leaseDir }, boxLeaseHeld: true });
    const r = await job.done;
    assert.equal(r.code, 69);
    assert.match(r.boxFull ?? "", /box lease ended before the command started/);
    assert.deepEqual(r.out, []);
    assert.deepEqual(readdirIf(leaseDir).filter((f) => f.startsWith("cj-pruned")), [], "a half-written takeover was left behind");
  } finally {
    settle(cache);
    rm(cache, leaseDir);
  }
});

on_os_linux_cmd_flock_cmd_setsid.gate(test)("an inline box lease names the supervisor before the command starts, never only the job's main shell", async () => {
  const cache = mkdtempSync(path.join(os.tmpdir(), "compute-cache-"));
  const leaseDir = mkdtempSync(path.join(os.tmpdir(), "compute-box-lease-"));
  const fifo = path.join(leaseDir, "go");
  execFileSync("mkfifo", [fifo]);
  let job;
  try {
    job = startJob({ id: "cj-inl1", cmd: `echo started; read -r _ < ${fifo}`, cache, env: { ...process.env, LEASE_DIR: leaseDir }, boxLease: { cores: 1, ramGb: 1, capacityCores: 2 } });
    await job.printed("started");
    const [pid] = readFileSync(path.join(leaseDir, "cj-inl1.lease"), "utf8").trim().split(" ");
    // The supervisor runs in a process group of its own (set -m), so the main shell's death (ssh dropped, the mux
    // killing its group) leaves it, and its lease, alive. The main shell is never a group leader here.
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const pgid = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2];
    assert.equal(pgid, pid, "the lease names a process that dies with the session");
    letGo(fifo);
    assert.equal((await job.done).code, 0);
  } finally {
    letGo(fifo);
    await job?.done.catch(() => {});
    settle(cache);
    rm(cache, leaseDir);
  }
});

const on_os_linux_cmd_flock = premise("os=linux,cmd:flock", import.meta.url);
// The job script's cargo_prune, run on its own against a scratch cache with `df` stubbed: idle target dirs go, a low disk
// removes unused ones oldest first, and a dir a running job holds is never removed. 2026-12-20: 138 GB of target dirs
// with no eviction put a fleet build server at its disk floor.
on_os_linux_cmd_flock.gate(test)("cargo_prune: idle target dirs go, low disk removes unused ones, a dir in use stays", () => {
  const script = remoteScript({ id: "cj-prune", nonce: "n", tarBytes: 0, cmd: "true" });
  const fn = (name) => {
    const m = new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}`, "m").exec(script);
    assert.ok(m, `${name} is in the job script`);
    return m[0];
  };
  const run = (freeGb, setup) => {
    const C = mkdtempSync(path.join(os.tmpdir(), "cw-prune-"));
    try {
      const t = path.join(C, "cargo-target");
      for (const d of ["idle", "old", "held", "new"]) mkdirSync(path.join(t, d, "debug"), { recursive: true });
      const day = 86400;
      const now = Date.now() / 1000;
      utimesSync(path.join(t, "idle"), now - 5 * day, now - 5 * day);
      utimesSync(path.join(t, "old"), now - 2 * day, now - 2 * day);
      utimesSync(path.join(t, "held"), now - 2 * day + 60, now - 2 * day + 60);
      const body = `set -u; FLOCK=1; C=${shQuote(C)}
df() { printf 'Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev/x %d 0 %d 0%% /\\n' $((400 * 1048576)) $((${freeGb} * 1048576)); }
${fn("wipe")}
${fn("cargo_prune")}
exec 12>"$C/cargo-target/held.lock"; flock -s 12
${setup ?? ""}
cargo_prune`;
      execFileSync("bash", ["-c", body], { stdio: ["ignore", "ignore", "pipe"] });
      return readdirSync(t).filter((d) => !d.endsWith(".lock")).sort();
    } finally {
      rmSync(C, { recursive: true, force: true });
    }
  };
  // Plenty free: only the dir idle past the limit goes.
  assert.deepEqual(run(200), ["held", "new", "old"]);
  // Below the keep-free level: every unused dir goes, oldest first, and the one a job holds stays.
  assert.deepEqual(run(10), ["held"]);
});
