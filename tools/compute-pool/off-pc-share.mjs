// The share of heavy CPU-seconds that ran off the owner's PC, per local day, from Compute's own records, and the check
// that fails below 90%. 2026-12-21 (the owner): "every chat is running slow because slow machine we have so much compute"
// — 35.8 CPU-hours ran in agent shells on the PC on Dec 20 while the build boxes idled.
//
//   node tools/compute-pool/off-pc-share.mjs [--day YYYY-MM-DD | --days N] [--json] [--check]
//
// On the PC: every local shell command (cmd-history.jsonl, src git-bash-shim; its CPU counts the whole process tree) and
// every pool job placed on "pc" (ledger.jsonl). A shell row that itself called `compute` is left out, since the ledger
// counts that work wherever it ran. Off the PC: every pool job placed anywhere else. A row counts as heavy at
// HEAVY_ROW_CPU_S. A pool job run inside a heavier shell command (e.g. a land script that calls compute --here) is in both
// that shell row and the ledger, so the PC share reads high, never low: the check errs toward failing.
// build-box (the live game host, place "vps") is off the PC but reported on its own: heavy work there is a separate fault.
import { createReadStream } from "node:fs";
import readline from "node:readline";
import { pathToFileURL } from "node:url";
import { statePath } from "./state-dir.mjs";

export const HEAVY_ROW_CPU_S = 30;
export const MIN_OFF_PC_SHARE = 0.9;

const INVOKES_COMPUTE = /(?:^|[;&|(]|&&|\|\|)\s*(?:[A-Za-z_]\w*=\S*\s+)*compute(?:\.cmd|\.mjs)?(?=\s|$)/;
const cpuOf = (r) => Number(r.cpuUserS ?? r.userS ?? 0) + Number(r.cpuKernelS ?? r.kernelS ?? 0);
const localDay = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const placeKind = (place) => {
  const p = String(place ?? "").split(/[:\s]/)[0];
  if (p === "pc" || p === "local") return "pc";
  if (p === "vps") return "build-box";
  return p || "unknown";
};

/** Fold one record into per-day totals. kind: "shell" (cmd-history) or "pool" (ledger). Pure. */
export function foldRow(days, r, kind, heavyS = HEAVY_ROW_CPU_S) {
  const t = Date.parse(r.ts);
  if (!Number.isFinite(t)) return;
  const cpu = cpuOf(r);
  if (!(cpu >= heavyS)) return;
  let where;
  if (kind === "shell") {
    if (r.src !== "git-bash-shim" || INVOKES_COMPUTE.test(String(r.cmd ?? ""))) return;
    where = "pc";
  } else {
    if (r.src && r.src !== "pool") return;
    where = placeKind(r.place);
  }
  const d = (days[localDay(t)] ??= { onPcS: 0, offPcS: 0, byPlace: {}, rows: 0 });
  d.rows++;
  d.byPlace[where] = (d.byPlace[where] ?? 0) + cpu;
  if (where === "pc") d.onPcS += cpu;
  else d.offPcS += cpu;
}

/** { share, ok } for one day's totals: share is null on a day with no heavy work (nothing to fail). */
export function judge(d, min = MIN_OFF_PC_SHARE) {
  const total = (d?.onPcS ?? 0) + (d?.offPcS ?? 0);
  const share = total > 0 ? d.offPcS / total : null;
  return { share, ok: share == null || share >= min };
}

async function foldFile(days, file, kind, wanted) {
  const rl = readline.createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  // Rows are in time order and carry UTC stamps; a local day spans two UTC dates, so match either cheaply first.
  for await (const line of rl) {
    if (!line.startsWith("{") || (wanted && !wanted.some((w) => line.includes(w)))) continue;
    try {
      foldRow(days, JSON.parse(line), kind);
    } catch {}
  }
}

export async function shareByDay({ dayList, history = process.env.COMPUTE_CMD_HISTORY || statePath("cmd-history.jsonl"), ledger = statePath("ledger.jsonl") } = {}) {
  const utc = new Set();
  for (const day of dayList) {
    const start = new Date(`${day}T00:00:00`).getTime();
    utc.add(new Date(start).toISOString().slice(0, 10));
    utc.add(new Date(start + 86399e3).toISOString().slice(0, 10));
  }
  const wanted = [...utc].map((u) => `"${u}T`);
  const days = {};
  await Promise.all([foldFile(days, history, "shell", wanted).catch(() => {}), foldFile(days, ledger, "pool", wanted).catch(() => {})]);
  return dayList.map((day) => ({ day, ...(days[day] ?? { onPcS: 0, offPcS: 0, byPlace: {}, rows: 0 }), ...judge(days[day]) }));
}

const h = (s) => (s / 3600).toFixed(1);

export function line(r) {
  const places = Object.entries(r.byPlace).filter(([k]) => k !== "pc").sort((a, b) => b[1] - a[1]).map(([k, s]) => `${k} ${h(s)}`).join(", ");
  const pct = r.share == null ? "no heavy work" : `${(r.share * 100).toFixed(1)}% off the PC`;
  return `${r.day}: ${pct} (${r.ok ? "ok" : `FAIL, under ${MIN_OFF_PC_SHARE * 100}%`}) | heavy CPU-hours: PC ${h(r.onPcS)}, off ${h(r.offPcS)}${places ? ` (${places})` : ""}${r.byPlace["build-box"] ? " | build-box is the live game host: no heavy work belongs there" : ""}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  const opt = (k) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : undefined);
  const today = localDay(Date.now());
  const n = Math.max(1, Number(opt("--days") ?? 1));
  const dayList = opt("--day") ? [opt("--day")] : Array.from({ length: n }, (_, i) => localDay(new Date(`${today}T12:00:00`).getTime() - (n - 1 - i) * 864e5));
  const rows = await shareByDay({ dayList });
  if (argv.includes("--json")) console.log(JSON.stringify(rows, null, 1));
  else for (const r of rows) console.log(line(r));
  if (argv.includes("--check") && rows.some((r) => !r.ok)) process.exit(1);
}
