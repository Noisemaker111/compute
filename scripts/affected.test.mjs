import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { affected, buildGraph, changedFiles, closure } from "./affected.mjs";

const graphOf = (texts, extra) => buildGraph(Object.keys(texts), (f) => texts[f], extra);

test("a test reaches what it imports, and what that imports, by relative path with or without an extension", () => {
  const g = graphOf({
    "tools/a.test.mjs": `import { a } from "./a.mjs";`,
    "tools/a.mjs": `export * from "../lib/b";`,
    "lib/b.ts": `const c = await import("./c.ts");`,
    "lib/c.ts": "",
    "lib/unrelated.ts": "",
  });
  assert.deepEqual([...closure(g, "tools/a.test.mjs")].sort(), ["lib/b.ts", "lib/c.ts", "tools/a.mjs", "tools/a.test.mjs"]);
  assert.deepEqual(affected(g, ["tools/a.test.mjs"], ["lib/c.ts"]), ["tools/a.test.mjs"]);
  assert.deepEqual(affected(g, ["tools/a.test.mjs"], ["lib/unrelated.ts"]), []);
});

test("a test that spawns a script by name reaches it, though it never imports it", () => {
  const g = graphOf({
    "tools/cli.test.mjs": `spawnSync(process.execPath, [path.join(root, "tools", "compute.mjs"), "help"]);`,
    "tools/compute.mjs": `import "./compute-pool/place.mjs";`,
    "tools/compute-pool/place.mjs": "",
  });
  assert.deepEqual(affected(g, ["tools/cli.test.mjs"], ["tools/compute-pool/place.mjs"]), ["tools/cli.test.mjs"]);
});

test("a native helper exe reaches its sources, so a test that runs the exe is picked when a .cs or .rs changes", () => {
  const g = graphOf({ "tools/top.test.mjs": `run("pc-probe.exe")`, "tools/compute/procs.cs": "" }, { "tools/compute/pc-probe.exe": ["tools/compute/procs.cs"] });
  assert.deepEqual(affected(g, ["tools/top.test.mjs"], ["tools/compute/procs.cs"]), ["tools/top.test.mjs"]);
});

test("a deleted file is still a node: the test that named it is picked", () => {
  const g = graphOf({ "tools/x.test.mjs": `import "./gone.mjs";`, "tools/gone.mjs": undefined });
  assert.deepEqual(affected(g, ["tools/x.test.mjs"], ["tools/gone.mjs"]), ["tools/x.test.mjs"]);
});

test("import cycles end", () => {
  const g = graphOf({ "a.mjs": `import "./b.mjs";`, "b.mjs": `import "./a.mjs";` });
  assert.deepEqual([...closure(g, "a.mjs")].sort(), ["a.mjs", "b.mjs"]);
});

test("changed files: commits ahead of the base, staged, unstaged and untracked, never ignored ones", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "affected-"));
  const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=", ...a], { cwd: dir, encoding: "utf8" });
  try {
    git("init", "-q", "-b", "main");
    for (const f of ["keep.mjs", "edit.mjs", "gone.mjs", ".gitignore"]) writeFileSync(path.join(dir, f), f === ".gitignore" ? "ignored.log\n" : "x\n");
    git("add", ".");
    git("commit", "-q", "-m", "base");
    git("branch", "trunk");
    writeFileSync(path.join(dir, "ahead.mjs"), "x\n");
    git("add", "ahead.mjs");
    git("commit", "-q", "-m", "ahead");
    writeFileSync(path.join(dir, "edit.mjs"), "y\n");
    git("rm", "-q", "gone.mjs");
    writeFileSync(path.join(dir, "new.mjs"), "x\n");
    writeFileSync(path.join(dir, "ignored.log"), "x\n");
    assert.deepEqual(changedFiles(dir, "trunk").files, ["ahead.mjs", "edit.mjs", "gone.mjs", "new.mjs"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
