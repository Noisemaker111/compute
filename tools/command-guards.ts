// Vendored from ~/.compute-fleet/tools/command-guards.ts (edit there, then re-copy; scripts/check.mjs fails on drift).
//
// Each guard takes one shell line and returns a safer line that does the same job, or null to leave it alone. They run
// before the compute hook's own opt-outs (COMPUTE_JOB_ID, COMPUTE_HOOK_OFF), so pool jobs and sandboxes get them too;
// only COMMAND_GUARDS_OFF=1 in the hook's environment turns them off. A guard that can't be sure of a line's shape
// returns null: the line runs as written, exactly as before guards existed.
//
// Guards (rewrite; applied to each `&&` / `||` / `;` part of a line, see splitTop):
//   ssh  `ssh [opts] host "cmd"` -> `watch-run ssh --stall 300s [opts] host -- "cmd"`. Plain ssh waits until every
//        remote process holding its stdout/stderr exits, so a detached grandchild (wineserver, a daemon) hangs the agent
//        forever with no output (a sub-thread sat silent for 48 minutes, 2026-12-08). watch-run ssh runs the command in
//        its own process group with output through temp files, returns when the command itself exits, kills the group,
//        and exits 124 after 300 s with no output and no CPU or I/O in the group. Left alone: interactive ssh, piped or
//        redirected stdin, forwards and tunnels (-N -L -R -D -W), -f/-M/-s/-t, `--`, lines that start something on
//        purpose in the background (nohup, setsid, tmux, `&`, ...), and anything with plumbing it does not parse.
//        Compound lines (`cd x && ssh t3-host uptime; echo ok`) get each ssh part rewritten: 446 raw ssh calls on 2026-12-09
//        sat in such lines, which the single-command parser refused.
//   show  a build/test line ending in `2>&1 | Select-Object -Last N`, `| tail -n N` or `| tail -N` ->
//        `watch-run show --last N -- <cmd>` (same N), which logs the full output under .runs/ and prints the first
//        error block, then the last N lines, then the log path: a bare tail/select kept only the end, cutting off
//        the first compile error and forcing a rerun (26 truncate-then-rerun pairs in 24 h of agent shell use,
//        2026-12-12). On pwsh, a non-build line ending in `| tail`/`| head`/`| wc -l` (all "not recognized" there)
//        is translated to Select-Object -Last/-First or Measure-Object -Line instead.
// Checks (checkCommand; block, never rewrite):
//   own-output  waiting on the agent's own background task's `tasks/<id>.output` (watch-run, tail -f, Get-Content -Wait,
//               sleep loops) is denied: the harness re-invokes the agent when that task exits (one MMT thread burned
//               47 min polling its own .output, 2026-12-09).
//   stall-0     `watch-run ... --stall 0` turns off the only hang detector and is denied (158 a day on 2026-12-09
//               while it was only a notice), with the flag to type instead.
//   pwsh-nested-bash  from pwsh, `compute ... -- bash -lc '...'\''...'` is denied: pwsh ends the string at `'\'`, so the
//               job gets a broken script (19% of 70 such calls failed, 2026-12-09); put the script in a .runs/ file.
//   poll-loop   any sleep/poll loop (`while/until/for ... sleep`, PowerShell `while/do/for ... Start-Sleep`, inline
//               `python`/`bun`/`node` `while ... sleep`, or standalone blind `sleep >= 5` / `Start-Sleep >= 5`), even
//               wrapped inside `watch-run ssh` or `compute run`, is denied: `while pgrep -f ...` even matches its own
//               shell command line and hangs forever (73 min on ARK, 2026-12-09). Use `watch-run wait --proc|--pid --exit|--file|--log --until|--port|--http`.
//   presence-probe  a process-exists check standing in for "is the owner using <game/app>" (`tasklist ... ShooterGame`, `Get-Process <game>`,
//               `Stop-Process`/`taskkill` of a game exe): denied for the owner's games/apps (ShooterGame, BlackOps3/BO3, javaw, ArkAscended,
//               steam) because on 2026-12-13 the open pid was the accept rig's own stuck ARK while the owner was in T3 Code, and agents
//               reported "the owner is playing" for hours. Use `presence <app>`; killing needs a `presence ... may-close` result first. Generic
//               process tools (taskkill of a build pid, watching your own run) are not games and pass.
//   systemd-run  transient `.service` units (`systemd-run` without `--scope`) without explicit WorkingDirectory (they always start in $HOME),
//               with `--collect`/`-G` (erases failed unit status on instant death), without log capture or with truncating `file:`/`truncate:`/`>`,
//               with relative ExecStart paths (`./...`), or preceded by `rm`/`>` wiping a `.log` file (duplicate exec deletes active log mid-run).
//
// Add a guard: write `{ name, apply(command, ctx) }`, append it to GUARDS, and add its cases to command-guards.test.ts.
import { readFileSync } from "node:fs";

/** How the shell that runs the line quotes: POSIX (Claude Code's Bash, Codex off Windows) or pwsh (Codex on Windows). */
export type Quote = "posix" | "pwsh";
export type GuardCtx = { quote: Quote; platform: string; watchRunSsh?: boolean; watchRunShow?: boolean };
export type Guard = { name: string; apply(command: string, ctx: GuardCtx): string | null };

/** Read-only filters that may trail a command; they read its output on this side of the pipe. */
export const FILTER_RE = /^(?:tail|head|grep|rg|Select-Object|sort|uniq|wc)(?:\s|$)/i;

type Word = { val: string; start: number; end: number };

/**
 * One simple command, optionally `2>&1`, optionally `| filter ...`: its words (unquoted value and raw span), where the
 * command ends, and nothing else. Null for any other plumbing (`;`, `&`, `&&`, `||`, `<`, `>`, subshells, `$(`,
 * backticks, newlines, comments, braces) or an unclosed quote.
 * Head-only callers are identifying a command, so they can use its literal prefix before shell plumbing.
 */
export function simpleLine(s: string, quote: Quote, headOnly = false): { words: Word[]; end: number } | null {
  if (!s || (!headOnly && s.length > 4000)) return null;
  const pwsh = quote === "pwsh";
  const words: Word[] = [];
  let end = -1; // end of the command, before 2>&1 and the first pipe
  let cur: Word | null = null;
  let q: string | null = null;
  const pipes: number[] = [];
  const prefix = (i: number) => headOnly && words.length ? { words: cur ? words.slice(0, -1) : words, end: i } : null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "`") return prefix(i); // command substitution or escape: too clever to rewrite
    if (c === "\n" || c === "\r") return headOnly && !q ? { words, end: i } : null;
    const inCmd = end < 0;
    if (q) {
      if (c === q) {
        if (pwsh && s[i + 1] === q) i++; // pwsh '' and "" are a literal quote
        else q = null;
        if (inCmd && cur && q) cur.val += c;
      } else {
        if (c === "\\" && q === '"' && !pwsh) {
          if (inCmd && cur) cur.val += s[i + 1] ?? "";
          i++;
        } else if (inCmd && cur) cur.val += c;
        if (c === "$" && s[i + 1] === "(" && q === '"') return prefix(i);
      }
      continue;
    }
    if (/\s/.test(c)) {
      if (cur && inCmd) cur.end = i;
      cur = null;
      continue;
    }
    if (c === ">" || (c === "2" && s.startsWith("2>&1", i))) {
      if (headOnly) return { words, end: i };
      if (!s.startsWith("2>&1", c === ">" ? i - 1 : i) || cur || !/\s/.test(s[i + 4] ?? " ")) return null;
      if (inCmd) end = i;
      i += 3;
      continue;
    }
    if (c === "|") {
      if (headOnly) return { words, end: i };
      if (s[i + 1] === "|") return null;
      if (inCmd) end = i;
      pipes.push(i);
      continue;
    }
    if (";&<(){}#".includes(c)) return headOnly ? { words, end: i } : null;
    if (c === "$" && s[i + 1] === "(") return prefix(i);
    if (!inCmd) {
      if (c === "'" || c === '"') q = c;
      continue;
    }
    if (!cur) words.push((cur = { val: "", start: i, end: s.length }));
    if (c === "'" || c === '"') q = c;
    else if (c === "\\" && !pwsh) {
      cur.val += s[i + 1] ?? "";
      i++;
    } else cur.val += c;
  }
  if (q) return null;
  if (end < 0) end = s.length;
  for (let k = 0; k < pipes.length; k++) {
    const seg = s.slice(pipes[k] + 1, pipes[k + 1] ?? s.length).trim();
    if (!FILTER_RE.test(seg)) return null;
  }
  // Nothing but whitespace may sit between the command and its 2>&1 or pipe.
  const tail = s.slice(end);
  if (tail && !/^(?:2>&1)?\s*(?:\|.*)?$/s.test(tail.replace(/^\s+/, ""))) return null;
  return words.length ? { words, end } : null;
}

// ---- ssh ----

/** ssh flags with no argument that keep an ordinary run-a-command session. */
const SSH_FLAGS = new Set("46AaCgKknqTvXxYy");
/** ssh flags that take an argument and keep an ordinary session. */
const SSH_ARG_FLAGS = new Set("BbcEeFIiJlmoPpSw");
/** `-o` keys that forward, tunnel, change the session or run local commands: those lines stay as written. */
const SSH_BLOCKED_OPTS = /^(?:LocalForward|RemoteForward|DynamicForward|RequestTTY|RemoteCommand|LocalCommand|PermitLocalCommand|ForkAfterAuthentication|SessionType|StdinNull|Tunnel|TunnelDevice)$/i;
/** A remote command that starts something on purpose to outlive the ssh session: watch-run ssh would kill it at exit. */
const DETACHES = /\b(?:nohup|setsid|disown|tmux|screen|systemd-run|start-stop-daemon|daemonize|pm2|forever)\b|(?:^|[^&<>0-9|])&(?![&>])/;

let watchRunSshCache: boolean | undefined;
/** True when the `watch-run` on PATH has the ssh mode (an older install would reject `watch-run ssh`). */
export function watchRunHasSsh(): boolean {
  if (watchRunSshCache !== undefined) return watchRunSshCache;
  try {
    const bin = Bun.which("watch-run");
    const b = bin ? readFileSync(bin) : null;
    // The heartbeat marker is in both builds: UTF-8 in the Linux .mjs, UTF-16 in the .NET exe's string heap.
    watchRunSshCache = !!b && (b.includes("watch-run-alive") || b.includes(Buffer.from("watch-run-alive", "utf16le")));
  } catch {
    watchRunSshCache = false;
  }
  return watchRunSshCache;
}

export const sshGuard: Guard = {
  name: "ssh",
  apply(command, ctx) {
    if (!/^\s*ssh\s/.test(command)) return null;
    const line = simpleLine(command.trim(), ctx.quote);
    if (!line) return null;
    const { words, end } = line;
    if (words[0].val !== "ssh" || command.trim().slice(words[0].start, words[0].end) !== "ssh") return null;
    // Git Bash rewrites /c/... and ~ paths for the native watch-run.exe and not for its own ssh, so on Windows an ssh
    // option holding one would reach ssh differently; such lines stay as written.
    const msysPaths = ctx.quote === "posix" && ctx.platform === "win32";
    let i = 1;
    for (; i < words.length; i++) {
      const w = words[i].val;
      if (!w.startsWith("-")) break;
      if (w === "-" || w === "--") return null;
      for (let k = 1; k < w.length; k++) {
        const f = w[k];
        if (SSH_FLAGS.has(f)) continue;
        if (!SSH_ARG_FLAGS.has(f)) return null; // -N -L -R -D -W -f -M -s -t -G -V -O -Q or unknown
        let v = w.slice(k + 1);
        if (!v) {
          if (++i >= words.length) return null;
          v = words[i].val;
        }
        if (f === "o" && SSH_BLOCKED_OPTS.test(v.split(/[=\s]/)[0])) return null;
        if (msysPaths && /(?:^|=)(?:\/|~)/.test(v)) return null;
        break;
      }
    }
    const host = words[i];
    const remote = words[i + 1];
    if (!host || !remote || remote.val.startsWith("-")) return null; // no command: interactive login
    const s = command.trim();
    if (DETACHES.test(s.slice(remote.start, end))) return null;
    if (!(ctx.watchRunSsh ?? watchRunHasSsh())) return null;
    const env = msysPaths ? "MSYS_NO_PATHCONV=1 " : "";
    return `${env}watch-run ssh --stall 300s${s.slice(words[0].end, host.end)} --${s.slice(host.end)}`;
  },
};

// ---- show (first error + last N, full log under .runs/) ----

let watchRunShowCache: boolean | undefined;
/** True when the `watch-run` on PATH has the show mode (an older install would reject `watch-run show`). */
export function watchRunHasShow(): boolean {
  if (watchRunShowCache !== undefined) return watchRunShowCache;
  try {
    const bin = Bun.which("watch-run");
    const b = bin ? readFileSync(bin) : null;
    watchRunShowCache = !!b && (b.includes("watch-run show") || b.includes(Buffer.from("watch-run show", "utf16le")));
  } catch {
    watchRunShowCache = false;
  }
  return watchRunShowCache;
}

/** Commands that are always a build/test/run: ending one in a tail hides its first error. */
const BUILD_CMDS = new Set([
  "cargo", "rustc", "go", "make", "gmake", "cmake", "ninja", "dotnet", "msbuild", "mvn", "gradle", "gradlew", "mvnw",
  "bazel", "buck2", "tsc", "pytest", "vitest", "jest", "ant",
]);
/** Package runners whose test/build verb (or `run …`) is a build/test line. */
const RUNNER_CMDS = new Set(["bun", "bunx", "npm", "pnpm", "yarn", "deno", "uv"]);
const BUILD_VERBS = new Set(["test", "build", "check", "clippy", "run", "ci"]);

function baseName(w: string): string {
  const parts = w.split(/[\\/]/).filter(Boolean);
  return (parts.at(-1) ?? w).replace(/\.(?:exe|cmd|bat|ps1|com)$/i, "").toLowerCase();
}

/** Index of the effective command word, unwrapping `VAR=…`, `env`, `timeout <dur>`, `nice`, `time` prefixes. */
function effectiveCmd(words: Word[]): number {
  let i = 0;
  for (let hop = 0; hop < 4 && i < words.length; hop++) {
    while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i].val)) i++;
    const b = baseName(words[i]?.val ?? "");
    if (b === "env") {
      i++;
      while (i < words.length && (words[i].val.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i].val))) {
        if (words[i].val === "-u" && i + 1 < words.length) i++;
        i++;
      }
    } else if (b === "timeout") {
      i++;
      while (i < words.length && words[i].val.startsWith("-")) i++;
      i++; // the duration
    } else if (b === "nice" || b === "time" || b === "stdbuf") {
      i++;
      while (i < words.length && words[i].val.startsWith("-")) i++;
    } else break;
  }
  return i;
}

function isBuildTest(words: Word[]): boolean {
  const i = effectiveCmd(words);
  const w = words[i];
  if (!w) return false;
  const b = baseName(w.val);
  // Already wrapped (cloud routing, an ssh/watch-run line): leave the trailing filter where it is.
  if (b === "compute" || b === "watch-run" || b === "ssh") return false;
  if (BUILD_CMDS.has(b)) return true;
  if (/test|build/.test(b)) return true; // run-tests.sh, build-the-thing, …
  const next = words[i + 1]?.val.toLowerCase();
  if (RUNNER_CMDS.has(b)) return next !== undefined && BUILD_VERBS.has(next);
  if (b === "node") return next === "--test";
  if (b === "python" || b === "python3") return next === "-m" && /^(?:pytest|unittest)$/.test(words[i + 2]?.val ?? "");
  return false;
}

type TailSeg = { kind: "last" | "first" | "count" | "other"; n: number; raw: string };
function parseTailSeg(seg: string): TailSeg {
  const raw = seg.trim();
  let m = /^tail\s+(?:-n\s*(\d+)|-(\d+)|--lines=(\d+))\s*$/i.exec(raw);
  if (m) return { kind: "last", n: Number(m[1] ?? m[2] ?? m[3]), raw };
  m = /^head\s+(?:-n\s*(\d+)|-(\d+)|--lines=(\d+))\s*$/i.exec(raw);
  if (m) return { kind: "first", n: Number(m[1] ?? m[2] ?? m[3]), raw };
  m = /^Select-Object\s+-Last(?:\s+|:)?(\d+)\s*$/i.exec(raw);
  if (m) return { kind: "last", n: Number(m[1]), raw };
  m = /^Select-Object\s+-First(?:\s+|:)?(\d+)\s*$/i.exec(raw);
  if (m) return { kind: "first", n: Number(m[1]), raw };
  if (/^wc\s+-l\s*$/i.test(raw)) return { kind: "count", n: 0, raw };
  return { kind: "other", n: 0, raw };
}

export const showGuard: Guard = {
  name: "show",
  apply(command, ctx) {
    const s = command.trim();
    const line = simpleLine(s, ctx.quote);
    if (!line) return null;
    const rest = s.slice(line.end);
    const firstPipe = rest.indexOf("|");
    if (firstPipe < 0) return null; // no pipe: `tail -n 5 file` and friends are the command itself
    const prePipe = rest.slice(0, firstPipe).trim();
    if (prePipe !== "" && prePipe !== "2>&1") return null;
    const segs = rest.slice(firstPipe + 1).split("|").map(parseTailSeg);
    // Build/test line ending in one last-N filter: show the first error plus the last N, log the rest. Leading
    // `VAR=x`, `env`, `timeout N`, `nice`, `time` stay in front of watch-run, where the shell runs them: after `--`,
    // the native watch-run.exe started `GAME_VERSION=1015` as a program (C-21) and found `timeout` as System32's
    // TIMEOUT.EXE through Windows' search order (8 `timeout 600 cargo.exe ... | tail` calls exited 1 in workers, 2026-12-14).
    if (segs.length === 1 && segs[0].kind === "last" && segs[0].n >= 1 && isBuildTest(line.words) && (ctx.watchRunShow ?? watchRunHasShow())) {
      const at = line.words[effectiveCmd(line.words)].start;
      return `${s.slice(0, at)}watch-run show --last ${segs[0].n} -- ${s.slice(at, line.end).trimEnd()}`;
    }
    // pwsh has no tail/head/wc: translate each unix-only segment to its working equivalent.
    if (ctx.quote !== "pwsh" || /['"]/.test(rest)) return null; // a quoted pipe in a later filter would be re-spaced
    let changed = false;
    const outSegs = segs.map((seg) => {
      if (seg.kind === "last" && /^tail\b/i.test(seg.raw)) { changed = true; return `Select-Object -Last ${seg.n}`; }
      if (seg.kind === "first" && /^head\b/i.test(seg.raw)) { changed = true; return `Select-Object -First ${seg.n}`; }
      if (seg.kind === "count") { changed = true; return `Measure-Object -Line`; }
      return seg.raw;
    });
    if (!changed) return null;
    return `${s.slice(0, line.end + firstPipe).trimEnd()} | ${outSegs.join(" | ")}`;
  },
};

export const GUARDS: Guard[] = [sshGuard, showGuard];

// ---- compound lines ----

/**
 * A part that is only pwsh's `&&`: `if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }` after a step ("fail": its body
 * runs only when the step before failed) or `if ($LASTEXITCODE -eq 0) { next steps }` ("ok": runs only on success).
 * 24 heavy lines on 2026-12-10 (1-5 AM) stayed on the owner's PC only because these braces made splitTop give up.
 */
export type StatusGuard = "fail" | "ok";
export type Part = { text: string; start: number; end: number; guard?: StatusGuard; inner?: string };

/** `if (<exit-status test>) {` at the start of a pwsh statement, and whether its body runs on failure or success. */
const STATUS_IF = /^if\s*\(\s*(\$LASTEXITCODE\s+-(?:ne|gt)\s+0|\$LASTEXITCODE|-not\s+\$\?|!\s*\$\?|\$LASTEXITCODE\s+-eq\s+0|\$\?)\s*\)\s*\{/i;
const statusKind = (cond: string): StatusGuard => (/-eq\s+0|^\$\?$/i.test(cond.trim()) ? "ok" : "fail");

/** Index of the `}` closing the `{` at `open` (pwsh quoting), or -1 when it can't be followed (`$(`, unclosed quote). */
function closeBrace(s: string, open: number): number {
  let depth = 0;
  let q: string | null = null;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === "`" && q === '"') i++;
      else if (c === q) {
        if (s[i + 1] === q) i++;
        else q = null;
      } else if (c === "$" && s[i + 1] === "(" && q === '"') return -1;
      continue;
    }
    if (c === "'" || c === '"') q = c;
    else if (c === "`") i++;
    else if (c === "$" && s[i + 1] === "(") return -1;
    else if (c === "#") return -1;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i;
  }
  return -1;
}

/** Skip an opaque substitution when finding the literal heads of the surrounding commands. */
function closeSubstitution(s: string, open: number, pwsh: boolean): number {
  const quotes: (string | null)[] = [null];
  for (let i = open + 1; i < s.length; i++) {
    const q = quotes.at(-1);
    const c = s[i];
    if (q !== "'" && c === (pwsh ? "`" : "\\")) i++;
    else if (q !== "'" && c === "$" && s[i + 1] === "(") {
      quotes.push(null);
      i++;
    } else if (q) {
      if (c === q) {
        if (pwsh && s[i + 1] === q) i++;
        else quotes[quotes.length - 1] = null;
      }
    } else if (c === '"' || c === "'") quotes[quotes.length - 1] = c;
    else if (c === "(") quotes.push(null);
    else if (c === ")") {
      quotes.pop();
      if (!quotes.length) return i;
    }
  }
  return -1;
}

/**
 * A line cut at its top-level `&&`, `||` and `;` (pipes stay inside a part): each part's raw text and span, and the
 * operators between them. Null for anything it can't be sure of: a lone `&` (background), backticks outside a pwsh
 * string, `$(`, a here-doc or here-string, parentheses or braces outside quotes, a comment, or an unclosed quote.
 * One exception (pwsh): a statement that is only an exit-status `if` (StatusGuard, no else) becomes one part with `guard`
 * set and its body in `inner`; every other block (loops, functions, scriptblocks, other ifs) still returns null.
 * Command-head inspection also splits pipelines and skips over comments and substitutions without evaluating them.
 */
export function splitTop(s: string, quote: Quote, commandHeads = false): { parts: Part[]; ops: string[] } | null {
  if (!s || (!commandHeads && s.length > 4000)) return null;
  const pwsh = quote === "pwsh";
  const parts: Part[] = [];
  const ops: string[] = [];
  let q: string | null = null;
  let from = 0;
  let pipe = -1;
  // A pwsh here-string (@' ... '@) holds unescaped quotes this scanner can't follow.
  if (/@['"]\s*$/m.test(s)) return null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "`") {
      // pwsh: an escape inside "..." (`n, `"), a literal inside '...'; anywhere else (or posix) too clever to cut.
      if (pwsh && q === '"') i++;
      else if (!(pwsh && q === "'")) return null;
      continue;
    }
    if (pwsh && !q && (c === "i" || c === "I") && !s.slice(from, i).trim()) {
      const m = STATUS_IF.exec(s.slice(i));
      if (m) {
        const close = closeBrace(s, i + m[0].length - 1);
        if (close < 0 || /^\s*(?:else|elseif)\b/i.test(s.slice(close + 1))) return null;
        i = close;
        continue;
      }
    }
    if (commandHeads && q !== "'" && c === "$" && s[i + 1] === "(") {
      i = closeSubstitution(s, i + 1, pwsh);
      if (i < 0) return null;
      continue;
    }
    if (q) {
      if (c === q) {
        if (pwsh && s[i + 1] === q) i++;
        else q = null;
      } else if (c === "\\" && q === '"' && !pwsh) i++;
      else if (c === "$" && s[i + 1] === "(" && q === '"') return null;
      continue;
    }
    // Newlines after a pipe, && or || continue the same expression.
    if (c === "\n") {
      if (pipe >= from && !s.slice(pipe + 1, i).trim()) continue;
      if (["&&", "||", "|"].includes(ops.at(-1) ?? "") && !s.slice(from, i).trim()) continue;
      parts.push({ text: s.slice(from, i), start: from, end: i });
      ops.push("\n");
      from = i + 1;
      continue;
    }
    if (c === "'" || c === '"') q = c;
    else if (c === "\\" && !pwsh) i++;
    else if (c === "$" && s[i + 1] === "(") return null;
    else if (c === "#" && commandHeads && (i === from || /\s/.test(s[i - 1]))) {
      const newline = s.indexOf("\n", i + 1);
      i = (newline < 0 ? s.length : newline) - 1;
    } else if ("(){}#".includes(c) && !(c === "#" && commandHeads)) return null;
    else if (c === "<" && s[i + 1] === "<") return null;
    else if (c === "&") {
      if (s[i + 1] === "&") {
        parts.push({ text: s.slice(from, i), start: from, end: i });
        ops.push("&&");
        from = ++i + 1;
      } else if (s[i - 1] === ">" || (s[i - 1] === "2" && s[i - 2] === ">")) continue; // 2>&1, >&2
      else if (commandHeads && pwsh && !s.slice(from, i).trim()) continue; // PowerShell invocation operator
      else return null;
    } else if (c === "|" && s[i + 1] === "|") {
      parts.push({ text: s.slice(from, i), start: from, end: i });
      ops.push("||");
      from = ++i + 1;
    } else if (c === "|") {
      if (commandHeads) {
        parts.push({ text: s.slice(from, i), start: from, end: i });
        ops.push("|");
        from = i + 1;
      } else pipe = i;
    } else if (c === ";") {
      parts.push({ text: s.slice(from, i), start: from, end: i });
      ops.push(";");
      from = i + 1;
    }
  }
  if (q) return null;
  parts.push({ text: s.slice(from), start: from, end: s.length });
  // An empty part is only fine as a blank line or after a trailing `;`; `a && ` or `&& b` is not a line we understand.
  const blankOk = (k: number) => (k > 0 && ops[k - 1] === "\n") || ops[k] === "\n" || (k === parts.length - 1 && ops.at(-1) === ";");
  if (parts.some((p, k) => !p.text.trim() && !blankOk(k))) return null;
  if (pwsh)
    for (const p of parts) {
      const t = p.text.trim();
      const m = STATUS_IF.exec(t);
      if (!m) continue;
      // The part must be the whole if-statement: nothing after its closing brace.
      if (closeBrace(t, m[0].length - 1) !== t.length - 1) return null;
      p.guard = statusKind(m[1]);
      p.inner = t.slice(m[0].length, -1).trim();
    }
  return { parts, ops };
}

/** `s` with each part's text replaced where `fn` returns a string; null when no part changed. Whitespace around parts is kept. */
export function mapParts(s: string, split: { parts: Part[] }, fn: (part: string, k: number) => string | null): string | null {
  let out = "";
  let at = 0;
  let changed = false;
  split.parts.forEach((p, k) => {
    const lead = /^\s*/.exec(p.text)![0].length;
    const body = p.text.trim();
    const next = body ? fn(body, k) : null;
    out += s.slice(at, p.start + lead);
    if (next !== null && next !== body) {
      out += next;
      changed = true;
    } else out += body;
    at = p.start + lead + body.length;
  });
  out += s.slice(at);
  return changed ? out : null;
}

/** The first guard's rewrite of this line (every part of a compound line), or null when every guard leaves it alone. */
export function guardCommand(command: string, ctx: GuardCtx): { guard: string; command: string } | null {
  for (const g of GUARDS) {
    const whole = g.apply(command, ctx);
    if (whole) return { guard: g.name, command: whole };
    const split = splitTop(command.trim(), ctx.quote);
    if (!split || split.parts.length < 2) continue;
    const out = mapParts(command.trim(), split, (part) => g.apply(part, ctx));
    if (out) return { guard: g.name, command: out };
  }
  return null;
}

// ---- checks that block (never rewrite) ----

/** A one-time message for the agent, queued by the hook (harness-hook.ts, brief-guards.ts). */
export type Notice = { key: string; text: string };
/** `warn`: a one-time notice the hook queues (harness-hook.ts queueOnce); the line still runs. */
export type CheckResult = { command: string | null; guard: string | null; deny: string | null; warn: Notice | null };

/** A path into an agent harness's own background-task output (Claude Code `.../tasks/<id>.output`). */
const OWN_OUTPUT = /[\\/]tasks[\\/][\w.-]+\.output\b/i;
/** Ways of waiting on a file instead of on the event that writes it. */
const WAITS_ON_FILE = /(?:^|[\s;&|(])(?:watch-run\b|tail\s+(?:-\w*\s+)*-[a-z]*[fF]|Get-Content\b[^|;&]*-Wait\b|sleep\b|Start-Sleep\b|until\b|while\b|inotifywait\b)/i;

export const OWN_OUTPUT_REASON =
  "This waits on your own background task's .output file. The harness re-invokes you the moment that task exits " +
  "(Claude Code: the task notification; T3: t3_background_wait with its task id), so polling it only burns the turn " +
  "(one thread lost 47 min this way). Do other work or end the turn; Read the file once if you need interim output.";

const STALL_ZERO = /(?:^|\s)watch-run\b[^;&|]*?\s--stall(?:\s+|=)0(?:s|ms|m)?(?=\s|$)/;
export const STALL_ZERO_REASON =
  "[stall-0] `--stall 0` turns off watch-run's only hang detector: type `--stall <longest quiet gap in seconds>` instead (e.g. `--stall 900`).";

/** `compute ... -- bash -lc '...'\''...'`: bash's quote-in-quote escape, which pwsh reads as the string ending. */
const PWSH_NESTED_BASH = /\bcompute\b[^\n]*?\s--\s+bash\s+-[a-z]*c\b[^\n]*'\\''/;
export const PWSH_NESTED_BASH_REASON =
  "PowerShell breaks on nested bash '\\'' quotes — write the script to .runs/x.ts and run compute run -- bun .runs/x.ts.";

// ---- executed text: what a line runs, not the text it carries ----
//
// The deny checks below read regexes over the line, so they used to fire on words the line only carries: a heredoc fed
// to `python -` or `handoff report`, a commit message, a report body (2026-12-14 trace: ~150 calls of hook friction; the
// Lead's own `python - <<'EOF'` was denied because the brief text in it quoted a sleep command). executedText keeps
// what runs and drops what is data. A command is data only when it is known to be (DATA_HEADS); a command this does not
// know keeps its quotes and heredocs, as before, so `game-test vps sh "while ...; do sleep 1; done"` is still a loop.

/** Commands whose quoted arguments and heredoc stdin are text, never run. */
const DATA_HEADS = new Set(
  ("echo printf write-output write-host write-error write-warning write-verbose out-file set-content add-content tee cat type more less " +
    "head tail rg grep egrep fgrep select-string findstr sed awk jq yq sort uniq wc cut tr diff git gh handoff memo").split(" "),
);
/** Interpreters: `-c`/`-e` code and stdin are a script (checked for script loops, its own strings dropped); `x.py args` is that script. */
const SCRIPT_HEADS = new Set("python python3 py node bun deno ruby perl php tsx".split(" "));
/** Leading words that run the next word: `sudo git ...` is git. */
const WRAPPER_HEADS = new Set("sudo env timeout nice nohup time command exec stdbuf".split(" "));

type Kind = "data" | "script" | "exec";

/** What the words of one simple command do with its quoted arguments and stdin. */
function headKind(words: string[]): Kind {
  let i = 0;
  for (let hop = 0; hop < 6 && i < words.length; hop++) {
    while (i < words.length && /^[A-Za-z_]\w*=/.test(words[i])) i++;
    const b = baseName(words[i] ?? "");
    if (!WRAPPER_HEADS.has(b)) break;
    i++;
    while (i < words.length && (words[i].startsWith("-") || /^[A-Za-z_]\w*=/.test(words[i]))) i++;
    if (b === "timeout" && i < words.length) i++; // the duration
  }
  const head = baseName(words[i] ?? "");
  if (!head) return "exec";
  if (DATA_HEADS.has(head)) return "data";
  if (!SCRIPT_HEADS.has(head)) return "exec";
  // An interpreter: `-c`/`-e`/`-`/no file is inline code; `bun tools/handoff.ts report` is the handoff script.
  for (let k = i + 1; k < words.length; k++) {
    const w = words[k];
    if (w === "-" || /^-[a-zA-Z]*[ce]$|^--eval$|^-p$|^--print$/.test(w)) return "script";
    if (w.startsWith("-")) continue;
    if (/[\\/.]/.test(w)) return DATA_HEADS.has(baseName(w).replace(/\.(?:[cm]?[jt]sx?|py|rb|pl)$/, "")) ? "data" : "exec";
    return "exec"; // `bun test`, `bun run check`, `node --test x`: their arguments are not code
  }
  return "script";
}

/** `s` with each string literal's contents removed: what a script runs, not the text it prints. */
function dropScriptStrings(s: string): string {
  return s.replace(/"""[\s\S]*?"""|'''[\s\S]*?'''|`(?:\\[\s\S]|[^`\\])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, '""');
}

/**
 * The line as the shell runs it: heredoc and here-string bodies fed to a data command removed, the quoted arguments of
 * a data command emptied, inline interpreter code (`python -c`, `node -e`, `python - <<EOF`) moved out to `scripts`
 * with its own string literals dropped. Everything a shell or an unknown command would run stays.
 */
export function executedText(command: string, quote: Quote): { shell: string; scripts: string[] } {
  const pwsh = quote === "pwsh";
  const scripts: string[] = [];
  let out = "";
  let words: string[] = [];
  let word = "";
  let wordStarted = false;
  /** Kind of the simple command a pipe chain feeds, per heredoc waiting for its body at the next newline. */
  let pending: { delim: string; strip: boolean; kind: Kind; chain: boolean }[] = [];
  const endWord = () => {
    if (wordStarted) words.push(word);
    word = "";
    wordStarted = false;
  };
  const kindNow = () => headKind(wordStarted ? [...words, word] : words);
  const resetSegment = (pipe: boolean) => {
    endWord();
    // `cat <<EOF | bash`: the heredoc runs as whatever the pipe chain ends in.
    for (const p of pending) p.chain = p.chain && pipe;
    words = [];
  };
  const take = (body: string, kind: Kind) => {
    if (kind === "exec") out += body;
    else if (kind === "script") scripts.push(dropScriptStrings(body));
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    // A posix heredoc's body starts after the newline that ends its line.
    if (c === "\n" && pending.length) {
      endWord();
      const tailKind = headKind(words);
      out += "\n";
      let at = i + 1;
      for (const p of pending) {
        const kind = p.chain && p.kind === "data" && tailKind !== "data" ? tailKind : p.kind;
        let body = "";
        while (at <= command.length) {
          const nl = command.indexOf("\n", at);
          const line = command.slice(at, nl < 0 ? command.length : nl);
          at = nl < 0 ? command.length + 1 : nl + 1;
          if ((p.strip ? line.replace(/^\t+/, "") : line).replace(/\r$/, "") === p.delim) break;
          body += `${line}\n`;
        }
        take(body, kind);
      }
      pending = [];
      words = [];
      i = at - 1;
      if (i < command.length) out += "\n";
      continue;
    }
    if (!pwsh && c === "<" && command[i + 1] === "<" && command[i + 2] !== "<") {
      const m = /^<<(-?)\s*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([A-Za-z_][\w.-]*))/.exec(command.slice(i));
      if (m) {
        pending.push({ delim: m[2] ?? m[3] ?? m[4], strip: m[1] === "-", kind: kindNow(), chain: true });
        out += m[0];
        i += m[0].length - 1;
        continue;
      }
    }
    // pwsh here-string: @' ... '@ (body on its own lines); its kind is the command before it or the one it is piped into.
    if (pwsh && c === "@" && (command[i + 1] === "'" || command[i + 1] === '"') && /^[ \t]*\r?\n/.test(command.slice(i + 2))) {
      const q = command[i + 1];
      const close = command.slice(i + 2).search(new RegExp(`\\n${q}@`));
      if (close >= 0) {
        const end = i + 2 + close + 3;
        const body = command.slice(i + 2, end - 2);
        const piped = /^\s*\|\s*([^|;\n]*)/.exec(command.slice(end));
        const before = kindNow();
        const kind = piped ? headKind(piped[1].trim().split(/\s+/)) : words.length || wordStarted ? before : "data";
        take(body, kind);
        out += `@${q}${q}@`;
        word += "@";
        wordStarted = true;
        i = end - 1;
        continue;
      }
    }
    if (c === "'" || c === '"') {
      // A quoted string: find its end, then keep, drop or move its contents by what the command does with it.
      let j = i + 1;
      for (; j < command.length; j++) {
        const d = command[j];
        if (d === c) {
          if (pwsh && command[j + 1] === c) j++;
          else break;
        } else if (c === '"' && d === (pwsh ? "`" : "\\")) j++;
      }
      const inner = command.slice(i + 1, j);
      const kind = kindNow();
      const prev = wordStarted ? word : words.at(-1) ?? "";
      const runs = c === '"' && /\$\(|`/.test(inner) && !pwsh; // "$(...)" runs even inside a data command's argument
      if (kind === "data" && !runs) out += `${c}${c}`;
      else if (kind === "script" && /^-[a-zA-Z]*[ce]$|^--eval$|^-p$|^--print$/.test(prev) && !wordStarted) {
        scripts.push(dropScriptStrings(inner));
        out += `${c}${c}`;
      } else out += command.slice(i, j + 1);
      word += inner;
      wordStarted = true;
      i = j;
      continue;
    }
    out += c;
    if (c === (pwsh ? "`" : "\\") && i + 1 < command.length) {
      out += command[++i];
      word += command[i];
      wordStarted = true;
      continue;
    }
    if (/\s/.test(c)) {
      if (c === "\n") resetSegment(false);
      else endWord();
    } else if (c === "|") resetSegment(command[i + 1] !== "|" && command[i - 1] !== "|");
    else if (c === "&" && command[i - 1] !== ">" && command[i + 1] !== ">") resetSegment(false);
    else if (";(){}".includes(c)) resetSegment(false);
    else {
      word += c;
      wordStarted = true;
    }
  }
  return { shell: out, scripts };
}

/** Simple read/search/commit/echo commands whose text arguments may mention `while ... sleep` without running a loop. */
const PASSIVE_CMD = /^\s*(?:rg|grep|git\s+(?:commit|log|show|diff|grep)|echo|printf|Write-Output|Write-Host|cat|type|head|tail|Get-Content|Select-String)\b/i;
/** Actual sleep/poll loop constructs anywhere in a command (local, inside ssh / watch-run ssh / compute run / bash -c / pwsh). */
const SHELL_POLL_LOOP = /(?:^|[\s"'`;(&|])(?:while|until)\b[\s\S]{0,400}\bdo\b[\s\S]{0,400}\bsleep\b|(?:^|[\s"'`;(&|])for\b[\s\S]{0,200}\bdo\b[\s\S]{0,400}\bsleep\b/i;
const PWSH_POLL_LOOP = /(?:^|[\s"'`;(&|])(?:while|for|foreach)\s*\([\s\S]{0,300}\)\s*\{[\s\S]{0,400}\b(?:Start-Sleep|sleep)\b|(?:^|[\s"'`;(&|])do\s*\{[\s\S]{0,400}\b(?:Start-Sleep|sleep)\b[\s\S]{0,120}\}\s*(?:while|until)\b/i;
const SCRIPT_POLL_LOOP = /\b(?:python3?|bun|node)\b[\s\S]{0,80}(?:-[a-z]*[ce]\b|<<)[\s\S]{0,600}\b(?:while|for)\b[\s\S]{0,300}\b(?:time\.sleep|Bun\.sleep|setTimeout)\b/i;
/** Standalone blind sleep wait step (>= 5 s) in bash, pwsh, or quoted remote ssh payload (`ssh my-server "sleep 30 && ..."`). */
const BLIND_SLEEP_STEP =
  /(?:^|[;&|]\s*|&&\s*|\|\|\s*|\n\s*|["']\s*)(?:sleep\s+(?:[5-9]|\d{2,})(?:\.\d+)?[smhd]?|Start-Sleep\s+(?:(?:-(?:Seconds|s)\s+)?(?:[5-9]|\d{2,})|-(?:Milliseconds|ms|m)\s+(?:[5-9]\d{3}|\d{5,}))|read\s+(?:-\S+\s+)*-t\s*(?:[5-9]|\d{2,})|ping(?:\.exe)?\s+(?:[^;&|\n]*\s)?(?:-t\b|-n\s+(?:[5-9]|\d{2,})\s+(?:127\.0\.0\.1|localhost)))(?:\s|$|[;&|"'`])/i;

export const POLL_LOOP_REASON =
  "Blocked: sleep/poll loops (`while/until/for ... sleep`, `Start-Sleep`, or blind `sleep >= 5s`) burn time and can loop forever " +
  "(e.g. `while pgrep -f ...` matches its own shell command line and hung an ARK sub-thread for 73 min). " +
  "Use an event-based wait instead: `watch-run wait --proc '<pattern>'` or `watch-run wait --pid <pid> --exit` (process exit), " +
  "`watch-run wait --file <path>` (file ready), `watch-run wait --log <path> --until '<regex>'` (log line), " +
  "or `watch-run wait --port <p>` / `--http <url>`.";

/** The owner's games/apps: a process-exists probe of one of these is never "is the owner playing" (2026-12-13: the open pid was the agent rig's own ARK). */
const PRESENCE_EXE_RE = /\b(?:ShooterGame(?:Server)?|ArkAscended(?:Server)?|BlackOps3|javaw|steam)\b/i;
export const PRESENCE_PROBE_REASON =
  "[presence-probe] A process existing is not the owner using it (2026-12-13: the open ShooterGame pid was the accept rig's own stuck ARK, foreground was T3 Code). " +
  "Run `presence <app>` instead (active / idle-open / closed, may-close only after the not-foreground threshold); `presence ark --exclude-path game-test-accept` tells the owner's ARK from an agent rig's. " +
  "To close one, require its may-close=true result first.";

function isPresenceProbe(shell: string): boolean {
  // Searches/commits/prints merely naming the exe are not probes; the deny targets running one.
  if (PASSIVE_CMD.test(shell)) return false;
  if (!/\b(?:tasklist|Get-Process|Stop-Process|taskkill|pkill|killall)\b/i.test(shell)) return false;
  if (/\bpresence\b/i.test(shell)) return false;
  return PRESENCE_EXE_RE.test(shell);
}

/** A loop that sleeps, in inline interpreter code (its string literals already dropped by executedText). */
const SCRIPT_LOOP = /\b(?:while|for)\b[\s\S]{0,300}\b(?:time\.sleep|Bun\.sleep|setTimeout|sleep\s*\()/;

function isPollOrBlindSleep(ex: { shell: string; scripts: string[] }, quote: Quote): boolean {
  const { shell } = ex;
  if (ex.scripts.some((s) => SCRIPT_LOOP.test(s))) return true;
  // Don't trip on a single passive search/git-commit/echo line whose unquoted words merely mention sleep/while.
  const top = splitTop(shell.trim(), quote);
  if (top && top.parts.length === 1 && PASSIVE_CMD.test(top.parts[0].text)) return false;
  if (!top && PASSIVE_CMD.test(shell) && !/[;&|\n]\s*(?:while|until|for|do|sleep|Start-Sleep)\b/i.test(shell)) return false;
  return SHELL_POLL_LOOP.test(shell) || PWSH_POLL_LOOP.test(shell) || SCRIPT_POLL_LOOP.test(shell) || BLIND_SLEEP_STEP.test(shell);
}

// ---- waits that never end on their event ----

/**
 * Eventless follow waits that never exit on their own:
 * - bare or piped `tail -f` / `tail -F` / `tail --follow` (2026-12-06 audit: 1,550 bare `tail -f` waits;
 *   2026-12-14: A23 A28-A31 E87, eight 590-601 s waits on `tail -f | grep -m1` after the writer finished);
 * - bare or piped `Get-Content -Wait` / `gc -Wait`;
 * - `journalctl -f` / `--follow` and `docker logs -f` / `--follow`.
 */
const TAIL_FOLLOW_WAIT =
  /(?:^|[\s;&|(])tail\b[^|;&\n]*\s(?:-[a-zA-Z]*[fF][a-zA-Z0-9]*|--follow(?:=\S+)?)(?=\s|$)|(?:^|[\s;&|(])(?:Get-Content|gc)\b[^|;&\n]*\s-Wait\b|(?:^|[\s;&|(])(?:journalctl|docker\s+logs)\b[^|;&\n]*\s(?:-[a-zA-Z]*f[a-zA-Z]*|--follow)(?=\s|$)/i;
export const TAIL_FOLLOW_REASON =
  "[tail-wait] `tail -f` / `Get-Content -Wait` / `journalctl -f` / `docker logs -f` (bare or piped into grep/Select-String) never exit when the writer finishes, so they sit until the harness wall (1,550 bare tail -f waits; 8 piped waits of 590-601 s on 2026-12-14). " +
  "Use `watch-run wait --log <log> --until '<re>'` (exits on the match, reads lines already there; --from-end for new lines only; --max 9m to stop before the 10 min wall), or `tail -n 50` / `Get-Content -Tail 50` / `journalctl -n 50 --no-pager` for a snapshot.";

/** `timeout N <wait>`: a wall clock standing in for the event (`tail -f`, `sleep`, `read`, `cat`, a watch-run wait). */
const TIMEOUT_WAIT =
  /(?:^|[\s;&|(])(?:[^\s;&|(]*[\\/])?timeout(?:\.exe)?\s+(?:-\S+\s+)*\d+(?:\.\d+)?[smhd]?\s+(?:tail\b[^|;&\n]*\s-[a-zA-Z]*[fF]|sleep\b|read\b|cat\s*(?:$|[;&|<])|watch-run(?:\.exe)?\s+wait\b)/i;
/** `watch-run wait --log /dev/null`: a log that never gets a line, i.e. a disguised sleep (D17). */
const DEVNULL_WAIT = /(?:^|[\s;&|(])watch-run(?:\.exe)?\s+wait\b[^;&|\n]*--log(?:\s+|=)(?:\/dev\/null|nul)(?=\s|$)/i;
export const TIMEOUT_WAIT_REASON =
  "[timeout-wait] A wall clock is not the event: `timeout N tail -f`, `timeout N sleep` and `watch-run wait --log /dev/null` wait the full N whatever happens. " +
  "Wait on the event itself with a cap: `watch-run wait --log <f> --until '<re>' --max 9m`, `--file <path>`, `--pid <pid> --exit`, `--proc '<pattern>'`, `--port <p>` or `--http <url>` (--max stops waiting cleanly, exit 3, and kills nothing).";

/** Words after a native runner's `--` start through Windows' own search: `timeout` is System32's TIMEOUT.EXE, `X=1` a missing program. */
const NATIVE_RUNNER_PREFIX = /(?:^|[\s;&|(])watch-run(?:\.exe)?\s+(?:run|show)\b[^;&|\n]*?\s--\s+(?:(timeout)(?:\.exe)?\s|([A-Za-z_]\w*=))/i;
export const NATIVE_RUNNER_REASON =
  "[native-runner] watch-run starts the words after `--` itself, by Windows' search order: `timeout` there is System32's TIMEOUT.EXE (exit 1 at once) and `VAR=value` is a program it cannot find. " +
  "Put them in front, where the shell runs them: `VAR=value timeout 600 watch-run run -- cargo test`.";
/** pwsh has no GNU timeout: `timeout 600 cargo ...` runs TIMEOUT.EXE, a sleep that ignores the rest. */
const PWSH_TIMEOUT = /(?:^|[;&|(]\s*|\n\s*)timeout(?:\.exe)?\s+(?:\/t\s+)?\d/i;
export const PWSH_TIMEOUT_REASON =
  "[pwsh-timeout] In PowerShell `timeout` is Windows TIMEOUT.EXE, a blind sleep that never runs the command after it. Run the command directly (the tool call has its own time limit) or wait on an event with `watch-run wait ... --max 9m`.";

// ---- warnings (a one-time notice; the line still runs) ----

/**
 * Source edits made by a script instead of the Edit tool. 2026-12-14: one worker made 87 python calls (half of them
 * edits), 17 scratch edit scripts and 53 `sed -i`; 9+ failed or half-applied (exit 126: a long heredoc is one Windows
 * argument past its limit; assert/escape mismatches; Python text mode writing CRLF; backticks in a heredoc body run by bash).
 */
const PY_INLINE = /\b(?:python3?|py)(?:\.exe)?\s+(?:-[a-zA-Z]*\s+)*(?:-\s|-c\s|-\s*$|<<|-\s*<<)/m;
const PY_WRITES = /\bopen\([^)\n]*,\s*(?:mode\s*=\s*)?['"](?:w|a|r\+|wb|w\+)['"]|\.write_text\(|\.write_bytes\(/;
const JS_INLINE_WRITE = /\b(?:bun|node|deno)(?:\.exe)?\s+(?:-e|--eval|-p)\b[\s\S]*\b(?:writeFileSync|Bun\.write|writeFile)\b/;
const CODE_FILE = String.raw`\S+\.(?:ts|tsx|mts|js|mjs|cjs|rs|py|cs|go|toml|json|md|ya?ml|sh|ps1|c|cc|cpp|h|hpp|java|kt)\b`;
const SED_INPLACE = new RegExp(String.raw`(?:^|[\s;&|(])(?:sed\s+(?:-[a-zA-Z]+\s+|-e\s+\S+\s+)*-[a-zA-Z]*i|perl\s+-[a-zA-Z]*i)[^;&|\n]*\s${CODE_FILE}`);
const SCRATCH_EDIT_SCRIPT = /\bcat\s+>\s*\S*\bedit[\w.-]*\.(?:py|ts|mjs|js)\s*<</i;
export const EDIT_TOOL_NOTICE: Notice = {
  key: "edit-tool",
  text:
    "[edit-tool] That line edits source files with a script (python heredoc/-c, sed -i, perl -pi, bun/node -e, a scratch edit-*.py/.ts). Use the Edit tool instead: one exact replacement per call, several calls for several spots. " +
    "Script edits failed or half-applied 9+ times on 2026-12-14: a long heredoc is one Windows argument (exit 126), assert/escape mismatches, Python text mode wrote CRLF, and backticks in a heredoc body ran as commands.",
};

// ---- masked exits (deny or rewrite so a failed command can never report exit 0) ----

/** `cmd ...; echo "exit $?" >> log` as the last step: the line now exits 0, so a failed run reads "completed (exit code 0)" (A78, D159). */
const ECHO_STATUS_LAST_RAW = /(?:;|&&|\n)\s*(?:echo|printf)\b[^;&|\n]*\$\?[^;&|\n]*$/;
const ECHO_STATUS_LAST_EX = /(?:;|&&|\n)\s*(?:echo|printf)\b[^;&|\n]*$/;
const PWSH_ECHO_STATUS_LAST_RAW = /(?:;|&&|\n)\s*(?:echo|Write-Output|Write-Host)\b[^;&|\n]*\$LASTEXITCODE[^;&|\n]*$/i;
const PWSH_ECHO_STATUS_LAST_EX = /(?:;|&&|\n)\s*(?:echo|Write-Output|Write-Host)\b[^;&|\n]*$/i;
export const MASKED_EXIT_REASON =
  "[masked-exit] Ending a line with `echo ... $?` / `Write-Output ... $LASTEXITCODE` overwrites a failing exit code with 0, so a failed run reports 'completed (exit code 0)' (A78, D159). " +
  "Drop the trailing echo (the harness already returns the exit code), or save and re-exit with it: `cmd; rc=$?; echo \"exit $rc\" >> log; exit $rc` (pwsh: `$rc=$LASTEXITCODE; ...; exit $rc`).";

/** `cmd | tee <file>` or `cmd | while read ...` without `set -o pipefail`: the pipe exits 0 even when `cmd` failed. */
const TEE_PIPE = /\|\s*(?:\/(?:usr\/)?bin\/)?tee(?:\.exe)?(?=\s|$)/;
const WHILE_READ_PIPE = /\|\s*while\s+(?:IFS=\S*\s+)?read\b/;
export const NESTED_PIPEFAIL_REASON =
  "[masked-exit] `| tee` or `| while read` inside a nested/remote shell masks a failing exit code with 0 unless `set -o pipefail;` runs inside that shell. " +
  "Put `set -o pipefail;` at the start of the inner command (e.g. `ssh host \"set -o pipefail; cmd 2>&1 | tee out.log\"`).";

/** Strip single- and double-quoted literals from `ex.shell` so only top-level shell operators remain. */
function topLevelShell(shell: string): string {
  return shell.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "''");
}

/** The first warning for this line, or null. Warnings never block: the line runs as written. */
export function warnCommand(command: string, ex: { shell: string; scripts: string[] }, _quote: Quote): Notice | null {
  if ((PY_INLINE.test(command) && PY_WRITES.test(command)) || JS_INLINE_WRITE.test(command) || SED_INPLACE.test(ex.shell) || SCRATCH_EDIT_SCRIPT.test(command))
    return EDIT_TOOL_NOTICE;
  return null;
}

// ---- transient systemd-run .service linter (catches missing WorkingDirectory, --collect silent death, log clobbering) ----

const SYSTEMD_RUN_VALUE_FLAGS = new Set([
  "-p", "--property", "-u", "--unit", "--description", "--slice", "--working-directory",
  "-E", "--setenv", "--uid", "--gid", "--nice", "-M", "--machine", "-H", "--host",
  "--on-active", "--on-boot", "--on-startup", "--on-unit-active", "--on-unit-inactive",
  "--on-calendar", "--timer-property", "--path-property", "--socket-property",
  "--service-type", "--expand-environment", "--background", "--ipc", "--runtime",
]);

/** Tokenize one shell segment (up to ; && || newline or unmatched outer quote) for systemd-run linting. */
function tokenizeSystemdRun(src: string, start: number): { tokens: string[]; raw: string; end: number } {
  const tokens: string[] = [];
  let cur = "";
  let hasCur = false;
  let q: string | null = null;
  let i = start;
  const push = () => {
    if (hasCur) tokens.push(cur);
    cur = "";
    hasCur = false;
  };
  for (; i < src.length; i++) {
    const c = src[i];
    if (q) {
      if (c === q) {
        q = null;
      } else if (c === "\\" && q === '"' && i + 1 < src.length) {
        cur += src[++i];
      } else {
        cur += c;
      }
      continue;
    }
    if (c === "\n" || c === "\r" || c === ";") break;
    if ((c === "&" && src[i + 1] === "&") || (c === "|" && src[i + 1] === "|")) break;
    if (c === "'" || c === '"') {
      // If this quote has no matching closer before end/newline, it's the outer wrapper quote (e.g. ssh host "...").
      let close = -1;
      for (let j = i + 1; j < src.length; j++) {
        if (src[j] === "\\" && c === '"') { j++; continue; }
        if (src[j] === c) { close = j; break; }
        if (src[j] === "\n") break;
      }
      if (close < 0) break;
      q = c;
      hasCur = true;
      continue;
    }
    if (c === "\\" && i + 1 < src.length) {
      cur += src[++i];
      hasCur = true;
      continue;
    }
    if (/\s/.test(c)) {
      push();
      continue;
    }
    cur += c;
    hasCur = true;
  }
  push();
  return { tokens, raw: src.slice(start, i), end: i };
}

/**
 * Lint transient `systemd-run` `.service` invocations in executed shell text (<0.1 ms, zero subprocesses).
 * Synchronous `--scope` runs inherit cwd and stdio so they pass; transient `.service` units must specify an explicit
 * WorkingDirectory, keep failed unit state readable (no `--collect`), capture logs in append mode (no missing logs or
 * `file:`/`truncate:`/`>` clobbering), use a non-relative ExecStart, and never wipe `.log` files right before launch.
 */
export function checkSystemdRun(shell: string): string | null {
  if (!/\bsystemd-run\b/.test(shell)) return null;
  if (PASSIVE_CMD.test(shell) && !/[;&|\n]\s*(?:[^\n]*\b)?systemd-run\b/.test(shell)) return null;
  const norm = shell.replace(/\\\r?\n/g, " ");
  const logWipeBefore = /(?:^|[\s;&|("'`])(?:rm\s+(?:-[a-zA-Z]+\s+)*[^\n;&|]*\.log\b|truncate\s+[^\n;&|]*\.log\b)|(?:^|[;&|\n]\s*|\b&&\s*|\b\|\|\s*)(?::\s*)?>(?!>)\s*[^\s;&|"']*\.log\b/;
  const re = /(?:^|[\s;&|("'`])systemd-run(?=\s)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(norm)) !== null) {
    const segStart = m.index + m[0].length;
    const { tokens } = tokenizeSystemdRun(norm, segStart);
    if (!tokens.length) continue;

    let isScope = false;
    let isInfo = false;
    let hasWorkdir = false;
    let hasCollect = false;
    let hasStdLog = false;
    let hasTruncateLog = false;
    const props: string[] = [];
    let payloadStart = tokens.length;

    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (t === "--") {
        payloadStart = i + 1;
        break;
      }
      if (!t.startsWith("-")) {
        payloadStart = i;
        break;
      }
      if (t === "--scope") { isScope = true; continue; }
      if (t === "--help" || t === "-h" || t === "--version") { isInfo = true; continue; }
      if (t === "--collect" || t === "-G") { hasCollect = true; continue; }
      if (t === "--same-dir" || t === "-d" || /^--working-directory=/.test(t)) { hasWorkdir = true; continue; }
      if (t === "--working-directory") { hasWorkdir = true; i++; continue; }
      if (/^-(?:p|-property)=/.test(t) || /^--property=/.test(t)) {
        props.push(t.slice(t.indexOf("=") + 1));
        continue;
      }
      if (/^-p.+/.test(t)) {
        props.push(t.slice(2));
        continue;
      }
      if (t === "-p" || t === "--property") {
        if (i + 1 < tokens.length) props.push(tokens[++i]);
        continue;
      }
      // Combined short flags like -qG or -qd
      if (/^-[a-zA-Z]{2,}$/.test(t) && !t.startsWith("--")) {
        if (t.includes("G")) hasCollect = true;
        if (t.includes("d")) hasWorkdir = true;
        if (t.includes("h")) isInfo = true;
        continue;
      }
      if (SYSTEMD_RUN_VALUE_FLAGS.has(t)) {
        i++;
        continue;
      }
    }

    if (isScope || isInfo) continue;

    for (const p of props) {
      if (/^WorkingDirectory=\S/.test(p)) hasWorkdir = true;
      if (/^Standard(?:Output|Error)=(?:file|truncate):/.test(p)) hasTruncateLog = true;
      if (/^Standard(?:Output|Error)=(?:append|file|truncate|journal):?/.test(p)) hasStdLog = true;
    }

    const payload = tokens.slice(payloadStart);
    const payloadStr = payload.join(" ");

    if (!hasWorkdir) {
      return (
        "[systemd-run] Transient .service units always start in $HOME (ignoring shell cd/cwd), so relative paths fail before the server execs. " +
        "Pass -p WorkingDirectory=/abs/path (or --working-directory=/abs/path, or --scope to inherit cwd)."
      );
    }
    if (payload[0] && /^\.\.?\//.test(payload[0])) {
      return (
        `[systemd-run] systemd-run rejects relative ExecStart path (${payload[0]}). ` +
        "Use an absolute binary path (/abs/path/to/bin) or wrap in /usr/bin/env bash -c '...'."
      );
    }
    if (hasCollect) {
      return (
        "[systemd-run] --collect (-G) unloads failed transient .service units immediately, erasing systemctl status on instant deaths. " +
        "Drop --collect so failed unit diagnostics survive, and log with -p StandardOutput=append:<unique-log> -p StandardError=append:<unique-log>."
      );
    }
    if (hasTruncateLog) {
      return (
        "[systemd-run] StandardOutput=file:/truncate: wipes the log if a duplicate exec or restart runs. " +
        "Use -p StandardOutput=append:<unique-per-run-log> -p StandardError=append:<unique-per-run-log>."
      );
    }
    const payloadTruncatesLog = /(?:^|[^>&2])>(?!>)\s*[^\s;&|]*\.log\b/.test(payloadStr);
    if (payloadTruncatesLog) {
      return (
        "[systemd-run] Truncating redirect (> *.log) inside a transient unit wipes an active run's log on duplicate exec. " +
        "Use -p StandardOutput=append:<unique-per-run-log> -p StandardError=append:<unique-per-run-log> instead."
      );
    }
    const payloadAppendsLog = />>\s*\S+|\btee\s+-a\b/.test(payloadStr);
    if (!hasStdLog && !payloadAppendsLog) {
      return (
        "[systemd-run] Transient .service has no log capture — instant deaths leave no log and guessed log paths miss output. " +
        "Pass -p StandardOutput=append:<unique-per-run-log> -p StandardError=append:<unique-per-run-log>."
      );
    }
    // Check whether the same command deletes or truncates a .log file right before launching this unit.
    const before = norm.slice(0, m.index);
    if (logWipeBefore.test(before)) {
      return (
        "[systemd-run] Deleting or truncating a .log file before launching a transient unit destroys an active run's log on duplicate exec. " +
        "Use a unique per-run log filename (e.g. run-<id>.log) with -p StandardOutput=append:<path> instead."
      );
    }
  }
  return null;
}

/** Fast entry point for hooks (infra-hook.ts): runs executedText + checkSystemdRun without other guards. */
export function checkSystemdRunCommand(command: string, quote: Quote): string | null {
  if (typeof command !== "string" || !command.includes("systemd-run")) return null;
  const ex = executedText(command, quote);
  return checkSystemdRun(ex.shell);
}

/** Every guard and check on one line: the rewrite (if any) and a deny reason (if any). */
export function checkCommand(command: string, ctx: GuardCtx): CheckResult {
  const res: CheckResult = { command: null, guard: null, deny: null, warn: null };
  if (typeof command !== "string" || !command.trim()) return res;
  // pwsh-nested-bash: 19% of 70 `compute ... -- bash -lc` calls from pwsh failed on this quoting (2026-12-09, 9:20-10:28 PM).
  if (ctx.quote === "pwsh" && PWSH_NESTED_BASH.test(command)) {
    res.deny = PWSH_NESTED_BASH_REASON;
    return res;
  }
  // The checks below read only what the line runs: not heredocs, report bodies or commit messages it carries.
  const ex = executedText(command, ctx.quote);
  const sdDeny = checkSystemdRun(ex.shell);
  if (sdDeny) {
    res.deny = sdDeny;
    return res;
  }
  if (OWN_OUTPUT.test(command) && WAITS_ON_FILE.test(ex.shell)) {
    res.deny = OWN_OUTPUT_REASON;
    return res;
  }
  if (isPollOrBlindSleep(ex, ctx.quote)) {
    res.deny = POLL_LOOP_REASON;
    return res;
  }
  if (STALL_ZERO.test(ex.shell)) {
    res.deny = STALL_ZERO_REASON;
    return res;
  }
  if (TIMEOUT_WAIT.test(ex.shell) || DEVNULL_WAIT.test(ex.shell)) {
    res.deny = TIMEOUT_WAIT_REASON;
    return res;
  }
  if (TAIL_FOLLOW_WAIT.test(ex.shell)) {
    res.deny = TAIL_FOLLOW_REASON;
    return res;
  }
  if (ctx.platform === "win32" && NATIVE_RUNNER_PREFIX.test(ex.shell)) {
    res.deny = NATIVE_RUNNER_REASON;
    return res;
  }
  if (ctx.quote === "pwsh" && PWSH_TIMEOUT.test(ex.shell)) {
    res.deny = PWSH_TIMEOUT_REASON;
    return res;
  }
  if (isPresenceProbe(ex.shell)) {
    res.deny = PRESENCE_PROBE_REASON;
    return res;
  }
  // Trailing `echo ... $?` / `Write-Output ... $LASTEXITCODE` hides a failing exit code behind exit 0.
  const trimmedCmd = command.trimEnd();
  const trimmedEx = ex.shell.trimEnd();
  if (
    (ctx.quote === "posix" && ECHO_STATUS_LAST_EX.test(trimmedEx) && ECHO_STATUS_LAST_RAW.test(trimmedCmd)) ||
    (ctx.quote === "pwsh" && PWSH_ECHO_STATUS_LAST_EX.test(trimmedEx) && PWSH_ECHO_STATUS_LAST_RAW.test(trimmedCmd))
  ) {
    res.deny = MASKED_EXIT_REASON;
    return res;
  }
  // POSIX `| tee` or `| while read` without `pipefail`: rewrite top-level pipelines to prepend `set -o pipefail;`,
  // and deny when the masked pipe sits inside a quoted remote/nested shell where a local prefix would not apply.
  let needsPipefailPrefix = false;
  if (ctx.quote === "posix" && (TEE_PIPE.test(ex.shell) || WHILE_READ_PIPE.test(ex.shell)) && !/\bpipefail\b/.test(ex.shell)) {
    const top = topLevelShell(ex.shell);
    if (TEE_PIPE.test(top) || WHILE_READ_PIPE.test(top)) {
      needsPipefailPrefix = true;
    } else {
      res.deny = NESTED_PIPEFAIL_REASON;
      return res;
    }
  }
  res.warn = warnCommand(command, ex, ctx.quote);
  const g = guardCommand(command, ctx);
  if (g) {
    res.command = g.command;
    res.guard = g.guard;
  }
  if (needsPipefailPrefix) {
    const base = res.command ?? command;
    res.command = base.includes("\n") ? `set -o pipefail;\n${base}` : `set -o pipefail; ${base}`;
    res.guard = res.guard ?? "pipefail";
  }
  return res;
}
