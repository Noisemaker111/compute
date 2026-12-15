// `compute catalog`: the server catalog (hosting offers vs the current server) from the CLI — list with filters, import a JSON
// file, add one offer from flags or --json, remove by id. The hub (compute-fleet/worker/index.ts, /api/catalog) validates and
// stores; the dashboard's Servers tab (compute-fleet/src/components/ServerCatalogView.tsx) shows the same list.
import { readFileSync } from "node:fs";
import { hubConfigFile, importCatalog, listCatalog, loadHubConfig, putOffer, removeOffer } from "./hub.mjs";

const STRING_FLAGS = { provider: "provider", plan: "plan", kind: "kind", region: "region", city: "city", cpu: "cpu", storage: "storage", bandwidth: "bandwidth", stock: "stock", url: "url", notes: "notes", term: "billingTerm", checked: "checkedAt", id: "id" };
const NUMBER_FLAGS = { ping: "pingMs", cores: "cores", threads: "threads", ghz: "boostGhz", boost: "boostGhz", ram: "ramGb", monthly: "monthlyUsd", setup: "setupUsd" };
const BOOL_FLAGS = { nvme: ["nvme", true], ecc: ["ramEcc", true], current: ["isCurrent", true], "ping-estimated": ["pingMeasured", false] };
export const CATALOG_SORTS = ["monthly", "ping", "ram", "boost"];
const VERBS = { list: "list", import: "import", add: "add", remove: "remove", rm: "remove", delete: "remove" };

/**
 * Argument handling, pure. Returns { verb: "list", filters, sort, json } | { verb: "import", file, replace } |
 * { verb: "add", offer } | { verb: "remove", id }. Throws a plain message on a bad flag; the hub validates the offer itself.
 */
export function parseCatalogArgs(args) {
  const verb = VERBS[args[0]] ?? "list";
  const rest = VERBS[args[0]] ? args.slice(1) : args;
  if (verb === "import") {
    const file = rest.find((a) => !a.startsWith("--"));
    if (!file) throw new Error("name the JSON file: compute catalog import offers.json [--replace]");
    return { verb, file, replace: rest.includes("--replace") };
  }
  if (verb === "remove") {
    const id = rest.find((a) => !a.startsWith("--"));
    if (!id) throw new Error("name the offer id: compute catalog remove <id> (ids are in compute catalog --json)");
    return { verb, id };
  }
  if (verb === "add") {
    const offer = {};
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (!a.startsWith("--")) throw new Error(`unexpected "${a}"; every value needs its flag, e.g. --plan "${a}"`);
      const name = a.slice(2);
      if (name === "json") {
        let parsed;
        try {
          parsed = JSON.parse(rest[++i] ?? "");
        } catch {}
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("--json needs an offer as a JSON object");
        Object.assign(offer, parsed);
      } else if (name === "tags") {
        offer.tags = String(rest[++i] ?? "").split(",").map((t) => t.trim()).filter(Boolean);
      } else if (BOOL_FLAGS[name]) {
        const [field, value] = BOOL_FLAGS[name];
        offer[field] = value;
      } else if (STRING_FLAGS[name] || NUMBER_FLAGS[name]) {
        const v = rest[++i];
        if (v === undefined || v.startsWith("--")) throw new Error(`--${name} needs a value`);
        if (NUMBER_FLAGS[name]) {
          const n = Number(v);
          if (v.trim() === "" || !Number.isFinite(n)) throw new Error(`--${name} must be a number, not "${v}"`);
          offer[NUMBER_FLAGS[name]] = n;
        } else offer[STRING_FLAGS[name]] = v;
      } else throw new Error(`unknown flag --${name}`);
    }
    if (!Object.keys(offer).length) throw new Error("give the offer as flags (--provider .. --plan .. --monthly ..) or --json '{...}'");
    return { verb, offer };
  }
  const filters = { kinds: [], nvme: false, inStock: false, maxPing: null };
  let sort = "monthly";
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--bare-metal") filters.kinds.push("bare-metal");
    else if (a === "--dedicated") filters.kinds.push("dedicated-vcpu");
    else if (a === "--gpu") filters.kinds.push("gpu");
    else if (a === "--nvme") filters.nvme = true;
    else if (a === "--in-stock") filters.inStock = true;
    else if (a === "--max-ping") {
      const n = Number(rest[++i]);
      if (!Number.isFinite(n) || n < 0) throw new Error("--max-ping needs a number of ms");
      filters.maxPing = n;
    } else if (a === "--sort") {
      sort = rest[++i];
      if (!CATALOG_SORTS.includes(sort)) throw new Error(`--sort takes ${CATALOG_SORTS.join(", ")}`);
    } else if (a !== "--json") throw new Error(`unknown "${a}"; use list, import, add or remove`);
  }
  return { verb, filters, sort, json: rest.includes("--json") };
}

/** Same rules as the dashboard's chips: kind flags are either-or; in stock counts the current server; no ping fails --max-ping. */
export function filterCatalog(offers, { kinds = [], nvme = false, inStock = false, maxPing = null } = {}) {
  return offers.filter(
    (o) =>
      (!kinds.length || kinds.includes(o.kind)) &&
      (!nvme || o.nvme) &&
      (!inStock || o.stock === "in-stock" || o.stock === "current") &&
      (maxPing == null || (o.pingMs != null && o.pingMs <= maxPing)),
  );
}

/** The current server on top, then cheapest (or lowest ping / most RAM / highest boost); missing values last. */
export function sortCatalogOffers(offers, sort = "monthly") {
  const val = { monthly: (o) => o.monthlyUsd, ping: (o) => o.pingMs, ram: (o) => (o.ramGb == null ? null : -o.ramGb), boost: (o) => (o.boostGhz == null ? null : -o.boostGhz) }[sort];
  return [...offers].sort((a, b) => {
    if (Boolean(a.isCurrent) !== Boolean(b.isCurrent)) return a.isCurrent ? -1 : 1;
    const va = val(a);
    const vb = val(b);
    if (va == null || vb == null) return va == null && vb == null ? a.monthlyUsd - b.monthlyUsd : va == null ? 1 : -1;
    return va - vb || a.monthlyUsd - b.monthlyUsd || String(a.id).localeCompare(String(b.id));
  });
}

const KIND = { "bare-metal": "metal", "dedicated-vcpu": "dedicated", "shared-vps": "shared", gpu: "gpu" };
const STOCK = { current: "CURRENT", "in-stock": "in stock", "hdd-only": "HDD only", "out-of-stock": "sold out", watching: "watching" };
const money = (n) => (Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2)}`);
const clip = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));

/** Aligned comparison table: one row per offer, monthly difference vs the current server (even when filtered out), then a footer. */
export function catalogLines(offers, total = offers.length, current = offers.find((o) => o.isCurrent) ?? null) {
  if (!offers.length) return [total ? `No offer matches these filters (${total} in the catalog).` : "The catalog is empty. Add one: compute catalog add ... or compute catalog import <file.json>"];
  const cur = current;
  const rows = offers.map((o) => [
    `${o.isCurrent ? "* " : "  "}${clip(`${o.provider} ${o.plan}`, 34)}`,
    KIND[o.kind] ?? o.kind,
    clip(o.city, 16),
    o.pingMs == null ? "-" : `${o.pingMeasured === false ? "~" : ""}${Math.round(o.pingMs)} ms`,
    clip(o.cpu, 26),
    `${o.cores}c/${o.threads}t`,
    o.boostGhz == null ? "-" : `${o.boostGhz} GHz`,
    `${o.ramGb} GB${o.ramEcc ? " ECC" : ""}`,
    `${clip(o.storage, 22)}${o.nvme ? "" : " !"}`,
    `${money(o.monthlyUsd)}/mo`,
    o.setupUsd ? `+${money(o.setupUsd)}` : "$0",
    cur && !o.isCurrent ? `${o.monthlyUsd >= cur.monthlyUsd ? "+" : "-"}${money(Math.abs(o.monthlyUsd - cur.monthlyUsd))}` : "",
    STOCK[o.stock] ?? o.stock,
  ]);
  const head = ["  Provider & plan", "Kind", "City", "Ping", "CPU", "C/T", "Boost", "RAM", "Disk", "Monthly", "Setup", "vs now", "Stock"];
  const right = new Set([3, 6, 7, 9, 10, 11]);
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const fmt = (r) => r.map((c, i) => (right.has(i) ? c.padStart(widths[i]) : c.padEnd(widths[i]))).join("  ").trimEnd();
  const notes = [offers.length === total ? `${total} offers` : `${offers.length} of ${total} offers`];
  if (cur) notes.push(`* = current server (${cur.provider} ${cur.plan}, ${money(cur.monthlyUsd)}/mo)`);
  if (rows.some((r) => r[8].endsWith(" !"))) notes.push("! = no NVMe");
  return [fmt(head), ...rows.map(fmt), notes.join("; ")];
}

/** Reads an import file: a list of offers or { offers, replace? }. */
export function readImportFile(file) {
  const raw = JSON.parse(readFileSync(file, "utf8"));
  const offers = Array.isArray(raw) ? raw : raw?.offers;
  if (!Array.isArray(offers)) throw new Error(`${file} needs a list of offers or { "offers": [...] }`);
  return { offers, replace: !Array.isArray(raw) && raw?.replace === true };
}

export async function catalogCommand(args) {
  let parsed;
  let file = null;
  try {
    parsed = parseCatalogArgs(args);
    if (parsed.verb === "import") file = readImportFile(parsed.file);
  } catch (e) {
    console.error(`compute catalog: ${e.message}`);
    return 2;
  }
  const cfg = loadHubConfig();
  if (!cfg) {
    console.error(`compute catalog: no fleet hub configured (${hubConfigFile()} missing)`);
    return 1;
  }
  try {
    if (parsed.verb === "import") {
      const r = await importCatalog(cfg, file.offers, parsed.replace || file.replace);
      console.log(`Imported ${r.imported} (${r.added} new, ${r.updated} updated${r.removed ? `, ${r.removed} removed` : ""}); ${r.total} in the catalog.`);
    } else if (parsed.verb === "add") {
      const r = await putOffer(cfg, parsed.offer);
      console.log(`${r.created ? "Added" : "Updated"} ${r.offer.provider} ${r.offer.plan} (id ${r.offer.id}).`);
    } else if (parsed.verb === "remove") {
      const r = await removeOffer(cfg, parsed.id);
      console.log(`Deleted ${r.deleted}; ${r.total} left.`);
    } else {
      const all = await listCatalog(cfg);
      const shown = sortCatalogOffers(filterCatalog(all, parsed.filters), parsed.sort);
      if (parsed.json) console.log(JSON.stringify({ offers: shown, total: all.length }, null, 2));
      else for (const l of catalogLines(shown, all.length, all.find((o) => o.isCurrent) ?? null)) console.log(l);
    }
    return 0;
  } catch (e) {
    // A missing id answers 404 "No offer <id>"; any other 404 means the hub predates /api/catalog.
    if (/HTTP 404/.test(e.message) && !/No offer/.test(e.message)) {
      console.error("compute catalog: this hub is older than the server catalog; deploy compute-fleet first");
      return 1;
    }
    console.error(`compute catalog: ${e.message.replace(/^hub \S+: /, "")}`);
    return 1;
  }
}
