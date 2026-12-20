// Why each pool job went where it did: one row per job in ~/.compute-fleet/decisions.jsonl (candidates in order, places passed over and why, history, how it ended), read back by `compute why <id|last>`.
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ownerLabel } from "./config.mjs";
import { statePath } from "./state-dir.mjs";

export const decisionsFile = () => process.env.COMPUTE_DECISIONS_FILE || statePath("decisions.jsonl");
/** The log is trimmed to its newest half past this size, so it never grows without bound. */
export const DECISIONS_MAX_BYTES = 4e6;

export function logDecision(row, file = decisionsFile()) {
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), thread: process.env.T3CODE_THREAD_ID, ...row })}\n`);
    if (statSync(file).size > DECISIONS_MAX_BYTES) {
      const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
      writeFileSync(file, `${lines.slice(Math.floor(lines.length / 2)).join("\n")}\n`);
    }
  } catch {} // a decision log must never fail a job
}

/** The row for a job id (cj-…, a prefix works), or the newest row for "last" / no id. */
export function findDecision(id, file = decisionsFile(), thread = process.env.T3CODE_THREAD_ID) {
  if (!existsSync(file)) return null;
  const rows = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => {
    try {
      return JSON.parse(l);
    } catch {
      return null;
    }
  }).filter(Boolean);
  if (!id || id === "last") return (thread && rows.findLast((r) => r.thread === thread)) || rows.at(-1) || null;
  const want = id.startsWith("cj-") ? id : `cj-${id}`;
  return rows.findLast((r) => r.id === want) ?? rows.findLast((r) => String(r.id).startsWith(want)) ?? null;
}

const secs = (ms) => (ms == null ? "?" : `${(ms / 1000).toFixed(1)} s`);

/** Plain lines for `compute why`. */
export function formatWhy(d) {
  const out = [`${d.id} at ${d.ts}: \`${d.cmd}\` (need ${d.need}${d.flags?.length ? `, ${d.flags.join(" ")}` : ""})`];
  if (d.executedCmd) out.push(`executed: \`${d.executedCmd}\``);
  if (d.hist?.n) {
    const per = Object.entries(d.hist.byPlace ?? {}).map(([p, s]) => `${p} ${s.n} run(s)${s.wallMsP50 != null ? `, p50 ${secs(s.wallMsP50)}` : ""}`).join("; ");
    out.push(`history: ${d.hist.n} run(s) of \`${d.hist.sig}\` here before (${per})${d.hist.peakRamGb != null ? `, peak RAM ${d.hist.peakRamGb.toFixed(1)} GB` : ""}${d.hist.cores != null ? `, uses ~${d.hist.cores} cores` : ""}`);
  } else out.push(`history: none for \`${d.hist?.sig ?? d.cmd}\` yet; placed by the default order`);
  if (d.pc) out.push(`${ownerLabel()}: ${d.pc}`);
  d.candidates?.forEach((c, i) => out.push(`${i === 0 ? "first choice" : `then`} ${c.place}: ${c.why}${c.predict ? ` (~${c.predict.s.toFixed(1)} s, ${c.predict.from})` : ""}`));
  for (const n of d.passed ?? []) out.push(`passed over ${n}`);
  for (const o of d.overflow ?? []) out.push(`overflow: ${o}`);
  if (d.chosen) out.push(`ran on ${d.chosen}`);
  if (d.inputs) {
    const { files, sent, bytes, ms } = d.inputs;
    out.push(`inputs: ${files - sent}/${files} cached, sent ${bytes} bytes in ${secs(ms)}`);
  }
  // Where timings can be compared: a quiet job ran alone; any other on a shared place ran beside other work.
  const quiet = String(d.need ?? "").split(",").some((t) => t.trim() === "quiet");
  if (quiet) out.push("need quiet: only a machine the job has to itself (a Boat, Colab or GCP VM); the VPS, this PC and fleet machines are shared, so never used");
  else if (/^(vps|pc|fleet|here)\b/.test(String(d.chosen ?? ""))) out.push("shared with other work, so its timings are not comparable; `--need quiet` asks for a machine to itself");
  if (d.timing) {
    const labels = { openMs: "open", readyMs: "SSH ready", syncMs: "sync", depsMs: "dependencies", runMs: d.timing.depsMs != null || d.chosen === "pc" ? "command" : "worker", closeMs: "cleanup" };
    const parts = Object.entries(labels).filter(([key]) => Number.isFinite(d.timing[key]));
    const rest = d.ms - (d.inputs?.ms ?? 0) - parts.reduce((sum, [key]) => sum + d.timing[key], 0);
    const values = parts.map(([key, label]) => label + " " + secs(d.timing[key]));
    if (rest >= 50) values.push("other " + secs(rest));
    if (values.length) out.push(values.join(", "));
  }
  if (d.exit != null) out.push(`exit ${d.exit}${d.exitWhy ? ` (${d.exitWhy})` : ""} after ${secs(d.ms)}${d.retryOf ? `; a retry of ${d.retryOf}` : ""}`);
  return out;
}
