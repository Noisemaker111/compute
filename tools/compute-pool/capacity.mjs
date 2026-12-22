// The capacity ledger behind `compute credits`: every plan, grant and paid machine the owner has, how much is left,
// when it lapses, how fast it burns and what a unit is worth, in ~/.compute-fleet/capacity.json.
//
// One row per plan or grant: { id, provider, kind: flat|hours|units|usd|tokens, granted, remaining, unit, grantedAt,
// expiresAt, renewsAt, cancelAt, autoRenew, burnPerDay7d, accountBurnPerDay, forecastLapse, cashPerUnit, source, asOf }.
// burnPerDay7d is what pool jobs burned (usage.jsonl); accountBurnPerDay is what the provider's own balance says was
// burned (Boat's plan period, GCP's console reads, or the ledger's own balance readings), so work outside the pool and
// VMs idling between jobs count too. forecastLapse is what is left at the deadline at that pace, in the row's unit.
//
// Rows come from the live readers (Boat's billing API, `colab usage`, the GCP inventory plus console reads, hosts.json,
// Cloudflare's GraphQL, Compute's `usage now --json`) and from manual rows (`compute credits set|import`) for what no
// API answers: a plan's cancel date, a credit grant's expiry. A refresh happens on reads (`compute credits`, `cost`,
// `status`) and each job's end debits its units; nothing runs on a clock.
//
// cost-order.mjs turns these rows into the order placement tries places in.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BOAT_HOUR_USD, BOAT_TYPES } from "./boat.mjs";
import { formatCreditAge, officialCreditSummary } from "./gcp-credits.mjs";
import { statePath } from "./state-dir.mjs";

export const capacityFile = () => process.env.COMPUTE_CAPACITY_FILE || statePath("capacity.json");
export const KINDS = ["flat", "hours", "units", "usd", "tokens"];
const DAY = 864e5;

/** Colab's pay-as-you-go price ($9.99 per 100 CU, colab.research.google.com/signup): what a CU costs to replace. */
export const COLAB_USD_PER_CU = 0.0999;
/** Colab CU lapse 90 days after each grant; `colab usage` reports one balance, never the grants behind it. */
export const COLAB_GRANT_DAYS = 90;
/** Readings kept per row for the account-burn slope; one per refresh that changed the balance. */
const HISTORY_KEEP = 60;

export function emptyLedger() {
  return { version: 1, updatedAt: null, rows: [], gcp: { anchors: [] } };
}

export function readCapacity(file = capacityFile()) {
  try {
    if (!existsSync(file)) return emptyLedger();
    const j = JSON.parse(readFileSync(file, "utf8"));
    return { ...emptyLedger(), ...j, rows: Array.isArray(j.rows) ? j.rows : [], gcp: { anchors: [], ...(j.gcp ?? {}) } };
  } catch {
    return emptyLedger();
  }
}

export function writeCapacity(ledger, file = capacityFile()) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(ledger, null, 2)}\n`);
  renameSync(tmp, file);
}

const iso = (ms) => (ms == null || !Number.isFinite(ms) ? null : new Date(ms).toISOString());
const r2 = (n) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 100) / 100);

/** One month before an ISO date (a monthly plan period's start from its end). */
export function monthBefore(isoDate) {
  const d = new Date(isoDate);
  d.setUTCMonth(d.getUTCMonth() - 1);
  return d.toISOString();
}

/** The date a row's units stop being usable: expiry, else a cancel date. null when they never lapse. */
export function deadlineOf(row) {
  const ms = [row.expiresAt, row.cancelAt].filter(Boolean).map(Date.parse).filter(Number.isFinite);
  return ms.length ? Math.min(...ms) : null;
}

/** The pace a forecast uses: the provider's own account burn when known (it sees work outside the pool), else pool jobs'. */
export function paceOf(row) {
  // A slope from balance readings that span less than the pool's 7 days is noise (one quiet afternoon): what pool
  // jobs alone burned over 7 days is a floor on the account's burn, so a short slope never pulls the pace below it.
  if (row.accountBurnFrom === "balance readings" && row.burnPerDay7d != null && historySpanDays(row.history) < 7) {
    return Math.max(row.accountBurnPerDay ?? 0, row.burnPerDay7d);
  }
  return row.accountBurnPerDay ?? row.burnPerDay7d ?? 0;
}

const historySpanDays = (h = []) => (h.length < 2 ? 0 : (Date.parse(h.at(-1).t) - Date.parse(h[0].t)) / DAY);

/** Units left at the deadline at the current pace (0 when the row never lapses or burns it all). */
export function forecastLapse(row, now = Date.now()) {
  if (row.kind === "flat") return row.idlePaid ? Math.max(0, row.remaining ?? 0) : 0;
  if (row.lapseOverride != null) return row.lapseOverride;
  const end = deadlineOf(row);
  if (end == null || row.remaining == null) return 0;
  const days = Math.max(0, (end - now) / DAY);
  return Math.max(0, row.remaining - paceOf(row) * days);
}

/** Per-day burn from a row's balance readings (newest last) over at least `minDays`, or null. */
export function slopePerDay(history = [], { minDays = 0.5 } = {}) {
  if (history.length < 2) return null;
  const a = history[0];
  const b = history.at(-1);
  const days = (Date.parse(b.t) - Date.parse(a.t)) / DAY;
  if (!(days >= minDays)) return null;
  return Math.max(0, (a.remaining - b.remaining) / days);
}

/** Adds a balance reading; a balance that grew (a new grant, a plan renewal) starts the history over. */
export function withReading(history = [], remaining, t) {
  if (remaining == null) return history;
  const last = history.at(-1);
  if (last && remaining > last.remaining + 1e-9) return [{ t, remaining }];
  if (last && Math.abs(last.remaining - remaining) < 1e-9) return history;
  return [...history, { t, remaining }].slice(-HISTORY_KEEP);
}

/**
 * Merge fresh rows into the ledger. A live row replaces the old one's live fields; fields only a person can know
 * (manual: cancelAt, renewsAt, autoRenew, grantedAt, cashPerUnit, note) survive when the live reader has none.
 */
export function mergeRows(ledger, fresh, now = Date.now(), { replace = [] } = {}) {
  // A source read in full (hosts.json, the AI pools) drops its rows that are no longer there; manual rows stay.
  const ids = new Set(fresh.map((f) => f.id));
  const byId = new Map(ledger.rows.filter((r) => r.manual || ids.has(r.id) || !replace.some((p) => r.id.startsWith(p))).map((r) => [r.id, r]));
  for (const f of fresh) {
    const old = byId.get(f.id) ?? {};
    const kept = {};
    for (const k of ["cancelAt", "renewsAt", "autoRenew", "grantedAt", "cashPerUnit", "note", "granted"]) if (f[k] == null && old[k] != null) kept[k] = old[k];
    const row = { ...old, ...kept, ...Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined)) };
    row.history = withReading(old.history, f.remaining, f.asOf ?? iso(now));
    if (row.accountBurnPerDay == null || f.accountBurnFrom === "history") {
      const s = slopePerDay(row.history);
      if (s != null && f.accountBurnPerDay == null) Object.assign(row, { accountBurnPerDay: r2(s), accountBurnFrom: "balance readings" });
    }
    row.forecastLapse = r2(forecastLapse(row, now));
    byId.set(f.id, row);
  }
  return { ...ledger, updatedAt: iso(now), rows: [...byId.values()] };
}

/** Recompute every row's forecast at `now` (no reads): what placement and --fast use. */
export function withForecasts(ledger, now = Date.now()) {
  return { ...ledger, rows: ledger.rows.map((r) => ({ ...r, forecastLapse: r2(forecastLapse(r, now)) })) };
}

// --- Rows from each source -------------------------------------------------------------------------------------

/** Pool jobs' daily burn per provider over the last 7 days of usage.jsonl rows: { boat: plan h, colab: CU, gcp: $ }. */
const boatRateOf = (tier) => BOAT_TYPES.find((t) => t.type === tier)?.rate ?? 1;

export function ledgerBurn(rows = [], { now = Date.now(), boatRate = boatRateOf } = {}) {
  const since = now - 7 * DAY;
  const out = { boat: 0, colab: 0, gcp: 0 };
  for (const r of rows) {
    if (Date.parse(r.t) < since || r.kind === "gcp-up") continue;
    const p = String(r.place || "").split(":")[0];
    const h = (r.billedMs ?? r.ms ?? 0) / 3.6e6;
    if (p === "boat") out.boat += h * boatRate(r.tier);
    else if (p === "colab") out.colab += r.cu || 0;
    else if (p === "gcp") out.gcp += r.usd || 0;
  }
  return { boat: out.boat / 7, colab: out.colab / 7, gcp: out.gcp / 7 };
}

/**
 * Boat's plan hours and prepaid pack from `boat billing --json` (boat.mjs parseBilling). The plan's own period
 * (planHours - left since the period began) is the account burn: VMs idling between jobs bill too.
 */
export function boatRows(billing, { now = Date.now(), burn7d = null, hourUsd = BOAT_HOUR_USD } = {}) {
  if (!billing) return [];
  const asOf = iso(now);
  const rows = [];
  if (billing.planEnd && billing.planHours > 0) {
    const start = monthBefore(billing.planEnd);
    const elapsed = (now - Date.parse(start)) / DAY;
    const used = billing.planHours - billing.planHoursLeft;
    rows.push({
      id: "boat-plan",
      provider: "boat",
      kind: "hours",
      granted: r2(billing.planHours),
      remaining: r2(billing.planHoursLeft),
      unit: "plan h",
      grantedAt: start,
      expiresAt: billing.planEnd,
      renewsAt: billing.cancelsAtEnd ? null : billing.planEnd,
      cancelAt: billing.cancelsAtEnd ? billing.planEnd : null,
      autoRenew: !billing.cancelsAtEnd,
      burnPerDay7d: burn7d == null ? undefined : r2(burn7d),
      accountBurnPerDay: elapsed >= 0.5 ? r2(Math.max(0, used) / elapsed) : null,
      accountBurnFrom: "plan period to date",
      cashPerUnit: hourUsd,
      source: "boat billing --json",
      asOf,
    });
  }
  if (billing.packHoursLeft > 0)
    rows.push({ id: "boat-pack", provider: "boat", kind: "hours", granted: null, remaining: r2(billing.packHoursLeft), unit: "pack h", expiresAt: null, autoRenew: false, cashPerUnit: hourUsd, source: "boat billing --json", asOf, note: `$${(billing.packUsd ?? 0).toFixed(2)} prepaid pack; used after the plan hours` });
  return rows;
}

/** Colab CU: one balance; `colab usage` never says which grant each unit came from, so the whole balance is paced over one grant window. */
export function colabRows(colab, { now = Date.now(), burn7d = null } = {}) {
  if (colab?.balanceCu == null) return [];
  return [
    {
      id: "colab-cu",
      provider: "colab",
      kind: "units",
      remaining: r2(colab.balanceCu),
      unit: "CU",
      expiresAt: iso(now + COLAB_GRANT_DAYS * DAY),
      expiresNote: `each grant lapses ${COLAB_GRANT_DAYS} d after it lands; \`colab usage\` shows one balance, not the grants, so the oldest unit's date is unknown (paced as if all lapse in ${COLAB_GRANT_DAYS} d)`,
      autoRenew: true,
      burnPerDay7d: burn7d == null ? undefined : r2(burn7d),
      cashPerUnit: COLAB_USD_PER_CU,
      source: "colab usage",
      asOf: iso(now),
    },
  ];
}

/**
 * GCP's free credit, read ONLY from the official Cloud Billing budget figure served by the customize hub
 * (/api/usage/gcp-credits). Never extrapolates unseen Vertex AI / Gemini burn from an old manual console read:
 * when the official figure is missing or stale, status is "unknown" or "stale" and remainingUsd is null.
 */
export function gcpBalance(gcp, _anchors = [], now = Date.now()) {
  const off = gcp?.officialCredits;
  if (!off || typeof off !== "object") {
    return {
      status: "unknown",
      remainingUsd: null,
      lastReadingUsd: null,
      realSpendUsd: null,
      asOf: null,
      ageMs: null,
      stale: false,
      grants: [],
      source: "customize hub /api/usage/gcp-credits",
      reason: "no official billing reading from customize hub (/api/usage/gcp-credits)",
    };
  }
  const asOfMs = off.asOf ? Date.parse(off.asOf) : NaN;
  const ageMs = Number.isFinite(asOfMs) ? Math.max(0, now - asOfMs) : (off.ageMs ?? null);
  const stale = off.status === "stale" || Boolean(off.stale);
  const ok = off.status === "ok" && !stale && typeof off.remainingUsd === "number" && Number.isFinite(off.remainingUsd);
  return {
    status: ok ? "ok" : stale ? "stale" : "unknown",
    remainingUsd: ok ? r2(off.remainingUsd) : null,
    lastReadingUsd: off.lastReadingUsd ?? (typeof off.remainingUsd === "number" ? r2(off.remainingUsd) : null),
    totalUsd: off.totalUsd ?? null,
    usedUsd: off.usedUsd ?? null,
    realSpendUsd: off.realSpendUsd ?? null,
    asOf: off.asOf ?? null,
    asOfLabel: off.asOfLabel ?? null,
    ageMs,
    stale,
    grants: Array.isArray(off.grants) ? off.grants : [],
    source: off.source || "customize hub /api/usage/gcp-credits",
    reason: off.reason || (ok ? "official Google billing figure" : stale ? "official billing reading is stale" : "official billing reading unavailable"),
  };
}

/** GCP rows: official credit balance from the customize hub (/api/usage/gcp-credits). Unknown/stale emits remaining: null. */
export function gcpRows(gcp, _ledger, { now = Date.now(), burn7d = null } = {}) {
  const bal = gcpBalance(gcp, [], now);
  const common = {
    provider: "gcp",
    kind: "usd",
    unit: "$",
    burnPerDay7d: burn7d == null ? undefined : r2(burn7d),
    cashPerUnit: 1,
    source: bal.status === "ok"
      ? `official billing (${formatCreditAge(bal.ageMs)})`
      : bal.status === "stale"
        ? `unknown (stale, ${formatCreditAge(bal.ageMs)})`
        : "unknown (hub unavailable)",
    asOf: bal.asOf ?? iso(now),
    ageMs: bal.ageMs,
    status: bal.status,
    balance: bal,
  };
  if (bal.status !== "ok") {
    return [{ id: "gcp-credit", ...common, remaining: null, expiresAt: null }];
  }
  if (!bal.grants.length) {
    return [{ id: "gcp-credit", ...common, granted: bal.totalUsd, remaining: bal.remainingUsd, expiresAt: null }];
  }
  return bal.grants.map((g) => ({
    id: g.id.startsWith("gcp-credit") ? g.id : `gcp-credit-${g.id}`,
    ...common,
    granted: g.originalUsd,
    remaining: r2(g.remainingUsd),
    expiresAt: g.expiresAt ?? null,
  }));
}

/**
 * Rented machines from hosts.json: an active one renews (nothing lapses); a cancelled one paid into the future is
 * capacity that lapses on its end date unless the pool can reach it (`enrolled`).
 */
export function hostRows(hosts = [], { now = Date.now(), nextRenewal = () => null, enrolled = () => false } = {}) {
  const today = iso(now).slice(0, 10);
  const rows = [];
  for (const h of hosts) {
    if (h.status === "retired") continue;
    const ends = h.cancelDate ?? null;
    if (ends && Date.parse(ends) + DAY <= now) continue;
    const renews = ends ? null : nextRenewal(h, today);
    const until = ends ?? renews;
    const days = until ? Math.max(0, Math.ceil((Date.parse(until) - now) / DAY)) : null;
    const inPool = enrolled(h);
    rows.push({
      id: `host-${h.alias}`,
      provider: h.provider,
      kind: "flat",
      granted: null,
      remaining: days,
      unit: "paid days",
      expiresAt: ends,
      renewsAt: renews,
      cancelAt: ends,
      autoRenew: !ends && h.status === "active",
      cashPerUnit: r2((h.monthlyUsd ?? 0) / 30),
      idlePaid: Boolean(ends && !inPool),
      enrolled: inPool,
      alias: h.alias,
      label: h.name,
      ip: h.ip ?? null,
      fleetNodeId: h.fleetNodeId ?? null,
      source: "hosts.json",
      asOf: h.updatedAt ?? iso(now),
    });
  }
  return rows;
}

/** Cloudflare Workers Paid: 25 B Durable Object rows read included per cycle; past that $1 per billion, named by Worker. */
export function cloudflareRows(cf, { now = Date.now(), includedRows = 25e9, usdPerBillion = 1 } = {}) {
  if (!cf?.dos) return [];
  const used = cf.dos.rows ?? 0;
  const top = Object.entries(cf.dos.byScript ?? {}).sort((a, b) => b[1] - a[1]);
  const over = Math.max(0, used - includedRows) / 1e9;
  return [
    {
      id: "cloudflare-do-rows",
      provider: "cloudflare",
      kind: "units",
      granted: includedRows / 1e9,
      remaining: r2(Math.max(0, includedRows - used) / 1e9),
      unit: "B DO rows",
      renewsAt: cf.cycle?.end ? `${cf.cycle.end}T00:00:00.000Z` : null,
      autoRenew: true,
      cashPerUnit: usdPerBillion,
      overUsd: r2(over * usdPerBillion),
      byScript: Object.fromEntries(top.slice(0, 5).map(([k, v]) => [k, r2(v / 1e9)])),
      lapseOverride: 0,
      source: `Cloudflare GraphQL (${cf.cached ? `cached ${cf.readAt}` : "live"})`,
      asOf: cf.readAt ?? iso(now),
    },
  ];
}

/**
 * AI plans from Compute's `usage now --json` (it owns reading them; this only files its answer): each pool's binding
 * window as % left, lapsing at its reset by the share the pool's own pace leaves unused (its sparePct).
 */
export function aiRows(usage, { now = Date.now() } = {}) {
  const at = Date.parse(usage?.generatedAt ?? "") || now;
  const rows = [];
  for (const p of usage?.pools ?? []) {
    // A credit balance (GCP's) is read here from its own console anchor and inventory, not filed twice.
    if (p.state === "unread" || p.usedPct == null || p.binding === "credits") continue;
    rows.push({
      id: `ai-${p.id}`,
      provider: p.id,
      kind: "tokens",
      granted: 100,
      remaining: r2(Math.max(0, 100 - p.usedPct)),
      unit: `% of ${p.binding ?? "window"}`,
      expiresAt: p.resetsAt ? iso(p.resetsAt) : null,
      autoRenew: true,
      lapseOverride: p.sparePct == null ? 0 : r2(p.sparePct),
      state: p.state,
      label: p.name,
      note: p.note ?? undefined,
      source: `usage now --json: ${p.source}`,
      asOf: iso(at - (p.ageSec ?? 0) * 1000),
    });
  }
  return rows;
}

/** Run Compute's `usage now --json` (COMPUTE_USAGE_CMD overrides). null when it is not on this machine. */
export function readAiUsage({ env = process.env, home = os.homedir() } = {}) {
  let cmd = null;
  if (env.COMPUTE_USAGE_CMD) cmd = env.COMPUTE_USAGE_CMD.split(" ");
  else {
    const ts = path.join(home, ".compute-fleet", "tools", "usage.ts");
    if (existsSync(ts)) cmd = ["bun", ts];
  }
  if (!cmd) return { error: "Compute's usage tool is not on this machine" };
  const r = spawnSync(cmd[0], [...cmd.slice(1), "now", "--json"], { encoding: "utf8", timeout: 30000, windowsHide: true, shell: process.platform === "win32" });
  try {
    return JSON.parse(String(r.stdout).slice(String(r.stdout).indexOf("{")));
  } catch {
    return { error: `usage now --json: ${(r.stderr || r.error?.message || "no JSON").slice(0, 160)}` };
  }
}

// --- Refresh and debit ------------------------------------------------------------------------------------------

/**
 * Fold whatever was read into the ledger and save it. Every source is optional: a read that did not happen leaves
 * its rows as they were (with their old asOf). Returns the saved ledger.
 */
export function refreshCapacity(src = {}, { file = capacityFile(), now = Date.now(), save = true } = {}) {
  let ledger = readCapacity(file);
  const burn = src.usageRows ? ledgerBurn(src.usageRows, { now }) : {};
  const fresh = [];
  // A placement read carries { billing }, a status/cost read (boat.mjs probeBoat) the billing fields themselves.
  const boatBilling = src.boat?.available === false ? null : (src.boat?.billing ?? (src.boat?.planHoursLeft != null ? src.boat : null));
  if (boatBilling) fresh.push(...boatRows(boatBilling, { now, burn7d: burn.boat }));
  if (src.colab) fresh.push(...colabRows(src.colab, { now, burn7d: burn.colab }));
  if (src.gcp?.available || src.gcp?.officialCredits != null || src.gcp?.creditUsd != null) fresh.push(...gcpRows(src.gcp, ledger, { now, burn7d: burn.gcp }));
  if (src.hosts) fresh.push(...hostRows(src.hosts, { now, nextRenewal: src.nextRenewal, enrolled: src.enrolled }));
  if (src.cloudflare) fresh.push(...cloudflareRows(src.cloudflare, { now }));
  if (src.ai?.pools) fresh.push(...aiRows(src.ai, { now }));
  const replace = [...(src.gcp ? ["gcp-credit"] : []), ...(src.hosts ? ["host-"] : []), ...(src.ai?.pools ? ["ai-"] : [])];
  ledger = withForecasts(mergeRows(ledger, fresh, now, { replace }), now);
  if (save) {
    try {
      writeCapacity(ledger, file);
    } catch {}
  }
  return ledger;
}

/** The ledger row a finished job drew on, and how many of its units: Boat plan h, Colab CU, GCP $. */
export function debitFor(place, receipt = {}) {
  const p = String(place || "").split(":")[0];
  if (p === "boat" && receipt.planH > 0) return { match: (r) => r.id === "boat-plan", units: receipt.planH };
  if (p === "colab" && receipt.cu > 0) return { match: (r) => r.id === "colab-cu", units: receipt.cu };
  if (p === "gcp" && receipt.usd > 0) return { match: (r) => r.provider === "gcp" && r.remaining > 0, units: receipt.usd, soonestFirst: true };
  return null;
}

/** A job's end: take its units off the row it drew on (only when the ledger already has that row). Never throws. */
export function debitCapacity(place, receipt, { file = capacityFile(), now = Date.now() } = {}) {
  try {
    const d = debitFor(place, receipt);
    if (!d || !existsSync(file)) return false;
    const ledger = readCapacity(file);
    let rows = ledger.rows.filter(d.match);
    if (!rows.length) return false;
    if (d.soonestFirst) rows = rows.sort((a, b) => (Date.parse(a.expiresAt) || Infinity) - (Date.parse(b.expiresAt) || Infinity));
    let left = d.units;
    for (const r of rows) {
      const take = Math.min(r.remaining ?? 0, left);
      r.remaining = r2((r.remaining ?? 0) - take);
      r.debitedAt = iso(now);
      left -= take;
      if (left <= 0) break;
    }
    writeCapacity(withForecasts({ ...ledger, updatedAt: iso(now) }, now), file);
    return true;
  } catch {
    return false;
  }
}

/** Upsert manual rows (plan dates, credit grants nobody's API reports). Each needs an id; asOf defaults to now. */
export function setManualRows(rows, { file = capacityFile(), now = Date.now() } = {}) {
  const ledger = readCapacity(file);
  const byId = new Map(ledger.rows.map((r) => [r.id, r]));
  for (const r of rows) {
    if (!r?.id) throw new Error("each row needs an id");
    if (r.kind && !KINDS.includes(r.kind)) throw new Error(`kind must be one of ${KINDS.join(", ")}`);
    byId.set(r.id, { ...(byId.get(r.id) ?? {}), ...r, manual: true, asOf: r.asOf ?? iso(now) });
  }
  const out = withForecasts({ ...ledger, updatedAt: iso(now), rows: [...byId.values()] }, now);
  writeCapacity(out, file);
  return out;
}

/** A console read of the GCP credit: kept as an anchor so the next read can show what the inventory did not meter. */
export function recordGcpAnchor({ usd, asOf, meteredSincePrev = null }, { file = capacityFile(), now = Date.now() } = {}) {
  const ledger = readCapacity(file);
  const anchors = [...(ledger.gcp?.anchors ?? []).filter((a) => a.asOf !== asOf), { usd, asOf, meteredSincePrev: r2(meteredSincePrev) }].sort((a, b) => Date.parse(a.asOf) - Date.parse(b.asOf)).slice(-12);
  const out = { ...ledger, updatedAt: iso(now), gcp: { ...ledger.gcp, anchors } };
  writeCapacity(out, file);
  return out;
}

// --- Lines --------------------------------------------------------------------------------------------------------

/** "Jan 7", or "Dec 7 2027" when it is not this year. */
export const day = (ms, now = Date.now()) => {
  const d = new Date(ms);
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", ...(d.getUTCFullYear() !== new Date(now).getUTCFullYear() ? { year: "numeric" } : {}), timeZone: "UTC" }).replace(",", "");
};
const usd = (n) => (n == null ? "?" : `$${Number(n).toFixed(2)}`);
const num = (n, d = 1) => (n == null ? "?" : Number(n).toFixed(Math.abs(n) >= 100 ? 0 : d));
const PROVIDER_NAMES = { boat: "Boat", colab: "Colab", gcp: "GCP", cloudflare: "Cloudflare", ovh: "OVH" };
export const rowName = (r) => (r.id.startsWith("host-") ? `${r.alias} (${r.label ?? r.provider})` : r.id.startsWith("ai-") ? r.provider : r.id);

/** "Use it or lose it" lines: what lapses at the current pace, plus bills running over. */
export function warnings(ledger, now = Date.now()) {
  const W = [];
  for (const r of ledger.rows) {
    const lapse = forecastLapse(r, now);
    const end = deadlineOf(r);
    if (r.kind === "flat") {
      if (r.idlePaid && lapse > 0) W.push(`${rowName(r)}: paid until ${day(end)} and idle: not enrolled in the pool, ${Math.round(lapse)} paid days lapse (cancelled; check it before enrolling)`);
      continue;
    }
    if (r.kind === "tokens") {
      if (lapse >= 25 && r.expiresAt) W.push(`${rowName(r)}: ~${Math.round(lapse)}% of this ${r.unit.replace(/^% of /, "")} lapses at its reset ${day(Date.parse(r.expiresAt))} at its current pace`);
      continue;
    }
    if (r.id === "cloudflare-do-rows" && r.overUsd > 0) {
      const top = Object.entries(r.byScript ?? {})[0];
      W.push(`Cloudflare: ~$${r.overUsd.toFixed(2)} Durable Object rows overage this cycle${top ? `; ${top[0]} read ${top[1]} B of them` : ""}`);
      continue;
    }
    if (r.provider === "gcp" && r.balance) {
      if (r.balance.status !== "ok") {
        W.push(officialCreditSummary(r.balance, now));
        continue;
      }
      if (r.balance.realSpendUsd > 0) {
        W.push(`GCP: credit is $${Number(r.balance.remainingUsd ?? 0).toFixed(2)} and $${r.balance.realSpendUsd.toFixed(2)} real money has been billed past credit (new GCP starts refused)`);
        continue;
      }
    }
    if (lapse > 0 && end != null) {
      const days = Math.max(0, (end - now) / DAY);
      const need = days > 0 ? r.remaining / days : null;
      const pace = paceOf(r);
      const name = PROVIDER_NAMES[r.provider] ?? r.provider;
      const pool = r.accountBurnPerDay != null && r.burnPerDay7d != null && Math.abs(r.accountBurnPerDay - r.burnPerDay7d) > 0.5 ? ` (pool jobs alone ${num(r.burnPerDay7d)}/day)` : "";
      W.push(`${name}: ~${num(lapse, 0)} ${r.unit} lapse ${day(end)} at current pace: ${num(pace)} ${r.unit}/day${pool} against ${num(need)} needed`);
    }
  }
  return W;
}

/** The `compute credits` table. */
export function creditLines(ledger, now = Date.now()) {
  if (!ledger.rows.length) return ["No capacity ledger yet: `compute credits` (without --fast) reads every plan it can reach."];
  const L = [];
  const head = ["row", "left", "lapses/renews", "pace/day", "lapse fcst", "$/unit", "source, as of"];
  const rows = [head];
  for (const r of [...ledger.rows].sort((a, b) => (a.provider ?? "").localeCompare(b.provider ?? "") || a.id.localeCompare(b.id))) {
    const end = deadlineOf(r);
    const when = r.cancelAt ? `ends ${day(Date.parse(r.cancelAt))}` : end != null ? `${r.kind === "tokens" ? "resets" : "lapses"} ${day(end)}` : r.renewsAt ? `renews ${day(Date.parse(r.renewsAt))}` : "-";
    const pace = r.accountBurnPerDay != null ? `${num(r.accountBurnPerDay)}${r.burnPerDay7d != null ? ` (pool ${num(r.burnPerDay7d)})` : ""}` : r.burnPerDay7d != null ? `${num(r.burnPerDay7d)} (pool)` : "-";
    const left = r.remaining == null ? "unknown" : `${num(r.remaining)}${r.granted != null && r.kind !== "tokens" ? `/${num(r.granted)}` : ""} ${r.unit}`;
    const lapse = forecastLapse(r, now);
    const age = r.asOf ? `${String(r.source ?? "").slice(0, 40)}, ${r.asOf.slice(5, 16).replace("T", " ")}` : String(r.source ?? "");
    rows.push([rowName(r), left, when, pace, lapse > 0 ? num(lapse) : "0", r.cashPerUnit != null ? `$${r.cashPerUnit < 0.1 ? r.cashPerUnit.toFixed(3) : r.cashPerUnit.toFixed(2)}` : "-", age]);
  }
  const w = head.map((_, c) => Math.max(...rows.map((r) => String(r[c]).length)));
  for (const r of rows) L.push(r.map((cell, c) => (c === r.length - 1 ? cell : String(cell).padEnd(w[c]))).join("  ").trimEnd());
  const g = ledger.rows.find((r) => r.provider === "gcp" && r.balance)?.balance;
  if (g) L.push("", ...gcpBalanceLines(g, now));
  const colab = ledger.rows.find((r) => r.id === "colab-cu");
  if (colab?.expiresNote) L.push(`Colab: ${colab.expiresNote}`);
  const W = warnings(ledger, now);
  L.push("", W.length ? "Use it or lose it:" : "Use it or lose it: nothing lapses at the current pace");
  for (const x of W) L.push(`  ${x}`);
  return L;
}

/** GCP's official credit balance from the customize hub, with reading age; never guesses unseen spend. */
export function gcpBalanceLines(g, now = Date.now()) {
  if (!g) return [];
  return [officialCreditSummary(g, now)];
}

/** One line for `compute status`: the biggest use-it-or-lose-it items. */
export function capacityStatusLine(ledger, now = Date.now()) {
  const W = warnings(ledger, now);
  if (!ledger.rows.length) return "Credits: no capacity ledger yet (`compute credits` reads every plan)";
  return W.length ? `Use it or lose it: ${W.slice(0, 3).join(" | ")}${W.length > 3 ? ` | +${W.length - 3} more (compute credits)` : ""}` : "Use it or lose it: nothing lapses at the current pace (compute credits)";
}
