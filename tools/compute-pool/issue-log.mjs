// A failed `compute run` lands in 4th Wall's shared issue ledger (~/.4thwall-issues.jsonl; ISSUES_LEDGER moves it,
// ISSUES_OFF=1 turns it off) through the one implementation, the vendored tools/cli-kit/run.ts (logIssues / resolveIssues).
// Node cannot load run.ts (strip-only TypeScript), so the write runs in Bun, only when there is something to write.
// A later run of the same command that exits 0 marks its open issue fixed. "Same command" is run.ts normalizeCmdWhere
// (executable + script/subcommand, no flags, temp paths or worktree cwd), the key issueFp fingerprints on, so one broken
// command is one issue however its arguments vary, and a pass in the same repo closes it.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const RUN_TS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "cli-kit", "run.ts");
/**
 * The issue ledger compute writes to: ISSUES_LEDGER, else issues.jsonl inside COMPUTE_STATE_DIR when that is set (a
 * test, dogfood or probe run writes nothing outside its state folder), else 4th Wall's ~/.4thwall-issues.jsonl.
 */
export function issuesLedgerPath(env = process.env) {
  if (env.ISSUES_LEDGER) return env.ISSUES_LEDGER;
  const state = env.COMPUTE_STATE_DIR?.trim();
  return state ? path.join(path.resolve(state), "issues.jsonl") : path.join(os.homedir(), ".4thwall-issues.jsonl");
}
const ledgerPath = () => issuesLedgerPath();
/** run.ts reads ISSUES_LEDGER only, so the Bun child is told the resolved path. */
const bunEnv = () => ({ ...process.env, ISSUES_LEDGER: ledgerPath() });

/** Exit codes that are never the command's failure: 0 ok, 75 yielded the local PC back, 130 stopped by a person. */
const NOT_A_FAILURE = new Set([0, 75, 130]);
const WHY = {
  "fail-on": "an error line matched --fail-on",
  stall: "stalled: CPU, I/O and output all flat (deadlock)",
  "crash-reporter": "a crash reporter started inside the job (the program crashed)",
  "exited-before-event": "the command exited before its --until event",
  "spawn-failed": "the command could not start",
  exit: "the command exited non-zero",
  pool: "the pool could not run the command",
};

/** The ledger's `where` for a run: readable (first 160 chars + cwd); run.ts issueFp normalizes it before fingerprinting. */
export const whereOf = (cmd, cwd) => `compute run › ${String(cmd).slice(0, 160)} (cwd ${cwd})`;

/**
 * The command's program name, lowercased, no folder, .exe/.cmd or version digits ("python" for `/usr/bin/python3 x.py`),
 * after leading ENV=VAL words and a `sh -c '<script>'` wrapper, as run.ts normalizeCmdWhere unwraps them.
 */
export function programOf(cmd) {
  // `A=1 B="x y" cmd`; a bare `A=;` is its own statement, not a prefix.
  const envWords = /^(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|[^\s;&|]*)\s+)+/;
  let s = String(cmd ?? "").trim().replace(envWords, "");
  const wrapped = /^(?:\S*[\\/])?(?:ba|z)?sh(?:\.exe)?\s+-\w*c\s+(["'])([\s\S]*)$/.exec(s);
  if (wrapped) s = wrapped[2].split(wrapped[1])[0].trim().replace(envWords, "");
  const first = /^["']/.test(s) ? s.slice(1).split(s[0])[0] : s.split(/[\s;&|]/)[0];
  const prog = first.split(/[\\/]/).pop().replace(/\.(exe|cmd|bat)$/i, "").toLowerCase().replace(/\d+(\.\d+)*$/, "");
  return prog === "py" ? "python" : prog || null;
}

/** The command an issue's `where` names: "compute run › <cmd> (cwd <dir>)" -> "<cmd>"; null for any other where. */
export function whereCommand(where) {
  const w = String(where ?? "");
  if (!w.startsWith("compute run › ")) return null;
  const body = w.slice("compute run › ".length);
  const cut = body.lastIndexOf(" (cwd ");
  return cut >= 0 ? body.slice(0, cut) : body;
}

/** The IssueInput for a failed run, or null when this exit is not a failure worth a ledger row. */
export function issueFor({ cmd, cwd, code, reason = "exit", detail = null, place = null, tail = [], repro }) {
  if (NOT_A_FAILURE.has(code)) return null;
  const r = code === 69 && reason === "exit" ? "pool" : reason;
  const how = [`exit ${code}${place ? ` on ${place}` : ""}${detail ? `: ${detail}` : ""}`, ...(tail.length ? ["--- last lines ---", ...tail.slice(-20)] : [])].join("\n").slice(0, 4000);
  return { kind: r === "crash-reporter" ? "crash" : "cmd", where: whereOf(cmd, cwd), how, why: WHY[r] ?? WHY.exit, repro: repro ?? `compute run --here -- ${cmd}` };
}

// One Bun script does both writes. It loads run.ts first and only then reads its one JSON request from stdin, so a warm
// child (issueLogWarm) pays Bun's start and run.ts's load while the job runs and answers in a few ms once the exit code
// is known. Empty stdin (cancel) writes nothing.
const BUN = process.platform === "win32" ? "bun.exe" : "bun";
const SCRIPT = () => `import { logIssues, normalizeCmdWhere, readIssues, repoOf, resolveIssues } from ${JSON.stringify(pathToFileURL(RUN_TS).href)};
const text = await Bun.stdin.text();
if (text.trim()) {
  const m = JSON.parse(text);
  if (m.op === "resolve") {
    const key = normalizeCmdWhere(m.where);
    const repo = repoOf(m.cwd);
    const fps = readIssues().filter((r) => r.status === "open" && (r.kind === "cmd" || r.kind === "crash") && r.repo === repo && r.where.startsWith("compute run ›") && normalizeCmdWhere(r.where) === key).map((r) => r.fp);
    console.log(JSON.stringify({ resolved: resolveIssues(fps, m.note) }));
  } else {
    const [r] = logIssues([{ ...m.input, repo: repoOf(m.cwd) }]);
    console.log(JSON.stringify(r ? { logged: r } : { skipped: "not written" }));
  }
}`;

function answer(status, stdout, stderr, error) {
  if (status !== 0) return { error: (error?.message ?? stderr ?? "").trim().slice(0, 300) || `bun exited ${status}` };
  try {
    return JSON.parse(String(stdout).trim().split("\n").pop());
  } catch {
    return { error: `unreadable answer: ${String(stdout).slice(0, 200)}` };
  }
}

/**
 * True when an open compute-run issue's command has this command's program: only then can a pass resolve anything
 * (Bun then matches exactly with run.ts). It compares programs, not text: the old check looked for the program's name
 * anywhere in the ledger, so with any issue open, 399 of 400 passing jobs in a day started Bun for nothing.
 */
export function mayResolve(cmd, file = ledgerPath()) {
  const prog = programOf(cmd);
  if (!prog || !existsSync(file)) return false;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.includes('"status":"open"') || !line.includes('"where":"compute run ')) continue;
    try {
      const r = JSON.parse(line);
      if (r.status === "open" && programOf(whereCommand(r.where)) === prog) return true;
    } catch {}
  }
  return false;
}

/** What a run asks the ledger for: { request } for Bun, or { skipped } when nothing is written. */
function planRun(run, dryRun) {
  if (process.env.ISSUES_OFF === "1") return { skipped: "ISSUES_OFF=1" };
  if (dryRun) return { skipped: "dry run" };
  if (run.code === 0) {
    if (!mayResolve(run.cmd)) return { skipped: "nothing open" };
    return { request: { op: "resolve", where: whereOf(run.cmd, run.cwd), cwd: run.cwd, note: `auto: compute run passed on ${new Date().toISOString()}` } };
  }
  const input = issueFor(run);
  if (!input) return { skipped: `exit ${run.code} is not a failure` };
  return { request: { op: "log", input, cwd: run.cwd } };
}

/**
 * Logs a supervised failure (skipped: ISSUES_OFF=1, dry runs, exit 0/75/130). On exit 0 it marks this command's open
 * issues fixed instead. Never throws. Returns { logged: IssueRecord } | { resolved: n } | { skipped: why } | { error }.
 */
export function recordRun(run, { dryRun = false } = {}) {
  try {
    const plan = planRun(run, dryRun);
    if (!plan.request) return plan;
    const r = spawnSync(BUN, ["-e", SCRIPT()], { input: JSON.stringify(plan.request), encoding: "utf8", windowsHide: true, env: bunEnv() });
    return answer(r.status, r.stdout, r.stderr, r.error);
  } catch (e) {
    return { error: e.message };
  }
}

/**
 * A Bun child that loads run.ts now and waits for one request: start it when a job starts and hand it to recordRunAsync
 * at the end. Returns { send(request) -> Promise<answer>, cancel() } or null (ISSUES_OFF=1, Bun missing). Single use.
 */
export function issueLogWarm() {
  if (process.env.ISSUES_OFF === "1") return null;
  let child;
  try {
    child = spawn(BUN, ["-e", SCRIPT()], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: bunEnv() });
  } catch {
    return null;
  }
  let stdout = "";
  let stderr = "";
  let spawnError = null;
  child.on("error", (e) => (spawnError = e));
  child.stdin.on("error", () => {}); // a child that died early: its answer says so
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  const closed = new Promise((resolve) => child.on("close", (status) => resolve(status)));
  let used = false;
  return {
    get used() {
      return used;
    },
    async send(request) {
      used = true;
      child.stdin.end(JSON.stringify(request));
      const status = await closed;
      return answer(spawnError ? 1 : status, stdout, stderr, spawnError);
    },
    cancel() {
      if (used) return;
      used = true;
      child.stdin.end(); // EOF: it exits without writing
    },
  };
}

/** recordRun without blocking the event loop; `warm` (issueLogWarm) skips Bun's start. Answers like recordRun, never rejects. */
export async function recordRunAsync(run, { dryRun = false, warm = null } = {}) {
  try {
    const plan = planRun(run, dryRun);
    if (!plan.request) return plan;
    const w = warm && !warm.used ? warm : issueLogWarm();
    if (!w) return { error: "bun did not start" };
    return await w.send(plan.request);
  } catch (e) {
    return { error: e.message };
  }
}
