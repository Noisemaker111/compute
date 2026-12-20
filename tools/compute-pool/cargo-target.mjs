// The build target travels with a cargo command: `cargo build` typed on a Windows PC means "build for this PC's
// triple" (x86_64-pc-windows-msvc); the same words on Linux mean linux-gnu. When a Linux place runs a Windows caller's
// compile-only cargo command (check, build, clippy, doc, rustc), cargoForPlace() rewrites it to build that same target
// with the Linux cross toolchain (`cargo xwin <sub> --target <triple>`) and says what the place must have for it.
// Commands that execute what they build (test, run, bench, nextest) with no --target stay native, as the owner asked
// (2026-12-12: "being on linux is fine as long as it does what i want"). A Windows place, a non-Windows caller, an
// explicit non-msvc --target or any command line it cannot read for certain is left untouched (null).
// Test: tools/compute-pool/cargo-target.test.mjs.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const CROSS_TOOL = "cargo-xwin";
const COMPILE = new Set(["build", "check", "clippy", "doc", "rustc"]);
const BRINGS_BACK = new Set(["build", "rustc"]);
const ALIASES = { b: "build", c: "check", d: "doc", r: "run", t: "test" };
// Cargo's global options that may come before the subcommand; those with a value take the next word.
const GLOBAL_FLAGS = new Set(["-q", "--quiet", "-v", "-vv", "-vvv", "--verbose", "--frozen", "--locked", "--offline"]);
const GLOBAL_VALUED = new Set(["--color", "--config", "-Z"]);
// Programs that mean the same on every OS, so a pipe into them or a `cd` keeps the command fully cross-built.
const NEUTRAL = new Set(["cd", "tail", "head", "grep", "cat", "tee", "true"]);
const TRIPLE = /^[a-z0-9_]+(?:-[a-z0-9_.]+){2,3}$/;

/** Unreadable for certain: the caller leaves the command as it is. */
class Uncertain extends Error {}
const unsure = (why) => { throw new Uncertain(why); };

/**
 * Words and separators with their offsets in the command. Quotes are removed from `val`; `dyn` marks a word whose
 * value bash would expand ($VAR). Subshells, command substitution, heredocs and background `&` are uncertain.
 */
export function lex(cmd) {
  const out = [];
  const s = String(cmd);
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === " " || c === "\t" || c === "\r") { i++; continue; }
    if (c === "\n" || c === ";") { out.push({ sep: c, start: i, end: i + 1 }); i++; continue; }
    if (s.startsWith("&&", i) || s.startsWith("||", i)) { out.push({ sep: s.slice(i, i + 2), start: i, end: i + 2 }); i += 2; continue; }
    if (c === "|") { if (s[i + 1] === "&") unsure("|&"); out.push({ sep: "|", start: i, end: i + 1 }); i++; continue; }
    if (c === "#") { while (i < s.length && s[i] !== "\n") i++; continue; }
    if (c === "&" && s[i + 1] !== ">") unsure("background &");
    if ("()`{}".includes(c)) unsure(`${c} grouping or substitution`);
    const start = i;
    let val = "";
    let dyn = false;
    while (i < s.length) {
      const ch = s[i];
      if (" \t\r\n;|()`".includes(ch)) {
        if ("()`".includes(ch)) unsure(`${ch} in a word`);
        break;
      }
      if (ch === "&") {
        if (s[i - 1] === ">" || s[i - 1] === "<" || s[i + 1] === ">") { val += ch; i++; continue; }
        break;
      }
      if (ch === "<" && s[i + 1] === "<") unsure("heredoc");
      if (ch === "'") {
        const close = s.indexOf("'", i + 1);
        if (close < 0) unsure("unclosed quote");
        val += s.slice(i + 1, close);
        i = close + 1;
        continue;
      }
      if (ch === '"') {
        i++;
        while (i < s.length && s[i] !== '"') {
          if (s[i] === "\\" && '"\\$`'.includes(s[i + 1])) { val += s[i + 1]; i += 2; continue; }
          if (s[i] === "$" || s[i] === "`") dyn = true;
          val += s[i++];
        }
        if (i >= s.length) unsure("unclosed quote");
        i++;
        continue;
      }
      if (ch === "\\") { val += s[i + 1] ?? ""; i += 2; continue; }
      if (ch === "$") dyn = true;
      val += ch;
      i++;
    }
    out.push({ raw: s.slice(start, i), val, dyn, start, end: i });
  }
  return out;
}

const REDIRECT = /^(?:\d+|&)?(?:>>?|<)/;
const REDIRECT_DONE = /^(?:\d+|&)?(?:>>?|<)(?:&(?:\d+|-))?$/;

/** Split lexed tokens into segments of command words, redirections dropped; `pipeIn` marks a segment fed by `|`. */
function segments(tokens) {
  const segs = [];
  let words = [];
  let pipeIn = false;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.sep) {
      if (words.length) segs.push({ words, pipeIn });
      words = [];
      pipeIn = t.sep === "|";
      continue;
    }
    if (REDIRECT.test(t.raw) && !t.raw.startsWith("'") && !t.raw.startsWith('"')) {
      if (!words.length) unsure("redirection before the command");
      // `>` alone takes the next word as its file; `2>&1` and `>file` are whole.
      if (REDIRECT_DONE.test(t.raw) && !/&\d+$|&-$/.test(t.raw)) i++;
      continue;
    }
    words.push(t);
  }
  if (words.length) segs.push({ words, pipeIn });
  return segs;
}

const mentionsCargo = (w) => /(?:^|[\s/\\])cargo(?:\.exe)?(?:\s|$)/.test(w.val);

/** `[build] target` / `target-dir` from cargo config text; `[]` arrays are uncertain. */
export function configBuild(text) {
  const out = {};
  let section = "";
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, "").trim();
    if (!line || line.startsWith("#")) continue;
    const head = /^\[([^\]]+)\]$/.exec(line);
    if (head) { section = head[1].trim(); continue; }
    const m = /^([A-Za-z0-9_.\-"]+)\s*=\s*(.+)$/.exec(line);
    if (!m) continue;
    const key = (section ? `${section}.` : "") + m[1].replace(/"/g, "");
    if (key !== "build.target" && key !== "build.target-dir") continue;
    const v = /^"([^"]*)"$|^'([^']*)'$/.exec(m[2].trim());
    if (!v) unsure(`${key} is not a plain string`);
    out[key === "build.target" ? "target" : "targetDir"] = v[1] ?? v[2];
  }
  return out;
}

/** The nearest .cargo/config(.toml) values cargo would use: from the cwd up, then from the manifest dir up, then CARGO_HOME. */
function cargoConfig(cwd, manifestDir, { readFile, home }) {
  const found = {};
  const dirs = [];
  for (const start of [cwd, manifestDir]) {
    for (let d = start; d; ) {
      if (!dirs.includes(d)) dirs.push(d);
      const up = path.dirname(d);
      if (up === d) break;
      d = up;
    }
  }
  const files = dirs.flatMap((d) => [path.join(d, ".cargo", "config.toml"), path.join(d, ".cargo", "config")]);
  if (home) files.push(path.join(home, "config.toml"), path.join(home, "config"));
  for (const f of files) {
    let text;
    try { text = readFile(f); } catch { continue; }
    if (text == null) continue;
    const c = configBuild(text);
    if (c.target && !found.target) found.target = c.target;
    // A relative target-dir is relative to the folder holding .cargo (or CARGO_HOME itself).
    if (c.targetDir && !found.targetDir) found.targetDir = path.resolve(path.basename(path.dirname(f)) === ".cargo" ? path.dirname(path.dirname(f)) : path.dirname(f), c.targetDir);
  }
  return found;
}

const profileDir = (p) => (p === "dev" || p === "test" ? "debug" : p === "bench" ? "release" : p);

/** One cargo segment's words -> what it means, or null when it is not a cargo invocation. */
function readCargo(words) {
  let i = 0;
  const env = {};
  while (i < words.length && /^[A-Za-z_]\w*=/.test(words[i].val)) {
    const [k, ...v] = words[i].val.split("=");
    if (words[i].dyn) unsure(`${k}=$...`);
    env[k] = v.join("=");
    i++;
  }
  const prog = words[i];
  if (!prog || !/^cargo(?:\.exe)?$/i.test(path.basename(prog.val.replace(/\\/g, "/")))) return null;
  const cargoWord = prog;
  i++;
  let toolchain = null;
  if (words[i]?.val.startsWith("+")) toolchain = words[i++];
  const globals = [];
  while (words[i]?.val.startsWith("-")) {
    const w = words[i];
    const name = w.val.split("=")[0];
    if (GLOBAL_FLAGS.has(w.val)) globals.push(w), i++;
    else if (GLOBAL_VALUED.has(name)) {
      globals.push(w);
      i++;
      if (!w.val.includes("=")) globals.push(words[i++]);
    } else unsure(`cargo option ${w.val} before the subcommand`);
  }
  const subWord = words[i];
  if (!subWord) return { sub: null };
  const sub = ALIASES[subWord.val] ?? subWord.val;
  const o = { env, cargoWord, toolchain, globals, subWord, sub, targets: [], manifest: null, profile: null, targetDir: null };
  for (const g of globals) if (g && /build\.target/.test(g.val)) unsure("--config build.target");
  for (i++; i < words.length; i++) {
    const w = words[i];
    if (w.val === "--") break;
    const eq = w.val.indexOf("=");
    const name = w.val.startsWith("--") && eq > 0 ? w.val.slice(0, eq) : w.val;
    const value = () => {
      if (eq > 0 && w.val.startsWith("--")) { if (w.dyn) unsure(`${name}=$...`); return w.val.slice(eq + 1); }
      const v = words[++i];
      if (!v || v.dyn) unsure(`${name} value`);
      return v.val;
    };
    if (name === "--target") o.targets.push(value());
    else if (name === "--manifest-path") o.manifest = value();
    else if (name === "--target-dir") o.targetDir = value();
    else if (name === "--profile") o.profile = value();
    else if (name === "--release" || name === "-r") o.profile ??= "release";
    else if (name === "--config" && /build\.target/.test(value())) unsure("--config build.target");
  }
  if (o.targets.length > 1) unsure("several --target");
  if (env.CARGO_BUILD_TARGET != null) unsure("CARGO_BUILD_TARGET");
  if (o.targets[0] && !TRIPLE.test(o.targets[0])) unsure("--target is a path, not a triple");
  if (o.manifest && (path.isAbsolute(o.manifest) || /^[A-Za-z]:/.test(o.manifest))) unsure("absolute --manifest-path");
  return o;
}

/**
 * The command for a place, given the caller's host triple and the place's OS, plus what the place must have.
 * Returns null when nothing changes, else:
 *   { cmd, target, needs: [{ tool, target }], builds: [{ dir, manifest, typedTargetDir, localTargetDir, sub }], whole }
 * builds: one per `cargo build`/`rustc`, for bringing the .exe/.dll back: `dir` is the segment's folder relative to the
 * command's start (after `cd`), `sub` is `<triple>/<profile>` on the place, `local` is where the caller's own build
 * would put them (`<target dir>/<profile>` with no --target typed, `<target dir>/<triple>/<profile>` with one).
 * whole: every segment is a cross-built compile or an OS-neutral `cd`/pipe reader, so a failure is the build's own.
 * opts: { hostTriple, placeOs, cwd, env (the caller's, for CARGO_TARGET_DIR), readFile (null = missing), cargoHome }
 */
export function cargoForPlace(cmd, { hostTriple, placeOs, cwd = process.cwd(), env = process.env, readFile = (f) => readFileSync(f, "utf8"), cargoHome = env.CARGO_HOME || path.join(os.homedir(), ".cargo"), artifactsOnly = false, trackArtifacts = false } = {}) {
  if (placeOs !== "linux" || !/-windows-msvc$/.test(hostTriple ?? "")) return null;
  try {
    const segs = segments(lex(cmd));
    const edits = [];
    const needs = [];
    const builds = [];
    let whole = segs.length > 0;
    let dir = ".";
    for (const seg of segs) {
      const head = seg.words.find((w) => !/^[A-Za-z_]\w*=/.test(w.val));
      const c = readCargo(seg.words);
      if (!c) {
        if (seg.words.some(mentionsCargo)) unsure("cargo inside another command");
        const name = head ? path.basename(head.val) : "";
        if (name === "cd") {
          const to = seg.words[seg.words.indexOf(head) + 1];
          if (!to || to.dyn || path.isAbsolute(to.val) || /^[A-Za-z]:|^[~-]/.test(to.val)) unsure("cd target");
          dir = path.posix.join(dir, to.val.replace(/\\/g, "/"));
        } else if (!(NEUTRAL.has(name) && (seg.pipeIn || name === "true"))) whole = false;
        continue;
      }
      if (!c.sub) { whole = false; continue; }
      const here = path.resolve(cwd, dir);
      const manifestDir = c.manifest ? path.dirname(path.resolve(here, c.manifest)) : here;
      if (!(artifactsOnly ? BRINGS_BACK : COMPILE).has(c.sub)) { whole = false; continue; }
      const cfg = cargoConfig(here, manifestDir, { readFile, home: cargoHome });
      const typed = c.targets[0] ?? cfg.target ?? null;
      const target = typed ?? hostTriple;
      if (!/-windows-msvc$/.test(target)) { whole = false; continue; }
      // `cargo [+tc] [globals] <sub>` -> `cargo [+tc] xwin <sub> [--target T] [globals]`: global options are valid after
      // the subcommand too, and cargo does not hand them to an external subcommand like xwin.
      const from = c.globals[0]?.start ?? c.subWord.start;
      const add = c.targets.length ? "" : ` --target ${target}`;
      const globals = c.globals.length ? ` ${c.globals.map((g) => g.raw).join(" ")}` : "";
      const rewrite = { start: from, end: c.subWord.end, text: `xwin ${c.sub}${add}${globals}` };
      edits.push(rewrite);
      if (!needs.some((n) => n.target === target)) needs.push({ tool: CROSS_TOOL, target });
      if (BRINGS_BACK.has(c.sub)) {
        const end = seg.words.findIndex((w) => w.val === "--");
        const format = seg.words.findIndex((w, i) => (end < 0 || i < end) && /^--message-format(?:=|$)/.test(w.val));
        const value = format < 0 ? "" : seg.words[format].val.split("=")[1] ?? seg.words[format + 1]?.val ?? "";
        if (trackArtifacts) {
          edits.push({ start: c.cargoWord.start, end: c.cargoWord.start, text: `cw_cargo_artifacts ${builds.length} ${value.startsWith("json") ? "json" : "render"} ` });
          if (!value.startsWith("json")) {
            if (format < 0) rewrite.text += " --message-format=json-render-diagnostics";
            else edits.push({
              start: seg.words[format].start,
              end: seg.words[format + (seg.words[format].val.includes("=") ? 0 : 1)].end,
              text: "--message-format=json-render-diagnostics",
            });
          }
        }
        const prof = profileDir(c.profile ?? "dev");
        const typedTargetDir = c.targetDir ?? c.env.CARGO_TARGET_DIR ?? null;
        const localBase = typedTargetDir != null ? path.resolve(here, typedTargetDir)
          : env.CARGO_TARGET_DIR ? path.resolve(cwd, env.CARGO_TARGET_DIR)
          : cfg.targetDir ?? null;
        builds.push({
          dir,
          manifest: c.manifest,
          typedTargetDir,
          // null: the workspace's own target/, which only the place can name exactly (cargo locate-project).
          localTargetDir: localBase,
          sub: `${target}/${prof}`,
          local: typed ? `${target}/${prof}` : prof,
          ...(trackArtifacts && { tracked: true }),
        });
      }
    }
    if (!edits.length) return null;
    let out = String(cmd);
    for (const e of edits.sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end);
    return { cmd: out, target: needs[0].target, needs, builds, whole };
  } catch (e) {
    if (e instanceof Uncertain) return null;
    throw e;
  }
}

let cachedHost;
/** This machine's Rust host triple: rustup's default host (a file read), else `rustc -vV`; null without Rust. */
export function hostTriple({ home = os.homedir(), env = process.env, readFile = (f) => readFileSync(f, "utf8"), rustc = () => execFileSync("rustc", ["-vV"], { encoding: "utf8", timeout: 5000, windowsHide: true }) } = {}) {
  if (cachedHost !== undefined && arguments.length === 0) return cachedHost;
  let triple = null;
  try {
    const text = readFile(path.join(env.RUSTUP_HOME || path.join(home, ".rustup"), "settings.toml"));
    triple = /^default_host_(?:triple|tuple)\s*=\s*"([^"]+)"/m.exec(text)?.[1] ?? null;
  } catch {}
  if (!triple) {
    try { triple = /^host:\s*(\S+)/m.exec(rustc())?.[1] ?? null; } catch {}
  }
  if (arguments.length === 0) cachedHost = triple;
  return triple;
}
