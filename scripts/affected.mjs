// affected: which checks a change touches, so `bun run check` runs those and nothing else.
//
// A file depends on another when it imports it by a relative path, or names it (`compute.mjs`, `pc-probe.exe`): tests
// here spawn scripts and helpers by name as often as they import them, and an import graph alone missed those. A name
// shared by two files (`index.ts`) links both: picking a test too many costs seconds, missing one lets a bug land.
// Two kinds of file pass nothing on, or every test would reach every file: data (package.json names every test file,
// a fixture names whatever it fakes) is read but never follows its names, and a test file is run, never depended on
// (the check names every test it runs). A check is affected when a changed file is in its closure.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const SOURCE = /\.(?:mjs|cjs|js|ts|tsx|mts|cts)$/;
/** Files whose names and imports are followed: code and scripts. Anything else (.json, .cs, .rs) is only ever a dependency. */
const READS = /\.(?:mjs|cjs|js|ts|tsx|mts|cts|cmd|ps1|sh)$/;
/** Names code uses for any repo's config or gate (a tool reads the "package.json" or runs the "check.mjs" of the repo it serves): linked by import only. */
const CONFIG = new Set(["package.json", "tsconfig.json", "bun.lock", "compute.json", "Cargo.toml", "check.mjs", "check.ts"]);
/** A test file: run by the check, never a dependency of anything. */
const TEST = /\.(?:test|pbt\.test|tear)\.(?:mjs|ts|tsx)$/;
/** Tokens that name a file: `name.ext` with a known extension. */
const NAME = /[\w.-]+\.(?:mjs|cjs|js|ts|tsx|mts|cts|cs|rs|ps1|sh|cmd|json|exe|toml)\b/g;
/** Relative module specifiers: `from "./x"`, `import("../y")`, `require("./z")`, `import "./w"`. */
const SPEC = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)["'](\.{1,2}\/[^"']+)["']/g;
/**
 * Code without its comments: "see place.mjs" in a comment is no dependency, and comments alone tied 171 files into one
 * cycle that every test reached. Block comments, whole-line `//`, `#`, `rem` and `::` comments, and a trailing ` // `
 * (a URL has no space before its `//`) go; a string that holds one of those loses at most a name, which over-runs nothing.
 */
export function stripComments(text) {
  return text
    // `/* ` or `/**` after a space or line start: a glob string ("src/*.ts", "a/**/b") is no comment start.
    .replace(/(?<![^\s;,(){}])\/\*(?:\*(?!\/)|\s)[\s\S]*?\*\//g, "")
    .replace(/^\s*(?:\/\/|#(?!!)|rem\b|::).*$/gim, "")
    .replace(/\s\/\/\s.*$/gm, "");
}
const EXTS = ["", ".ts", ".tsx", ".mjs", ".js", "/index.ts", "/index.tsx", "/index.mjs", "/index.js"];

/** Repo-relative tracked files plus untracked, not-ignored ones (a new test or module counts before `git add`). */
export function repoFiles(root) {
  const out = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 });
  return [...new Set(out.split("\0").filter(Boolean))].filter((f) => existsSync(path.join(root, f)));
}

/**
 * What changed: every file that differs from where this branch left the trunk (commits not on `base` yet, staged,
 * unstaged and untracked), deletions included. `base` is `origin/main`; with no such ref, HEAD.
 */
export function changedFiles(root, base = "origin/main") {
  const git = (...a) => execFileSync("git", a, { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 }).trim();
  let from = "HEAD";
  try {
    from = git("merge-base", "HEAD", base);
  } catch {}
  const diff = git("diff", "--name-only", "-z", "--no-renames", from).split("\0");
  const untracked = git("ls-files", "-z", "--others", "--exclude-standard").split("\0");
  return { base: from, files: [...new Set([...diff, ...untracked].filter(Boolean))].sort() };
}

/**
 * The dependency graph over `files` (repo-relative). `read(f)` gives a file's text (tests pass a map); `extra` adds
 * edges a file's text cannot show, e.g. a native helper exe -> its sources.
 * Returns Map<file, Set<file>> of direct dependencies.
 */
export function buildGraph(files, read, extra = {}) {
  const byName = new Map();
  const known = new Set([...files, ...Object.keys(extra)]);
  for (const f of files) {
    const b = path.posix.basename(f);
    if (!byName.has(b)) byName.set(b, []);
    byName.get(b).push(f);
  }
  for (const [exe] of Object.entries(extra)) {
    const b = path.posix.basename(exe);
    if (!byName.has(b)) byName.set(b, []);
    if (!byName.get(b).includes(exe)) byName.get(b).push(exe);
  }
  const deps = new Map();
  for (const f of files) {
    const d = new Set();
    if (READS.test(f)) {
      let text = "";
      try {
        text = stripComments(read(f) ?? "");
      } catch {}
      for (const m of text.matchAll(NAME)) if (!CONFIG.has(m[0])) for (const g of byName.get(m[0]) ?? []) if (g !== f && !TEST.test(g)) d.add(g);
      if (SOURCE.test(f)) {
        const dir = path.posix.dirname(f);
        for (const m of text.matchAll(SPEC)) {
          const base = path.posix.normalize(path.posix.join(dir, m[1]));
          const hit = EXTS.map((e) => base + e).find((c) => known.has(c));
          if (hit && hit !== f && !TEST.test(hit)) d.add(hit);
        }
      }
    }
    deps.set(f, d);
  }
  for (const [exe, sources] of Object.entries(extra)) deps.set(exe, new Set(sources));
  return deps;
}

/** Every file `start` reaches through the graph, itself included. */
export function closure(graph, start) {
  const seen = new Set([start]);
  const todo = [start];
  while (todo.length) for (const d of graph.get(todo.pop()) ?? []) if (!seen.has(d)) (seen.add(d), todo.push(d));
  return seen;
}

/** The members of `targets` whose closure holds a changed file. */
export function affected(graph, targets, changed) {
  const ch = new Set(changed);
  return targets.filter((t) => [...closure(graph, t)].some((f) => ch.has(f)));
}

/** Whether any changed file is in the closure of any of `roots`. */
export function touches(graph, roots, changed) {
  return affected(graph, roots, changed).length > 0;
}

/** The repo's graph, read from disk. */
export function repoGraph(root, files, extra = {}) {
  return buildGraph(files, (f) => readFileSync(path.join(root, f), "utf8"), extra);
}
