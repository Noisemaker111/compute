// What real use of the pool cost: every pool job in a window, grouped by why it failed and where its time went.
//
// Reads ~/.compute-fleet/ledger.jsonl (one row per job, with its phase split), decisions.jsonl (flags, cwd, places
// passed over, and since Stage 5.4 a failure's last 3 error lines) and 4th Wall's issue ledger (the output tail of a
// failure, kept only for the latest occurrence of each fingerprint: the fallback for rows older than the decision tail). Read-only.
//
//   node tools/compute-pool/real-use.mjs [--hours 24 | --since <ISO>] [--until <ISO>] [--split <ISO>=<label> ...] [--json [--rows]]
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decisionsFile } from "./decisions.mjs";
import { issuesLedgerPath } from "./issue-log.mjs";
import { ledgerFile, placeClass } from "./ledger.mjs";

const issuesFile = () => issuesLedgerPath();

export function readJsonlFile(file) {
  if (!existsSync(file)) return [];
  const out = [];
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!line) continue;
    try {
      out.push(JSON.parse(line));
    } catch {}
  }
  return out;
}

/** Tail-text causes, checked before the command shape: they name a cause the exit code alone can't. */
const TAIL_CAUSES = [
  [/Cannot find (?:module|type definition file|name '(?:Bun|process)')|TS2688|TS2591|TS2868/, "caller: dependency the repo never declares"],
  [/profile `[^`]+` is not defined/, "caller: cargo profile not defined in that workspace"],
  [/You can learn about all of the compiler options/, "caller: tsc run with no tsconfig (printed its help)"],
  [/(?:^|\s)[\w.-]+: (?:command )?not found\s*$/m, "place lacks a tool"],
];
const POOL_EXITS = {
  69: "pool: no place could take it",
  75: "pool: yielded to the PC's owner",
  124: "pool: stalled",
  125: "pool: crash reporter",
  126: "pool: exited before the awaited event",
  127: "place lacks a tool",
  130: "cancelled",
  137: "killed (out of memory or SIGKILL)",
};

/** One failure class for a job: { cls, by } where by is "tail", "exit" or "command". */
export function classify({ exit, exitClass, cmd, tail }) {
  if (exit === 0) return { cls: "ok", by: "exit" };
  if (tail) for (const [re, cls] of TAIL_CAUSES) if (re.test(tail)) return { cls, by: "tail" };
  if (POOL_EXITS[exit]) return { cls: POOL_EXITS[exit], by: "exit" };
  if (exitClass === "oom") return { cls: POOL_EXITS[137], by: "exit" };
  const c = String(cmd ?? "");
  if (/\bexit\s+[1-9]\d*\s*$/.test(c)) return { cls: "caller: the command's own exit code", by: "command" };
  if (/\b(fmt|rustfmt|lint|clippy|hygiene)\b|\brun check\b|scripts\/check/.test(c)) return { cls: "caller: repo check, lint or format failed", by: "command" };
  if (/\b(test|tests|vitest|jest|pytest|tear)\b|--test\b/.test(c)) return { cls: "caller: tests failed", by: "command" };
  if (/\b(cargo|rustc|tsc|go build|javac|gradle)\b/.test(c)) return { cls: "caller: build or type errors", by: "command" };
  return { cls: "caller: other non-zero exit", by: "command" };
}

const norm = (s) => String(s ?? "").toLowerCase();
const repoName = (r) => String(r ?? "").split(/[\\/]/).filter(Boolean).at(-1) ?? "?";
// The issue ledger keys a command by program and subcommand; `where` is "compute run › <cmd> (cwd ...)" of its latest run.
const whereCmd = (i) => String(i.where ?? "").replace(/^compute run › /, "").replace(/ \(cwd [^)]*\)$/, "");

/** The failure tail that belongs to this job: the issue whose latest occurrence is this run (same repo, cmd, ~time). */
export function tailFor(row, issues) {
  const t = Date.parse(row.ts);
  const want = String(row.cmd ?? "").slice(0, 100);
  for (const i of issues) {
    if (norm(i.repo) !== norm(repoName(row.repo))) continue;
    if (Math.abs(Date.parse(i.lastSeen) - t) > 60_000) continue;
    if (!whereCmd(i).startsWith(want.slice(0, Math.min(want.length, 100)))) continue;
    return String(i.how ?? "");
  }
  return null;
}

const secs = (ms) => (ms ?? 0) / 1000;
const ROUND = (x) => Math.round(x * 10) / 10;

/**
 * Every pool job since `since`: rows (one per decision, joined to its ledger row), failure groups ranked by seconds
 * and time sinks per place class. `splits` ([{ at: ISO, label }]) cut each group into before/after segments.
 */
export function realUseReport({ ledger, decisions, issues = [], since, until = null, splits = [] }) {
  const t0 = Date.parse(since);
  const t1 = until ? Date.parse(until) : Infinity;
  const inWindow = (ts) => Date.parse(ts) >= t0 && Date.parse(ts) < t1;
  const byId = new Map(ledger.filter((r) => inWindow(r.ts)).map((r) => [r.id, r]));
  const seenDecision = new Set();
  const rows = [];
  for (const d of decisions) {
    if (!inWindow(d.ts) || !d.id) continue;
    seenDecision.add(d.id);
    const l = byId.get(d.id);
    rows.push({
      id: d.id, ts: l?.ts ?? d.ts, cmd: d.cmd, cwd: d.cwd, repo: l?.repo ?? d.cwd, flags: d.flags ?? [],
      place: l?.place ?? d.chosen ?? null, exit: l?.exit ?? d.exit ?? null, exitClass: l?.exitClass ?? null,
      wallMs: l?.wallMs ?? d.ms ?? 0, split: l?.split ?? d.timing ?? {}, exitWhy: d.exitWhy ?? null,
      ownTail: Array.isArray(d.tail) && d.tail.length ? d.tail.join("\n") : null,
    });
  }
  // A ledger row with no decision (decision log trimmed or off) still counts.
  for (const l of byId.values()) {
    if (seenDecision.has(l.id)) continue;
    rows.push({ id: l.id, ts: l.ts, cmd: l.cmd, cwd: null, repo: l.repo, flags: [], place: l.place, exit: l.exit, exitClass: l.exitClass, wallMs: l.wallMs ?? 0, split: l.split ?? {}, exitWhy: null });
  }
  rows.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  const cuts = [...splits].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const segOf = (ts) => {
    let s = "start";
    for (const c of cuts) if (Date.parse(ts) >= Date.parse(c.at)) s = c.label;
    return s;
  };
  const segments = ["start", ...cuts.map((c) => c.label)];

  // A failure re-run with the same command in the same checkout within 10 min that failed again: a retry loop.
  const lastFail = new Map();
  for (const r of rows) {
    r.tail = r.exit === 0 ? null : (r.ownTail ?? tailFor(r, issues));
    delete r.ownTail;
    Object.assign(r, classify(r));
    r.seg = segOf(r.ts);
    const key = `${norm(r.cwd ?? r.repo)}\u0000${r.cmd}`;
    const prev = lastFail.get(key);
    r.retryOfFailure = Boolean(r.exit !== 0 && prev && Date.parse(r.ts) - prev < 600_000);
    if (r.exit !== 0) lastFail.set(key, Date.parse(r.ts));
    else lastFail.delete(key);
  }

  const groups = new Map();
  for (const r of rows) {
    if (r.cls === "ok") continue;
    const g = groups.get(r.cls) ?? { cls: r.cls, n: 0, s: 0, retries: 0, by: new Set(), places: {}, repos: {}, seg: Object.fromEntries(segments.map((x) => [x, { n: 0, s: 0 }])), example: null };
    g.n++;
    g.s += secs(r.wallMs);
    g.retries += r.retryOfFailure ? 1 : 0;
    g.by.add(r.by);
    g.places[placeClass(r.place)] = (g.places[placeClass(r.place)] ?? 0) + 1;
    g.repos[repoName(r.repo)] = (g.repos[repoName(r.repo)] ?? 0) + 1;
    g.seg[r.seg].n++;
    g.seg[r.seg].s += secs(r.wallMs);
    if (!g.example || (r.tail && !g.example.tail)) g.example = { id: r.id, ts: r.ts, place: r.place, repo: repoName(r.repo), exit: r.exit, cmd: String(r.cmd).slice(0, 120), tail: r.tail ? r.tail.trim().split("\n").slice(-2).join(" / ").slice(0, 200) : null };
    groups.set(r.cls, g);
  }

  const sinks = new Map();
  for (const r of rows) {
    const key = `${placeClass(r.place)}`;
    const s = sinks.get(key) ?? { place: key, n: 0, places: new Set(), wall: 0, run: 0, open: 0, sync: 0, deps: 0, close: 0, seg: Object.fromEntries(segments.map((x) => [x, { n: 0, overhead: 0 }])) };
    const sp = r.split ?? {};
    const run = sp.runMs ?? 0;
    s.n++;
    s.places.add(r.place);
    s.wall += secs(r.wallMs);
    s.run += secs(run);
    s.open += secs(sp.openMs) + secs(sp.readyMs);
    s.sync += secs(sp.syncMs);
    s.deps += secs(sp.depsMs);
    s.close += secs(sp.closeMs);
    s.seg[r.seg].n++;
    s.seg[r.seg].overhead += secs(r.wallMs - run);
    sinks.set(key, s);
  }

  const failed = rows.filter((r) => r.exit !== 0);
  return {
    since: new Date(t0).toISOString(),
    until: Number.isFinite(t1) ? new Date(t1).toISOString() : null,
    segments: cuts,
    total: rows.length,
    failed: failed.length,
    failedS: ROUND(failed.reduce((a, r) => a + secs(r.wallMs), 0)),
    retryLoops: { n: failed.filter((r) => r.retryOfFailure).length, s: ROUND(failed.filter((r) => r.retryOfFailure).reduce((a, r) => a + secs(r.wallMs), 0)) },
    groups: [...groups.values()].sort((a, b) => b.s - a.s).map((g) => ({ ...g, s: ROUND(g.s), by: [...g.by], seg: Object.fromEntries(Object.entries(g.seg).map(([k, v]) => [k, { n: v.n, s: ROUND(v.s) }])) })),
    sinks: [...sinks.values()].map((s) => ({
      place: s.place, n: s.n, distinctPlaces: s.places.size, wallS: ROUND(s.wall), runS: ROUND(s.run),
      overheadS: ROUND(s.wall - s.run), openS: ROUND(s.open), syncS: ROUND(s.sync), depsS: ROUND(s.deps), closeS: ROUND(s.close),
      otherS: ROUND(s.wall - s.run - s.open - s.sync - s.deps - s.close),
      seg: Object.fromEntries(Object.entries(s.seg).map(([k, v]) => [k, { n: v.n, overheadS: ROUND(v.overhead), perJobS: v.n ? Math.round((v.overhead / v.n) * 100) / 100 : null }])),
    })).sort((a, b) => b.overheadS - a.overheadS),
    rows,
  };
}

export function formatReport(rep) {
  const segs = ["start", ...rep.segments.map((c) => c.label)];
  const out = [];
  out.push(`${rep.total} pool jobs from ${rep.since} to ${rep.until ?? "now"}: ${rep.failed} failed (${rep.failedS} s), ${rep.retryLoops.n} of them re-runs of a command that had just failed in the same checkout (${rep.retryLoops.s} s).`);
  out.push("", `| failure class | jobs | seconds | ${segs.map((s) => `${s} n/s`).join(" | ")} | retries | places | repos | classified by | example |`);
  out.push(`|---|---|---|${segs.map(() => "---").join("|")}|---|---|---|---|---|`);
  for (const g of rep.groups) {
    const kv = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(", ");
    const ex = g.example;
    out.push(`| ${g.cls} | ${g.n} | ${g.s} | ${segs.map((s) => `${g.seg[s].n}/${g.seg[s].s}`).join(" | ")} | ${g.retries} | ${kv(g.places)} | ${kv(g.repos)} | ${g.by.join(", ")} | ${ex.id} ${ex.place} exit ${ex.exit}: \`${ex.cmd.replace(/\|/g, "\\|").slice(0, 70)}\`${ex.tail ? ` -> ${ex.tail.replace(/\|/g, "\\|").slice(0, 110)}` : ""} |`);
  }
  out.push("", `| place | jobs | distinct places | wall s | run s | overhead s | open s | sync s | deps s | close s | other s | ${segs.map((s) => `${s} jobs / overhead s / per job`).join(" | ")} |`);
  out.push(`|---|---|---|---|---|---|---|---|---|---|---|${segs.map(() => "---").join("|")}|`);
  for (const s of rep.sinks) out.push(`| ${s.place} | ${s.n} | ${s.distinctPlaces} | ${s.wallS} | ${s.runS} | ${s.overheadS} | ${s.openS} | ${s.syncS} | ${s.depsS} | ${s.closeS} | ${s.otherS} | ${segs.map((x) => `${s.seg[x].n} / ${s.seg[x].overheadS} / ${s.seg[x].perJobS ?? "-"}`).join(" | ")} |`);
  return out.join("\n");
}

function main(argv) {
  const arg = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const since = arg("--since") ?? new Date(Date.now() - Number(arg("--hours") ?? 24) * 3_600_000).toISOString();
  const splits = argv.flatMap((a, i) => (a === "--split" ? [argv[i + 1]] : [])).map((s) => {
    const [at, ...label] = String(s).split("=");
    return { at, label: label.join("=") || at };
  });
  const rep = realUseReport({ ledger: readJsonlFile(ledgerFile()), decisions: readJsonlFile(decisionsFile()), issues: readJsonlFile(issuesFile()).filter((i) => String(i.where ?? "").startsWith("compute run")), since, until: arg("--until") ?? null, splits });
  if (argv.includes("--json")) console.log(JSON.stringify({ ...rep, rows: argv.includes("--rows") ? rep.rows : undefined }, null, 1));
  else console.log(formatReport(rep));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
