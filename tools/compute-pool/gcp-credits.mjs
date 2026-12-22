// Official Google Cloud promotional credit balance from the customize hub (/api/usage/gcp-credits).
//
// The customize hub drains official Cloud Billing budget notifications from Pub/Sub (gross vs net-of-promotion budgets)
// and serves the official credit balance at http://127.0.0.1:3775/api/usage/gcp-credits. Compute NEVER guesses or
// extrapolates unseen Vertex AI / Gemini burn from an old manual console read: when the official reading is missing,
// unreachable, waiting, or stale (older than maxAgeMs), the balance is "unknown" and every GCP start is refused.
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_GCP_CREDITS_URL = "http://127.0.0.1:3775/api/usage/gcp-credits";
export const DEFAULT_GCP_CREDITS_STATE_FILE = () =>
  process.env.COMPUTE_GCP_CREDITS_STATE_FILE || path.join(os.homedir(), ".t3", "customize-hub", "gcp-credits-state.json");

/** Default maximum age of an official hub reading before it counts as stale and refuses GCP starts (24 h). */
export const GCP_CREDIT_MAX_AGE_H = 24;
export const GCP_CREDIT_MAX_AGE_MS = GCP_CREDIT_MAX_AGE_H * 3_600_000;

const r2 = (n) => Math.round(n * 100) / 100;

export function gcpCreditsUrl(cfg = null, env = process.env) {
  const fromEnv = env?.COMPUTE_GCP_CREDITS_URL?.trim();
  if (fromEnv) return fromEnv;
  const fromCfg = typeof cfg?.creditsUrl === "string" ? cfg.creditsUrl.trim() : "";
  return fromCfg || DEFAULT_GCP_CREDITS_URL;
}

export function gcpCreditMaxAgeMs(cfg = null, env = process.env) {
  const rawEnv = env?.COMPUTE_GCP_CREDIT_MAX_AGE_H;
  if (rawEnv != null && rawEnv !== "") {
    const h = Number(rawEnv);
    if (Number.isFinite(h) && h > 0) return h * 3_600_000;
  }
  const hCfg = Number(cfg?.creditMaxAgeHours);
  if (Number.isFinite(hCfg) && hCfg > 0) return hCfg * 3_600_000;
  return GCP_CREDIT_MAX_AGE_MS;
}

/** Human-readable age for a reading ("27m ago", "3h 15m ago", "2d 4h old"). */
export function formatCreditAge(ageMs) {
  if (ageMs == null || !Number.isFinite(ageMs)) return "age unknown";
  const s = Math.max(0, Math.round(ageMs / 1000));
  if (s < 90) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  if (h < 48) return remM ? `${h}h ${remM}m ago` : `${h}h ago`;
  const d = Math.floor(h / 24);
  const remH = h % 24;
  return remH ? `${d}d ${remH}h old` : `${d}d old`;
}

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

/**
 * Parse a local-time label produced by customize's gcpCreditsQuota ("8:15 PM" or "Dec 20, 1:14 AM") relative to `now`.
 * Returns epoch ms or null when unparseable.
 */
export function parseAsOfLabel(label, now = Date.now()) {
  const s = String(label || "").trim();
  if (!s) return null;
  const iso = Date.parse(s);
  if (/^\d{4}-\d{2}-\d{2}T/.test(s) && Number.isFinite(iso)) return iso;
  const ref = new Date(now);
  // "Dec 20, 1:14 AM" or "Dec 20, 2026, 1:14 AM"
  let m = /^([A-Za-z]{3})\s+(\d{1,2})(?:,\s*(\d{4}))?,?\s+(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(s);
  if (m) {
    const mon = MONTHS[m[1].toLowerCase()];
    if (mon == null) return null;
    const day = Number(m[2]);
    let year = m[3] ? Number(m[3]) : ref.getFullYear();
    let hour = Number(m[4]) % 12;
    if (m[6].toUpperCase() === "PM") hour += 12;
    const min = Number(m[5]);
    let ts = new Date(year, mon, day, hour, min, 0, 0).getTime();
    if (!m[3] && ts > now + 12 * 3_600_000) ts = new Date(year - 1, mon, day, hour, min, 0, 0).getTime();
    return Number.isFinite(ts) ? ts : null;
  }
  // Same-day "8:15 PM"
  m = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(s);
  if (m) {
    let hour = Number(m[1]) % 12;
    if (m[3].toUpperCase() === "PM") hour += 12;
    const min = Number(m[2]);
    let ts = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate(), hour, min, 0, 0).getTime();
    if (ts > now + 6 * 3_600_000) ts -= 86_400_000;
    return Number.isFinite(ts) ? ts : null;
  }
  return null;
}

/** Parse "expires Dec 7, 2027" -> "2027-12-07T00:00:00.000Z" or null. */
function parseExpiryFromLabel(label) {
  const m = /expires\s+([A-Za-z]{3})\s+(\d{1,2}),\s*(\d{4})/i.exec(String(label || ""));
  if (!m) return null;
  const mon = MONTHS[m[1].toLowerCase()];
  if (mon == null) return null;
  const d = new Date(Date.UTC(Number(m[3]), mon, Number(m[2])));
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

/**
 * Optional enrichment from the hub's own persisted Pub/Sub readings (~/.t3/customize-hub/gcp-credits-state.json)
 * ONLY after the HTTP endpoint answered 200 OK: recovers exact UTC ISO `asOf` (min of gross/net publishTime) and
 * `realSpendUsd` (net cost after credits, e.g. $7.38) when the HTTP quota shape only had a local clock string.
 */
export function readHubStateEnrichment(file = DEFAULT_GCP_CREDITS_STATE_FILE()) {
  try {
    if (!file || !existsSync(file)) return null;
    const raw = JSON.parse(readFileSync(file, "utf8"));
    const readings = Object.values(raw?.readings || {}).filter((x) => x && typeof x === "object");
    if (readings.length < 2) return null;
    const times = readings.map((r) => Date.parse(r.publishedAt)).filter(Number.isFinite);
    if (times.length < 2) return null;
    const asOfMs = Math.min(...times);
    const newestMs = Math.max(...times);
    const skewMs = newestMs - asOfMs;
    // Gross budget has higher costUsd; after-promotion budget has lower costUsd (real money spent past credits).
    const sorted = [...readings].sort((a, b) => Number(a.costUsd) - Number(b.costUsd));
    const net = sorted[0];
    const gross = sorted.at(-1);
    return {
      asOf: new Date(asOfMs).toISOString(),
      grossPublishedAt: typeof gross?.publishedAt === "string" ? gross.publishedAt : null,
      netPublishedAt: typeof net?.publishedAt === "string" ? net.publishedAt : null,
      skewMs,
      grossUsd: Number.isFinite(Number(gross?.costUsd)) ? r2(Number(gross.costUsd)) : null,
      realSpendUsd: Number.isFinite(Number(net?.costUsd)) ? r2(Number(net.costUsd)) : null,
      lastPullAt: typeof raw.lastPullAt === "string" ? raw.lastPullAt : null,
    };
  } catch {
    return null;
  }
}

function unknownReading(reason, extra = {}) {
  return {
    status: "unknown",
    remainingUsd: null,
    lastReadingUsd: extra.lastReadingUsd ?? null,
    totalUsd: extra.totalUsd ?? null,
    usedUsd: extra.usedUsd ?? null,
    realSpendUsd: extra.realSpendUsd ?? null,
    asOf: extra.asOf ?? null,
    asOfLabel: extra.asOfLabel ?? null,
    ageMs: extra.ageMs ?? null,
    stale: false,
    grants: [],
    source: extra.source || "customize hub /api/usage/gcp-credits",
    reason,
  };
}

/**
 * Parse a JSON response from the customize hub's `/api/usage/gcp-credits` endpoint.
 * Supports both structured payloads (if the hub exposes `remainingUsd` + `asOf` directly) and the standard T3
 * `HttpQuotaResponse` (`{ version: 1, accounts: [...] }`).
 */
export function parseHubGcpCredits(payload, { now = Date.now(), maxAgeMs = GCP_CREDIT_MAX_AGE_MS, enrichment = null, url = DEFAULT_GCP_CREDITS_URL } = {}) {
  const source = `customize hub ${url}`;
  if (!payload || typeof payload !== "object") {
    return unknownReading("hub returned empty or non-JSON response", { source });
  }

  // Path 1: explicit structured payload (e.g. `{ status, remainingUsd, asOf, grants, realSpendUsd }`).
  if (typeof payload.remainingUsd === "number" || payload.status === "waiting" || payload.status === "unknown") {
    if (payload.status === "waiting" || payload.status === "unknown" || !Number.isFinite(payload.remainingUsd)) {
      return unknownReading(payload.reason || "hub has no official Google billing reading yet", { source });
    }
    const asOfMs = payload.asOf ? Date.parse(payload.asOf) : NaN;
    if (!Number.isFinite(asOfMs)) {
      return unknownReading("hub reading has no valid timestamp", { source, lastReadingUsd: r2(payload.remainingUsd) });
    }
    const ageMs = Math.max(0, now - asOfMs);
    const stale = Boolean(payload.stale) || ageMs > maxAgeMs;
    const grants = Array.isArray(payload.grants)
      ? payload.grants.map((g) => ({
          id: g.id || `grant-${g.end || "unknown"}-${g.originalUsd ?? 0}`,
          name: g.name || "Google Cloud credit",
          originalUsd: Number(g.originalUsd) || 0,
          remainingUsd: r2(Math.max(0, Number(g.remainingUsd) || 0)),
          expiresAt: g.expiresAt || (g.end ? `${g.end}T00:00:00.000Z` : null),
        }))
      : [];
    const rem = r2(Math.max(0, payload.remainingUsd));
    return {
      status: stale ? "stale" : "ok",
      remainingUsd: stale ? null : rem,
      lastReadingUsd: rem,
      totalUsd: Number.isFinite(Number(payload.totalUsd)) ? r2(Number(payload.totalUsd)) : null,
      usedUsd: Number.isFinite(Number(payload.usedUsd)) ? r2(Number(payload.usedUsd)) : null,
      realSpendUsd: Number.isFinite(Number(payload.realSpendUsd)) ? r2(Number(payload.realSpendUsd)) : (enrichment?.realSpendUsd ?? null),
      asOf: new Date(asOfMs).toISOString(),
      asOfLabel: null,
      ageMs,
      stale,
      grants,
      source,
      reason: stale ? `official billing reading ($${rem.toFixed(2)}) is stale (${formatCreditAge(ageMs)}, limit ${Math.round(maxAgeMs / 3_600_000)}h)` : "official Google billing figure",
    };
  }

  // Path 2: T3 HttpQuotaResponse (`{ version: 1, accounts: [...] }`).
  if (!Array.isArray(payload.accounts) || payload.accounts.length === 0) {
    return unknownReading("hub returned no GCP credit accounts", { source });
  }
  const waiting = payload.accounts.find((a) => a?.id === "waiting");
  if (waiting) {
    return unknownReading(waiting.label || "waiting for Google's official budget update", { source });
  }

  const grants = [];
  let oldestAsOfMs = null;
  let asOfLabel = null;
  let hubFlaggedStale = false;

  for (const acc of payload.accounts) {
    const win = Array.isArray(acc?.windows) ? acc.windows.find((w) => w?.id === "balance") ?? acc.windows[0] : null;
    if (!win || typeof win.label !== "string") continue;
    // "$0 of $100 left · as of 8:15 PM" or "$89.76 of $100 left · as of Dec 20, 1:14 AM (Google has not updated it since)"
    const m = /\$([0-9,]+(?:\.[0-9]+)?)\s+of\s+\$([0-9,]+(?:\.[0-9]+)?)\s+left(?:\s*·\s*as of\s+([^(]+?))?(?:\s*\(([^)]+)\))?\s*$/i.exec(win.label.trim());
    if (!m) continue;
    const remainingUsd = r2(Number(m[1].replace(/,/g, "")));
    const originalUsd = r2(Number(m[2].replace(/,/g, "")));
    const rawWhen = m[3]?.trim() || null;
    const note = m[4]?.trim() || "";
    if (/not updated/i.test(note)) hubFlaggedStale = true;
    if (rawWhen && !asOfLabel) asOfLabel = rawWhen;
    const parsedTs = rawWhen ? parseAsOfLabel(rawWhen, now) : null;
    if (parsedTs != null) oldestAsOfMs = oldestAsOfMs == null ? parsedTs : Math.min(oldestAsOfMs, parsedTs);
    const expiresAt = parseExpiryFromLabel(acc.label) || (/^grant-(\d{4}-\d{2}-\d{2})-/.test(String(acc.id || "")) ? `${String(acc.id).slice(6, 16)}T00:00:00.000Z` : null);
    grants.push({
      id: String(acc.id || `gcp-grant-${grants.length}`),
      name: String(acc.label || "Google Cloud credit").split("·")[0].trim(),
      originalUsd,
      remainingUsd,
      expiresAt,
    });
  }

  if (!grants.length) {
    return unknownReading("hub response had no parseable GCP credit balance window", { source });
  }

  // When local hub state enrichment is available (same machine as the hub that just answered 200 OK), its UTC
  // `publishedAt` is exact and timezone-independent (unlike local-clock strings such as "8:15 PM").
  let asOfMs = oldestAsOfMs;
  if (enrichment?.asOf) {
    const enrichMs = Date.parse(enrichment.asOf);
    if (Number.isFinite(enrichMs)) asOfMs = enrichMs;
  }

  if (asOfMs == null || !Number.isFinite(asOfMs)) {
    return unknownReading("hub reading had no parseable timestamp", { source, asOfLabel });
  }

  // Never subtract a newer net reading from an older gross reading (which fabricates phantom remaining credit).
  if (enrichment?.skewMs > 5 * 60_000) {
    return unknownReading(
      `gross (${enrichment.grossPublishedAt ?? "?"}) and net (${enrichment.netPublishedAt ?? "?"}) billing readings are skewed by ${Math.round(enrichment.skewMs / 60_000)}m`,
      { source, asOf: enrichment.asOf, asOfLabel, realSpendUsd: enrichment.realSpendUsd ?? null },
    );
  }

  const realSpendUsd = enrichment?.realSpendUsd ?? null;
  const rawRemaining = r2(grants.reduce((s, g) => s + g.remainingUsd, 0));
  const totalRemaining = realSpendUsd != null && realSpendUsd > 0 ? 0 : rawRemaining;
  const totalOriginal = r2(grants.reduce((s, g) => s + g.originalUsd, 0));
  const ageMs = Math.max(0, now - asOfMs);
  const stale = hubFlaggedStale || ageMs > maxAgeMs;

  return {
    status: stale ? "stale" : "ok",
    remainingUsd: stale ? null : totalRemaining,
    lastReadingUsd: totalRemaining,
    totalUsd: totalOriginal,
    usedUsd: r2(Math.max(0, totalOriginal - totalRemaining)),
    realSpendUsd,
    asOf: new Date(asOfMs).toISOString(),
    asOfLabel,
    ageMs,
    stale,
    grants: totalRemaining === 0 ? grants.map((g) => ({ ...g, remainingUsd: 0 })) : grants,
    source,
    reason: stale
      ? `official billing reading ($${totalRemaining.toFixed(2)}) is stale (${formatCreditAge(ageMs)}, limit ${Math.round(maxAgeMs / 3_600_000)}h)`
      : realSpendUsd != null && realSpendUsd > 0
        ? `real money billed ($${realSpendUsd.toFixed(2)} past credits); $0.00 free credit left`
        : "official Google billing figure",
  };
}

/**
 * Fetch the official GCP credit reading from the customize hub (/api/usage/gcp-credits).
 * Never throws; returns `{ status: "unknown", remainingUsd: null, reason }` on any transport or parse error.
 */
export async function fetchOfficialGcpCredits({
  url,
  cfg = null,
  fetchImpl = fetch,
  now = Date.now(),
  maxAgeMs,
  stateFile = DEFAULT_GCP_CREDITS_STATE_FILE(),
  timeoutMs = 3_000,
  signal,
} = {}) {
  const targetUrl = url || gcpCreditsUrl(cfg);
  const limitMs = maxAgeMs ?? gcpCreditMaxAgeMs(cfg);
  const source = `customize hub ${targetUrl}`;
  try {
    const reqSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
    const res = await fetchImpl(targetUrl, { signal: reqSignal });
    if (!res.ok) {
      return unknownReading(`customize hub returned HTTP ${res.status}`, { source });
    }
    const payload = await res.json();
    const isDefaultLocal = /^http:\/\/(127\.0\.0\.1|localhost):3775\//i.test(targetUrl);
    const enrichment = isDefaultLocal && fetchImpl === fetch ? readHubStateEnrichment(stateFile) : null;
    return parseHubGcpCredits(payload, { now, maxAgeMs: limitMs, enrichment, url: targetUrl });
  } catch (e) {
    const msg = e?.cause?.code || e?.name === "TimeoutError" ? `timed out after ${timeoutMs} ms` : String(e?.message || e);
    return unknownReading(`cannot reach customize hub (${msg.slice(0, 120)})`, { source });
  }
}

/** One-line human summary for `compute credits`, `compute cost`, `compute gcp status`, and `door-cutover`. */
export function officialCreditSummary(official, now = Date.now()) {
  if (!official || official.status === "unknown") {
    return `GCP credit: unknown (${official?.reason || "no official billing reading"}) — new GCP starts refused`;
  }
  const age = formatCreditAge(official.ageMs ?? (official.asOf ? Math.max(0, now - Date.parse(official.asOf)) : null));
  const at = official.asOf ? `${official.asOf.slice(0, 16).replace("T", " ")}Z` : (official.asOfLabel || "?");
  if (official.status === "stale" || official.stale) {
    const last = official.lastReadingUsd != null ? `$${official.lastReadingUsd.toFixed(2)}` : "?";
    return `GCP credit: unknown (stale: last official reading ${last} at ${at}, ${age}) — new GCP starts refused`;
  }
  const realNote = official.realSpendUsd > 0 ? ` | REAL MONEY BILLED: $${official.realSpendUsd.toFixed(2)} past credit` : "";
  return `GCP credit: $${official.remainingUsd.toFixed(2)} left (official billing via customize hub, as of ${at}, ${age})${realNote}`;
}
