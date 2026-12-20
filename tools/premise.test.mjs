// Tests for premise.mjs: the need a premise places with, the not-run report a skipped test leaves (stderr line and the
// check's JSONL), parsing those lines back from a placed run's output, and that a held premise runs the test unchanged.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { nativeExe } from "./native.mjs";
import { needFor, parseNotRun, parsePremise, premise } from "./premise.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

test("needFor: os words pass through, tools mean any Linux place, display means the Windows PC until parseNeed knows it", () => {
  assert.equal(needFor(["os=linux", "cmd:flock", "cmd:setsid"]), "os=linux");
  assert.equal(needFor(["cmd:rsync"]), "os=linux");
  assert.equal(needFor(["bash"]), "os=linux");
  assert.equal(needFor(["os=windows", "bash"]), "os=windows");
  assert.equal(needFor(["os=windows", "display"]), "os=windows");
  assert.equal(needFor(["os=windows", "display"], (w) => w === "display"), "os=windows,display");
  assert.equal(needFor(["gpu"]), "gpu");
  assert.equal(needFor(["os=linux", "systemd-user"]), "os=linux");
  // This PC's own state, or a contradiction: nowhere to place it.
  assert.equal(needFor(["compute"]), null);
  assert.equal(needFor(["os=windows", "unelevated"]), null);
  assert.equal(needFor(["os=windows", "display", "owner-desktop"], (w) => w === "display"), null);
  assert.equal(needFor(["os=windows", "cmd:flock"]), null);
  assert.equal(needFor(["display", "os=linux"]), null);
});

premise("os=windows", import.meta.url).gate(test)("owner-desktop asks pc-probe which desktop this process is on: WinSta0\\Default holds, compute's private job desktop does not", () => {
  const r = spawnSync(nativeExe("pc-probe"), ["desktop"], { encoding: "utf8", windowsHide: true });
  assert.equal(r.status, 0, r.stderr);
  const [station, desktop] = r.stdout.trim().split("\\");
  assert.equal(station, "WinSta0");
  assert.ok(desktop === "Default" || /^Compute-\d+-\d+$/.test(desktop), r.stdout);
  assert.equal(premise("owner-desktop", import.meta.url).holds, desktop === "Default");
});

test("parsePremise: an unknown word throws, so a typo can never skip a test silently", () => {
  assert.deepEqual(parsePremise("OS=Windows, display"), ["os=windows", "display"]);
  assert.deepEqual(parsePremise("cmd:zstd"), ["cmd:zstd"]);
  assert.throws(() => parsePremise("os=windws"), /unknown word "os=windws"/);
  assert.throws(() => premise("dispaly", import.meta.url), /unknown word/);
});

test("a premise that holds hands back the test function itself; one that does not skips and reports the test not run", () => {
  const here = process.platform === "win32" ? "os=windows" : process.platform === "darwin" ? "os=darwin" : "os=linux";
  const fake = Object.assign(() => "ran", { skip: () => "skipped" });
  const held = premise(here, import.meta.url);
  assert.equal(held.holds, true);
  assert.equal(held.gate(fake), fake);

  const elsewhere = process.platform === "win32" ? "os=linux" : "os=windows";
  const dir = mkdtempSync(path.join(os.tmpdir(), "premise-"));
  const sink = path.join(dir, "not-run.jsonl");
  const prev = process.env.COMPUTE_CHECK_NOT_RUN;
  const writes = [];
  const realWrite = process.stderr.write;
  process.env.COMPUTE_CHECK_NOT_RUN = sink;
  process.stderr.write = (s) => (writes.push(String(s)), true);
  try {
    const off = premise(`${elsewhere},cmd:definitely-not-a-program-xyz`, import.meta.url);
    assert.equal(off.holds, false);
    assert.deepEqual(off.missing, [elsewhere, "cmd:definitely-not-a-program-xyz"]);
    assert.equal(off.gate(fake)("a gated test"), "skipped");
  } finally {
    process.stderr.write = realWrite;
    if (prev === undefined) delete process.env.COMPUTE_CHECK_NOT_RUN;
    else process.env.COMPUTE_CHECK_NOT_RUN = prev;
  }
  const rec = JSON.parse(readFileSync(sink, "utf8").trim());
  rmSync(dir, { recursive: true, force: true });
  assert.deepEqual(rec, { file: "tools/premise.test.mjs", name: "a gated test", premise: `${elsewhere},cmd:definitely-not-a-program-xyz`, missing: [elsewhere, "cmd:definitely-not-a-program-xyz"] });
  // The stderr line is what a placed run's output is read back with.
  assert.deepEqual(parseNotRun(writes.join("")), [rec]);
});

test("a real node:test file and a real bun:test file: the gated test is skipped, never counted as passed, and its line is printed", () => {
  const dir = mkdtempSync(path.join(HERE, ".premise-fixture-"));
  const off = process.platform === "win32" ? "os=linux" : "os=windows";
  const premiseUrl = new URL("./premise.mjs", import.meta.url).href;
  try {
    writeFileSync(path.join(dir, "n.test.mjs"), `import test from "node:test";\nimport { premise } from ${JSON.stringify(premiseUrl)};\npremise("${off}", import.meta.url).gate(test)("needs the other os", () => { throw new Error("must not run"); });\ntest("plain", () => {});\n`);
    // A node --test inside a test talks to its parent runner through NODE_TEST_CONTEXT; without it, it reports as a user would see.
    // Nor may the fixtures' deliberate "not run" reach the check's own report.
    const { NODE_TEST_CONTEXT: _, COMPUTE_CHECK_NOT_RUN: __, ...env } = process.env;
    const n = spawnSync(process.execPath, ["--test", path.join(dir, "n.test.mjs")], { encoding: "utf8", env });
    assert.equal(n.status, 0, n.stdout + n.stderr);
    assert.match(n.stdout, /ℹ pass 1/);
    assert.match(n.stdout, /ℹ skipped 1/);
    assert.match(n.stdout + n.stderr, /not run: .*n\.test\.mjs > needs the other os: needs os=/);

    {
      writeFileSync(path.join(dir, "b.test.ts"), `import { describe, test } from "bun:test";\nimport { premise } from ${JSON.stringify(premiseUrl)};\nconst p = premise("${off}", import.meta.url);\np.gate(test)("needs the other os", () => { throw new Error("must not run"); });\np.gate(describe)("a gated suite", () => { test("inner", () => { throw new Error("must not run"); }); });\ntest("plain", () => {});\n`);
      const b = spawnSync(process.platform === "win32" ? "bun.exe" : "bun", ["test", path.join(dir, "b.test.ts")], { encoding: "utf8", cwd: dir, env });
      assert.equal(b.status, 0, b.stdout + b.stderr);
      assert.match(b.stderr, / 1 pass/);
      assert.match(b.stderr, / 2 skip/);
      assert.equal(parseNotRun(b.stdout + b.stderr).length, 2);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no test gates on the machine by hand: every skip by platform, tool or display goes through premise()", () => {
  // skipIf/.if/t.skip/`{ skip: process.platform...}`/`if (...) return console.log(...)` decided silently where a test
  // ran and passed: the Dec 14 false greens.
  const HAND_GATE = /\b(?:test|it|describe)\.(?:skipIf|if)\(|\bt\.skip\(|\bskip: *(?:!?process\.platform|!?IS_WIN|!?WINDOWS|!?existsSync|!?hasFlock|!?bash)|\) return (?:t\.diagnostic|console\.log)\(/;
  const root = path.resolve(HERE, "..");
  const walk = (d) =>
    readdirSync(d, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? (["node_modules", ".git", "dist", ".runs"].includes(e.name) || e.name.startsWith(".") ? [] : walk(path.join(d, e.name))) : /\.test\.[cm]?[jt]sx?$/.test(e.name) ? [path.join(d, e.name)] : [],
    );
  const offenders = [...walk(path.join(root, "tools")), ...walk(path.join(root, "scripts")), ...walk(path.join(root, "compute-fleet"))]
    .filter((f) => path.basename(f) !== "premise.test.mjs")
    .flatMap((f) => readFileSync(f, "utf8").split(/\r?\n/).map((l, i) => [f, i + 1, l]))
    .filter(([, , l]) => HAND_GATE.test(l))
    .map(([f, n, l]) => `${path.relative(root, f)}:${n}: ${l.trim().slice(0, 100)}`);
  assert.deepEqual(offenders, []);
});
