// Prices and usage for every place in the pool: what each costs, a receipt per job, and the ledger behind `compute cost`.
//
// PROVIDERS is the one list of everything the pool can spend on, wired or not; a new credit or machine gets a row
// here first, and an adapter in place.mjs when it can take jobs. Balances (Replicate, Boat's plan, GCP credit) are
// as read from each account on 2026-12-07 (~/.claude/research/2026-12-07-all-owned-compute-and-pricing.md); Boat and
// GCP are also read live by their adapters.
// Cloudflare is not a pool place but its bill is ours: `compute cost` reads this billing cycle's Durable Object and
// D1 rows read through the GraphQL Analytics API with wrangler's own login, and warns loudly past the 25 B included
// (a runaway Worker read ~23 B rows/day, ~$23/day, for weeks before anyone saw it).
// Every finished `compute run` appends one line to ~/.compute-fleet/usage.jsonl: where it ran, how long, and its
// estimated cost in dollars and Colab CU. Colab rates are measured from `colab usage` while one tier ran alone
// (Qwen4 colab/usage.csv, 2026-12-05..07); H100 and G4 were never measured and are marked as estimates.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BOAT_DEADLINE, BOAT_HOUR_USD, BOAT_TYPES, boatLine } from "./boat.mjs";
import { INSTABOX_SPECS, instaboxLine } from "./instabox.mjs";
import { gcpBalance, gcpBalanceLines } from "./capacity.mjs";
import { ownerLabel, readConfig } from "./config.mjs";
import { GCP_CPUS, GCP_GPUS, gcpInventoryLines, hourlyUsd } from "./gcp.mjs";
import { statePath } from "./state-dir.mjs";

export const USAGE_LEDGER = statePath("usage.jsonl");
const ledger = () => process.env.COMPUTE_USAGE_FILE || statePath("usage.jsonl");

export const COLAB_CU_PER_HOUR = {
  CPU: { cu: 0.26, measured: true },
  T4: { cu: 2.17, measured: true },
  L4: { cu: 2.73, measured: true },
  A100: { cu: 13.1, measured: true },
  H100: { cu: 18, measured: false },
  G4: { cu: 9, measured: false },
};

export const VPS_MONTHLY_USD = 30;

/** Everything the pool can spend on. `wired: false` rows are known but take no jobs yet. */
export const PROVIDERS = [
  { id: "vps", name: "Remote Linux host", billing: "flat monthly", marginal: "$0 per job", wired: true },
  { id: "fleet", name: "Fleet machines (compute fleet)", billing: "owned & shared machines", marginal: "$0 per job", wired: true },
  { id: "colab", name: "Colab CU (Google AI Ultra)", billing: "monthly CU, expire after 90 days; never buy units", marginal: "CU/h by tier", wired: true },
  { id: "gcp", name: "Google Cloud Spot", billing: "free credit only", marginal: "$/h by machine, from free credit", wired: true },
  { id: "pc", name: "Local workstation GPU", billing: "local", marginal: "$0 per job, only when asked and no game is active", wired: true },
  { id: "boat", name: "Boat.dev", billing: "prepaid plan hours; wallet never used", marginal: "$0 extra from plan hours (small 0.5x, default 1x, large 2x)", wired: true },
  { id: "instabox", name: "InstaBox", billing: "Pro plan monthly credit; auto-pause to $0/h idle", marginal: "included allowance; warm snapshot t3os-base", wired: true },
];

/** The provider id of a place: vps, fleet:<id>, colab:<session>, gcp:<vm>, boat:<sandbox>, pc, pc:gpu. */
export const providerOf = (place) => String(place || "").split(":")[0] || "?";

/**
 * A job's estimated cost. billedMs is how long the place was held (a Colab session or GCP VM we opened bills from
 * start to stop, a warm session only for the run). Returns { usd, cu, text }.
 */
export function receipt({ place, tier, billedMs, usdH, rate }) {
  const h = Math.max(0, billedMs) / 3.6e6;
  const p = providerOf(place);
  if (p === "colab") {
    const r = COLAB_CU_PER_HOUR[tier] ?? COLAB_CU_PER_HOUR[String(tier).toUpperCase()] ?? null;
    if (!r) return { usd: 0, cu: null, text: `CU unknown (Colab ${tier || "?"})` };
    const cu = r.cu * h;
    return { usd: 0, cu, text: `~${cu.toFixed(cu < 0.1 ? 3 : 2)} CU (Colab ${tier}${r.measured ? "" : ", rate estimated"})` };
  }
  if (p === "gcp") {
    const usd = (usdH || 0) * h;
    return { usd, cu: 0, text: `~$${usd.toFixed(usd < 0.1 ? 4 : 2)} free credit (GCP Spot${tier ? ` ${tier}` : ""})` };
  }
  if (p === "boat") {
    const planH = (rate ?? 1) * h;
    return { usd: 0, cu: 0, planH, text: `$0.00 extra (Boat ${tier || "VM"}, ~${planH.toFixed(planH < 0.1 ? 3 : 2)} plan h, worth ~$${(planH * BOAT_HOUR_USD).toFixed(3)})` };
  }
  if (p === "instabox") {
    return { usd: 0, cu: 0, text: `InstaBox (${tier || "VM"}, ${(h * 60).toFixed(1)} min, auto-pause $0/h idle)` };
  }
  if (p === "vps") return { usd: 0, cu: 0, text: `$0.00 (VPS, $${VPS_MONTHLY_USD}/mo flat)` };
  if (p === "fleet") return { usd: 0, cu: 0, text: "$0.00 (fleet machine)" };
  if (p === "pc") return { usd: 0, cu: 0, text: "$0.00 (PC, local)" };
  return { usd: 0, cu: 0, text: "cost unknown" };
}

export function appendUsage(row, file = ledger()) {
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(row)}\n`);
  } catch {}
}

export function readUsage(file = ledger()) {
  if (!existsSync(file)) return [];
  const rows = [];
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {}
  }
  return rows;
}

/** Per-provider totals over the last `days`: { [provider]: { jobs, hours, usd, cu } }. */
export function summarizeUsage(rows, { days, now = Date.now() }) {
  const since = now - days * 864e5;
  const out = {};
  for (const r of rows) {
    // A VM coming up is not a job; its gcp-down row carries the hours and $.
    if (Date.parse(r.t) < since || r.kind === "gcp-up") continue;
    const p = providerOf(r.place);
    const s = (out[p] ??= { jobs: 0, hours: 0, usd: 0, cu: 0 });
    s.jobs++;
    s.hours += (r.billedMs ?? r.ms ?? 0) / 3.6e6;
    s.usd += r.usd || 0;
    s.cu += r.cu || 0;
  }
  return out;
}

/** The price list: one row per machine/tier with what an hour costs. gcpPrices from gcp.mjs loadPrices(). */
export function priceList(gcpPrices) {
  return {
    vps: { usdMonth: VPS_MONTHLY_USD, usdPerJob: 0 },
    pc: { usdH: 0 },
    fleet: { usdH: 0 },
    boat: { usdExtra: 0, until: BOAT_DEADLINE, walletUsdPerDefaultH: BOAT_HOUR_USD, types: BOAT_TYPES },
    colab: Object.fromEntries(Object.entries(COLAB_CU_PER_HOUR).map(([k, v]) => [k, { cuH: v.cu, measured: v.measured }])),
    gcp: {
      asOf: gcpPrices.asOf,
      source: gcpPrices.source,
      machines: [...GCP_CPUS, ...GCP_GPUS].map((m) => ({ machine: m.machine, gpu: m.tier ?? null, vcpu: m.vcpu, ramGb: m.ramGb, usdH: Number(hourlyUsd(m, gcpPrices, m.tier ? 150 : 20).toFixed(4)) })),
    },
    other: PROVIDERS.filter((p) => !p.wired),
  };
}

// --- Expiring compute: what each prepaid balance needs per day to be used before it lapses, against what we use ---

/** Below this share of the needed daily pace, a balance is flagged UNDER-USED. */
export const UNDER_USED_SHARE = 0.25;
/** Colab CU lapse 90 days after each monthly grant; the whole balance is paced over one window. */
export const COLAB_CU_EXPIRY_DAYS = 90;
/** Optional GCP credit grant expiry schedule (empty by default; populated from gcp.json if configured). */
export const GCP_CREDIT_GRANTS = [];

/** { daysLeft, needPerDay, actualPerDay, underUsed } for `left` units that lapse at `deadline`, given `used7d` units used in the last 7 days. */
export function expiringPace({ left, deadline, used7d = 0, now = Date.now() }) {
  const daysLeft = Math.max(0, (Date.parse(deadline) - now) / 864e5);
  const actualPerDay = used7d / 7;
  if (!daysLeft) return { daysLeft: 0, needPerDay: null, actualPerDay, underUsed: false };
  const needPerDay = Math.max(0, left) / daysLeft;
  return { daysLeft, needPerDay, actualPerDay, underUsed: needPerDay > 0 && actualPerDay < UNDER_USED_SHARE * needPerDay };
}

/** Boat plan hours the ledger's Boat jobs burned in the last `days` (VM hours x the type's rate: small 0.5, default 1, large 2). */
export function boatPlanHoursUsed(rows, { days, now = Date.now() }) {
  const since = now - days * 864e5;
  let h = 0;
  for (const r of rows) {
    if (providerOf(r.place) !== "boat" || Date.parse(r.t) < since) continue;
    const rate = BOAT_TYPES.find((t) => t.type === r.tier)?.rate ?? 1;
    h += ((r.billedMs ?? r.ms ?? 0) / 3.6e6) * rate;
  }
  return h;
}

const day = (iso) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const paceLine = (p, text) => (p.needPerDay == null ? `  pace: ${text.expired}` : `  ${p.underUsed ? "UNDER-USED " : ""}pace: ${text.line(Math.round(p.daysLeft))}`);

const fmtUsage = (s) => (s ? `${s.jobs} jobs, ${s.hours.toFixed(1)} h${s.usd ? `, $${s.usd.toFixed(2)}` : ""}${s.cu ? `, ${s.cu.toFixed(1)} CU` : ""}` : "none");

/** Lines for `compute cost`. snap: { vps, colab, gcp, pc } probes (any may be missing); rows: the ledger. */
export function costLines({ vps, colab, gcp, boat, instabox, cloudflare, pc, gcpPrices, rows, capacity = null, now = Date.now() }) {
  const d1 = summarizeUsage(rows, { days: 1, now });
  const d30 = summarizeUsage(rows, { days: 30, now });
  const d7 = summarizeUsage(rows, { days: 7, now });
  const use = (p) => `last 24 h: ${fmtUsage(d1[p])} | 30 d: ${fmtUsage(d30[p])}`;
  const L = [];
  const cfg = readConfig();
  const vpsLabel = cfg.vps.label || "Remote Linux host";
  const vpsMonthly = cfg.vps.monthlyUsd ?? VPS_MONTHLY_USD;
  L.push(`${vpsLabel}: $${vpsMonthly}/mo flat, $0 per job${vps?.reachable ? ` | now ${Math.max(0, vps.cores - vps.load1).toFixed(1)}/${vps.cores} cores idle, ${vps.ramAvailGb}/${vps.ramTotalGb} GB RAM free, ${vps.diskFreeGb} GB disk free` : ""}`);
  L.push(`  ${use("vps")}`);
  const rates = Object.entries(COLAB_CU_PER_HOUR).map(([k, v]) => `${k} ${v.cu}${v.measured ? "" : "?"}`).join(", ");
  const bal = colab?.balanceCu != null ? `${colab.balanceCu.toFixed(1)} CU left, burning ${colab.rateCuPerHour.toFixed(2)} CU/h${colab.hoursLeft != null ? ` (${Math.floor(colab.hoursLeft / 24)} days at this rate)` : ""}` : colab?.available ? "balance not read (--fast)" : `unavailable${colab?.error ? ` (${colab.error})` : ""}`;
  L.push(`Colab: ${bal} | CU/h ${rates} (? = estimate)`);
  if (colab?.balanceCu != null) {
    const p = expiringPace({ left: colab.balanceCu, deadline: new Date(now + COLAB_CU_EXPIRY_DAYS * 864e5).toISOString(), used7d: d7.colab?.cu ?? 0, now });
    L.push(paceLine(p, { line: (d) => `${colab.balanceCu.toFixed(1)} CU / ${d} d = ${p.needPerDay.toFixed(1)} CU/day to use before they expire (each month's CU lapse ${COLAB_CU_EXPIRY_DAYS} days after grant); actual 7 d pace ${p.actualPerDay.toFixed(1)} CU/day` }));
  }
  L.push(`  ${use("colab")}`);
  const m = priceList(gcpPrices).gcp.machines.map((x) => `${x.gpu ?? x.machine} $${x.usdH.toFixed(x.usdH < 0.1 ? 3 : 2)}`).join(", ");
  // Every VM, disk, IP and bucket rented, with $/h and accrued $ (gcp.mjs gcpInventoryLines).
  if (gcp?.available) L.push(...gcpInventoryLines(gcp, { now }));
  // Official GCP credit from the customize hub (/api/usage/gcp-credits), with reading age — never a flat-rate guess.
  const gcpBal = gcp?.available ? gcpBalance(gcp, [], now) : null;
  if (gcpBal) L.push(...gcpBalanceLines(gcpBal, now).map((l) => `  ${l}`));
  const ledgerGrants = (capacity?.rows ?? []).filter((r) => r.provider === "gcp" && r.expiresAt && r.remaining != null).map((r) => ({ usd: r.remaining ?? 0, expires: r.expiresAt })).sort((a, b) => Date.parse(a.expires) - Date.parse(b.expires));
  if (gcp?.available && gcpBal?.status === "ok" && gcpBal.remainingUsd > 0) {
    const grants = gcpBal.grants?.length ? gcpBal.grants.filter((x) => x.expiresAt).map((x) => ({ usd: x.remainingUsd, expires: x.expiresAt })) : ledgerGrants.length ? ledgerGrants : GCP_CREDIT_GRANTS;
    if (grants.length) {
      const usable = Math.max(0, gcpBal.remainingUsd - (gcp.floorUsd ?? 0));
      const last = grants.at(-1).expires;
      const next = grants.find((g) => Date.parse(g.expires) > now);
      const p = expiringPace({ left: usable, deadline: last, used7d: d7.gcp?.usd ?? 0, now });
      L.push(
        paceLine(p, {
          expired: "every recorded GCP credit grant has expired",
          line: (d) =>
            `$${usable.toFixed(2)} above the $${gcp.floorUsd ?? 0} floor / ${d} d = $${p.needPerDay.toFixed(2)}/day to use before ${day(last)}${next && next.expires !== last ? ` (next $${next.usd.toFixed(2)} expires ${day(next.expires)})` : ""}; pool jobs 7 d pace $${p.actualPerDay.toFixed(2)}/day`,
        }),
      );
    }
  }
  if (gcp && !gcp.available) L.push(`GCP: ${gcp.error || "unavailable"}`);
  else if (!gcp) L.push("GCP: not probed (--fast)");
  L.push(`  Spot $/h (${gcpPrices.source}, ${gcpPrices.asOf}): ${m}`);
  L.push(`  ${use("gcp")}`);
  const g = pc?.gpu;
  L.push(`${ownerLabel()}: $0/h local${g ? ` | ${g.name} ${g.utilPct}% util, ${(g.vramUsedMb / 1024).toFixed(1)}/${(g.vramTotalMb / 1024).toFixed(1)} GB VRAM, ${g.powerW != null ? `${Math.round(g.powerW)} W, ` : ""}${g.tempC} C` : ""}`);
  L.push(`  ${use("pc")}`);
  if (boat !== undefined) {
    L.push(boatLine(boat));
    if (boat?.available && boat.planHoursLeft != null) {
      const capMs = BOAT_DEADLINE ? Date.parse(BOAT_DEADLINE) : Infinity;
      const planMs = boat.planEnd ? Date.parse(boat.planEnd) : Infinity;
      const endMs = Math.min(capMs, planMs);
      if (Number.isFinite(endMs)) {
        const deadline = new Date(endMs).toISOString();
        // The account's own pace (the plan period to date, capacity.mjs) counts VMs idling between jobs; pool jobs alone undercount it.
        const poolH = boatPlanHoursUsed(rows, { days: 7, now });
        const account = capacity?.rows?.find((r) => r.id === "boat-plan")?.accountBurnPerDay;
        const p = expiringPace({ left: boat.planHoursLeft, deadline, used7d: account != null ? account * 7 : poolH, now });
        L.push(
          paceLine(p, {
            expired: "the paid Boat period is over",
            line: (d) => `${boat.planHoursLeft.toFixed(1)} plan h left / ${d} d = ${p.needPerDay.toFixed(1)} h/day to use before ${day(deadline)}; actual pace ${p.actualPerDay.toFixed(1)} h/day${account != null ? ` (the plan period so far; pool jobs alone ${(poolH / 7).toFixed(1)})` : " (7 d of pool jobs)"}`,
          }),
        );
      }
    }
    L.push(`  ${use("boat")}`);
  }
  if (instabox !== undefined) {
    L.push(instaboxLine(instabox));
    L.push(`  ${use("instabox")}`);
  }
  if (d30.fleet) L.push(`Fleet machines: $0/h | ${use("fleet")}`);
  for (const p of PROVIDERS.filter((x) => !x.wired)) L.push(`${p.name}: ${p.billing} | not wired into the pool (${p.note})`);
  if (cloudflare !== undefined) L.push(...cloudflareLines(cloudflare, { now }));
  return L;
}

// --- Cloudflare: this cycle's Durable Object and D1 rows read, the bill that once ran away silently ---

export const cloudflareCacheFile = () => statePath("cloudflare.json");
export const CLOUDFLARE_CACHE = statePath("cloudflare.json");
/** Workers Paid includes 25 B rows read a month for Durable Object SQL storage and 25 B for D1; past that $0.001 per million. */
export const CF_INCLUDED_ROWS = 25e9;
export const CF_USD_PER_BILLION = 1;
/** The account's Workers Paid cycle renews on the 20th (research doc, 2026-12-07). */
export const CF_CYCLE_DAY = 20;

/** Wrangler's OAuth login file on this machine, or null. */
export function wranglerConfigFile({ env = process.env, home = os.homedir(), exists = existsSync } = {}) {
  const tries = [
    env.WRANGLER_CONFIG_FILE,
    env.APPDATA && path.join(env.APPDATA, "xdg.config", ".wrangler", "config", "default.toml"),
    path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), ".wrangler", "config", "default.toml"),
    path.join(home, ".wrangler", "config", "default.toml"),
  ];
  return tries.filter(Boolean).find((f) => exists(f)) ?? null;
}

/** { token, expiresAt, expired } from wrangler's default.toml text. */
export function parseWranglerToml(text, now = Date.now()) {
  const token = /^oauth_token\s*=\s*"([^"]+)"/m.exec(text || "")?.[1] ?? null;
  const expiresAt = /^expiration_time\s*=\s*"([^"]+)"/m.exec(text || "")?.[1] ?? null;
  return { token, expiresAt, expired: !token || !expiresAt || Date.parse(expiresAt) - 60e3 < now };
}

/** The billing cycle holding `now`: { start, end } as YYYY-MM-DD (UTC), from the renewal day. */
export function cloudflareCycle(now = Date.now(), day = CF_CYCLE_DAY) {
  const d = new Date(now);
  let y = d.getUTCFullYear();
  let m = d.getUTCMonth();
  if (d.getUTCDate() < day) m -= 1;
  const start = new Date(Date.UTC(y, m, day));
  const end = new Date(Date.UTC(y, m + 1, day));
  const iso = (x) => x.toISOString().slice(0, 10);
  return { start: iso(start), end: iso(end), days: Math.round((end - start) / 864e5) };
}

/** Rows read per Worker script: namespace totals named through the account's Durable Object namespace list. */
export function rowsByScript(groups, namespaces = {}) {
  const out = {};
  for (const g of groups || []) {
    const id = g.dimensions?.namespaceId;
    const name = namespaces[id] ?? id ?? "?";
    out[name] = (out[name] ?? 0) + Number(g.sum?.rowsRead ?? 0);
  }
  return out;
}

/** Totals from the GraphQL answer: { rows, byDay } per product. */
export function sumRows(groups) {
  const byDay = {};
  let rows = 0;
  for (const g of groups || []) {
    const n = Number(g.sum?.rowsRead ?? 0);
    rows += n;
    byDay[g.dimensions?.date] = (byDay[g.dimensions?.date] ?? 0) + n;
  }
  return { rows, byDay };
}

/** One product's bill so far and where the cycle is heading at yesterday's rate. */
export function rowsBill({ rows, byDay }, { now = Date.now(), cycle }) {
  const yesterday = new Date(now - 864e5).toISOString().slice(0, 10);
  const perDay = byDay[yesterday] ?? 0;
  const daysLeft = Math.max(0, (Date.parse(cycle.end) - now) / 864e5);
  const projected = rows + perDay * daysLeft;
  const over = (n) => (Math.max(0, n - CF_INCLUDED_ROWS) / 1e9) * CF_USD_PER_BILLION;
  return { rows, perDay, usdSoFar: over(rows), usdPerDay: rows > CF_INCLUDED_ROWS ? (perDay / 1e9) * CF_USD_PER_BILLION : 0, projectedRows: projected, usdProjected: over(projected) };
}

/** The probe result with each product's rowsBill() attached as `bill`, so JSON readers (ops-patrol) never re-derive Cloudflare pricing. */
export function withBills(cf, { now = Date.now() } = {}) {
  if (!cf?.dos && !cf?.d1) return cf;
  const cycle = cf.cycle ?? cloudflareCycle(now);
  const at = cf.cached && cf.readAt ? Date.parse(cf.readAt) : now;
  const out = { ...cf, cycle };
  for (const key of ["dos", "d1"]) if (cf[key]) out[key] = { ...cf[key], bill: rowsBill(cf[key], { now: at, cycle }) };
  return out;
}

const CF_QUERY = `query($a: String!, $s: Date!, $e: Date!) { viewer { accounts(filter: { accountTag: $a }) {
  dos: durableObjectsPeriodicGroups(limit: 10000, filter: { date_geq: $s, date_leq: $e }) { sum { rowsRead } dimensions { date } }
  dosNs: durableObjectsPeriodicGroups(limit: 10000, filter: { date_geq: $s, date_leq: $e }) { sum { rowsRead } dimensions { namespaceId } }
  d1: d1AnalyticsAdaptiveGroups(limit: 10000, filter: { date_geq: $s, date_leq: $e }) { sum { rowsRead } dimensions { date } } } } }`;

/** A fresh wrangler token when the saved one expired: wrangler refreshes it itself (about 15 s), so only off --fast. */
function refreshWranglerToken() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const cands = [path.join(here, "..", "..", "compute-fleet", "node_modules", "wrangler", "bin", "wrangler.js"), path.join(os.homedir(), "Projects", "compute", "compute-fleet", "node_modules", "wrangler", "bin", "wrangler.js")];
  const w = cands.find((f) => existsSync(f));
  if (!w) return null;
  const r = spawnSync(process.execPath, [w, "auth", "token", "--json"], { encoding: "utf8", windowsHide: true });
  try {
    return JSON.parse(String(r.stdout).slice(String(r.stdout).indexOf("{"))).token ?? null;
  } catch {
    return null;
  }
}

/**
 * Read this cycle's rows read. Read-only (GraphQL Analytics); never throws. With fast, or when no login works, it
 * returns the last reading from CLOUDFLARE_CACHE marked cached. With cachedOnly (--fast status/cost) it returns
 * that cache immediately and never touches the network, even when the wrangler token is still valid — the live
 * GraphQL read takes seconds on a cold connection. Returns { available, cycle, dos, d1, accountId, readAt }.
 */
export async function probeCloudflare({ fast = false, cachedOnly = false, now = Date.now(), fetchImpl = fetch, cacheFile = cloudflareCacheFile(), configFile = wranglerConfigFile(), refresh = refreshWranglerToken } = {}) {
  let cache = null;
  try {
    if (existsSync(cacheFile)) cache = JSON.parse(readFileSync(cacheFile, "utf8"));
  } catch {}
  const fromCache = (why) => (cache?.dos ? { ...cache, cached: true, note: why } : { available: false, error: why });
  if (cachedOnly) return fromCache("cached (--fast; run `compute cost` without --fast to refresh)");
  if (!configFile) return fromCache("no wrangler login on this machine (`bunx wrangler login`)");
  let { token, expired } = parseWranglerToml(readFileSync(configFile, "utf8"), now);
  if (expired) {
    if (fast) return fromCache("wrangler token expired; run `compute cost` without --fast to refresh");
    token = refresh();
    if (!token) return fromCache("wrangler token expired and could not be refreshed");
  }
  const h = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  try {
    let accountId = cache?.accountId;
    if (!accountId) {
      const acc = await (await fetchImpl("https://api.cloudflare.com/client/v4/accounts", { headers: h, signal: AbortSignal.timeout(8000) })).json();
      if (acc.result?.length !== 1) return fromCache(`the wrangler login reaches ${acc.result?.length ?? 0} accounts`);
      accountId = acc.result[0].id;
    }
    const cycle = cloudflareCycle(now);
    const today = new Date(now).toISOString().slice(0, 10);
    const r = await (
      await fetchImpl("https://api.cloudflare.com/client/v4/graphql", { method: "POST", headers: h, body: JSON.stringify({ query: CF_QUERY, variables: { a: accountId, s: cycle.start, e: today } }), signal: AbortSignal.timeout(15000) })
    ).json();
    const a = r.data?.viewer?.accounts?.[0];
    if (!a) return fromCache(`GraphQL: ${r.errors?.[0]?.message ?? "no data"}`);
    // Which Worker reads the rows: the namespace list names each namespace's script (read again only for a new id).
    let namespaces = cache?.namespaces ?? {};
    if ((a.dosNs || []).some((g) => !(g.dimensions?.namespaceId in namespaces))) {
      try {
        const ns = await (await fetchImpl(`https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/durable_objects/namespaces?per_page=1000`, { headers: h, signal: AbortSignal.timeout(8000) })).json();
        namespaces = Object.fromEntries((ns.result || []).map((n) => [n.id, n.script ?? n.name ?? n.id]));
      } catch {}
    }
    const out = { available: true, accountId, cycle, dos: { ...sumRows(a.dos), byScript: rowsByScript(a.dosNs, namespaces) }, d1: sumRows(a.d1), namespaces, readAt: new Date(now).toISOString() };
    try {
      mkdirSync(path.dirname(cacheFile), { recursive: true });
      writeFileSync(cacheFile, JSON.stringify(out));
    } catch {}
    return out;
  } catch (e) {
    return fromCache(`Cloudflare API: ${e.message}`);
  }
}

/** Lines for `compute cost`; a product past (or heading past) its 25 B included rows gets a loud WARNING line. */
export function cloudflareLines(cf, { now = Date.now() } = {}) {
  if (!cf) return ["Cloudflare: not probed"];
  if (!cf.available && !cf.dos) return [`Cloudflare: rows-read check unavailable (${cf.error})`];
  const cycle = cf.cycle ?? cloudflareCycle(now);
  const L = [];
  const b = (n) => `${(n / 1e9).toFixed(2)} B`;
  for (const [key, name] of [["dos", "Durable Objects"], ["d1", "D1"]]) {
    const bill = rowsBill(cf[key], { now: cf.cached ? Date.parse(cf.readAt) : now, cycle });
    const head = `Cloudflare ${name}: ${b(bill.rows)} rows read of 25 B included this cycle (${cycle.start}..${cycle.end}), ${b(bill.perDay)} yesterday`;
    const top = Object.entries(cf[key]?.byScript ?? {}).sort((x, y) => y[1] - x[1]).slice(0, 3);
    const who = top.length ? `By Worker: ${top.map(([n, v]) => `${n} ${b(v)}`).join(", ")}` : "Find the Worker reading it (dashboard: Workers > Durable Objects > Metrics)";
    if (bill.usdSoFar > 0 && bill.usdPerDay > 0.25) L.push(`WARNING ${head}: ~$${bill.usdSoFar.toFixed(2)} over so far, burning ~$${bill.usdPerDay.toFixed(2)}/day, ~$${bill.usdProjected.toFixed(2)} by ${cycle.end}. ${who}; set a spend limit.`);
    else if (bill.usdSoFar > 0) L.push(`Cloudflare ${name} (prior spike fixed, ~$${bill.usdPerDay.toFixed(2)}/day now): ${b(bill.rows)} rows read of 25 B included this cycle (${cycle.start}..${cycle.end}), ~$${bill.usdSoFar.toFixed(2)} accrued prior to fix. ${who}`);
    else if (bill.usdProjected > 0) L.push(`WARNING ${head}: on pace to pass 25 B before ${cycle.end} (~$${bill.usdProjected.toFixed(2)} over at this rate)`);
    else L.push(`${head}, $0 over`);
  }
  if (cf.cached) L.push(`  (Cloudflare numbers from ${cf.readAt}${cf.note ? `: ${cf.note}` : ""})`);
  return L;
}
