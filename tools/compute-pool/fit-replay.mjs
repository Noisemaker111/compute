#!/usr/bin/env node
// Replays recorded placement decisions (decisions.jsonl) through fit.mjs ordering: where each job went, where fit would
// have put it, and why. Each machine's state comes from what the decision row recorded at that moment (the vps
// candidate's "~F of C cores idle", its RAM, the PC's CPU% and RAM), and the leases from the jobs still running then
// (earlier rows whose ts + ms passes this row's ts), each weighed as fit.mjs weighs it.
//
//   node tools/compute-pool/fit-replay.mjs [--file decisions.jsonl] [--from ISO] [--to ISO] [--pc-cores 16] [--json] [--lines]
//
// Read-only. Places a row never offered (Boat or GCP from a machine without their CLI) are not invented: a job that no
// longer fits anywhere it was offered stays where it went and is counted as "no other place offered".
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { fitFor, jobWeight, orderByFit, placeKind } from "./fit.mjs";
import { FIT_RESERVE } from "./place.mjs";

const cls = (place) => String(place ?? "").split(":")[0];

/** The vps as the row saw it, from its candidate's why or its pass-over note; null when the row did not look. */
export function vpsFromRow(d) {
  const why = d.candidates?.find((c) => c.place === "vps")?.why ?? "";
  let m = /([\d.]+) GB RAM free, ~([\d.]+) of (\d+) cores (?:idle|left by games)/.exec(why);
  if (m) {
    const cores = Number(m[3]);
    return { reachable: true, cores, ramAvailGb: Number(m[1]), cpuPct: Math.round((100 * (cores - Number(m[2]))) / cores), poolCpuPct: 0 };
  }
  // A busy box: its pass-over note, or the local fallback's own why ("...; busy (load 12.3 >= 7 pool cores)").
  const note = [why, ...(d.passed ?? []).filter((n) => n.startsWith("vps:"))].find((n) => /busy \(load [\d.]+/.test(n));
  m = note && /load ([\d.]+)/.exec(note);
  return m ? { reachable: true, cores: 8, ramAvailGb: 30, load1: Number(m[1]), poolCpuPct: 0 } : null;
}

/** The PC as describePc wrote it ("..., CPU 34%, 21.5 GB RAM free"), with its core count from the caller. */
export function pcFromRow(d, pcCores) {
  const m = /CPU (\d+(?:\.\d+)?)%, ([\d.]+) GB RAM free/.exec(d.pc ?? "");
  return m ? { local: true, cores: pcCores, cpuPct: Number(m[1]), ramFreeGb: Number(m[2]) } : null;
}

const kindOf = (place) => ({ vps: "ssh", pc: "local", fleet: "fleet" })[cls(place)] ?? cls(place);

/** Replay rows (oldest first). Returns { rows: [{ ts, cmd, was, now, moved, why }], summary }. */
export function replay(rows, { pcCores = 16 } = {}) {
  const running = []; // { place, end, cores, ramGb }
  const out = [];
  for (const d of rows) {
    const t = Date.parse(d.ts);
    for (let i = running.length - 1; i >= 0; i--) if (running[i].end <= t) running.splice(i, 1);
    if (!d.candidates?.length || !d.chosen) continue;
    // --here is the caller's own machine by request: placement (and fit) never ran for it.
    if (d.candidates.every((c) => c.why === "--here")) {
      out.push({ ts: d.ts, id: d.id, cmd: String(d.cmd ?? "").slice(0, 90), was: d.chosen, now: d.chosen, here: true });
      continue;
    }
    const snap = {
      vps: vpsFromRow(d), pc: pcFromRow(d, pcCores), fleetNodes: [], hist: d.hist, cmd: d.cmd,
      leases: running.map((r) => ({ place: r.place, cores: r.cores, ramGb: r.ramGb })),
    };
    const need = { text: d.need, ramGb: 2 };
    const cands = d.candidates.map((c) => ({ place: c.place, kind: kindOf(c.place), exclusive: false, ramGb: 2, why: c.why }));
    const r = orderByFit(cands, need, snap, FIT_RESERVE);
    const first = r.candidates[0]?.place ?? d.chosen;
    const chosenFit = r.fit.find((f) => f.place === d.chosen || cls(f.place) === cls(d.chosen));
    const now = chosenFit?.fits === false ? first : d.chosen;
    const moved = cls(now) !== cls(d.chosen);
    const stuck = chosenFit?.fits === false && !moved;
    const unmeasured = chosenFit?.fits == null;
    out.push({ ts: d.ts, id: d.id, cmd: String(d.cmd ?? "").slice(0, 90), was: d.chosen, now, moved, stuck, unmeasured, why: chosenFit?.why ?? null });
    // The job runs where it would now land, holding what fit expects there.
    const landed = r.candidates.find((c) => c.place === now) ?? cands.find((c) => c.place === now);
    if (placeKind(landed) !== "cloud" && Number.isFinite(t) && Number(d.ms) > 0) {
      const room = fitFor(landed, need, snap, FIT_RESERVE);
      const w = room.weight ?? jobWeight(need, d.hist, d.cmd, landed, 0);
      running.push({ place: landed.place, end: t + Number(d.ms), cores: w.cores, ramGb: w.ramGb });
    }
  }
  const summary = { decisions: out.length, movedOff: {}, stuck: {}, fitWhereItWent: 0, notRecorded: 0, here: 0 };
  for (const r of out) {
    if (r.here) summary.here++;
    else if (r.moved) {
      const k = `${cls(r.was)} -> ${cls(r.now)}`;
      summary.movedOff[k] = (summary.movedOff[k] ?? 0) + 1;
    } else if (r.stuck) summary.stuck[cls(r.was)] = (summary.stuck[cls(r.was)] ?? 0) + 1;
    else if (r.unmeasured) summary.notRecorded++;
    else summary.fitWhereItWent++;
  }
  return { rows: out, summary };
}

function main(argv) {
  const arg = (k, d) => {
    const i = argv.indexOf(k);
    return i >= 0 ? argv[i + 1] : d;
  };
  const file = arg("--file", path.join(os.homedir(), ".compute-fleet", "decisions.jsonl"));
  const from = arg("--from", "");
  const to = arg("--to", "9999");
  const rows = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const d = JSON.parse(line);
      if (String(d.ts) >= from && String(d.ts) < to) rows.push(d);
    } catch {}
  }
  rows.sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  const r = replay(rows, { pcCores: Number(arg("--pc-cores", "16")) });
  if (argv.includes("--json")) return console.log(JSON.stringify(r, null, 1));
  console.log(`${file}: ${rows.length} rows ${from || "start"} .. ${to === "9999" ? "end" : to}; ${r.summary.decisions} placed`);
  const s = r.summary;
  console.log(`moved: ${JSON.stringify(s.movedOff)}  did not fit, no other place offered: ${JSON.stringify(s.stuck)}  fit where it went: ${s.fitWhereItWent}  machine state not in the row: ${s.notRecorded}  --here (not placed): ${s.here}`);
  if (argv.includes("--lines")) for (const x of r.rows.filter((x) => x.moved || x.stuck)) console.log(`${x.ts} ${x.was} -> ${x.now}${x.stuck ? " (nothing else offered)" : ""}  ${x.why}  \`${x.cmd}\``);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main(process.argv.slice(2));
