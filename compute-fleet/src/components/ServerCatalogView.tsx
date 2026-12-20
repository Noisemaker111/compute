// Servers tab (admin only): every hosting offer we researched, compared against the owner's current VPS. One-click shortlists
// (≤$45 month-to-month, ≤$75 bare metal), filter chips (incl. month-to-month, ECC), a max-price select, search, sortable
// columns; rows grouped into current / ready to order / not ready (folded). Table at >=768px, stacked cards on phones.
// Data: GET/POST/PATCH/DELETE /api/catalog on the hub (FleetHub, compute-fleet/worker/index.ts); `compute catalog` is the CLI.

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { cloneElement, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  offerSlug,
  SERVER_OFFER_KINDS,
  SERVER_OFFER_REGIONS,
  SERVER_OFFER_STOCKS,
  type CatalogResponse,
  type ServerOffer,
  type ServerOfferKind,
  type ServerOfferRegion,
  type ServerOfferStock,
} from "../../shared/types";

// ── Pure helpers (ServerCatalogView.test.ts) ─────────────────────────────────

export const KIND_LABEL: Record<ServerOfferKind, string> = {
  "bare-metal": "Bare metal",
  "dedicated-vcpu": "Dedicated vCPU",
  "shared-vps": "Shared VPS",
  gpu: "GPU",
};
export const REGION_LABEL: Record<ServerOfferRegion, string> = {
  "us-east": "US East",
  "us-central": "US Central",
  "canada-east": "Canada East",
  "us-west": "US West",
  europe: "Europe",
};
export const STOCK_LABEL: Record<ServerOfferStock, string> = {
  current: "Current",
  "in-stock": "In stock",
  "hdd-only": "HDD only",
  "out-of-stock": "Out of stock",
  watching: "Watching",
};
const STOCK_CLASS: Record<ServerOfferStock, string> = {
  current: "bg-blue-50 text-blue-800 border-blue-200",
  "in-stock": "bg-green-50 text-green-800 border-green-200",
  "hdd-only": "bg-amber-50 text-amber-800 border-amber-200",
  "out-of-stock": "bg-red-50 text-red-700 border-red-200",
  watching: "bg-white text-slate-600 border-slate-300",
};

export type FilterKey = "bare-metal" | "dedicated-vcpu" | "near" | "nvme" | "in-stock" | "month-to-month" | "ecc";
export const FILTERS: { key: FilterKey; label: string }[] = [
  { key: "bare-metal", label: "Bare metal" },
  { key: "dedicated-vcpu", label: "Dedicated vCPU" },
  { key: "near", label: "Low latency (≤30 ms)" },
  { key: "nvme", label: "NVMe only" },
  { key: "in-stock", label: "In stock now" },
  { key: "month-to-month", label: "Month-to-month" },
  { key: "ecc", label: "ECC RAM" },
];
export const NEAR_MS = 30;
/** Monthly price caps in the "Max $" select; null is "Any price". */
export const PRICE_CAPS = [45, 75, 100] as const;

/** Everything the filter row controls besides search and sort. */
export interface CatalogFilters {
  chips: ReadonlySet<FilterKey>;
  maxMonthly: number | null;
}
export const NO_FILTERS: CatalogFilters = { chips: new Set(), maxMonthly: null };

export type PresetKey = "all" | "under-45-m2m" | "under-75-bare-metal";
/** One-click shortlists. "All servers" is the reset; the others set the price cap and chips exactly. */
export const PRESETS: { key: PresetKey; label: string; filters: CatalogFilters }[] = [
  { key: "all", label: "All servers", filters: NO_FILTERS },
  { key: "under-45-m2m", label: "≤$45 · Month-to-month", filters: { chips: new Set(["month-to-month", "in-stock"]), maxMonthly: 45 } },
  { key: "under-75-bare-metal", label: "≤$75 · Bare metal", filters: { chips: new Set(["bare-metal", "nvme", "in-stock"]), maxMonthly: 75 } },
];
/** The preset the filters exactly match, or null once any chip or the cap differs. */
export function activePreset(f: CatalogFilters): PresetKey | null {
  const same = (a: ReadonlySet<FilterKey>, b: ReadonlySet<FilterKey>) => a.size === b.size && [...a].every((k) => b.has(k));
  return PRESETS.find((p) => p.filters.maxMonthly === f.maxMonthly && same(p.filters.chips, f.chips))?.key ?? null;
}

/**
 * Months the billing term locks you into, or null for month-to-month. The term is free text from the catalog
 * ("monthly", "monthly (daily also offered)", "12-month", "12-month commitment", "24 months", "annual").
 */
export function commitmentMonths(term: string | undefined): number | null {
  const t = (term ?? "").toLowerCase();
  const m = /(\d+)\s*-?\s*(?:months?|mo)\b/.exec(t);
  if (m) return Number(m[1]) > 1 ? Number(m[1]) : null;
  if (/\b(annual|annually|yearly|1[- ]?year|one year)\b/.test(t)) return 12;
  const y = /(\d+)\s*-?\s*years?\b/.exec(t);
  if (y) return Number(y[1]) * 12;
  return null;
}

export type SortKey = "monthly" | "year" | "ping" | "ram" | "boost" | "perCore" | "perGb";
export const SORTS: { key: SortKey; label: string; desc: boolean }[] = [
  { key: "monthly", label: "Monthly $", desc: false },
  { key: "year", label: "12-mo total", desc: false },
  { key: "ping", label: "Ping", desc: false },
  { key: "ram", label: "RAM", desc: true },
  { key: "boost", label: "Boost GHz", desc: true },
  { key: "perCore", label: "$ per core", desc: false },
  { key: "perGb", label: "$ per GB RAM", desc: false },
];

/** First year's cost: 12 months plus setup. */
export const yearTotal = (o: ServerOffer) => o.monthlyUsd * 12 + o.setupUsd;
export const perCore = (o: ServerOffer) => o.monthlyUsd / Math.max(1, o.cores);
export const perGb = (o: ServerOffer) => o.monthlyUsd / Math.max(0.5, o.ramGb);

function sortValue(o: ServerOffer, key: SortKey): number | null {
  switch (key) {
    case "monthly":
      return o.monthlyUsd;
    case "year":
      return yearTotal(o);
    case "ping":
      return o.pingMs;
    case "ram":
      return o.ramGb;
    case "boost":
      return o.boostGhz;
    case "perCore":
      return perCore(o);
    case "perGb":
      return perGb(o);
  }
}

/**
 * Kind chips are either-or between themselves; every other chip and the price cap narrow further. Search matches provider,
 * plan, CPU, city, tags. The cap is on the monthly price (setup fees show on the row).
 */
export function filterOffers(offers: ServerOffer[], filters: ReadonlySet<FilterKey>, search: string, maxMonthly: number | null = null): ServerOffer[] {
  const kinds = (["bare-metal", "dedicated-vcpu"] as const).filter((k) => filters.has(k));
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  return offers.filter((o) => {
    if (kinds.length && !kinds.includes(o.kind as (typeof kinds)[number])) return false;
    if (maxMonthly != null && o.monthlyUsd > maxMonthly) return false;
    if (filters.has("near") && (o.pingMs == null || o.pingMs > NEAR_MS)) return false;
    if (filters.has("nvme") && !o.nvme) return false;
    if (filters.has("in-stock") && o.stock !== "in-stock" && o.stock !== "current") return false;
    if (filters.has("month-to-month") && commitmentMonths(o.billingTerm) != null) return false;
    if (filters.has("ecc") && o.ramEcc !== true) return false;
    if (words.length) {
      const hay = [o.provider, o.plan, o.cpu, o.city, REGION_LABEL[o.region], KIND_LABEL[o.kind], ...o.tags].join(" ").toLowerCase();
      if (!words.every((w) => hay.includes(w))) return false;
    }
    return true;
  });
}

/** Sorted copy; offers missing the value (no ping, no boost) always go last; ties fall back to monthly price, then id. */
export function sortOffers(offers: ServerOffer[], key: SortKey, desc: boolean): ServerOffer[] {
  return [...offers].sort((a, b) => {
    const va = sortValue(a, key);
    const vb = sortValue(b, key);
    if (va == null && vb == null) return a.monthlyUsd - b.monthlyUsd || a.id.localeCompare(b.id);
    if (va == null) return 1;
    if (vb == null) return -1;
    return (desc ? vb - va : va - vb) || a.monthlyUsd - b.monthlyUsd || a.id.localeCompare(b.id);
  });
}

export interface OfferGroups {
  /** The server we pay for now, pinned first whatever the sort. */
  current: ServerOffer[];
  /** In stock: orderable today, in the chosen sort. */
  ready: ServerOffer[];
  /** HDD only, out of stock or watching: kept for reference, folded by default. */
  later: ServerOffer[];
}

/** Splits an already-sorted list into the three sections the table shows, keeping the order inside each. */
export function groupOffers(sorted: ServerOffer[]): OfferGroups {
  const g: OfferGroups = { current: [], ready: [], later: [] };
  for (const o of sorted) {
    if (o.isCurrent || o.stock === "current") g.current.push(o);
    else if (o.stock === "in-stock") g.ready.push(o);
    else g.later.push(o);
  }
  return g;
}

/** "2 HDD only, 5 out of stock and 7 watching": only the stock states present, in a fixed order. */
export function laterSummary(later: ServerOffer[]): string {
  const parts = (["hdd-only", "out-of-stock", "watching"] as const)
    .map((s) => [s, later.filter((o) => o.stock === s).length] as const)
    .filter(([, n]) => n > 0)
    .map(([s, n]) => `${n} ${s === "hdd-only" ? "HDD only" : STOCK_LABEL[s].toLowerCase()}`);
  return parts.length <= 1 ? (parts[0] ?? "") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

/** The later section opens by itself only when nothing in the view is ready to order; a click overrides that until the filters change. */
export function laterOpen(groups: OfferGroups, override: boolean | null): boolean {
  return override ?? groups.ready.length === 0;
}

export function pingTone(ms: number | null): "near" | "mid" | "far" | "none" {
  if (ms == null) return "none";
  if (ms <= NEAR_MS) return "near";
  if (ms <= 75) return "mid";
  return "far";
}
const PING_CLASS = {
  near: "bg-green-50 text-green-800 border-green-200",
  mid: "bg-amber-50 text-amber-800 border-amber-200",
  far: "bg-white text-slate-600 border-slate-300",
  none: "bg-white text-slate-400 border-slate-200",
};

/** "$44", "$46.50", "$0.31" — whole dollars stay whole. */
export function usd(n: number): string {
  const whole = Math.abs(n - Math.round(n)) < 0.005;
  return `${n < 0 ? "-" : ""}$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: whole ? 0 : 2 })}`;
}
/** Signed difference vs the current server: "+$14/mo", "-$5/mo", "same price". */
export function usdDelta(n: number): string {
  if (Math.abs(n) < 0.005) return "same price";
  return `${n > 0 ? "+" : "-"}${usd(Math.abs(n))}/mo`;
}
export function msDelta(n: number): string {
  if (n === 0) return "same ping";
  return `${n > 0 ? "+" : "-"}${Math.abs(Math.round(n))} ms`;
}
export function pingText(o: Pick<ServerOffer, "pingMs" | "pingMeasured">): string {
  if (o.pingMs == null) return "No ping";
  return `${o.pingMeasured === false ? "~" : ""}${Math.round(o.pingMs)} ms`;
}
const gb = (n: number) => `${Number.isInteger(n) ? n : n.toFixed(1)} GB`;

export interface CatalogSummary {
  current: ServerOffer | null;
  bestPing: ServerOffer | null;
  cheapestNvmeBareMetal: ServerOffer | null;
  bestBoost: ServerOffer | null;
}

/** The strip at the top: the owner's current server and the best of the filtered set (not counting the current one). */
export function catalogSummary(all: ServerOffer[], shown: ServerOffer[]): CatalogSummary {
  const others = shown.filter((o) => !o.isCurrent);
  const best = (list: ServerOffer[], v: (o: ServerOffer) => number | null, desc = false) =>
    list.reduce<ServerOffer | null>((acc, o) => {
      const x = v(o);
      if (x == null) return acc;
      const y = acc ? v(acc) : null;
      return y == null || (desc ? x > y : x < y) ? o : acc;
    }, null);
  return {
    current: all.find((o) => o.isCurrent) ?? null,
    bestPing: best(others, (o) => o.pingMs),
    cheapestNvmeBareMetal: best(others.filter((o) => o.kind === "bare-metal" && o.nvme), (o) => o.monthlyUsd),
    bestBoost: best(others, (o) => o.boostGhz, true),
  };
}

// ── Form ────────────────────────────────────────────────────────────────────

export interface OfferForm {
  provider: string;
  plan: string;
  kind: ServerOfferKind;
  region: ServerOfferRegion;
  city: string;
  pingMs: string;
  pingMeasured: boolean;
  cpu: string;
  cores: string;
  threads: string;
  boostGhz: string;
  ramGb: string;
  ramEcc: boolean;
  storage: string;
  nvme: boolean;
  bandwidth: string;
  monthlyUsd: string;
  setupUsd: string;
  billingTerm: string;
  stock: ServerOfferStock;
  url: string;
  notes: string;
  tags: string;
  checkedAt: string;
}

export function emptyForm(todayIso = new Date().toISOString()): OfferForm {
  return {
    provider: "", plan: "", kind: "bare-metal", region: "us-central", city: "", pingMs: "", pingMeasured: true, cpu: "", cores: "",
    threads: "", boostGhz: "", ramGb: "", ramEcc: false, storage: "", nvme: true, bandwidth: "", monthlyUsd: "", setupUsd: "0",
    billingTerm: "", stock: "in-stock", url: "https://", notes: "", tags: "", checkedAt: todayIso.slice(0, 10),
  };
}

export function offerToForm(o: ServerOffer): OfferForm {
  const s = (n: number | null) => (n == null ? "" : String(n));
  return {
    provider: o.provider, plan: o.plan, kind: o.kind, region: o.region, city: o.city, pingMs: s(o.pingMs), pingMeasured: o.pingMeasured !== false,
    cpu: o.cpu, cores: s(o.cores), threads: s(o.threads), boostGhz: s(o.boostGhz), ramGb: s(o.ramGb), ramEcc: o.ramEcc === true,
    storage: o.storage, nvme: o.nvme, bandwidth: o.bandwidth, monthlyUsd: s(o.monthlyUsd), setupUsd: s(o.setupUsd),
    billingTerm: o.billingTerm ?? "", stock: o.stock, url: o.url, notes: o.notes, tags: o.tags.join(", "), checkedAt: o.checkedAt.slice(0, 10),
  };
}

/** The JSON the hub validates (shared normalizeServerOffer): blank numbers become null/missing, tags split on commas. */
export function formToBody(f: OfferForm): Record<string, unknown> {
  const n = (v: string) => (v.trim() === "" ? null : Number(v));
  const body: Record<string, unknown> = {
    provider: f.provider.trim(), plan: f.plan.trim(), kind: f.kind, region: f.region, city: f.city.trim(), pingMs: n(f.pingMs),
    pingMeasured: f.pingMeasured, cpu: f.cpu.trim(), cores: n(f.cores), threads: n(f.threads) ?? n(f.cores), boostGhz: n(f.boostGhz),
    ramGb: n(f.ramGb), ramEcc: f.ramEcc, storage: f.storage.trim(), nvme: f.nvme, bandwidth: f.bandwidth.trim(), monthlyUsd: n(f.monthlyUsd),
    setupUsd: n(f.setupUsd) ?? 0, stock: f.stock, url: f.url.trim(), notes: f.notes.trim(),
    tags: f.tags.split(",").map((t) => t.trim()).filter(Boolean), checkedAt: f.checkedAt,
    // null clears a saved term on edit; the hub drops it on add.
    billingTerm: f.billingTerm.trim() || null,
  };
  return body;
}

// ── Data hook (App.tsx) ──────────────────────────────────────────────────────

export function catalogQueryKey(token: string) {
  return ["catalog", token] as const;
}

/** Catalog query + saves. Every save puts the hub's answer straight into the cache; other tabs get it over the dashboard socket. */
export function useServerCatalog(args: { enabled: boolean; token: string; authHeaders: (json?: boolean) => Record<string, string>; toast: (msg: string) => void }) {
  const qc = useQueryClient();
  const key = catalogQueryKey(args.token);
  const query = useQuery<CatalogResponse, Error>({
    queryKey: key,
    enabled: args.enabled,
    queryFn: async () => {
      const res = await fetch("/api/catalog", { headers: args.authHeaders() });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    },
  });
  const send = async (url: string, method: string, body?: unknown) => {
    const res = await fetch(url, { method, headers: args.authHeaders(body !== undefined), body: body === undefined ? undefined : JSON.stringify(body) });
    const json = (await res.json().catch(() => ({}))) as { error?: string; offer?: ServerOffer };
    if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
    return json;
  };
  const refresh = () => qc.invalidateQueries({ queryKey: key });
  const save = useMutation({
    mutationFn: ({ id, body }: { id: string | null; body: Record<string, unknown> }) =>
      id ? send(`/api/catalog/${encodeURIComponent(id)}`, "PATCH", body) : send("/api/catalog", "POST", body),
    onSuccess: (_r, v) => {
      refresh();
      args.toast(v.id ? "Server saved" : "Server added");
    },
  });
  const patch = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Partial<ServerOffer> }) => send(`/api/catalog/${encodeURIComponent(id)}`, "PATCH", body),
    onMutate: ({ id, body }) => {
      const prev = qc.getQueryData<CatalogResponse>(key);
      if (prev) qc.setQueryData<CatalogResponse>(key, { offers: prev.offers.map((o) => (o.id === id ? { ...o, ...body } : o)) });
      return { prev };
    },
    onSuccess: () => {
      refresh();
      args.toast("Stock updated");
    },
    onError: (err, _v, ctx) => {
      if (ctx?.prev) qc.setQueryData(key, ctx.prev);
      args.toast(`Could not save (${err.message})`);
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => send(`/api/catalog/${encodeURIComponent(id)}`, "DELETE"),
    onSuccess: () => {
      refresh();
      args.toast("Server deleted");
    },
    onError: (err) => args.toast(`Could not delete (${err.message})`),
  });
  return { query, save, patch, remove };
}
export type ServerCatalog = ReturnType<typeof useServerCatalog>;

// ── View ────────────────────────────────────────────────────────────────────

function Pill({ className, children }: { className: string; children: React.ReactNode }) {
  return <span className={`inline-flex items-center px-1.5 py-0.5 text-[10px] font-semibold rounded-none border whitespace-nowrap ${className}`}>{children}</span>;
}

function ExternalLink({ href, label }: { href: string; label: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={`Open ${label} on the provider's site`}
      title="Open the provider's page"
      className="inline-flex items-center text-slate-400 hover:text-slate-900"
    >
      <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
        <path d="M9 3h4v4M13 3 7.5 8.5M12 9.5V13H3V4h3.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </a>
  );
}

function StockSelect({ offer, onChange, disabled }: { offer: ServerOffer; onChange: (s: ServerOfferStock) => void; disabled: boolean }) {
  return (
    <select
      aria-label={`Stock for ${offer.provider} ${offer.plan}`}
      value={offer.stock}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value as ServerOfferStock)}
      className={`px-1.5 py-0.5 text-xs font-medium rounded-none border cursor-pointer focus:outline-none focus:border-[#d9480f] ${STOCK_CLASS[offer.stock]}`}
    >
      {SERVER_OFFER_STOCKS.map((s) => (
        <option key={s} value={s}>
          {STOCK_LABEL[s]}
        </option>
      ))}
    </select>
  );
}

function PingBadge({ offer }: { offer: ServerOffer }) {
  const tone = pingTone(offer.pingMs);
  return (
    <span
      title={offer.pingMs == null ? "Not measured yet" : offer.pingMeasured === false ? "Estimated from distance, not measured" : "Measured round trip"}
      className={`inline-flex items-center px-1.5 py-0.5 font-mono text-xs font-semibold rounded-none border tabular-nums whitespace-nowrap ${PING_CLASS[tone]}`}
    >
      {pingText(offer)}
    </span>
  );
}

function Delta({ text, good }: { text: string; good: boolean | null }) {
  return <span className={`text-[11px] tabular-nums whitespace-nowrap ${good == null ? "text-slate-400" : good ? "text-green-700" : "text-slate-500"}`}>{text}</span>;
}

function Details({ o }: { o: ServerOffer }) {
  const rows: [string, string][] = [
    ["Bandwidth", o.bandwidth || "Not listed"],
    ["Billing", o.billingTerm || "Monthly"],
    ["Checked", o.checkedAt.slice(0, 10)],
    ["Per core", `${usd(perCore(o))}/mo`],
    ["Per GB RAM", `${usd(perGb(o))}/mo`],
    ["12-mo total", usd(yearTotal(o))],
  ];
  return (
    <div className="space-y-2 text-xs text-slate-600">
      {o.notes && <p className="text-sm text-slate-700 whitespace-pre-line">{o.notes}</p>}
      <dl className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-x-4 gap-y-1">
        {rows.map(([k, v]) => (
          <div key={k} className="min-w-0">
            <dt className="text-slate-400">{k}</dt>
            <dd className="text-slate-700 tabular-nums break-words">{v}</dd>
          </div>
        ))}
      </dl>
      {o.tags.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {o.tags.map((t) => (
            <span key={t} className="px-1.5 py-0.5 text-[11px] rounded bg-slate-100 text-slate-600">
              {t}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function RowActions({ o, onEdit, onDelete, confirming, setConfirming }: { o: ServerOffer; onEdit: () => void; onDelete: () => void; confirming: boolean; setConfirming: (v: boolean) => void }) {
  if (confirming) {
    return (
      <div className="flex items-center gap-2 text-xs">
        <button type="button" onClick={onDelete} className="px-2 py-1 font-medium text-white bg-red-600 rounded hover:bg-red-700 cursor-pointer">
          Delete
        </button>
        <button type="button" onClick={() => setConfirming(false)} className="text-slate-500 hover:text-slate-900 cursor-pointer">
          Keep
        </button>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-3 text-xs">
      <button type="button" onClick={onEdit} aria-label={`Edit ${o.provider} ${o.plan}`} className="font-medium text-slate-600 hover:text-slate-900 cursor-pointer">
        Edit
      </button>
      <button type="button" onClick={() => setConfirming(true)} aria-label={`Delete ${o.provider} ${o.plan}`} className="text-slate-400 hover:text-red-700 cursor-pointer">
        Delete
      </button>
    </div>
  );
}

function SummaryStrip({ s, shownCount, total }: { s: CatalogSummary; shownCount: number; total: number }) {
  const c = s.current;
  const tile = (label: string, o: ServerOffer | null, value: (o: ServerOffer) => string, delta?: (o: ServerOffer) => string) => (
    <div className="min-w-0 px-3 py-2.5">
      <div className="text-xs text-slate-500">{label}</div>
      {o ? (
        <>
          <div className="text-lg font-semibold text-slate-900 tabular-nums leading-tight">{value(o)}</div>
          <div className="text-xs text-slate-600 truncate">
            {o.provider} {o.plan}
            {delta && c ? <span className="text-slate-400 tabular-nums"> · {delta(o)}</span> : null}
          </div>
        </>
      ) : (
        <div className="text-sm text-slate-400 mt-1">None in this view</div>
      )}
    </div>
  );
  return (
    <div className="border-t border-b border-[#e1e4eb] bg-white">
      <div className="py-2 border-b border-[#e1e4eb] flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className="text-xs font-semibold text-[#d9480f]">Current server</span>
        {c ? (
          <span className="text-sm text-slate-900 tabular-nums min-w-0">
            <span className="font-semibold">
              {c.provider} {c.plan}
            </span>
            <span className="text-slate-600">
              {" "}
              · {usd(c.monthlyUsd)}/mo · {pingText(c)} · {c.cores} {c.kind === "shared-vps" ? "shared vCPU" : c.kind === "dedicated-vcpu" ? "dedicated vCPU" : "cores"} · {gb(c.ramGb)}
            </span>
          </span>
        ) : (
          <span className="text-sm text-slate-500">None marked yet. Edit a server and tick “This is my current server”.</span>
        )}
        <span className="ml-auto text-xs text-slate-500 tabular-nums">
          {shownCount === total ? `${total} servers` : `${shownCount} of ${total} shown`}
        </span>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-3 divide-y sm:divide-y-0 sm:divide-x divide-slate-100">
        {tile("Best ping", s.bestPing, (o) => pingText(o), (o) => (c?.pingMs != null && o.pingMs != null ? `${msDelta(o.pingMs - c.pingMs)} vs now` : "no current ping"))}
        {tile("Cheapest NVMe bare metal", s.cheapestNvmeBareMetal, (o) => `${usd(o.monthlyUsd)}/mo`, (o) => `${usdDelta(o.monthlyUsd - c!.monthlyUsd)} vs now`)}
        {tile("Fastest single thread", s.bestBoost, (o) => `${o.boostGhz} GHz`, (o) => (o.cpu.length > 28 ? `${o.cpu.slice(0, 27)}…` : o.cpu))}
      </div>
    </div>
  );
}

interface ViewProps {
  catalog: ServerCatalog;
}

/** Contract badge for offers that lock you in ("12-mo term"); month-to-month shows nothing. */
function TermPill({ o }: { o: ServerOffer }) {
  const months = commitmentMonths(o.billingTerm);
  if (months == null) return null;
  return (
    <Pill className="bg-amber-50 text-amber-800 border-amber-200">
      <span title={o.billingTerm}>{months}-mo term</span>
    </Pill>
  );
}

function EccPill({ o }: { o: ServerOffer }) {
  return o.ramEcc ? <Pill className="bg-emerald-50 text-emerald-800 border-emerald-200">ECC</Pill> : null;
}

function DiskPill({ o }: { o: ServerOffer }) {
  return o.nvme ? null : <Pill className={STOCK_CLASS["hdd-only"]}>{/hdd/i.test(o.storage) ? "HDD" : "No NVMe"}</Pill>;
}

interface RowProps {
  o: ServerOffer;
  current: ServerOffer | null;
  isOpen: boolean;
  toggleOpen: () => void;
  setStock: (s: ServerOfferStock) => void;
  stockBusy: boolean;
  onEdit: () => void;
  onDelete: () => void;
  confirming: boolean;
  setConfirming: (v: boolean) => void;
}

function deltas(o: ServerOffer, current: ServerOffer | null) {
  const price = current && !o.isCurrent ? usdDelta(o.monthlyUsd - current.monthlyUsd) : null;
  const priceGood = current ? (o.monthlyUsd < current.monthlyUsd ? true : o.monthlyUsd === current.monthlyUsd ? null : false) : null;
  const ping = current?.pingMs != null && o.pingMs != null && !o.isCurrent ? msDelta(o.pingMs - current.pingMs) : null;
  const pingGood = current?.pingMs != null && o.pingMs != null ? o.pingMs < current.pingMs : null;
  return { price, priceGood, ping, pingGood };
}

/** Desktop and tablet: one tbody per offer so its details row folds under it. */
function OfferRow({ o, current, isOpen, toggleOpen, setStock, stockBusy, onEdit, onDelete, confirming, setConfirming }: RowProps) {
  const d = deltas(o, current);
  return (
    <tbody data-offer={o.id} className={`border-b border-slate-100 ${o.isCurrent ? "bg-blue-50/40" : ""}`}>
      <tr className="align-top">
        <td className="pl-3 pr-2 py-2.5 min-w-0">
          <div className="flex items-start gap-1.5">
            <button
              type="button"
              onClick={toggleOpen}
              aria-expanded={isOpen}
              aria-label={`${isOpen ? "Hide" : "Show"} details for ${o.provider} ${o.plan}`}
              className="mt-0.5 w-4 text-slate-400 hover:text-slate-900 cursor-pointer"
            >
              <span aria-hidden="true">{isOpen ? "▾" : "▸"}</span>
            </button>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="font-semibold text-slate-900 break-words">{o.plan}</span>
                <ExternalLink href={o.url} label={`${o.provider} ${o.plan}`} />
              </div>
              <div className="text-xs text-slate-500">{o.provider}</div>
              <div className="mt-1 flex flex-wrap gap-1">
                <Pill className="bg-slate-50 text-slate-700 border-slate-200">{KIND_LABEL[o.kind]}</Pill>
                {o.isCurrent && o.stock !== "current" && <Pill className={STOCK_CLASS.current}>Current</Pill>}
              </div>
            </div>
          </div>
        </td>
        <td className="px-2 py-2.5">
          <div className="text-slate-900">{o.city}</div>
          <div className="text-xs text-slate-500">{REGION_LABEL[o.region]}</div>
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            <PingBadge offer={o} />
            {d.ping && <Delta text={d.ping} good={d.pingGood} />}
          </div>
        </td>
        <td className="px-2 py-2.5">
          <div className="text-slate-900 break-words">{o.cpu}</div>
          <div className="text-xs text-slate-500 tabular-nums">
            {o.cores}c/{o.threads}t
            {o.boostGhz != null && (
              <>
                {" · "}
                <span className={o.boostGhz >= 5 ? "font-semibold text-slate-900" : ""}>{o.boostGhz} GHz</span>
              </>
            )}
          </div>
        </td>
        <td className="px-2 py-2.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-slate-900 tabular-nums">{gb(o.ramGb)}</span>
            <EccPill o={o} />
          </div>
          <div className="text-xs text-slate-500 break-words">{o.storage}</div>
          {!o.nvme && (
            <div className="mt-1">
              <DiskPill o={o} />
            </div>
          )}
        </td>
        <td className="px-2 py-2.5 text-right tabular-nums">
          <div className="font-semibold text-slate-900">{usd(o.monthlyUsd)}/mo</div>
          <div className="text-xs text-slate-500">{o.setupUsd > 0 ? `+${usd(o.setupUsd)} setup` : "$0 setup"}</div>
          {o.setupUsd > 0 && <div className="text-[11px] text-slate-400">{usd(yearTotal(o) / 12)}/mo over 12 mo</div>}
          {d.price && <Delta text={d.price} good={d.priceGood} />}
          {commitmentMonths(o.billingTerm) != null && (
            <div className="mt-1">
              <TermPill o={o} />
            </div>
          )}
        </td>
        <td className="px-2 py-2.5">
          <StockSelect offer={o} onChange={setStock} disabled={stockBusy} />
        </td>
        <td className="pl-2 pr-3 py-2.5">
          <RowActions o={o} onEdit={onEdit} onDelete={onDelete} confirming={confirming} setConfirming={setConfirming} />
        </td>
      </tr>
      {isOpen && (
        <tr>
          <td colSpan={7} className="pl-9 pr-3 pb-3">
            <Details o={o} />
          </td>
        </tr>
      )}
    </tbody>
  );
}

/** Phones: one stacked card per offer, every key number on two lines. */
function OfferCard({ o, current, isOpen, toggleOpen, setStock, stockBusy, onEdit, onDelete, confirming, setConfirming }: RowProps) {
  const d = deltas(o, current);
  return (
    <li data-offer={o.id} className={`border-t border-[#e1e4eb] py-2.5 ${o.isCurrent ? "border-l-2 border-l-[#d9480f] pl-2.5 bg-[#fde9e0]/25" : "bg-white"}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <span className="font-semibold text-slate-900 break-words">{o.plan}</span>
            <ExternalLink href={o.url} label={`${o.provider} ${o.plan}`} />
          </div>
          <div className="text-xs text-slate-500">
            {o.provider} · {KIND_LABEL[o.kind]}
          </div>
        </div>
        <div className="text-right tabular-nums shrink-0">
          <div className="font-semibold text-slate-900">{usd(o.monthlyUsd)}/mo</div>
          <div className="text-[11px] text-slate-500">{o.setupUsd > 0 ? `+${usd(o.setupUsd)} setup` : "$0 setup"}</div>
          {d.price && <Delta text={d.price} good={d.priceGood} />}
          {commitmentMonths(o.billingTerm) != null && (
            <div className="mt-0.5">
              <TermPill o={o} />
            </div>
          )}
        </div>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-600">
        <PingBadge offer={o} />
        {d.ping && <Delta text={d.ping} good={d.pingGood} />}
        <span>{o.city}</span>
      </div>
      <div className="mt-1.5 text-xs text-slate-700 tabular-nums break-words">
        {o.cpu} · {o.cores}c/{o.threads}t{o.boostGhz != null ? ` · ${o.boostGhz} GHz` : ""}
      </div>
      <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-slate-700 tabular-nums break-words">
        <span>{gb(o.ramGb)}</span>
        <EccPill o={o} />
        <span className="min-w-0 break-words">· {o.storage}</span>
        <DiskPill o={o} />
      </div>
      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <StockSelect offer={o} onChange={setStock} disabled={stockBusy} />
          {o.isCurrent && o.stock !== "current" && <Pill className={STOCK_CLASS.current}>Current</Pill>}
          <button type="button" onClick={toggleOpen} aria-expanded={isOpen} className="text-xs text-slate-500 hover:text-slate-900 cursor-pointer">
            {isOpen ? "Less" : "More"}
          </button>
        </div>
        <RowActions o={o} onEdit={onEdit} onDelete={onDelete} confirming={confirming} setConfirming={setConfirming} />
      </div>
      {isOpen && (
        <div className="mt-3 pt-3 border-t border-slate-100">
          <Details o={o} />
        </div>
      )}
    </li>
  );
}

const CHIP = "px-2 py-0.5 text-xs font-medium rounded-none border cursor-pointer";
const CHIP_ON = "bg-[#d9480f] text-white border-[#d9480f]";
const CHIP_OFF = "bg-white text-[#353942] border-[#c8cdd8] hover:text-[#14161a] hover:border-[#14161a]";

export function ServerCatalogView({ catalog }: ViewProps) {
  const offers = catalog.query.data?.offers ?? [];
  const [filters, setFiltersRaw] = useState<CatalogFilters>(NO_FILTERS);
  const [search, setSearchRaw] = useState("");
  const [sortKey, setSortKey] = useState<SortKey>("monthly");
  const [desc, setDesc] = useState(false);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [editing, setEditing] = useState<ServerOffer | "new" | null>(null);
  // null = automatic (open only when nothing is ready to order); a click pins it until the filters or search change.
  const [laterOverride, setLaterOverride] = useState<boolean | null>(null);

  const setFilters = (next: CatalogFilters) => {
    setFiltersRaw(next);
    setLaterOverride(null);
  };
  const setSearch = (s: string) => {
    setSearchRaw(s);
    setLaterOverride(null);
  };

  const shown = useMemo(
    () => sortOffers(filterOffers(offers, filters.chips, search, filters.maxMonthly), sortKey, desc),
    [offers, filters, search, sortKey, desc],
  );
  const groups = useMemo(() => groupOffers(shown), [shown]);
  const summary = useMemo(() => catalogSummary(offers, shown), [offers, shown]);
  const current = summary.current;
  const preset = activePreset(filters);
  const showLater = laterOpen(groups, laterOverride);

  const toggleFilter = (k: FilterKey) => {
    const chips = new Set(filters.chips);
    if (chips.has(k)) chips.delete(k);
    else chips.add(k);
    setFilters({ ...filters, chips });
  };
  const chooseSort = (k: SortKey) => {
    if (k === sortKey) setDesc((d) => !d);
    else {
      setSortKey(k);
      setDesc(SORTS.find((s) => s.key === k)!.desc);
    }
  };
  const toggleOpen = (id: string) =>
    setOpen((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const rowProps = (o: ServerOffer): RowProps => ({
    o,
    current,
    isOpen: open.has(o.id),
    toggleOpen: () => toggleOpen(o.id),
    setStock: (stock) => catalog.patch.mutate({ id: o.id, body: { stock } }),
    stockBusy: catalog.patch.isPending,
    onEdit: () => setEditing(o),
    onDelete: () => {
      setConfirmId(null);
      catalog.remove.mutate(o.id);
    },
    confirming: confirmId === o.id,
    setConfirming: (v) => setConfirmId(v ? o.id : null),
  });

  const sortHeader = (k: SortKey, label: string) => (
    <button
      type="button"
      onClick={() => chooseSort(k)}
      aria-label={`Sort by ${label}`}
      className={`inline-flex items-center gap-0.5 font-medium cursor-pointer hover:text-slate-900 ${sortKey === k ? "text-slate-900" : "text-slate-500"}`}
    >
      {label}
      <span aria-hidden="true" className="text-[10px] w-2">
        {sortKey === k ? (desc ? "▼" : "▲") : ""}
      </span>
    </button>
  );
  const ariaSort = (k: SortKey) => (sortKey === k ? (desc ? "descending" : "ascending") : "none");

  const laterLabel = `${showLater ? "Hide" : "Show"} ${groups.later.length} not ready to order`;
  const laterToggle = (
    <button
      type="button"
      onClick={() => setLaterOverride(!showLater)}
      aria-expanded={showLater}
      className="flex w-full flex-wrap items-baseline gap-x-2 gap-y-0.5 text-left cursor-pointer group"
    >
      <span className="text-xs font-semibold text-slate-700 group-hover:text-slate-900">
        <span aria-hidden="true" className="inline-block w-3 text-slate-400">
          {showLater ? "▾" : "▸"}
        </span>
        {laterLabel}
      </span>
      <span className="text-xs font-normal text-slate-500">{laterSummary(groups.later)}</span>
    </button>
  );
  const sectionHead = (label: string, count: number, note?: string) => (
    <span className="flex flex-wrap items-baseline gap-x-2">
      <span className="text-xs font-semibold text-slate-700">{label}</span>
      <span className="text-xs font-normal text-slate-500 tabular-nums">{count}</span>
      {note && <span className="text-xs font-normal text-slate-500">{note}</span>}
    </span>
  );
  const readyNote = groups.ready.length === 0 ? "Nothing in stock matches these filters." : undefined;
  const groupRow = (content: React.ReactNode, key: string) => (
    <tbody key={key}>
      <tr className="border-b border-slate-200 bg-slate-50/70">
        <th scope="colgroup" colSpan={7} className="pl-3 pr-3 py-1.5 text-left font-normal">
          {content}
        </th>
      </tr>
    </tbody>
  );

  return (
    <section aria-labelledby="servers-heading" className="voltage-section space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="min-w-0">
          <h2 id="servers-heading" className="font-display text-sm font-bold text-[#14161a]">
            Servers
          </h2>
          <p className="text-[11px] text-[#585e6c] mt-0.5">Hosting offers we checked, next to the server we pay for now.</p>
        </div>
        <button
          type="button"
          onClick={() => setEditing("new")}
          className="px-2.5 py-1 text-xs font-semibold bg-[#d9480f] text-white rounded-none hover:bg-[#b63a0a] cursor-pointer"
        >
          + Add server
        </button>
      </div>

      {catalog.query.error && (
        <div className="p-2.5 text-xs text-[#c81e1e] bg-[#fde8e8] border-l-2 border-[#c81e1e] rounded-none">Could not load servers ({catalog.query.error.message}).</div>
      )}
      {catalog.query.isLoading && <p className="text-sm text-[#585e6c]">Loading servers…</p>}

      {catalog.query.data && (
        <>
          <SummaryStrip s={summary} shownCount={shown.length} total={offers.length} />

          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Shortlists">
              {PRESETS.map((p) => (
                <button
                  key={p.key}
                  type="button"
                  aria-pressed={preset === p.key}
                  onClick={() => setFilters(p.filters)}
                  className={`px-2.5 py-1 text-xs font-semibold rounded-none border cursor-pointer ${preset === p.key ? CHIP_ON : "bg-white text-[#353942] border-[#c8cdd8] hover:text-[#14161a] hover:border-[#14161a]"}`}
                >
                  {p.label}
                </button>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Filters">
              {FILTERS.map((f) => (
                <button key={f.key} type="button" aria-pressed={filters.chips.has(f.key)} onClick={() => toggleFilter(f.key)} className={`${CHIP} ${filters.chips.has(f.key) ? CHIP_ON : CHIP_OFF}`}>
                  {f.label}
                </button>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search provider, CPU, city, tag"
                aria-label="Search servers"
                className="flex-1 min-w-0 basis-48 px-2.5 py-1 text-xs bg-white border border-[#c8cdd8] rounded-none focus:outline-none focus:border-[#d9480f]"
              />
              <select
                value={filters.maxMonthly ?? ""}
                onChange={(e) => setFilters({ ...filters, maxMonthly: e.target.value === "" ? null : Number(e.target.value) })}
                aria-label="Maximum monthly price"
                className={`px-2 py-1 text-xs bg-white border rounded-none cursor-pointer ${filters.maxMonthly != null ? "text-[#14161a] border-[#14161a]" : "text-[#14161a] border-[#c8cdd8]"}`}
              >
                <option value="">Any price</option>
                {PRICE_CAPS.map((c) => (
                  <option key={c} value={c}>
                    ≤${c}/mo
                  </option>
                ))}
              </select>
              <label className="flex items-center gap-1.5 text-xs text-[#585e6c]">
                Sort
                <select
                  value={sortKey}
                  onChange={(e) => {
                    const k = e.target.value as SortKey;
                    setSortKey(k);
                    setDesc(SORTS.find((s) => s.key === k)!.desc);
                  }}
                  aria-label="Sort servers by"
                  className="px-2 py-1 text-xs text-[#14161a] bg-white border border-[#c8cdd8] rounded-none cursor-pointer"
                >
                  {SORTS.map((s) => (
                    <option key={s.key} value={s.key}>
                      {s.label}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                onClick={() => setDesc((d) => !d)}
                aria-label={desc ? "Sorted high to low; switch to low to high" : "Sorted low to high; switch to high to low"}
                className="px-2 py-1 text-xs font-medium text-[#353942] bg-white border border-[#c8cdd8] rounded-none hover:border-[#14161a] hover:text-[#14161a] cursor-pointer"
              >
                {desc ? "High → low" : "Low → high"}
              </button>
            </div>
          </div>

          {shown.length === 0 ? (
            <p className="py-6 text-center text-xs text-[#585e6c] border-t border-b border-dashed border-[#c8cdd8]">
              {offers.length === 0 ? "No servers yet. Add one, or run compute catalog import <file.json>." : "No server matches these filters."}
            </p>
          ) : (
            <>
              <div className="hidden md:block border-t border-b border-[#e1e4eb] bg-white overflow-x-auto">
                <table className="w-full text-sm" aria-label="Server offers">
                  <thead className="text-xs text-left border-b border-slate-200">
                    <tr>
                      <th scope="col" className="pl-3 pr-2 py-2 font-medium text-slate-500">Provider & plan</th>
                      <th scope="col" className="px-2 py-2" aria-sort={ariaSort("ping")}>{sortHeader("ping", "Location & ping")}</th>
                      <th scope="col" className="px-2 py-2" aria-sort={ariaSort("boost")}>{sortHeader("boost", "CPU")}</th>
                      <th scope="col" className="px-2 py-2" aria-sort={ariaSort("ram")}>{sortHeader("ram", "RAM & disk")}</th>
                      <th scope="col" className="px-2 py-2 text-right" aria-sort={ariaSort("monthly")}>{sortHeader("monthly", "Price")}</th>
                      <th scope="col" className="px-2 py-2 font-medium text-slate-500">Stock</th>
                      <th scope="col" className="pl-2 pr-3 py-2"><span className="sr-only">Actions</span></th>
                    </tr>
                  </thead>
                  {groups.current.length > 0 && groupRow(sectionHead("Your current server", groups.current.length, "Every delta compares to this one."), "h-current")}
                  {groups.current.map((o) => <OfferRow key={o.id} {...rowProps(o)} />)}
                  {groupRow(sectionHead("Ready to order", groups.ready.length, readyNote), "h-ready")}
                  {groups.ready.map((o) => <OfferRow key={o.id} {...rowProps(o)} />)}
                  {groups.later.length > 0 && groupRow(laterToggle, "h-later")}
                  {groups.later.length > 0 && showLater && groups.later.map((o) => <OfferRow key={o.id} {...rowProps(o)} />)}
                </table>
              </div>

              <div className="md:hidden space-y-4" aria-label="Server offers" role="region">
                {groups.current.length > 0 && (
                  <div className="space-y-2">
                    <h3>{sectionHead("Your current server", groups.current.length)}</h3>
                    <ul className="space-y-2">{groups.current.map((o) => <OfferCard key={o.id} {...rowProps(o)} />)}</ul>
                  </div>
                )}
                <div className="space-y-2">
                  <h3>{sectionHead("Ready to order", groups.ready.length, readyNote)}</h3>
                  {groups.ready.length > 0 && <ul className="space-y-2">{groups.ready.map((o) => <OfferCard key={o.id} {...rowProps(o)} />)}</ul>}
                </div>
                {groups.later.length > 0 && (
                  <div className="space-y-2">
                    <h3>{laterToggle}</h3>
                    {showLater && (
                      <ul className="space-y-2">
                        {groups.later.map((o) => <OfferCard key={o.id} {...rowProps(o)} />)}
                      </ul>
                    )}
                  </div>
                )}
              </div>
            </>
          )}
        </>
      )}

      {editing && (
        <OfferDialog
          initial={editing === "new" ? null : editing}
          existingIds={new Set(offers.map((o) => o.id))}
          saving={catalog.save.isPending}
          onClose={() => setEditing(null)}
          onSave={(id, body) =>
            catalog.save.mutateAsync({ id, body }).then(
              () => setEditing(null),
              (err: Error) => {
                throw err;
              },
            )
          }
        />
      )}
    </section>
  );
}

// ── Add / edit dialog ─────────────────────────────────────────────────────────

/** A labelled control; the label points at the control by id so a select's option text never becomes part of its name. */
function Field({ label, children, wide }: { label: string; children: React.ReactElement<{ id?: string }>; wide?: boolean }) {
  const id = useId();
  return (
    <div className={`min-w-0 ${wide ? "col-span-2" : ""}`}>
      <label htmlFor={id} className="block text-xs font-medium text-slate-600 mb-1">
        {label}
      </label>
      {cloneElement(children, { id })}
    </div>
  );
}
const INPUT = "w-full min-w-0 px-2.5 py-1.5 text-xs bg-white border border-[#c8cdd8] rounded-none focus:outline-none focus:border-[#d9480f]";

function OfferDialog({
  initial,
  existingIds,
  saving,
  onClose,
  onSave,
}: {
  initial: ServerOffer | null;
  existingIds: Set<string>;
  saving: boolean;
  onClose: () => void;
  onSave: (id: string | null, body: Record<string, unknown>) => Promise<void>;
}) {
  const [f, setF] = useState<OfferForm>(() => (initial ? offerToForm(initial) : emptyForm()));
  const [isCurrent, setIsCurrent] = useState(initial?.isCurrent === true);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    dialogRef.current?.querySelector<HTMLInputElement>("input")?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && closeRef.current();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const set = <K extends keyof OfferForm>(k: K) => (v: OfferForm[K]) => setF((cur) => ({ ...cur, [k]: v }));
  const text = (k: keyof OfferForm, props: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <input {...props} value={f[k] as string} onChange={(e) => set(k)(e.target.value as never)} className={INPUT} />
  );
  const num = (k: keyof OfferForm, step = "any") => text(k, { type: "number", inputMode: "decimal", step, min: "0" });

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const body = formToBody(f);
    body.isCurrent = isCurrent;
    if (!initial && existingIds.has(offerSlug(f.provider, f.plan))) {
      setError(`${f.provider} ${f.plan} is already in the list. Edit that one instead.`);
      return;
    }
    if (!initial && !isCurrent) delete body.isCurrent;
    try {
      await onSave(initial?.id ?? null, body);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <div className="fixed inset-0 z-40 flex items-end sm:items-center justify-center bg-slate-900/40" onClick={onClose}>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="offer-title"
        onClick={(e) => e.stopPropagation()}
        className="w-full sm:max-w-2xl max-h-[92vh] overflow-y-auto bg-white border-t-2 border-[#14161a] sm:border rounded-none p-4"
      >
        <div className="flex items-center justify-between gap-3">
          <h2 id="offer-title" className="text-lg font-semibold text-slate-900">
            {initial ? `Edit ${initial.provider} ${initial.plan}` : "Add a server"}
          </h2>
          <button type="button" onClick={onClose} className="text-sm text-slate-500 hover:text-slate-900 cursor-pointer">
            Close
          </button>
        </div>
        <form onSubmit={submit} className="mt-4 grid grid-cols-2 sm:grid-cols-4 gap-3">
          <Field label="Provider">{text("provider", { required: true, placeholder: "Hetzner" })}</Field>
          <Field label="Plan">{text("plan", { required: true, placeholder: "AX42" })}</Field>
          <Field label="Kind">
            <select value={f.kind} onChange={(e) => set("kind")(e.target.value as ServerOfferKind)} className={INPUT}>
              {SERVER_OFFER_KINDS.map((k) => (
                <option key={k} value={k}>
                  {KIND_LABEL[k]}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Stock">
            <select value={f.stock} onChange={(e) => set("stock")(e.target.value as ServerOfferStock)} className={INPUT}>
              {SERVER_OFFER_STOCKS.map((s) => (
                <option key={s} value={s}>
                  {STOCK_LABEL[s]}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Region">
            <select value={f.region} onChange={(e) => set("region")(e.target.value as ServerOfferRegion)} className={INPUT}>
              {SERVER_OFFER_REGIONS.map((r) => (
                <option key={r} value={r}>
                  {REGION_LABEL[r]}
                </option>
              ))}
            </select>
          </Field>
          <Field label="City">{text("city", { required: true, placeholder: "Chicago, IL" })}</Field>
          <Field label="Measured ping (ms)">{num("pingMs")}</Field>
          <label className="flex items-end gap-2 pb-2 text-sm text-slate-700">
            <input type="checkbox" checked={f.pingMeasured} onChange={(e) => set("pingMeasured")(e.target.checked)} />
            Ping measured
          </label>
          <Field label="CPU" wide>{text("cpu", { required: true, placeholder: "AMD Ryzen 7 7700" })}</Field>
          <Field label="Cores">{num("cores", "1")}</Field>
          <Field label="Threads">{num("threads", "1")}</Field>
          <Field label="Boost GHz">{num("boostGhz")}</Field>
          <Field label="RAM (GB)">{num("ramGb")}</Field>
          <label className="flex items-end gap-2 pb-2 text-sm text-slate-700">
            <input type="checkbox" checked={f.ramEcc} onChange={(e) => set("ramEcc")(e.target.checked)} />
            ECC RAM
          </label>
          <label className="flex items-end gap-2 pb-2 text-sm text-slate-700">
            <input type="checkbox" checked={f.nvme} onChange={(e) => set("nvme")(e.target.checked)} />
            NVMe
          </label>
          <Field label="Storage" wide>{text("storage", { required: true, placeholder: "2x 512 GB NVMe" })}</Field>
          <Field label="Bandwidth" wide>{text("bandwidth", { placeholder: "1 Gbps unmetered" })}</Field>
          <Field label="Monthly $">{num("monthlyUsd")}</Field>
          <Field label="Setup $">{num("setupUsd")}</Field>
          <Field label="Billing term">{text("billingTerm", { placeholder: "Monthly" })}</Field>
          <Field label="Checked on">{text("checkedAt", { type: "date" })}</Field>
          <Field label="Link (https://)" wide>{text("url", { required: true, type: "url" })}</Field>
          <Field label="Tags (comma separated)" wide>{text("tags", { placeholder: "build, low-latency" })}</Field>
          <div className="col-span-2 sm:col-span-4">
            <Field label="Notes">
              <textarea value={f.notes} onChange={(e) => set("notes")(e.target.value)} rows={3} className={INPUT} />
            </Field>
          </div>
          <label className="col-span-2 sm:col-span-4 flex items-center gap-2 text-sm text-slate-700">
            <input type="checkbox" checked={isCurrent} onChange={(e) => setIsCurrent(e.target.checked)} />
            This is my current server (the baseline every row compares against)
          </label>
          {error && (
            <p role="alert" className="col-span-2 sm:col-span-4 text-sm text-red-700">
              {error}
            </p>
          )}
          <div className="col-span-2 sm:col-span-4 flex justify-end gap-2 pt-1">
            <button type="button" onClick={onClose} className="px-3 py-1.5 text-sm text-slate-600 hover:text-slate-900 cursor-pointer">
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="px-4 py-1.5 text-xs font-semibold bg-[#d9480f] text-white rounded-none hover:bg-[#b63a0a] disabled:bg-[#c8cdd8] cursor-pointer"
            >
              {saving ? "Saving…" : initial ? "Save" : "Add server"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
