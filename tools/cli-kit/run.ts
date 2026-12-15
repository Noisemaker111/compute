// run.ts — durable-command kit: live timed steps, loud exec errors, pre/postconditions, no exit 0 without verify(), crash cleanup, event waits.
// Canonical copy: ~/4thwall/tools/cli-kit/run.ts. `new-tool` vendors it into a repo as lib/run.ts. Zero dependencies; Bun only.
// Every failed step / need / verify / crash is also auto-logged to the shared issue ledger (~/.4thwall-issues.jsonl, `issues list`),
// and a later passing run marks it fixed. ISSUES_LEDGER=<path> moves the ledger, ISSUES_OFF=1 turns logging off (tests).
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// ---------- issue ledger core (the one implementation; tools/issues.ts is its CLI) ----------
export type IssueKind = "cmd" | "crash" | "ui-blank" | "ui-clip" | "ui-overflow" | "ui-contrast" | "ui-img" | "ui-console" | "ui-dom" | "check" | "window";
export type IssueStatus = "open" | "fixed" | "wontfix";
export type IssueRecord = {
  id: string; // "iss-" + first 8 hex of sha256(fp)
  fp: string; // stable dedup fingerprint (kind + repo + file/selector/step + core reason)
  kind: IssueKind;
  status: IssueStatus;
  repo: string;
  where: string; // file:line, <target> @ <width>px (<selector>), or script › step
  how: string; // exact error or measured numbers
  why: string; // root-cause hint
  repro: string; // one line that reproduces it
  firstSeen: string;
  lastSeen: string;
  count: number;
  fixedCommit?: string;
  fixedNote?: string;
};
export type IssueInput = { kind: IssueKind; where: string; how: string; why: string; repro: string; repo?: string; fp?: string };

const SCRIPT_RUNNERS = new Set(["bun", "node", "deno", "python", "pwsh", "powershell", "bash", "sh", "zsh", "ruby", "perl", "php", "tsx", "ts-node", "uv", "npx", "bunx"]);
const SUBCMD_CLIS = new Set([
  "cargo", "git", "gh", "npm", "pnpm", "yarn", "go", "dotnet", "docker", "kubectl", "wrangler",
  "compute", "make", "just", "cmake", "gradle", "gradlew", "mvn", "voltage", "watch-run",
  "ssh", "scp", "rsync", "curl", "wine", "wine64", "adb", "steamcmd", "pytest", "tsc", "oxlint", "eslint",
]);
const RUNNER_VAL_FLAGS = new Set(["--cwd", "-c", "--config", "--env-file", "--preload", "-r", "--require", "--tsconfig-override", "-executionpolicy", "-ep"]);
const SSH_VAL_FLAGS = /^-[oipFJLRDlbcEmOSWw]$/;

function splitFirstCommand(s: string): string {
  let q = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === "\\" && q === '"' && i + 1 < s.length) i++;
      else if (c === q) q = "";
    } else if (c === "'" || c === '"') {
      q = c;
    } else if (c === "\n" || c === ";" || c === "|" || (c === "&" && s[i + 1] === "&")) {
      return s.slice(0, i);
    }
  }
  return s;
}

function tokenizeCmd(s: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) break;
    let tok = "";
    let q = "";
    while (i < s.length) {
      const c = s[i];
      if (q) {
        if (c === "\\" && q === '"' && i + 1 < s.length) {
          tok += s[i + 1];
          i += 2;
          continue;
        }
        if (c === q) {
          q = "";
          i++;
          continue;
        }
        tok += c;
        i++;
      } else if (c === "'" || c === '"') {
        q = c;
        i++;
      } else if (/\s/.test(c)) {
        break;
      } else {
        tok += c;
        i++;
      }
    }
    if (tok) out.push(tok);
  }
  return out;
}

function stripLeadingShellWrappers(s: string): string {
  let cur = s.trim();
  for (let i = 0; i < 6; i++) {
    const m =
      /^(?:(?:cd|Set-Location|pushd|export|set)\b|\$env:\w+\s*=)[^\n;&|]*?(?:&&|;|\n)\s*/i.exec(cur) ??
      /^[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\$\([^)]*\)|[^\s;&|]*)\s*(?:&&|;|\n)?\s*(?=\S)/.exec(cur);
    if (!m) break;
    cur = cur.slice(m[0].length).trimStart();
  }
  return cur;
}

function unwrapCommandShell(body: string): string {
  let cur = stripLeadingShellWrappers(body);
  for (let i = 0; i < 3; i++) {
    const pw = /^(?:"[^"]*p(?:wsh|owershell)(?:\.exe)?"|\S*p(?:wsh|owershell)(?:\.exe)?)\s+(?:-\w+(?:\s+\S+)?\s+)*-(?:Command|c)\s+([\s\S]+)$/i.exec(cur);
    if (pw) {
      const inner = stripLeadingShellWrappers(pw[1].trim().replace(/^['"]|['"]$/g, ""));
      if (inner) {
        cur = inner;
        continue;
      }
    }
    const sh = /^(?:ba|z)?sh(?:\.exe)?\s+-[a-z]*c\s+([\s\S]+)$/i.exec(cur);
    if (sh) {
      const inner = stripLeadingShellWrappers(sh[1].trim().replace(/^['"]|['"]$/g, ""));
      const firstTok = tokenizeCmd(splitFirstCommand(inner))[0] ?? "";
      const base = firstTok.replace(/^&+/, "").split(/[\\/]/).pop()?.replace(/\.(exe|cmd|bat)$/i, "").toLowerCase() ?? "";
      const normBase = /^python(\d+(\.\d+)*)?$|^py$/.test(base) ? "python" : base;
      if (SCRIPT_RUNNERS.has(normBase) || SUBCMD_CLIS.has(normBase) || /[\\/]|\.(exe|cmd|bat|ps1|sh|py|ts|js|mjs)$/i.test(firstTok)) {
        cur = inner;
        continue;
      }
    }
    break;
  }
  return cur;
}

function normScriptPath(tok: string): string {
  const s = tok.replace(/\\/g, "/").replace(/^\.\//, "");
  const wt = /\/\.t3\/worktrees\/[^/]+\/[^/]+\/(.+)$/i.exec(s);
  if (wt) return wt[1].toLowerCase();
  if (/^[A-Za-z]:\/|^\//.test(s)) {
    const parts = s.split("/").filter(Boolean);
    return parts.slice(-2).join("/").toLowerCase();
  }
  return s.toLowerCase();
}

/** Normalizes a `cmd`/`crash` `where` string for fingerprinting so varying CLI flags, paths and worktree cwds on the
 *  same executable or script group into ONE issue, while keeping distinct scripts (e.g. `bun tools/a.ts` vs `bun tools/b.ts`) separate. */
export function normalizeCmdWhere(where: string): string {
  const cwd = /\(cwd\s+([^)]*)\)?\s*$/i.exec(where)?.[1]?.trim();
  // Drop trailing `(cwd ...)` (including truncated `(cwd ...` at 160 chars) so worktree hashes don't split one issue.
  const cleaned = where.replace(/\s*\(cwd\s+[\s\S]*$/i, "").trim();
  const sep = cleaned.indexOf("›");
  const prefix = sep >= 0 ? cleaned.slice(0, sep).trim() : "";
  const body = (sep >= 0 ? cleaned.slice(sep + 1) : cleaned).trim();
  if (!body || /^(need|verify):/i.test(body)) return prefix ? `${prefix} › ${body}` : body;

  const unwrapped = unwrapCommandShell(body);
  const toks = tokenizeCmd(splitFirstCommand(unwrapped));
  if (!toks.length) return prefix ? `${prefix} › ${body}` : body;

  const rawProg = toks[0].replace(/^&+/, "");
  const rawBase = rawProg.split(/[\\/]/).pop() ?? rawProg;
  const baseNoExt = rawBase.replace(/\.(exe|cmd|bat)$/i, "").toLowerCase();
  const prog = /^python(\d+(\.\d+)*)?$|^py$/.test(baseNoExt) ? "python" : baseNoExt;

  const isPathOrExe = /[\\/]/.test(rawProg) || /\.(exe|cmd|bat|ps1|sh|py|ts|tsx|js|mjs|cjs|bin)$/i.test(rawProg);
  const isRunner = SCRIPT_RUNNERS.has(prog);
  const isSubcmd = SUBCMD_CLIS.has(prog);
  const hasFlag = toks.slice(1).some((t) => /^-[A-Za-z-]/.test(t));
  // Plain step names or prose labels (e.g. `replay.ts › bad-almanac`, `T3 Code Nightly ...`) stay untouched.
  if (!isPathOrExe && !isRunner && !isSubcmd && !hasFlag) return prefix ? `${prefix} › ${body}` : body;

  let key = prog;
  if (isRunner) {
    const rest = toks.slice(1);
    for (let i = 0; i < rest.length; i++) {
      const t = rest[i];
      const tl = t.toLowerCase();
      if (tl === "-e" || tl === "--eval" || tl === "-p" || tl === "--print" || (tl === "-c" && /^(bash|sh|zsh|python)$/.test(prog)) || /^-[a-z]*c$/.test(tl) && /^(bash|sh|zsh)$/.test(prog) || (tl === "-command" && /^(pwsh|powershell)$/.test(prog))) {
        key = `${prog} <inline>`;
        break;
      }
      if (tl === "-m" && prog === "python" && rest[i + 1]) {
        key = `python -m ${normScriptPath(rest[i + 1])}`;
        break;
      }
      if ((tl === "-file" || tl === "-f") && /^(pwsh|powershell)$/.test(prog) && rest[i + 1]) {
        key = `${prog} ${normScriptPath(rest[i + 1])}`;
        break;
      }
      if (t.startsWith("-")) {
        if (RUNNER_VAL_FLAGS.has(tl) && rest[i + 1] && !rest[i + 1].startsWith("-")) i++;
        continue;
      }
      if (prog === "bun" && /^(run|test|x|exec|build|install|add|remove|pm)$/.test(tl)) {
        const sub = tl;
        let target: string | undefined;
        for (let j = i + 1; j < rest.length; j++) {
          if (rest[j].startsWith("-")) {
            if (/^(-t|--test-name-pattern|--cwd|-c)$/.test(rest[j]) && rest[j + 1]) j++;
            continue;
          }
          target = rest[j];
          break;
        }
        if ((sub === "run" || sub === "x" || sub === "exec") && target) key = `bun ${sub} ${normScriptPath(target)}`;
        else if (sub === "test" && target && /[./\\]/.test(target)) key = `bun test ${normScriptPath(target)}`;
        else key = `bun ${sub}`;
        break;
      }
      if (prog === "uv" && tl === "run") {
        const target = rest.slice(i + 1).find((w) => !w.startsWith("-"));
        key = target ? `uv run ${normScriptPath(target)}` : "uv run";
        break;
      }
      key = `${prog} ${normScriptPath(t)}`;
      break;
    }
  } else if (isSubcmd) {
    const rest = toks.slice(1);
    if (prog === "ssh") {
      for (let i = 0; i < rest.length; i++) {
        if (rest[i].startsWith("-")) {
          if (SSH_VAL_FLAGS.test(rest[i])) i++;
          continue;
        }
        key = `ssh ${rest[i].replace(/^.*@/, "").toLowerCase()}`;
        break;
      }
    } else if (prog === "cargo") {
      // `cargo test` in two crates, profiles or filters is two different problems: key by crate (-p,
      // --manifest-path, else the repo subfolder it ran in) and keep the args that change what runs.
      // OpenARK 2026-12-12: 124 unrelated cargo failures had collapsed into one issue.
      let sub: string | undefined;
      let crate: string | undefined;
      let manifest: string | undefined;
      let profile: string | undefined;
      const pkgs: string[] = [];
      const filters: string[] = [];
      const unq = (v: string) => v.replace(/^["']|["']$/g, "");
      const VALUE_FLAGS = new Set(["--color", "--config", "--target", "--target-dir", "--features", "--jobs", "-j", "--message-format", "--artifact-dir", "-Z", "--test", "--bench", "--example", "--bin"]);
      for (let i = 0; i < rest.length; i++) {
        const t = rest[i];
        const eq = t.indexOf("=");
        const name = eq > 0 ? t.slice(0, eq) : t;
        const inline = eq > 0 ? t.slice(eq + 1) : undefined;
        const takeVal = () => inline ?? (rest[i + 1] && !rest[i + 1].startsWith("-") ? rest[++i] : undefined);
        if (name === "-p" || name === "--package" || (inline === undefined && /^-p.+/.test(t) && !t.startsWith("--"))) {
          const v = name === t && inline === undefined && /^-p.+/.test(t) ? t.slice(2) : takeVal();
          if (v) {
            pkgs.push(unq(v));
            crate = unq(v);
          }
        } else if (name === "--manifest-path") {
          const v = takeVal();
          if (v) {
            const segs = unq(v).split(/[\\/]+/).filter(Boolean);
            manifest = segs.slice(-2).join("/").toLowerCase();
            crate = segs.length > 1 ? segs[segs.length - 2] : undefined;
          }
        } else if (name === "--profile") {
          const v = takeVal();
          if (v) profile = unq(v);
        } else if (VALUE_FLAGS.has(name)) {
          if (inline === undefined && rest[i + 1] && !rest[i + 1].startsWith("-")) i++;
        } else if (t.startsWith("-") || t === "--") {
          continue;
        } else if (!sub) {
          if (!t.startsWith("+")) sub = t.toLowerCase();
        } else {
          filters.push(unq(t).toLowerCase());
        }
      }
      crate ??= repoSubdir(cwd);
      if (sub) {
        const parts = [`cargo ${sub}`];
        if (crate) parts.push(`@${unq(crate).toLowerCase()}`);
        if (manifest) parts.push(`manifest:${manifest}`);
        if (pkgs.length) parts.push(`pkg:${pkgs.map((p) => p.toLowerCase()).join(",")}`);
        if (profile) parts.push(`--profile ${profile}`);
        if (filters.length) parts.push(`filter:${filters.join(",")}`);
        key = parts.join(" ");
      }
    } else if (prog === "npm" || prog === "pnpm" || prog === "yarn") {
      const args = rest.filter((w) => !w.startsWith("-"));
      if (args[0] === "run" && args[1]) key = `${prog} run ${normScriptPath(args[1])}`;
      else if (args[0]) key = `${prog} ${args[0].toLowerCase()}`;
    } else {
      const sub = rest.find((w) => !w.startsWith("-") && !/[\\/:]/.test(w));
      if (sub) key = `${prog} ${sub.toLowerCase()}`;
    }
  }
  return prefix ? `${prefix} › ${key}` : key;
}

/** First folder below a project root in `cwd` (`~/Projects/<repo>/X`, `.t3/worktrees/<repo>/<id>/X`, `/srv/<p>/X`), so a
 *  crate keeps one key across worktrees; undefined at the root or for other paths. */
function repoSubdir(cwd: string | undefined): string | undefined {
  if (!cwd) return undefined;
  const segs = cwd.split(/[\\/]+/).filter(Boolean);
  const lower = segs.map((s) => s.toLowerCase());
  let at = -1;
  const wt = lower.lastIndexOf("worktrees");
  if (wt >= 0) at = wt + 3;
  else if (lower.lastIndexOf("projects") >= 0) at = lower.lastIndexOf("projects") + 2;
  else if (lower[0] === "srv") at = 2;
  const sub = at > 0 ? segs[at] : undefined;
  return sub && !sub.startsWith(".") ? sub : undefined;
}

/** The ledger file: explicit path, else $ISSUES_LEDGER, else ~/.4thwall-issues.jsonl. */
export const issueLedgerPath = (p?: string) => p || process.env.ISSUES_LEDGER || path.join(os.homedir(), ".4thwall-issues.jsonl");
/** Default fingerprint: kind | repo | where | why with digits in `why` folded, and `where` normalized for `cmd`/`crash` so varying flags or worktree paths don't fracture one broken workflow into many issues. */
export const issueFp = (kind: string, repo: string, where: string, why: string) => {
  const normWhere = kind === "cmd" || kind === "crash" ? normalizeCmdWhere(where) : where;
  return [kind, repo, normWhere, why.replace(/\d+(\.\d+)?/g, "#")].map((s) => s.trim().toLowerCase().replace(/\s+/g, " ")).join("|");
};
export const issueId = (fp: string) => `iss-${createHash("sha256").update(fp).digest("hex").slice(0, 8)}`;

/** First `error:` / `error[...]:` line in the last 40 lines of `text` (the tail a failure message carries), trimmed; undefined when none. */
export function firstErrorLine(text: string): string | undefined {
  const line = text.split("\n").slice(-40).find((l) => /^\s*error(?=[\s:\[])/i.test(l));
  return line ? line.trim().slice(0, 200) : undefined;
}
/** `why` with the failure's first error line folded in, so distinct failures of one command split into distinct
 *  issues (`error: profile \`fast\` is not defined`, not a generic "command exited non-zero"). Idempotent; digits
 *  in the line are folded by issueFp, so `error[E0308]` and `error[E0499]` stay one issue. */
export function issueWhy(why: string, how: string): string {
  const err = firstErrorLine(how);
  if (!err || why.toLowerCase().includes(err.toLowerCase())) return why;
  return `${why}: ${err}`;
}

const CONTAINER_ROOTS = new Set(["epic games", "gog games", "xboxgames", "games", "projects", "srv"]);
const GENERIC_SUBDIRS = new Set([
  "win64", "win32", "linux", "linux64", "mac", "macos", "darwin",
  "binaries", "bin", "x64", "x86", "x86_64", "arm64", "amd64",
  "release", "debug", "shipping", "engine", "content", "saved",
  "logs", "config", "build", "dist", "out", "shootergame",
]);
const OS_ROOTS = new Set(["users", "home", "program files", "program files (x86)", "appdata", "local", "roaming", "temp", "tmp", "var", "opt", "usr", "windows", "system32"]);

function fallbackRepoName(abs: string): string {
  const segs = abs.split(/[\\/]+/).filter((s) => s && !/^[A-Za-z]:$/.test(s));
  const lower = segs.map((s) => s.toLowerCase());
  const steamIdx = lower.lastIndexOf("steamapps");
  if (steamIdx >= 0 && lower[steamIdx + 1] === "common" && segs[steamIdx + 2]) return segs[steamIdx + 2];
  const wtIdx = lower.lastIndexOf("worktrees");
  if (wtIdx > 0 && lower[wtIdx - 1] === ".t3" && segs[wtIdx + 1]) return segs[wtIdx + 1];
  for (let i = lower.length - 2; i >= 0; i--) {
    if (CONTAINER_ROOTS.has(lower[i]) && segs[i + 1] && !GENERIC_SUBDIRS.has(lower[i + 1])) return segs[i + 1];
  }
  for (let i = segs.length - 1; i >= 0; i--) {
    if (!GENERIC_SUBDIRS.has(lower[i]) && !OS_ROOTS.has(lower[i])) return segs[i];
  }
  return path.basename(abs) || "unknown";
}

/** Short repo name for a path: the git root's folder, seen through worktrees (…/<repo>/.git/worktrees/x -> <repo>), else the nearest product/game folder (e.g. Steam game name instead of `Win64`/`Binaries`). */
export function repoOf(start = process.cwd()): string {
  const abs = path.resolve(start);
  let d = abs;
  for (;;) {
    const g = path.join(d, ".git");
    if (existsSync(g)) {
      try {
        if (statSync(g).isFile()) {
          const m = /gitdir:\s*(.+)/.exec(readFileSync(g, "utf8"));
          const inner = m ? path.resolve(d, m[1].trim()) : "";
          const at = inner.split(/[\\/]/).lastIndexOf(".git");
          if (at > 0) return inner.split(/[\\/]/)[at - 1];
        }
      } catch {}
      return path.basename(d);
    }
    const up = path.dirname(d);
    if (up === d) return fallbackRepoName(abs);
    d = up;
  }
}

/** Every record in the ledger; unreadable lines are skipped, a missing file is empty. */
export function readIssues(ledger?: string): IssueRecord[] {
  const f = issueLedgerPath(ledger);
  if (!existsSync(f)) return [];
  const out: IssueRecord[] = [];
  for (const line of readFileSync(f, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (r && typeof r.id === "string" && typeof r.fp === "string") out.push(r);
    } catch {}
  }
  return out;
}
/** Rewrites the whole ledger through a temp file and an atomic rename, so a crash mid-write never leaves half a file. */
export function writeIssues(list: IssueRecord[], ledger?: string) {
  const f = issueLedgerPath(ledger);
  mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, list.map((r) => JSON.stringify(r)).join("\n") + (list.length ? "\n" : ""));
  renameSync(tmp, f);
}
/** Adds or bumps issues: a known fp gets count+1, a fresh lastSeen/how/why/repro, and reopens if it had been fixed (a regression). */
export function upsertIssues(inputs: IssueInput[], ledger?: string, now = new Date()): IssueRecord[] {
  const list = readIssues(ledger);
  const byFp = new Map(list.map((r) => [r.fp, r]));
  const iso = now.toISOString();
  const touched: IssueRecord[] = [];
  for (const i of inputs) {
    const repo = i.repo || repoOf();
    const why = i.kind === "cmd" || i.kind === "crash" ? issueWhy(i.why, i.how) : i.why;
    const fp = i.fp || issueFp(i.kind, repo, i.where, why);
    const prev = byFp.get(fp);
    if (prev) {
      Object.assign(prev, { lastSeen: iso, count: prev.count + 1, how: i.how, why, repro: i.repro, where: i.where });
      if (prev.status === "fixed") {
        prev.status = "open";
        prev.fixedNote = `REGRESSED ${iso}${prev.fixedNote ? ` (was fixed: ${prev.fixedNote})` : ""}`;
      }
      touched.push(prev);
    } else {
      const r: IssueRecord = { id: issueId(fp), fp, kind: i.kind, status: "open", repo, where: i.where, how: i.how, why, repro: i.repro, firstSeen: iso, lastSeen: iso, count: 1 };
      list.push(r);
      byFp.set(fp, r);
      touched.push(r);
    }
  }
  if (touched.length) writeIssues(list, ledger);
  return touched;
}
/** Marks open issues with these fingerprints fixed (a run that now passes); returns how many changed. Writes only if one did.
 *  A cmd/crash record also matches when the passed fingerprint is its issueFp recomputed from the stored where and
 *  the why *without* its folded error line: a passing run has no error line to fold, but it is the same command
 *  (same normalized where, args included), so it fixes that command's failures and no others. This also matches
 *  pre-fold/pre-args legacy records, whose stored fp predates the current fingerprint rules. */
export function resolveIssues(fps: string[], note: string, ledger?: string): number {
  if (!fps.length || !existsSync(issueLedgerPath(ledger))) return 0;
  const want = new Set(fps);
  const list = readIssues(ledger);
  let n = 0;
  for (const r of list) {
    if (r.status !== "open") continue;
    const baseWhy = r.why.split(/:\s*error(?=[\s:\[])/i)[0];
    const sameFp = want.has(r.fp) || ((r.kind === "cmd" || r.kind === "crash") && want.has(issueFp(r.kind, r.repo, r.where, baseWhy)));
    if (sameFp) {
      r.status = "fixed";
      r.fixedNote = note;
      n++;
    }
  }
  if (n) writeIssues(list, ledger);
  return n;
}
/** Fail-open logging for tools: never throws, never logs when ISSUES_OFF=1. */
export function logIssues(inputs: IssueInput[], ledger?: string): IssueRecord[] {
  if (process.env.ISSUES_OFF === "1" || !inputs.length) return [];
  try {
    return upsertIssues(inputs, ledger);
  } catch (e) {
    process.stderr.write(`(issue ledger write skipped: ${e instanceof Error ? e.message : String(e)})\n`);
    return [];
  }
}

// ---------- this run's own failures -> ledger ----------
const SCRIPT = path.basename(process.argv[1] ?? "script");
const quoteArg = (a: string) => (/^[\w@%+=:,./\\-]+$/.test(a) ? a : JSON.stringify(a));
const REPRO = ["bun", (path.relative(process.cwd(), process.argv[1] ?? SCRIPT) || SCRIPT).replace(/\\/g, "/"), ...process.argv.slice(2)].map(quoteArg).join(" ");
const runFp = (kind: IssueKind, at: string, category: string) => issueFp(kind, repoOf(), `${SCRIPT} › ${at}`, category);
const loggedErrors = new WeakSet<object>();
const passedAt: string[] = [];
const active: string[] = [];
const CATEGORY: Record<number, string> = { 1: "step failed", 2: "precondition failed", 3: "postcondition failed" };
const CRASH_WHY = "uncaught exception (a bug in the command, not a checked failure)";
function logRunFailure(e: unknown, at: string) {
  if (typeof e === "object" && e !== null) {
    if (loggedErrors.has(e)) return;
    loggedErrors.add(e);
  }
  const kind: IssueKind = e instanceof Failure ? "cmd" : "crash";
  const how = (e instanceof Error ? (e instanceof Failure ? e.message : (e.stack ?? e.message)) : String(e)).slice(0, 4000);
  const why = issueWhy(e instanceof Failure ? CATEGORY[e.code] ?? "step failed" : CRASH_WHY, how);
  logIssues([{ kind, fp: runFp(kind, at, why), where: `${SCRIPT} › ${at} (cwd ${process.cwd()})`, how, why, repro: REPRO }]);
}

const T0 = performance.now();
const stamp = () => {
  const s = (performance.now() - T0) / 1000;
  return `[${String(Math.floor(s / 60)).padStart(2, "0")}:${(s % 60).toFixed(1).padStart(4, "0")}]`;
};
const log = (line: string) => process.stderr.write(`${stamp()} ${line}\n`);
const steps: { name: string; s: number; ok: boolean }[] = [];
const cleanups: (() => void | Promise<void>)[] = [];
let verified = 0;
let runDir = "";

/** A failure the kit already explains; `code` becomes the exit code (1 step, 2 precondition, 3 postcondition). */
export class Failure extends Error {
  logged = false;
  constructor(msg: string, public code = 1) {
    super(msg);
  }
}
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const shout = (e: unknown, line: string) => {
  if (!(e instanceof Failure && e.logged)) log(line);
  if (e instanceof Failure) e.logged = true;
};

/** A named phase: prints start, then ok/FAIL with elapsed time, and records it for the summary. Never silent. */
export async function step<T>(name: string, fn: () => T | Promise<T>): Promise<T> {
  const t = performance.now();
  log(`-> ${name}`);
  active.push(name);
  const at = active.join(" › ");
  try {
    const v = await fn();
    const s = (performance.now() - t) / 1000;
    steps.push({ name, s, ok: true });
    log(`ok ${name} (${s.toFixed(1)}s)`);
    passedAt.push(at);
    return v;
  } catch (e) {
    const s = (performance.now() - t) / 1000;
    steps.push({ name, s, ok: false });
    shout(e, `FAIL ${name} (${s.toFixed(1)}s): ${message(e)}`);
    logRunFailure(e, at);
    throw e;
  } finally {
    active.pop();
  }
}

export type ExecResult = { code: number; out: string; ms: number };
/** Runs a program from argv (no shell, so no quoting bugs). Streams output live unless `quiet`; on a bad exit throws
 *  with the command, cwd, exit code, elapsed time and the last 40 lines, so `2>/dev/null`, `| tail` and `|| true` have nothing to add. */
export async function exec(
  argv: string[],
  o: { cwd?: string; env?: Record<string, string>; quiet?: boolean; ok?: number[] } = {},
): Promise<ExecResult> {
  const t = performance.now();
  const cwd = o.cwd ?? process.cwd();
  const p = Bun.spawn(argv, { windowsHide: true, cwd, env: { ...process.env, ...o.env }, stdout: "pipe", stderr: "pipe" });
  const kill = () => {
    try {
      p.kill();
    } catch {}
  };
  cleanups.push(kill);
  let out = "";
  const pump = async (s: ReadableStream<Uint8Array>, sink: NodeJS.WriteStream) => {
    const dec = new TextDecoder();
    for await (const c of s) {
      const txt = dec.decode(c, { stream: true });
      out = (out + txt).slice(-256_000);
      if (!o.quiet) sink.write(txt);
    }
  };
  await Promise.all([pump(p.stdout, process.stdout), pump(p.stderr, process.stderr)]);
  const code = await p.exited;
  const ms = performance.now() - t;
  cleanups.splice(cleanups.indexOf(kill), 1);
  if (!(o.ok ?? [0]).includes(code)) {
    const tail = out.trimEnd().split("\n").slice(-40).join("\n");
    throw new Failure(`exit ${code} after ${(ms / 1000).toFixed(1)}s\n  cmd: ${argv.join(" ")}\n  cwd: ${cwd}\n  --- last 40 lines ---\n${tail}`);
  }
  return { code, out, ms };
}

async function check(kind: string, what: string, fn: () => unknown, code: number) {
  let r: unknown;
  try {
    r = await fn();
  } catch (e) {
    r = message(e);
  }
  const at = [...active, `${kind === "pre" ? "need" : "verify"}: ${what}`].join(" › ");
  if (r === true) {
    log(`${kind} ${what}`);
    passedAt.push(at);
    return;
  }
  const f = new Failure(`${kind} failed: ${what}${typeof r === "string" ? ` (${r})` : ""}`, code);
  shout(f, `FAIL ${f.message}`);
  logRunFailure(f, at);
  throw f;
}
/** Before acting: the inputs are what you think they are. `fn` returns true, or false / a reason string. Exit 2 on failure. */
export const need = (what: string, fn: () => unknown) => check("pre", what, fn, 2);
/** After acting: the intended state is real. Exit 3 on failure. A command that never verifies cannot exit 0. */
export const verify = async (what: string, fn: () => unknown) => {
  await check("post", what, fn, 3);
  verified++;
};

/** True when `artifact` exists and is newer than every file under `sources` (directories walked; node_modules, .git, target, .runs skipped).
 *  Otherwise the reason, ready for need(): `need("binary is fresh", () => fresh("out/app.exe", "src"))`. */
export function fresh(artifact: string, ...sources: string[]): true | string {
  if (!existsSync(artifact)) return `${artifact} missing`;
  const a = statSync(artifact).mtimeMs;
  const walk = (p: string): string | null => {
    const st = statSync(p);
    if (!st.isDirectory()) return st.mtimeMs > a ? p : null;
    for (const n of readdirSync(p)) {
      if (/^(node_modules|\.git|target|\.runs)$/.test(n)) continue;
      const hit = walk(path.join(p, n));
      if (hit) return hit;
    }
    return null;
  };
  for (const s of sources) {
    if (!existsSync(s)) return `source ${s} missing`;
    const hit = walk(s);
    if (hit) return `${hit} is newer than ${artifact}; rebuild first`;
  }
  return true;
}

/** The watch-run binary itself, never a .cmd shim: Bun and Node refuse regex arguments holding | when they go through cmd.exe. */
export function watchRun(): string {
  const local = path.join(process.env.USERPROFILE ?? process.env.HOME ?? "", "4thwall", "tools", "watch-run", "watch-run.exe");
  return process.env.WATCH_RUN ?? Bun.which("watch-run.exe") ?? (existsSync(local) ? local : null) ?? Bun.which("watch-run") ?? "watch-run";
}

const WHY: Record<number, string> = {
  1: "fail-on matched",
  124: "no progress (stalled)",
  125: "crash dialog / hung window",
  126: "process died before the event",
};
/** Waits on a real event through watch-run (log line, file, pid, port, http) with its stall, crash-dialog and death detection. No sleeps. */
export async function waitFor(o: {
  log?: string;
  until?: string;
  failOn?: string;
  file?: string;
  pid?: number;
  port?: string | number;
  http?: string;
  stall?: number;
}): Promise<ExecResult> {
  const a = [watchRun(), "wait"];
  if (o.log) a.push("--log", o.log);
  if (o.until) a.push("--until", o.until);
  if (o.failOn) a.push("--fail-on", o.failOn);
  if (o.file) a.push("--file", o.file);
  if (o.pid) a.push("--pid", String(o.pid));
  if (o.port) a.push("--port", String(o.port));
  if (o.http) a.push("--http", o.http);
  if (o.stall !== undefined) a.push("--stall", String(o.stall));
  try {
    return await exec(a, { quiet: true });
  } catch (e) {
    const code = Number(/^exit (\d+)/.exec(message(e))?.[1]);
    throw new Failure(`${WHY[code] ?? "wait failed"}: ${message(e)}`);
  }
}

/** Extra teardown; runs on success, failure and Ctrl-C, in reverse order of registration. */
export const onCleanup = (fn: () => void | Promise<void>) => {
  cleanups.push(fn);
};

/** Starts a long-lived child (server, game, job) with its output in `log`, which is emptied first so a line from an earlier run can
 *  never satisfy this run's wait. Killed on exit, and by the next run's sweep if this run is killed. Call inside main(). */
export function spawn(argv: string[], o: { log: string; cwd?: string; env?: Record<string, string> }) {
  if (!runDir) throw new Failure("spawn() needs main(): it records the child so a killed run's leftovers get swept");
  mkdirSync(path.dirname(path.resolve(o.log)), { recursive: true });
  writeFileSync(o.log, "");
  const p = Bun.spawn(argv, { windowsHide: true, cwd: o.cwd, env: { ...process.env, ...o.env }, stdout: Bun.file(o.log), stderr: Bun.file(o.log) });
  appendFileSync(path.join(runDir, "children"), `${p.pid}\n`);
  log(`started pid ${p.pid}: ${argv.join(" ").slice(0, 120)} (log ${o.log})`);
  cleanups.push(() => {
    try {
      p.kill();
    } catch {}
  });
  return p;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Entry point. Sweeps what a killed earlier run left in .runs/<name>/ (its tracked children too), runs `body`, runs cleanups,
 *  prints one `summary` line with every step's time, writes .runs/<name>/last.json, and exits 0 only if at least one verify()
 *  passed (pass { report: true } for read-only reporters). Exit codes: 1 step failed, 2 precondition, 3 postcondition, 130 interrupted. */
export async function main(
  name: string,
  body: (args: string[]) => Promise<void>,
  o: { report?: boolean; sweep?: (dir: string) => void } = {},
): Promise<never> {
  const dir = (runDir = path.join(process.cwd(), ".runs", name));
  const pidFile = path.join(dir, "pid");
  const kidsFile = path.join(dir, "children");
  mkdirSync(dir, { recursive: true });
  if (existsSync(pidFile)) {
    const old = Number(readFileSync(pidFile, "utf8"));
    if (old !== process.pid && alive(old)) {
      log(`FAIL another ${name} is running (pid ${old}); stop it or wait for it`);
      process.exit(2);
    }
    log(`sweep: previous run (pid ${old}) died without cleaning up; clearing ${dir}`);
    const kids = existsSync(kidsFile) ? readFileSync(kidsFile, "utf8").split("\n").filter(Boolean).map(Number) : [];
    for (const k of kids) {
      if (!alive(k)) continue;
      try {
        process.kill(k);
        log(`sweep: killed orphaned child ${k}`);
      } catch {}
    }
    o.sweep?.(dir);
    for (const f of readdirSync(dir)) if (f !== "last.json") rmSync(path.join(dir, f), { recursive: true, force: true });
  }
  writeFileSync(pidFile, String(process.pid));
  let code = 0;
  let done = false;
  const finish = async () => {
    if (done) return;
    done = true;
    for (const fn of cleanups.reverse()) {
      try {
        await fn();
      } catch (e) {
        log(`cleanup error: ${message(e)}`);
      }
    }
    rmSync(pidFile, { force: true });
    rmSync(kidsFile, { force: true });
    const total = (performance.now() - T0) / 1000;
    writeFileSync(path.join(dir, "last.json"), JSON.stringify({ name, code, total, steps, at: new Date().toISOString() }));
    log(`summary ${name}: ${code === 0 ? "ok" : `FAILED (exit ${code})`} in ${total.toFixed(1)}s | ${steps.map((s) => `${s.ok ? "" : "!"}${s.name} ${s.s.toFixed(1)}s`).join(" | ")}`);
  };
  for (const sig of ["SIGINT", "SIGTERM"] as const)
    process.on(sig, async () => {
      code = 130;
      await finish();
      process.exit(130);
    });
  try {
    await body(process.argv.slice(2));
    if (!o.report && verified === 0) throw new Failure("no postcondition was verified; a command that changes things must prove the change with verify()", 3);
  } catch (e) {
    code = e instanceof Failure ? e.code : 1;
    shout(e, `FAIL ${e instanceof Failure ? e.message : e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    logRunFailure(e, "main");
  }
  // What failed before and passes now is fixed; a later failure reopens it as a regression.
  if (code === 0) passedAt.push("main");
  if (passedAt.length && process.env.ISSUES_OFF !== "1")
    try {
      const fps = passedAt.flatMap((at) => [...Object.values(CATEGORY).map((c) => runFp("cmd", at, c)), runFp("crash", at, CRASH_WHY)]);
      const n = resolveIssues(fps, `auto: passed on ${new Date().toISOString()} (${REPRO})`);
      if (n) log(`issues: ${n} earlier failure(s) of this command now pass; marked fixed`);
    } catch {}
  await finish();
  process.exit(code);
}
