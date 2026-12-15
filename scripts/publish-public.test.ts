// Fixture tests for the fresh-history public export: exclusions, slug rewrite, fail-closed leak and link checks.
import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { brokenLinks, exportTree, isPrivate, PLACEHOLDER_SLUG } from "./publish-public.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function fixture(files: Record<string, string | Buffer>): { src: string; out: string } {
  const base = mkdtempSync(path.join(tmpdir(), "pubexp-"));
  dirs.push(base);
  const src = path.join(base, "src");
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(src, rel)), { recursive: true });
    writeFileSync(path.join(src, rel), body);
  }
  const g = (...a: string[]) => execFileSync("git", a, { cwd: src, stdio: "ignore" });
  g("init", "-q");
  g("add", "-A");
  g("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "x");
  return { src, out: path.join(base, "out") };
}

test("private files are excluded and the placeholder slug is rewritten in the export only", () => {
  const { src, out } = fixture({
    "README.md": `curl https://raw.githubusercontent.com/${PLACEHOLDER_SLUG}/main/install.sh\n[docs](docs/a.md)\n`,
    "docs/a.md": "hello\n",
    "STATE.md": "private board\n",
    "tools/PERF.md": "ledger\n",
    "scripts/public-audit.private.json": "{}\n",
  });
  const r = exportTree(src, out, "acme/compute");
  expect(r.excluded.map((e) => e.file).sort()).toEqual(["STATE.md", "scripts/public-audit.private.json", "tools/PERF.md"]);
  expect(existsSync(path.join(out, "STATE.md"))).toBe(false);
  expect(readFileSync(path.join(out, "README.md"), "utf8")).toContain("acme/compute/main/install.sh");
  expect(readFileSync(path.join(src, "README.md"), "utf8")).toContain(PLACEHOLDER_SLUG);
  expect(r.findings).toEqual([]);
  expect(r.links).toEqual([]);
});

test("export refuses existing destinations and leaves their contents alone", () => {
  const { src, out } = fixture({ "README.md": "source" });
  mkdirSync(out);
  writeFileSync(path.join(out, "keep"), "untouched");
  expect(() => exportTree(src, out, "acme/compute")).toThrow();
  expect(readFileSync(path.join(out, "keep"), "utf8")).toBe("untouched");
});

test("a private file staged for removal is still excluded from the HEAD archive", () => {
  const { src, out } = fixture({ "README.md": "ok", "STATE.md": "private" });
  execFileSync("git", ["rm", "--cached", "STATE.md"], { cwd: src });
  exportTree(src, out, "acme/compute");
  expect(existsSync(path.join(out, "STATE.md"))).toBe(false);
});

test("a secret or stray binary fails the audit", () => {
  const { src, out } = fixture({
    "README.md": "ok\n",
    "tools/x.ts": `const k = "ghp_${"a".repeat(30)}";\n`,
    "tools/blob.bin": Buffer.from([0, 1, 2, 3]),
    "docs/media/shot.png": Buffer.from([0x89, 0x50, 0, 0]),
  });
  const r = exportTree(src, out, "acme/compute");
  const rules = r.findings.map((f) => `${f.file}:${f.rule}`).sort();
  expect(rules).toEqual(["tools/blob.bin:binary-file", "tools/x.ts:secret-github-token"]);
});

test("broken relative links in README and docs are caught", () => {
  const { src, out } = fixture({ "README.md": "![demo](docs/media/missing.gif)\n[ok](https://example.com)\n" });
  exportTree(src, out, "acme/compute");
  expect(brokenLinks(out)).toEqual([{ file: "README.md", link: "docs/media/missing.gif" }]);
});

test("exclusion list covers every private kind", () => {
  for (const f of ["STATE.md", "AGENTS.md", "COMMANDS.md", "compute-fleet/PERF.md", "potholes.json", "compute.json", ".agents/x/SKILL.md", "apps/x/target/a.exe"]) {
    expect(isPrivate(f)).not.toBeNull();
  }
  for (const f of ["README.md", "tools/compute.mjs", "docs/media/demo.gif"]) expect(isPrivate(f)).toBeNull();
});
