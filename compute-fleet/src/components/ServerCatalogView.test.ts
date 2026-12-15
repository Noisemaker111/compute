// Servers tab logic: filter chips, price cap, month-to-month and ECC filters, presets, grouping, sorting with missing values last,
// the summary strip, money/ping text, the add/edit form round trip, and the grouped markup (static render).
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { normalizeServerOffer, type ServerOffer } from "../../shared/types";
import {
  activePreset,
  catalogSummary,
  commitmentMonths,
  emptyForm,
  filterOffers,
  formToBody,
  groupOffers,
  laterOpen,
  laterSummary,
  NO_FILTERS,
  PRESETS,
  msDelta,
  offerToForm,
  perCore,
  pingText,
  pingTone,
  sortOffers,
  usd,
  usdDelta,
  yearTotal,
  ServerCatalogView,
  type FilterKey,
  type ServerCatalog,
} from "./ServerCatalogView";

const o = (id: string, p: Partial<ServerOffer>): ServerOffer => ({
  id,
  provider: "Host",
  plan: id,
  kind: "bare-metal",
  region: "us-central",
  city: "Chicago, IL",
  pingMs: 12,
  cpu: "AMD Ryzen 7 7700",
  cores: 8,
  threads: 16,
  boostGhz: 5.3,
  ramGb: 64,
  storage: "2x 1 TB NVMe",
  nvme: true,
  bandwidth: "1 Gbps",
  monthlyUsd: 80,
  setupUsd: 0,
  stock: "in-stock",
  url: "https://example.com/",
  notes: "",
  tags: [],
  checkedAt: "2026-12-09",
  ...p,
});

const current = o("vps", { provider: "Cloud-box", plan: "VPS 12", kind: "shared-vps", pingMs: 131, cores: 12, threads: 12, boostGhz: null, ramGb: 48, storage: "250 GB NVMe", monthlyUsd: 30, stock: "current", isCurrent: true });
const near = o("near", { pingMs: 22, monthlyUsd: 44, setupUsd: 30, tags: ["ark"] });
const hdd = o("hdd", { provider: "OVH", pingMs: 28, nvme: false, storage: "2x 2 TB HDD", monthlyUsd: 35, stock: "hdd-only", boostGhz: 4.5 });
const dedicated = o("ded", { kind: "dedicated-vcpu", pingMs: 60, monthlyUsd: 55, stock: "out-of-stock", cpu: "EPYC Genoa", boostGhz: 3.7, ramGb: 32 });
const far = o("far", { region: "europe", city: "Falkenstein", pingMs: null, monthlyUsd: 50, boostGhz: 5.7, ramGb: 128, stock: "watching" });
const all = [current, near, hdd, dedicated, far];
const ids = (list: ServerOffer[]) => list.map((x) => x.id);
const f = (...keys: FilterKey[]) => new Set(keys);

describe("server catalog filters", () => {
  it("All shows everything; kind chips are either-or; the other chips narrow", () => {
    expect(ids(filterOffers(all, f(), ""))).toEqual(ids(all));
    expect(ids(filterOffers(all, f("bare-metal"), ""))).toEqual(["near", "hdd", "far"]);
    expect(ids(filterOffers(all, f("bare-metal", "dedicated-vcpu"), ""))).toEqual(["near", "hdd", "ded", "far"]);
    expect(ids(filterOffers(all, f("near"), ""))).toEqual(["near", "hdd"]);
    expect(ids(filterOffers(all, f("near", "nvme"), ""))).toEqual(["near"]);
    expect(ids(filterOffers(all, f("in-stock"), ""))).toEqual(["vps", "near"]);
  });

  it("search matches every word across provider, CPU, city, region and tags", () => {
    expect(ids(filterOffers(all, f(), "ovh"))).toEqual(["hdd"]);
    expect(ids(filterOffers(all, f(), "epyc"))).toEqual(["ded"]);
    expect(ids(filterOffers(all, f(), "falkenstein"))).toEqual(["far"]);
    expect(ids(filterOffers(all, f(), "europe"))).toEqual(["far"]);
    expect(ids(filterOffers(all, f(), "ARK chicago"))).toEqual(["near"]);
    expect(ids(filterOffers(all, f(), "nothing-like-this"))).toEqual([]);
  });
});

describe("server catalog price cap, month-to-month, ECC and presets", () => {
  const ks5 = o("ks5", { provider: "OVH", plan: "KS-5", monthlyUsd: 30, setupUsd: 20, billingTerm: "monthly", ramEcc: true });
  const daily = o("daily", { monthlyUsd: 44.99, billingTerm: "monthly (daily also offered)", ramEcc: false });
  const year = o("year", { monthlyUsd: 40, billingTerm: "12-month commitment", ramEcc: true });
  const twoYear = o("two", { monthlyUsd: 35, billingTerm: "24 months" });
  const annual = o("annual", { monthlyUsd: 38, billingTerm: "Annual" });
  const pricey = o("pricey", { monthlyUsd: 45.01 });
  const vds = o("vds", { kind: "dedicated-vcpu", monthlyUsd: 39, stock: "watching", ramEcc: true });
  const list = [current, ks5, daily, year, twoYear, annual, pricey, vds, hdd];

  it("reads lock-in months from free-text billing terms; monthly and blank are month-to-month", () => {
    expect(["monthly", "Monthly", "", undefined, "monthly (daily also offered)", "1 month"].map(commitmentMonths)).toEqual([null, null, null, null, null, null]);
    expect(["12-month", "12-month commitment", "12 months", "24 months", "24-mo", "annual", "yearly", "2 years"].map(commitmentMonths)).toEqual([12, 12, 12, 24, 24, 12, 12, 24]);
  });

  it("caps the monthly price inclusive of the cap", () => {
    expect(ids(filterOffers(list, f(), "", 45))).toEqual(["vps", "ks5", "daily", "year", "two", "annual", "vds", "hdd"]);
    expect(filterOffers(list, f(), "", 45).every((x) => x.monthlyUsd <= 45)).toBe(true);
    expect(ids(filterOffers(list, f(), "", 30))).toEqual(["vps", "ks5"]);
  });

  it("month-to-month drops 12-month, 24-month and annual lock-ins; ECC keeps only ramEcc === true", () => {
    expect(ids(filterOffers(list, f("month-to-month"), ""))).toEqual(["vps", "ks5", "daily", "pricey", "vds", "hdd"]);
    expect(ids(filterOffers(list, f("ecc"), ""))).toEqual(["ks5", "year", "vds"]);
  });

  it("the ≤$45 month-to-month preset is the in-stock shortlist; ≤$75 bare metal adds NVMe; All servers resets", () => {
    const p = (k: string) => PRESETS.find((x) => x.key === k)!.filters;
    const m2m = p("under-45-m2m");
    expect(m2m.maxMonthly).toBe(45);
    expect(ids(filterOffers(list, m2m.chips, "", m2m.maxMonthly))).toEqual(["vps", "ks5", "daily"]);
    const bm = p("under-75-bare-metal");
    expect(ids(filterOffers([...list, dedicated], bm.chips, "", bm.maxMonthly))).toEqual(["ks5", "daily", "year", "two", "annual", "pricey"]);
    expect(ids(filterOffers(list, p("all").chips, "", p("all").maxMonthly))).toEqual(ids(list));
    expect(activePreset(NO_FILTERS)).toBe("all");
    expect(activePreset({ chips: new Set(["in-stock", "month-to-month"]), maxMonthly: 45 })).toBe("under-45-m2m");
    expect(activePreset({ chips: new Set(["in-stock", "month-to-month", "ecc"]), maxMonthly: 45 })).toBeNull();
    expect(activePreset({ chips: new Set(["in-stock", "month-to-month"]), maxMonthly: 75 })).toBeNull();
  });
});

describe("server catalog grouping", () => {
  it("pins current first, keeps in-stock as ready to order in sort order, folds the rest", () => {
    const g = groupOffers(sortOffers(all, "monthly", false));
    expect(ids(g.current)).toEqual(["vps"]);
    expect(ids(g.ready)).toEqual(["near"]);
    expect(ids(g.later)).toEqual(["hdd", "far", "ded"]);
    expect(laterSummary(g.later)).toBe("1 HDD only, 1 out of stock and 1 watching");
    expect(laterSummary([far])).toBe("1 watching");
    expect(laterSummary([])).toBe("");
  });

  it("an isCurrent offer marked in stock still pins as current, not ready", () => {
    const g = groupOffers([{ ...near, isCurrent: true }, hdd]);
    expect(ids(g.current)).toEqual(["near"]);
    expect(g.ready).toEqual([]);
  });

  it("the not-ready section folds while anything is ready, opens when nothing is, and a click overrides", () => {
    const some = groupOffers(all);
    const none = groupOffers([hdd, dedicated, far]);
    expect(laterOpen(some, null)).toBe(false);
    expect(laterOpen(none, null)).toBe(true);
    expect(laterOpen(some, true)).toBe(true);
    expect(laterOpen(none, false)).toBe(false);
    // Searching for only out-of-stock rows opens the section by itself.
    expect(laterOpen(groupOffers(filterOffers(all, f(), "epyc")), null)).toBe(true);
  });
});

describe("server catalog sorting", () => {
  it("sorts by monthly, 12-month total, ping, RAM, boost, $/core; missing values go last both ways", () => {
    expect(ids(sortOffers(all, "monthly", false))).toEqual(["vps", "hdd", "near", "far", "ded"]);
    expect(ids(sortOffers(all, "year", false))).toEqual(["vps", "hdd", "near", "far", "ded"]);
    expect(yearTotal(near)).toBe(558);
    expect(ids(sortOffers(all, "ping", false))).toEqual(["near", "hdd", "ded", "vps", "far"]);
    expect(ids(sortOffers(all, "ping", true))).toEqual(["vps", "ded", "hdd", "near", "far"]);
    expect(ids(sortOffers(all, "ram", true))).toEqual(["far", "hdd", "near", "vps", "ded"]);
    expect(ids(sortOffers(all, "boost", true))).toEqual(["far", "near", "hdd", "ded", "vps"]);
    expect(perCore(current)).toBe(2.5);
    expect(ids(sortOffers(all, "perCore", false))[0]).toBe("vps");
  });
});

describe("server catalog summary strip and text", () => {
  it("pins the current server and picks the best of the shown set, never the current one", () => {
    const s = catalogSummary(all, all);
    expect(s.current?.id).toBe("vps");
    expect(s.bestPing?.id).toBe("near");
    expect(s.cheapestNvmeBareMetal?.id).toBe("near");
    expect(s.bestBoost?.id).toBe("far");
    const filtered = catalogSummary(all, filterOffers(all, f("dedicated-vcpu"), ""));
    expect(filtered.current?.id).toBe("vps");
    expect(filtered.cheapestNvmeBareMetal).toBeNull();
    expect(filtered.bestPing?.id).toBe("ded");
  });

  it("formats money, deltas and ping honestly", () => {
    expect(usd(44)).toBe("$44");
    expect(usd(46.5)).toBe("$46.50");
    expect(usd(1234)).toBe("$1,234");
    expect(usdDelta(14)).toBe("+$14/mo");
    expect(usdDelta(-5.5)).toBe("-$5.50/mo");
    expect(usdDelta(0)).toBe("same price");
    expect(msDelta(-109)).toBe("-109 ms");
    expect(pingText({ pingMs: 22 })).toBe("22 ms");
    expect(pingText({ pingMs: 22, pingMeasured: false })).toBe("~22 ms");
    expect(pingText({ pingMs: null })).toBe("No ping");
    expect([22, 30, 31, 75, 76, null].map(pingTone)).toEqual(["near", "near", "mid", "mid", "far", "none"]);
  });
});

describe("server catalog form", () => {
  it("an offer survives offer -> form -> body -> hub validation unchanged", () => {
    const withTerm = { ...near, billingTerm: "12 months", ramEcc: true, pingMeasured: false };
    const r = normalizeServerOffer({ ...formToBody(offerToForm(withTerm)), id: withTerm.id });
    expect(r).toEqual({ offer: withTerm });
  });

  it("a blank new form fails validation with a plain message; blank threads use the cores count", () => {
    const blank = normalizeServerOffer(formToBody(emptyForm("2026-12-09T12:00:00Z")));
    expect(blank).toEqual({ error: "provider is required" });
    const filled = { ...emptyForm("2026-12-09T12:00:00Z"), provider: "Hetzner", plan: "AX42", city: "Falkenstein", cpu: "Ryzen 7 PRO 8700GE", cores: "8", ramGb: "64", storage: "2x 512 GB NVMe", monthlyUsd: "49", url: "https://www.hetzner.com/dedicated-rootserver/ax42" };
    const r = normalizeServerOffer(formToBody(filled));
    expect(r).toMatchObject({ offer: { id: "hetzner-ax42", threads: 8, pingMs: null, boostGhz: null, setupUsd: 0, checkedAt: "2026-12-09" } });
  });
});

describe("server catalog view markup", () => {
  const fakeCatalog = (offers: ServerOffer[]) =>
    ({
      query: { data: { offers }, error: null, isLoading: false },
      patch: { isPending: false, mutate: () => {} },
      remove: { mutate: () => {} },
      save: { isPending: false, mutateAsync: async () => ({}) },
    }) as unknown as ServerCatalog;
  const render = (offers: ServerOffer[]) => renderToStaticMarkup(createElement(ServerCatalogView, { catalog: fakeCatalog(offers) }));

  it("renders current, ready and a folded not-ready section with counts; lock-ins get a term badge, ECC a pill", () => {
    const locked = o("locked", { monthlyUsd: 40, billingTerm: "12-month commitment", ramEcc: true });
    const html = render([...all, locked]);
    expect(html).toContain("Your current server");
    expect(html).toContain("Ready to order");
    expect(html).toContain("Show 3 not ready to order");
    expect(html).toContain("1 HDD only, 1 out of stock and 1 watching");
    // Folded: the not-ready rows are not rendered at all until opened.
    expect(html).not.toContain('data-offer="hdd"');
    expect(html).toContain('data-offer="near"');
    expect(html).toContain("12-mo term");
    expect(html).toContain(">ECC<");
    expect(html).toContain("≤$45 · Month-to-month");
    expect(html).toMatch(/aria-pressed="true"[^>]*>All servers</);
  });

  it("opens the not-ready section by itself when nothing is ready to order", () => {
    const html = render([hdd, dedicated, far]);
    expect(html).toContain("Hide 3 not ready to order");
    expect(html).toContain('data-offer="hdd"');
  });
});
