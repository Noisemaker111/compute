// Differential: the same jobs through the old fresh-checkout script (fixtures/remote-oracle.mjs) and the current
// remoteScript must return the same exit code, lines, files and manifest. Its own file (split from remote.test.mjs) so
// the door runs it beside the rest instead of after it: these two were 17 s of that file's 31 s.
import "./test-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AUTO_BACK_MAX_FILES, remoteScript } from "./remote.mjs";
import { remoteScript as oracleScript } from "./fixtures/remote-oracle.mjs";
import { BASE, gitBash, makeRepo, returned, rm, run, sh, write } from "./fixtures/remote-harness.mjs";
import { settle } from "./fixtures/settle.mjs";
import { gitSnapshot } from "./workspace.mjs";
import { premise } from "../premise.mjs";

const on_bash = premise("bash", import.meta.url);

const MESSY = [
  "echo job >> a.txt; echo fresh > n2.txt; mkdir -p d/e && echo deep > d/e/f.txt; echo ign > x.log; mkdir -p target && echo t > target/o",
  "chmod +x run.sh; ln -s a.txt link.txt; touch keep.txt; cp keep.txt k.tmp && mv k.tmp keep.txt; printf 'same\\n' > 'sp ace.txt'",
  "echo uni >> 'ünï.txt'; mkdir -p node_modules/.vite && echo c > node_modules/.vite/x",
  "git status --porcelain | sort; git log --oneline | wc -l; git branch --show-current; git remote get-url origin",
].join("; ");

on_bash.gate(test)("differential: the same jobs return the same exit code, lines, files and manifest as the fresh-checkout script", { concurrency: true }, async (t) => {
  const cases = [
    { name: "edits, new files, deletes, modes, links, ignored, unicode, --out", outs: ["d/**", "x.log", "missing.txt"], cmd: MESSY, local: { "a.txt": "mine\n", "n1.txt": "new\n", "b.txt": null, "ünï.txt": "u2\n" } },
    { name: "from a subfolder, failing", cwd: "sub", outs: ["out.txt"], cmd: "echo o > out.txt; echo s >> ../a.txt; echo n > c2.txt; exit 7", local: { "sub/c.txt": "c2\n" } },
    { name: "nothing changed", cmd: "cat a.txt", local: {} },
    { name: "over the auto-back limit", cmd: `mkdir many; for i in $(seq 1 ${AUTO_BACK_MAX_FILES + 1}); do echo $i > many/$i.txt; done; echo one > a.txt`, local: {} },
  ];
  // Each case has its own repo and caches, so the cases run at once.
  await Promise.all(cases.map((c) => t.test(c.name, async () => {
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
  })));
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
