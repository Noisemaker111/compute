// Windows-only commands stay on the Windows PC: the hook never moves a command to a Linux box when the repo marks what
// it runs as Windows-only. Used by whyMove (hook.ts), so compute's own hook and Compute's cloud-route.ts both obey it.
//
// Why: the Dec 14 game worker trace found `bun run check` and `cargo test -p <crate>` moved to the VPS, where there is
// no ShooterGame.pdb: the prologue and symbol checks skipped themselves and the run came back green (a false green), and
// one run's log overwrote a local proof. Learning by failing on Linux was rejected (STATE.md 2026-12-12, rejected-fixes
// #1, #16): the decision is made from the repo's own marks before anything runs.
//
// A repo marks Windows-only work in its own files (MARKERS, data, not per-repo code):
//   - a Cargo crate with `test-os = [...]` (any table) that does not list "linux" (game `[package.metadata.game-test]`);
//   - a script or test file whose first 1 KB says `[\w-]+ check: this PC` or `windows-only` (Compute's host mark);
//   - a script, test file or crate source that reads a Windows-only artifact, such as ARK's client `ShooterGame.pdb`.
//     A file that only names one (fixture text in a test) says `compute: any OS` in its first 1 KB and is not marked
//     (Dec 21: compute's own hook.test.ts was pinned to Jon's PC for naming it).
// Used by placement too (compute.mjs withPin): an agent's own `compute -- ...` and a harness router obey the same marks.
// A script whose first 1 KB says `compute: here` changes the machine it runs on and runs where it was started (hereOnlyWhy).
// Wrappers (`timeout 590`, `time`, `env`, `nice`, `exec-sift --`) and `cd x &&` are seen through (statementsOf).
// `cargo` resolves `-p`/`--package`, `--manifest-path`, `--workspace` and the cwd's crate or workspace; `bun`/`node`
// resolve the script, the named test files, or a test sweep's files; `bun run`/`npm test` follow package.json scripts.
// Every scan exits at the first mark it finds and skips target/, node_modules/ and .git.
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import path from "node:path";
// @ts-ignore plain .mjs module
import { classifyOsCapability } from "./os-abstraction.mjs";

/** First-lines marks: a file that only runs on the Windows PC says so near its top. */
const HEAD_MARK = /^\s*(?:\/\/|#|\/\*+|\*)\s*(?:[\w-]+ check: this PC\b|windows-only\b)/im;
/** A script that must run on the machine that started it (it changes that machine's own settings): `// compute: here`. */
const HERE_MARK = /^\s*(?:\/\/|#|\/\*+|\*)\s*compute: here\b/im;
/** A file that names a Windows artifact without reading it (test fixtures) says so near its top. */
const ANY_OS_MARK = /^\s*(?:\/\/|#|\/\*+|\*)\s*compute: any OS\b/im;
/** Windows-only artifacts a file may read: a Linux box has none of these, so a run there skips or fakes the check. */
const READS_WINDOWS_ARTIFACT = /\bShooterGame\.pdb\b/;
/** `test-os = ["windows"]` (or any list without "linux") in a Cargo.toml. */
const TEST_OS = /^\s*test-os\s*=\s*\[([^\]]*)\]/m;

const SKIP_DIRS = new Set(["target", "node_modules", ".git", ".runs", "dist", "build"]);
const SOURCE_EXT = /\.(?:rs|[cm]?[jt]sx?)$/;
const TEST_FILE = /\.test\.[cm]?[jt]sx?$/;
const MAX_FILES = 4000;

const readHead = (file: string, bytes = 65536): string => {
  let fd = -1;
  try {
    fd = openSync(file, "r");
    const b = Buffer.allocUnsafe(bytes);
    return b.subarray(0, readSync(fd, b, 0, bytes, 0)).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd >= 0) closeSync(fd);
  }
};

// A controller needs the caller's files and submits its own worker jobs.
// This is independent of the OS. Don't move the controller with those jobs.
export function coordinatesJobs(body: string, dir: string): boolean {
  const [runner, ...args] = wordsOf(body);
  if (!/^(bun|node)(?:\.exe)?$/i.test(runner ?? "")) return false;
  const script = args[0] === "run" ? args[1] : args[0];
  if (!script || !/\.[cm]?[jt]s$/i.test(script)) return false;
  return /^\s*\/\/\s*compute: coordinator\b/im.test(readHead(path.resolve(dir, script), 1024));
}

/** Why this one file is Windows-only (its head mark or a Windows artifact it reads), else null. */
export function fileWhy(file: string): string | null {
  const text = readHead(file);
  if (!text) return null;
  if (HEAD_MARK.test(text.slice(0, 1024))) return `${path.basename(file)} is marked for this PC`;
  if (ANY_OS_MARK.test(text.slice(0, 1024))) return null;
  const m = READS_WINDOWS_ARTIFACT.exec(text);
  return m ? `${path.basename(file)} reads ${m[0]}` : null;
}

/** First file under `dir` (recursively, skipping build output) that `test` accepts and fileWhy flags; null if none. */
function scanTree(dir: string, test: (name: string) => boolean): string | null {
  let seen = 0;
  const stack = [dir];
  while (stack.length && seen < MAX_FILES) {
    const d = stack.pop()!;
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) stack.push(path.join(d, e.name));
      } else if (test(e.name)) {
        seen++;
        const why = fileWhy(path.join(d, e.name));
        if (why) return why;
      }
    }
  }
  return null;
}

// ---- cargo ----

const readText = (f: string) => {
  try {
    return readFileSync(f, "utf8");
  } catch {
    return null;
  }
};

/** Members of the workspace whose root Cargo.toml is `toml` in `root` (plain paths and one-level `dir/*` globs). */
function workspaceMembers(root: string, toml: string): string[] {
  const m = /\[workspace\][\s\S]*?\bmembers\s*=\s*\[([^\]]*)\]/.exec(toml);
  if (!m) return [];
  const out: string[] = [];
  for (const q of m[1].matchAll(/"([^"]+)"/g)) {
    const rel = q[1];
    if (rel.endsWith("/*")) {
      const base = path.join(root, rel.slice(0, -2));
      try {
        for (const e of readdirSync(base, { withFileTypes: true })) if (e.isDirectory()) out.push(path.join(base, e.name));
      } catch {}
    } else out.push(path.join(root, rel));
  }
  return out.filter((d) => existsSync(path.join(d, "Cargo.toml")));
}

/** Why this crate is Windows-only: its `test-os` leaves out linux, or its sources read a Windows artifact. */
export function crateWhy(crateDir: string): string | null {
  const toml = readText(path.join(crateDir, "Cargo.toml"));
  if (toml === null) return null;
  const name = /^\s*name\s*=\s*"([^"]+)"/m.exec(toml)?.[1] ?? path.basename(crateDir);
  const os = TEST_OS.exec(toml);
  if (os && !/"linux"/.test(os[1])) return `crate ${name} has test-os = [${os[1].trim()}]`;
  if (os) return null; // the crate says Linux is fine
  const src = scanTree(crateDir, (n) => SOURCE_EXT.test(n));
  return src ? `crate ${name}: ${src}` : null;
}

/** The nearest directory at or above `dir` (inside `stop`) holding a Cargo.toml, or null. */
function nearestCargo(dir: string, stop: string): string | null {
  let d = path.resolve(dir);
  for (let i = 0; i < 32; i++) {
    if (existsSync(path.join(d, "Cargo.toml"))) return d;
    if (path.resolve(d) === path.resolve(stop)) return null;
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
  return null;
}

/** The workspace root above (or at) a crate: the nearest Cargo.toml with a [workspace] table. */
function workspaceRoot(crateDir: string, stop: string): string | null {
  let d = crateDir;
  for (let i = 0; i < 32; i++) {
    const t = readText(path.join(d, "Cargo.toml"));
    if (t && /^\s*\[workspace\]/m.test(t)) return d;
    if (path.resolve(d) === path.resolve(stop)) return null;
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
  return null;
}

function cargoWhy(words: string[], dir: string, repo: string): string | null {
  const pkgs: string[] = [];
  let manifest: string | null = null;
  let workspace = false;
  for (let i = 2; i < words.length; i++) {
    const w = words[i];
    if (w === "--") break;
    if (w === "-p" || w === "--package") pkgs.push(words[++i] ?? "");
    else if (w.startsWith("--package=")) pkgs.push(w.slice(10));
    else if (/^-p\S/.test(w)) pkgs.push(w.slice(2));
    else if (w === "--manifest-path") manifest = words[++i] ?? null;
    else if (w.startsWith("--manifest-path=")) manifest = w.slice(16);
    else if (w === "--workspace" || w === "--all") workspace = true;
  }
  const start = manifest ? path.dirname(path.resolve(dir, manifest)) : nearestCargo(dir, repo);
  if (!start) return null;
  const wsRoot = workspaceRoot(start, repo);
  const wsToml = wsRoot ? readText(path.join(wsRoot, "Cargo.toml")) ?? "" : "";
  const members = wsRoot ? workspaceMembers(wsRoot, wsToml) : [];
  let crates: string[];
  if (pkgs.length) {
    const byName = new Map<string, string>();
    for (const m of [...members, start]) {
      const n = /^\s*name\s*=\s*"([^"]+)"/m.exec(readText(path.join(m, "Cargo.toml")) ?? "")?.[1];
      if (n) byName.set(n, m);
    }
    crates = pkgs.map((p) => byName.get(p)).filter((x): x is string => !!x);
  } else if (workspace || (start === wsRoot && !/^\s*\[package\]/m.test(wsToml))) {
    crates = members; // a virtual workspace root runs every member
  } else crates = [start];
  for (const c of crates) {
    const why = crateWhy(c);
    if (why) return why;
  }
  return null;
}

// ---- bun / node / package scripts ----

const RUNNERS = /^(?:bun|node|npx|bunx|tsx|deno)$/;

function scriptWhy(words: string[], dir: string, repo: string, depth: number): string | null {
  const [cmd, sub] = words;
  // `bun run <script>`, `npm test`, `pnpm run x`: follow the package.json script.
  const runScript = /^(?:bun|npm|pnpm|yarn)$/.test(cmd) && (sub === "run" ? words[2] : sub === "test" || sub === "t" ? (cmd === "bun" ? null : "test") : null);
  if (runScript && depth < 4) {
    const pkg = readText(path.join(dir, "package.json"));
    let script: unknown;
    try {
      script = pkg ? JSON.parse(pkg).scripts?.[runScript] : undefined;
    } catch {}
    if (typeof script === "string") {
      for (const part of script.split(/&&|\|\||;/)) {
        const why = windowsOnlyIn(part.trim(), dir, repo, depth + 1);
        if (why) return `package script "${runScript}": ${why}`;
      }
      return null;
    }
    if (cmd !== "bun") return null; // `bun run file.ts` with no such script runs the file: checked below
  }
  if (!RUNNERS.test(cmd)) return null;
  const testSweep = (cmd === "bun" && sub === "test") || words.includes("--test");
  const files: string[] = [];
  const dirs: string[] = [];
  for (let i = 1; i < words.length; i++) {
    const w = words[i];
    if (w.startsWith("-") || w === "test" || w === "x") continue;
    const p = path.resolve(dir, w);
    let st: import("node:fs").Stats | null = null;
    try {
      st = statSync(p);
    } catch {}
    if (st?.isDirectory()) dirs.push(p);
    else if (st?.isFile()) files.push(p);
    if (!testSweep && st?.isFile()) break; // `bun tools/check.ts --flags`: the script is the first file
  }
  for (const f of files) {
    const why = fileWhy(f);
    if (why) return why;
  }
  if (testSweep && !files.length) for (const d of dirs.length ? dirs : [dir]) {
    const why = scanTree(d, (n) => TEST_FILE.test(n));
    if (why) return why;
  }
  return null;
}

/** Words of a simple command body (quotes removed), after its leading ENV=VAL words. */
function wordsOf(body: string): string[] {
  const words = (body.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((w) => w.replace(/^["']|["']$/g, ""));
  let i = 0;
  while (i < words.length && /^[A-Za-z_]\w*=/.test(words[i])) i++;
  return words.slice(i);
}

function windowsOnlyIn(body: string, dir: string, repo: string, depth: number): string | null {
  const words = wordsOf(body);
  if (!words.length) return null;
  const cmd = path.basename(words[0]).replace(/\.(?:exe|cmd)$/i, "").toLowerCase();
  words[0] = cmd;
  if (cmd === "cargo") return cargoWhy(words, dir, repo);
  return scriptWhy(words, dir, repo, depth);
}

/** The working tree `dir` sits in (nearest `.git` dir or worktree file), else `dir`'s filesystem root. */
function treeRoot(dir: string): string {
  let d = path.resolve(dir);
  for (let i = 0; i < 64; i++) {
    if (existsSync(path.join(d, ".git"))) return d;
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  return path.parse(path.resolve(dir)).root;
}

/** Wrappers that run the rest of their words as the command: `timeout 590 cargo test` is a cargo test. */
const WRAPPER = /^(?:(?:timeout\s+(?:-[a-z]+(?:\s+\S+)?\s+)*\d+(?:\.\d+)?[smhd]?|time(?:\s+-p)?|nice(?:\s+-n\s*-?\d+)?|env(?:\s+-i)?|exec-sift\s+(?:--tail\s+\d+\s+)?--)\s+)+/;

/**
 * The simple statements of a line, each with the directory it runs in: `cd crate && timeout 590 cargo test -p x`
 * is `cargo test -p x` in crate. A wrapper or a `cd` hid a whole line from the marks before (2026-12-21: `timeout
 * 590 cargo test -p <crate>` went to a Linux box twice, exit 101, though its crate says test-os = ["windows"]).
 */
function statementsOf(body: string, dir: string): Array<{ body: string; dir: string }> {
  const out: Array<{ body: string; dir: string }> = [];
  let here = dir;
  for (const raw of body.split(/&&|\|\||;|\n|\|/)) {
    const s = raw.trim().replace(WRAPPER, "");
    if (!s) continue;
    const cd = /^(?:cd|pushd)\s+(?:"([^"]+)"|'([^']+)'|(\S+))$/.exec(s);
    if (cd) {
      here = path.resolve(here, cd[1] ?? cd[2] ?? cd[3]);
      continue;
    }
    out.push({ body: s, dir: here });
  }
  return out;
}

/** Why `body`, run in `dir`, must stay on the Windows PC (the repo marks what it runs as Windows-only), else null. */
export function windowsOnlyWhy(body: string, dir: string): string | null {
  try {
    const cap = classifyOsCapability(body);
    if (cap.scope === "windows-only") return cap.reason ?? "Windows-only command";
    const root = treeRoot(dir);
    for (const s of statementsOf(body, dir)) {
      const why = windowsOnlyIn(s.body, s.dir, root, 0);
      if (why) return why;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Why `body` must run on the machine that typed it, else null: a script whose first 1 KB says `compute: here` (it
 * reads or changes this machine: its global git config, its installed tools, its desktop). Only the repo knows that, so
 * it says so in the file; nothing is inferred from a command's name.
 */
export function hereOnlyWhy(body: string, dir: string): string | null {
  try {
    for (const s of statementsOf(body, dir)) {
      const [runner, ...args] = wordsOf(s.body);
      if (!runner) continue;
      const script = /^(bun|node|tsx|deno|python3?|bash|sh)(?:\.exe)?$/i.test(path.basename(runner))
        ? args.find((a) => !a.startsWith("-") && a !== "run")
        : runner;
      if (!script || !/\.(?:[cm]?[jt]sx?|py|sh)$/i.test(script)) continue;
      const file = path.resolve(s.dir, script);
      if (HERE_MARK.test(readHead(file, 1024))) return `${path.basename(file)} is marked compute: here`;
    }
    return null;
  } catch {
    return null;
  }
}
