// hosts — durable registry of rented servers (provider, plan, $/mo, card last4, renewal/cancel dates, console + credential-file pointers) and safe cancellation.
//
//   bun tools/compute-pool/hosts.ts <subcommand> [--file <hosts.json>]      (compute host <subcommand> once wired)
//     list [--all] [--json]                      active + pending-cancel hosts (all with --all), monthly burn, pending-cancel warnings
//     show <alias|ip|hostId> [--json]            every field, credsPath [exists]/[missing] (never read), cancel steps
//     add  --alias .. --provider .. --ip .. --plan .. --monthly .. [--name --status --host-id --instance --order --region
//          --card <last4> --started YYYY-MM-DD --renewal-day N --cancel-date YYYY-MM-DD --ssh --creds --console --cancel-hint --notes]
//     set  [<alias|ip|hostId>] [same flags]      update an existing host (or create it when every required field is given)
//     mark-cancelled <alias|ip|hostId> --date YYYY-MM-DD [--note ..]
//     init [--force]                             write initialSeedHosts() when the file is new; --force re-merges the seed over it
//     cancel <alias|ip|hostId> [--apply] [--force]
//          dry run by default (record, provider steps, credsPath check). --apply refuses an "active" host without --force and
//          a "cancelled" one always. For the api-vps provider --apply signs into its console (playwright-core + Chrome, TOTP
//          from credsPath; the console and API URLs come from machines.json providers.api-vps), POSTs
//          /v1/compute/instances/<hostId>/cancel, verifies cancelDate, records it. Other providers print console + hint.
//
// File: ~/.compute-fleet/hosts.json (override: --file or COMPUTE_HOSTS_FILE), written atomically (temp + rename).
// Never stores or prints a secret: only card last4 and a credsPath pointer are kept; every line printed after the credential
// file is read passes through a redactor holding the password, TOTP secret, OTP codes, login and recovery codes.
// Exported API (used by compute migrate / compute.mjs): loadHosts, saveHosts, upsertHost, markHostCancelled,
// recordMigrationCutover, initialSeedHosts, computeTotp, runHostsCli. Tests: hosts.test.ts (no live provider, temp files only).
// Provider values in hosts.json stay as the owner wrote them; a real provider id mapped in machines.json reads as its neutral id.
import { createHmac, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
// @ts-ignore plain .mjs module
import { statePath } from "./state-dir.mjs";
// @ts-ignore plain .mjs module
import { API_PROVIDER, canonicalProvider, providerApi, providerName } from "./machines.mjs";

export const PROVIDERS = ["ovh", "api-vps", "hetzner", "gthost", "other"] as const;
export const STATUSES = ["active", "pending-cancel", "cancelled", "retired"] as const;
export type Provider = (typeof PROVIDERS)[number];
export type HostStatus = (typeof STATUSES)[number];

export interface HostRecord {
  alias: string;
  name: string;
  provider: Provider;
  status: HostStatus;
  ip: string;
  hostId: string;
  instanceName?: string;
  orderId?: string;
  plan: string;
  region: string;
  monthlyUsd: number;
  billedCardLast4?: string;
  startedAt?: string;
  renewalDay?: number;
  cancelDate?: string;
  sshHost?: string;
  fleetNodeId?: string;
  /** false closes the host to routed pool jobs (game-host.mjs), e.g. a box running live game servers; pins still run. */
  poolWork?: boolean;
  /** Roles a retiring host must keep until its exit window opens (retired-hosts.mjs). */
  holds?: string[];
  credsPath?: string;
  consoleUrl?: string;
  cancelHint?: string;
  notes?: string;
  updatedAt: string;
}

const REQUIRED_KEYS = ["alias", "name", "provider", "status", "ip", "hostId", "plan", "region", "monthlyUsd", "updatedAt"] as const;
const OPTIONAL_KEYS = [
  "instanceName", "orderId", "billedCardLast4", "startedAt", "renewalDay", "cancelDate",
  "sshHost", "fleetNodeId", "poolWork", "holds", "credsPath", "consoleUrl", "cancelHint", "notes",
] as const;
const KNOWN_KEYS = new Set<string>([...REQUIRED_KEYS, ...OPTIONAL_KEYS]);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CARD_NUMBER_RE = /\b(?:\d[ -]?){13,19}\b/;

export const DEFAULT_HOSTS_FILE = statePath("hosts.json");

/** --file wins, then COMPUTE_HOSTS_FILE, then statePath("hosts.json"). */
export function resolveHostsFile(file?: string): string {
  return file || process.env.COMPUTE_HOSTS_FILE || statePath("hosts.json");
}

export function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") || p.startsWith("~\\") ? path.join(os.homedir(), p.slice(1)) : p;
}

export function localDate(nowMs = Date.now()): string {
  const d = new Date(nowMs);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** A provider value from hosts.json or a flag as its neutral id: the owner's real id (machines.json) reads as "api-vps". */
export function neutralProvider(provider: string): Provider {
  return canonicalProvider(provider) as Provider;
}

/** Throws on a record that is malformed or could carry a secret (unknown keys, full card numbers). */
export function validateHost(rec: HostRecord): HostRecord {
  const where = `host ${JSON.stringify(rec?.alias ?? "?")}`;
  if (!rec || typeof rec !== "object") throw new Error("host record must be an object");
  for (const k of Object.keys(rec)) {
    if (!KNOWN_KEYS.has(k)) throw new Error(`${where}: unknown field "${k}" (the registry keeps pointers only, never secrets)`);
  }
  for (const k of REQUIRED_KEYS) {
    if (rec[k] === undefined || rec[k] === "") throw new Error(`${where}: missing required field "${k}"`);
  }
  if (!PROVIDERS.includes(neutralProvider(rec.provider))) throw new Error(`${where}: provider must be one of ${PROVIDERS.join("|")}`);
  if (!STATUSES.includes(rec.status)) throw new Error(`${where}: status must be one of ${STATUSES.join("|")}`);
  if (typeof rec.monthlyUsd !== "number" || !Number.isFinite(rec.monthlyUsd) || rec.monthlyUsd < 0) {
    throw new Error(`${where}: monthlyUsd must be a number >= 0`);
  }
  if (rec.billedCardLast4 !== undefined && !/^\d{4}$/.test(rec.billedCardLast4)) {
    throw new Error(`${where}: billedCardLast4 must be exactly the last 4 digits, never a full card number`);
  }
  for (const k of ["startedAt", "cancelDate"] as const) {
    if (rec[k] !== undefined && !DATE_RE.test(rec[k]!)) throw new Error(`${where}: ${k} must be YYYY-MM-DD`);
  }
  if (rec.renewalDay !== undefined && !(Number.isInteger(rec.renewalDay) && rec.renewalDay >= 1 && rec.renewalDay <= 31)) {
    throw new Error(`${where}: renewalDay must be an integer 1..31`);
  }
  if (rec.poolWork !== undefined && typeof rec.poolWork !== "boolean") throw new Error(`${where}: poolWork must be true or false`);
  for (const k of ["name", "plan", "notes", "cancelHint"] as const) {
    if (rec[k] && CARD_NUMBER_RE.test(rec[k]!)) throw new Error(`${where}: ${k} looks like it holds a card number; keep only last4 in billedCardLast4`);
  }
  return rec;
}

export function loadHosts(file?: string): HostRecord[] {
  const f = resolveHostsFile(file);
  if (!existsSync(f)) return [];
  const raw = JSON.parse(readFileSync(f, "utf8"));
  const hosts: HostRecord[] = Array.isArray(raw) ? raw : raw?.hosts;
  if (!Array.isArray(hosts)) throw new Error(`${f}: expected { "hosts": [...] }`);
  hosts.forEach(validateHost);
  return hosts;
}

/** Validates every record, rejects duplicate aliases, then writes temp + rename so a crash never leaves a half file. */
export function saveHosts(hosts: HostRecord[], file?: string): void {
  const f = resolveHostsFile(file);
  hosts.forEach(validateHost);
  const seen = new Set<string>();
  for (const h of hosts) {
    if (seen.has(h.alias)) throw new Error(`duplicate alias "${h.alias}"`);
    seen.add(h.alias);
  }
  mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  try {
    writeFileSync(tmp, JSON.stringify({ version: 1, hosts }, null, 2) + "\n");
    renameSync(tmp, f);
  } finally {
    if (existsSync(tmp)) rmSync(tmp, { force: true });
  }
}

/** Exact match on alias, then ip, then hostId, then instanceName. */
export function findHost(hosts: HostRecord[], query: string): HostRecord | undefined {
  return (
    hosts.find((h) => h.alias === query) ??
    hosts.find((h) => h.ip === query) ??
    hosts.find((h) => h.hostId === query) ??
    hosts.find((h) => h.instanceName === query)
  );
}

function definedOnly<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** Merges into the host matching record.alias, else record.ip, else record.hostId; creates it when none matches. */
export function upsertHost(record: Partial<HostRecord> & { alias: string }, file?: string, nowMs = Date.now()): HostRecord {
  const hosts = loadHosts(file);
  const idx = [
    hosts.findIndex((h) => h.alias === record.alias),
    record.ip ? hosts.findIndex((h) => h.ip === record.ip) : -1,
    record.hostId ? hosts.findIndex((h) => h.hostId === record.hostId) : -1,
  ].find((i) => i >= 0) ?? -1;
  const merged = { ...(idx >= 0 ? hosts[idx] : {}), ...definedOnly(record), updatedAt: new Date(nowMs).toISOString() } as HostRecord;
  if (idx >= 0) hosts[idx] = merged;
  else hosts.push(merged);
  saveHosts(hosts, file);
  return merged;
}

export function markHostCancelled(query: string, cancelDate: string, note?: string, file?: string, nowMs = Date.now()): HostRecord {
  if (!DATE_RE.test(cancelDate)) throw new Error("cancel date must be YYYY-MM-DD");
  const hosts = loadHosts(file);
  const h = findHost(hosts, query);
  if (!h) throw new Error(`no host matches "${query}"`);
  h.status = "cancelled";
  h.cancelDate = cancelDate;
  if (note) h.notes = h.notes ? `${h.notes}\n${note}` : note;
  h.updatedAt = new Date(nowMs).toISOString();
  saveHosts(hosts, file);
  return h;
}

export interface CutoverInput {
  fromIp: string;
  toIp: string;
  /** The ssh alias that moves to the new host (e.g. "vps"); the old host becomes `${fromAlias}-old`. */
  fromAlias: string;
  /** Alias for the new host when it should differ from fromAlias. */
  toAlias?: string;
  provider?: Provider;
  plan?: string;
  region?: string;
  monthlyUsd?: number;
  name?: string;
  hostId?: string;
}

export interface CutoverSummary {
  old: HostRecord;
  new: HostRecord;
  oldNeedsCancel: boolean;
  text: string;
}

/**
 * After `compute migrate` cutover: the old box becomes `<fromAlias>-old` ("pending-cancel", or kept "cancelled" with its date),
 * the new box becomes `toAlias ?? fromAlias` ("active"). A record already holding the old alias is renamed `<alias>@<ip>`.
 */
export function recordMigrationCutover(input: CutoverInput, file?: string, nowMs = Date.now()): CutoverSummary {
  const { fromIp, toIp, fromAlias } = input;
  if (!fromIp || !toIp || !fromAlias) throw new Error("recordMigrationCutover needs fromIp, toIp and fromAlias");
  if (fromIp === toIp) throw new Error("fromIp and toIp are the same host");
  const stamp = new Date(nowMs).toISOString();
  const oldAlias = `${fromAlias}-old`;
  const newAlias = input.toAlias || fromAlias;
  const hosts = loadHosts(file);

  let old = hosts.find((h) => h.ip === fromIp);
  if (!old) {
    old = {
      alias: oldAlias, name: `Former ${fromAlias} (${fromIp})`, provider: "other", status: "pending-cancel", ip: fromIp,
      hostId: fromIp, plan: "unknown", region: "unknown", monthlyUsd: 0, sshHost: oldAlias,
      notes: "Auto-added at migration cutover: fill in provider, plan, monthly, credsPath and cancelHint (compute host set).",
      updatedAt: stamp,
    };
    hosts.push(old);
  }
  const clashOld = hosts.find((h) => h !== old && h.alias === oldAlias);
  if (clashOld) clashOld.alias = `${clashOld.alias}@${clashOld.ip}`, (clashOld.updatedAt = stamp);
  old.alias = oldAlias;
  if (old.sshHost === fromAlias || !old.sshHost) old.sshHost = oldAlias;
  if (old.status !== "cancelled" && old.status !== "retired") old.status = "pending-cancel";
  old.updatedAt = stamp;

  let neu = hosts.find((h) => h.ip === toIp);
  const clashNew = hosts.find((h) => h !== neu && h !== old && h.alias === newAlias);
  if (clashNew) clashNew.alias = `${clashNew.alias}@${clashNew.ip}`, (clashNew.updatedAt = stamp);
  if (!neu) {
    neu = {
      alias: newAlias, name: input.name ?? `${newAlias} (${toIp})`, provider: input.provider ?? "other", status: "active",
      ip: toIp, hostId: input.hostId ?? toIp, plan: input.plan ?? "unknown", region: input.region ?? "unknown",
      monthlyUsd: input.monthlyUsd ?? 0, startedAt: localDate(nowMs), sshHost: newAlias, updatedAt: stamp,
    };
    hosts.push(neu);
  } else {
    Object.assign(neu, definedOnly({ provider: input.provider, plan: input.plan, region: input.region, monthlyUsd: input.monthlyUsd, name: input.name, hostId: input.hostId }));
    neu.alias = newAlias;
    neu.sshHost = newAlias;
    neu.status = "active";
    neu.startedAt ??= localDate(nowMs);
    neu.updatedAt = stamp;
  }
  saveHosts(hosts, file);

  const oldNeedsCancel = old.status === "pending-cancel";
  const lines = [
    `Host registry: ${neu.alias} -> ${neu.ip} (${neu.name}) is active; ${old.alias} -> ${old.ip} (${old.name}) is ${old.status}${old.cancelDate ? ` (cancelDate ${old.cancelDate})` : ""}.`,
  ];
  if (oldNeedsCancel) {
    lines.push(`Still billing: ${old.alias} costs $${old.monthlyUsd}/mo until cancelled. Next: compute host cancel ${old.alias}`);
    if (old.consoleUrl) lines.push(`  console: ${old.consoleUrl}`);
    if (old.cancelHint) lines.push(`  how:     ${old.cancelHint}`);
    if (old.credsPath) lines.push(`  login:   ${old.credsPath} ${existsSync(expandHome(old.credsPath)) ? "[exists]" : "[missing]"}`);
  }
  return { old, new: neu, oldNeedsCancel, text: lines.join("\n") };
}

/** Returns an empty initial host registry (zero hardcoded personal hosts/IPs; add servers via `compute host add`). */
export function initialSeedHosts(_nowMs = Date.now()): HostRecord[] {
  return [];
}

// ---------- TOTP (RFC 6238, SHA-1, 30 s, 6 digits) ----------

export function base32Decode(input: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = input.replace(/[\s=-]/g, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const v = alphabet.indexOf(ch);
    if (v < 0) throw new Error("TOTP secret is not valid base32");
    value = (value << 5) | v;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function computeTotp(secretBase32: string, nowMs = Date.now(), digits = 6, stepSec = 30): string {
  const counter = Math.floor(nowMs / 1000 / stepSec);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac("sha1", base32Decode(secretBase32)).update(msg).digest();
  const off = mac[mac.length - 1] & 0x0f;
  const bin = ((mac[off] & 0x7f) << 24) | (mac[off + 1] << 16) | (mac[off + 2] << 8) | mac[off + 3];
  return String(bin % 10 ** digits).padStart(digits, "0");
}

// ---------- dates ----------

/** Next billing date on/after today: renewalDay, else the day of startedAt (clamped to month length). */
export function nextRenewal(h: HostRecord, today: string): string | undefined {
  const day = h.renewalDay ?? (h.startedAt ? Number(h.startedAt.slice(8, 10)) : undefined);
  if (!day) return undefined;
  let y = Number(today.slice(0, 4));
  let m = Number(today.slice(5, 7));
  const at = () => `${y}-${pad2(m)}-${pad2(Math.min(day, new Date(Date.UTC(y, m, 0)).getUTCDate()))}`;
  for (let i = 0; i < 3 && (at() < today || (h.startedAt && at() <= h.startedAt)); i++) {
    m++;
    if (m > 12) (m = 1), y++;
  }
  return at();
}

// ---------- secrets & credential file ----------

export interface ConsoleCreds {
  login: string;
  password: string;
  totpSecret: string;
  extraSecrets: string[];
}

/** Parses `key: value` lines (site/email/password/totp_secret/recovery_codes). Values never leave this process. */
export function parseCredsFile(text: string): ConsoleCreds {
  const kv = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_ -]+?)\s*[:=]\s*(.*?)\s*$/.exec(line);
    if (m) kv.set(m[1].toLowerCase().replace(/[ -]/g, "_"), m[2]);
  }
  const pick = (...keys: string[]) => keys.map((k) => kv.get(k)).find((v) => v);
  const login = pick("email", "username", "user", "login");
  const password = pick("password", "pass");
  const totpSecret = pick("totp_secret", "totp", "otp_secret", "2fa_secret");
  if (!login || !password || !totpSecret) throw new Error("credential file needs email, password and totp_secret lines");
  const extraSecrets = (pick("recovery_codes", "recovery") ?? "").split(/[\s,;]+/).filter((s) => s.length >= 4);
  return { login, password, totpSecret, extraSecrets };
}

/** Writer that masks every registered secret (and any Bearer token) before it reaches a terminal. */
export class Redactor {
  private secrets = new Set<string>();
  add(...values: (string | undefined)[]): void {
    for (const v of values) if (v && v.length >= 4) this.secrets.add(v), v.includes(" ") && this.secrets.add(v.replace(/\s+/g, ""));
  }
  clean(text: string): string {
    let out = text.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/g, "Bearer <redacted>");
    for (const s of [...this.secrets].sort((a, b) => b.length - a.length)) out = out.split(s).join("<redacted>");
    return out;
  }
}

// ---------- API cancel (injectable seams) ----------

export interface ProviderApi {
  /** POST /v1/compute/instances/<id>/cancel with body "{}"; returns cancelDate when the response carries one. */
  cancel(instanceId: string): Promise<{ cancelDate?: string }>;
  /** GET /v1/compute/instances/<id>; returns its cancelDate ("" / undefined when not cancelled). */
  instanceCancelDate(instanceId: string): Promise<string | undefined>;
  close(): Promise<void>;
}

/** Where the provider signs in and serves its API (machines.json providers.api-vps). */
export interface ProviderEndpoints {
  api: string;
  signIn: string;
  name: string;
}

export interface SignInInput {
  endpoints: ProviderEndpoints;
  login: string;
  password: string;
  /** Fresh 6-digit code at the moment it is typed. */
  otp: () => string;
  log: (line: string) => void;
}

export type ProviderSignIn = (input: SignInInput) => Promise<ProviderApi>;

const KC = { username: "#username", password: "#password", submit: "#kc-login", otp: "#otp" };

/** playwright-core from this project, PLAYWRIGHT_CORE_PATH, the newest copy in Bun's cache, or the global npm root. */
export async function loadPlaywrightCore(): Promise<any> {
  try {
    return await import("playwright-core");
  } catch {}
  const candidates: string[] = [];
  if (process.env.PLAYWRIGHT_CORE_PATH) candidates.push(process.env.PLAYWRIGHT_CORE_PATH);
  const bunCache = process.env.BUN_INSTALL_CACHE_DIR || path.join(os.homedir(), ".bun", "install", "cache");
  if (existsSync(bunCache)) {
    const vers = readdirSync(bunCache)
      .map((d) => /^playwright-core@(\d+)\.(\d+)\.(\d+)/.exec(d))
      .filter((m): m is RegExpExecArray => !!m)
      .sort((a, b) => Number(b[1]) - Number(a[1]) || Number(b[2]) - Number(a[2]) || Number(b[3]) - Number(a[3]));
    candidates.push(...vers.map((m) => path.join(bunCache, m.input)));
  }
  candidates.push(path.join(os.homedir(), "AppData", "Roaming", "npm", "node_modules", "playwright-core"), "/usr/local/lib/node_modules/playwright-core", "/usr/lib/node_modules/playwright-core");
  for (const dir of candidates) {
    const entry = path.join(dir, "index.mjs");
    if (existsSync(entry)) {
      const mod = await import(pathToFileURL(entry).href);
      return mod.default ?? mod;
    }
  }
  throw new Error("playwright-core not found (bun add -g playwright-core, or set PLAYWRIGHT_CORE_PATH)");
}

async function apiFetch(bearer: string, method: string, url: string, body?: string): Promise<any> {
  const headers: Record<string, string> = { Authorization: `Bearer ${bearer}`, "x-request-id": randomUUID() };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(url, { method, headers, body });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${new URL(url).pathname} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

/** The registrable domain an API host belongs to ("api.example.com" -> "example.com"): the console's Bearer goes there. */
export function apiDomain(apiUrl: string): string {
  return new URL(apiUrl).hostname.split(".").slice(-2).join(".");
}

/** Real sign-in: headless Chrome through the provider console's Keycloak (login, password, TOTP), keeps the SPA's Bearer in memory only. */
export const playwrightSignIn: ProviderSignIn = async ({ endpoints, login, password, otp, log }) => {
  const domain = apiDomain(endpoints.api);
  const pw = await loadPlaywrightCore();
  const browser = await pw.chromium.launch({ channel: "chrome", headless: true }).catch(() => pw.chromium.launch({ channel: "msedge", headless: true }));
  try {
    const page = await (await browser.newContext()).newPage();
    log(`Opening ${new URL(endpoints.signIn).hostname} sign-in`);
    await page.goto(endpoints.signIn, { waitUntil: "domcontentloaded" });
    const userBox = page.locator(`${KC.username}, input[name="username"], input[type="email"]`).first();
    await userBox.waitFor({ state: "visible" });
    await userBox.fill(login);
    const pwBox = page.locator(`${KC.password}, input[name="password"], input[type="password"]`).first();
    if (!(await pwBox.isVisible())) await userBox.press("Enter");
    await pwBox.waitFor({ state: "visible" });
    await pwBox.fill(password);
    // The console's Keycloak theme hides #kc-login; Enter submits cleanly on both themes.
    await pwBox.press("Enter");
    log("Entering the 2FA code");
    // The console renders 6 split inputs (#otp-1..#otp-6) with a hidden #otp backing field; support both split and single visible #otp.
    const splitLast = page.locator("#otp-6");
    const singleOtp = page.locator(`${KC.otp}:not([type="hidden"])`);
    await Promise.race([splitLast.waitFor({ state: "visible" }), singleOtp.waitFor({ state: "visible" })]);
    const code = otp();
    if (await splitLast.isVisible()) {
      for (let i = 1; i <= 6; i++) await page.locator(`#otp-${i}`).fill(code[i - 1]);
    } else {
      await singleOtp.fill(code);
    }
    const verifyBtn = page.getByRole("button", { name: /Verify|Log In|Submit/i }).first();
    const [req] = await Promise.all([
      page.waitForRequest((r: any) => {
        const auth = r.headers()["authorization"] ?? "";
        const host = new URL(r.url()).hostname;
        return auth.startsWith("Bearer ") && (host === domain || host.endsWith(`.${domain}`));
      }),
      (await verifyBtn.isVisible().catch(() => false)) ? verifyBtn.click() : page.keyboard.press("Enter"),
    ]);
    const bearer = String(req.headers()["authorization"]).slice(7);
    log("Signed in");
    return {
      async cancel(id) {
        const j = await apiFetch(bearer, "POST", `${endpoints.api}/v1/compute/instances/${encodeURIComponent(id)}/cancel`, "{}");
        return { cancelDate: j?.data?.[0]?.cancelDate || undefined };
      },
      async instanceCancelDate(id) {
        const j = await apiFetch(bearer, "GET", `${endpoints.api}/v1/compute/instances/${encodeURIComponent(id)}`);
        return j?.data?.[0]?.cancelDate || undefined;
      },
      async close() {
        await browser.close();
      },
    };
  } catch (e) {
    await browser.close().catch(() => {});
    throw e;
  }
};

// ---------- CLI ----------

export interface CliDeps {
  out?: (s: string) => void;
  err?: (s: string) => void;
  nowMs?: number;
  signIn?: ProviderSignIn;
}

interface Parsed {
  pos: string[];
  flags: Map<string, string | true>;
}

const BOOL_FLAGS = new Set(["all", "json", "apply", "force", "help"]);

function parseArgs(argv: string[]): Parsed {
  const pos: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h") flags.set("help", true);
    else if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const key = (eq > 0 ? a.slice(2, eq) : a.slice(2)).toLowerCase();
      if (eq > 0) flags.set(key, a.slice(eq + 1));
      else if (BOOL_FLAGS.has(key)) flags.set(key, true);
      else {
        const v = argv[i + 1];
        if (v === undefined || v.startsWith("--")) throw new Error(`--${key} needs a value`);
        flags.set(key, v);
        i++;
      }
    } else pos.push(a);
  }
  return { pos, flags };
}

const FIELD_FLAGS: Record<string, keyof HostRecord> = {
  alias: "alias", name: "name", provider: "provider", status: "status", ip: "ip", "host-id": "hostId", hostid: "hostId",
  instance: "instanceName", "instance-name": "instanceName", order: "orderId", "order-id": "orderId", plan: "plan",
  region: "region", monthly: "monthlyUsd", "monthly-usd": "monthlyUsd", card: "billedCardLast4", "card-last4": "billedCardLast4",
  started: "startedAt", "started-at": "startedAt", "renewal-day": "renewalDay", "cancel-date": "cancelDate", ssh: "sshHost",
  "ssh-host": "sshHost", creds: "credsPath", "creds-path": "credsPath", console: "consoleUrl", "console-url": "consoleUrl",
  "cancel-hint": "cancelHint", notes: "notes", "pool-work": "poolWork",
};
const CLI_ONLY_FLAGS = new Set(["file", "all", "json", "apply", "force", "help", "date", "note"]);

function recordFromFlags(flags: Parsed["flags"]): Partial<HostRecord> {
  const rec: Record<string, unknown> = {};
  for (const [k, v] of flags) {
    if (CLI_ONLY_FLAGS.has(k)) continue;
    const field = FIELD_FLAGS[k];
    if (!field) throw new Error(`unknown flag --${k}`);
    if (v === true) throw new Error(`--${k} needs a value`);
    if (field === "monthlyUsd") {
      const n = Number(String(v).replace(/^\$/, ""));
      if (!Number.isFinite(n)) throw new Error("--monthly must be a number");
      rec[field] = n;
    } else if (field === "renewalDay") rec[field] = Number(v);
    else if (field === "poolWork") {
      if (!/^(true|false)$/i.test(String(v))) throw new Error("--pool-work takes true or false");
      rec[field] = /^true$/i.test(String(v));
    }
    else if (field === "billedCardLast4") {
      const digits = String(v).replace(/\D/g, "");
      if (digits.length !== 4) throw new Error("--card takes only the last 4 digits of the card, never the full number");
      rec[field] = digits;
    } else rec[field] = v;
  }
  return rec as Partial<HostRecord>;
}

function fmtMoney(n: number): string {
  return `$${Number.isInteger(n) ? n : n.toFixed(2)}`;
}

function credsState(p?: string): string {
  if (!p) return "";
  return existsSync(expandHome(p)) ? "[exists]" : "[missing]";
}

function table(rows: string[][]): string {
  const widths = rows[0].map((_, c) => Math.max(...rows.map((r) => r[c].length)));
  return rows.map((r) => r.map((cell, c) => (c === r.length - 1 ? cell : cell.padEnd(widths[c]))).join("  ").trimEnd()).join("\n");
}

export function monthlyBurn(hosts: HostRecord[]): number {
  return hosts.filter((h) => h.status === "active" || h.status === "pending-cancel").reduce((s, h) => s + h.monthlyUsd, 0);
}

function datesCell(h: HostRecord, today: string): string {
  if (h.cancelDate) return `${h.status === "cancelled" ? "ends" : "cancel"} ${h.cancelDate}`;
  if (h.status === "cancelled" || h.status === "retired") return "-";
  const r = nextRenewal(h, today);
  return r ? `renews ${r}` : "-";
}

function cancelSteps(h: HostRecord): string[] {
  const lines: string[] = [];
  if (h.consoleUrl) lines.push(`  console:  ${h.consoleUrl}`);
  if (h.cancelHint) lines.push(`  how:      ${h.cancelHint}`);
  if (h.credsPath) lines.push(`  login:    ${h.credsPath} ${credsState(h.credsPath)}`);
  if (!lines.length) lines.push(`  (no consoleUrl or cancelHint recorded: compute host set ${h.alias} --console .. --cancel-hint ..)`);
  return lines;
}

const USAGE = `compute host — rented-server registry and safe cancellation

  list [--all] [--json]
  show <alias|ip|hostId> [--json]
  add  --alias .. --provider ovh|api-vps|hetzner|gthost|other --ip .. --plan .. --monthly .. [--name --region --host-id ...]
  set  [<alias|ip|hostId>] [--field value ...]
  mark-cancelled <alias|ip|hostId> --date YYYY-MM-DD [--note ..]
  init [--force]
  cancel <alias|ip|hostId> [--apply] [--force]

  --file <path> (or COMPUTE_HOSTS_FILE) picks the registry; default ~/.compute-fleet/hosts.json`;

export async function runHostsCli(argv: string[], deps: CliDeps = {}): Promise<number> {
  const redactor = new Redactor();
  const out = (s: string) => (deps.out ?? ((x) => process.stdout.write(x)))(redactor.clean(s) + "\n");
  const err = (s: string) => (deps.err ?? ((x) => process.stderr.write(x)))(redactor.clean(s) + "\n");
  const nowMs = deps.nowMs ?? Date.now();
  const today = localDate(nowMs);
  try {
    const { pos, flags } = parseArgs(argv);
    const [cmd, ...rest] = pos;
    const file = resolveHostsFile(typeof flags.get("file") === "string" ? (flags.get("file") as string) : undefined);
    const json = flags.has("json");
    if (!cmd || flags.has("help") || cmd === "help") {
      out(USAGE);
      return cmd || flags.has("help") ? 0 : 1;
    }
    const need = (what: string) => {
      if (!rest[0]) throw new Error(`${cmd} needs <alias|ip|hostId>`);
      const h = findHost(loadHosts(file), rest[0]);
      if (!h) throw new Error(`no host matches "${rest[0]}" in ${file} (${what})`);
      return h;
    };

    switch (cmd) {
      case "list":
      case "ls": {
        const all = loadHosts(file);
        const shown = flags.has("all") ? all : all.filter((h) => h.status === "active" || h.status === "pending-cancel");
        const pending = all.filter((h) => h.status === "pending-cancel");
        const burn = monthlyBurn(all);
        if (json) {
          out(JSON.stringify({ file, monthlyBurnUsd: burn, hosts: shown, pendingCancel: pending.map((h) => h.alias) }, null, 2));
          return 0;
        }
        if (!all.length) {
          out(`No hosts in ${file}. Seed it: compute host init`);
          return 0;
        }
        const rows = [["ALIAS", "STATUS", "PROVIDER", "IP", "$/MO", "CARD", "DATES", "NAME"]];
        for (const h of shown) {
          rows.push([h.alias, h.status, h.provider, h.ip, fmtMoney(h.monthlyUsd), h.billedCardLast4 ? `*${h.billedCardLast4}` : "-", datesCell(h, today), h.name]);
        }
        out(shown.length ? table(rows) : "(no active or pending-cancel hosts; --all shows every record)");
        out(`\nMonthly burn: ${fmtMoney(burn)}/mo across ${all.filter((h) => h.status === "active" || h.status === "pending-cancel").length} billing host(s)` + (flags.has("all") ? "" : `  (${all.length - shown.length} cancelled/retired hidden; --all)`));
        for (const h of pending) {
          out(`WARNING ${h.alias} (${h.name}, ${h.ip}) is still billing ${fmtMoney(h.monthlyUsd)}/mo${h.cancelDate ? "" : `, next renewal ${nextRenewal(h, today) ?? "unknown"}`}. Cancel: compute host cancel ${h.alias}`);
        }
        return 0;
      }

      case "show": {
        const h = need("show");
        if (json) {
          out(JSON.stringify({ ...h, credsExists: h.credsPath ? existsSync(expandHome(h.credsPath)) : undefined, nextRenewal: nextRenewal(h, today) }, null, 2));
          return 0;
        }
        const row = (k: string, v?: string | number) => v !== undefined && v !== "" && out(`${k.padEnd(14)}${v}`);
        out(`${h.alias}  ${h.name}  [${h.status}]`);
        row("provider", h.provider);
        row("ip", h.ip);
        row("hostId", h.hostId);
        row("instance", h.instanceName);
        row("orderId", h.orderId);
        row("plan", h.plan);
        row("region", h.region);
        row("monthly", `${fmtMoney(h.monthlyUsd)}/mo`);
        row("card", h.billedCardLast4 ? `ending ${h.billedCardLast4}` : undefined);
        row("started", h.startedAt);
        row("renews", h.status === "active" || h.status === "pending-cancel" ? nextRenewal(h, today) : undefined);
        row("cancelDate", h.cancelDate);
        row("ssh", h.sshHost ? `ssh ${h.sshHost}` : undefined);
        row("console", h.consoleUrl);
        row("credsPath", h.credsPath ? `${h.credsPath} ${credsState(h.credsPath)}` : undefined);
        row("notes", h.notes);
        row("updated", h.updatedAt);
        if (h.status !== "cancelled" && h.status !== "retired") {
          out("\nTo cancel:");
          cancelSteps(h).forEach((l) => out(l));
          out(`  run:      compute host cancel ${h.alias}${neutralProvider(h.provider) === API_PROVIDER ? " --apply" : ""}`);
        }
        return 0;
      }

      case "add":
      case "set": {
        const rec = recordFromFlags(flags);
        const hosts = loadHosts(file);
        const existing = rest[0] ? findHost(hosts, rest[0]) : findHost(hosts, rec.alias ?? "") ?? (rec.ip ? findHost(hosts, rec.ip) : undefined) ?? (rec.hostId ? findHost(hosts, rec.hostId) : undefined);
        if (cmd === "add" && existing) throw new Error(`host "${existing.alias}" (${existing.ip}) already exists; use: compute host set ${existing.alias} ...`);
        if (cmd === "set" && rest[0] && !existing) throw new Error(`no host matches "${rest[0]}"`);
        let saved: HostRecord;
        if (existing) {
          const i = hosts.indexOf(existing);
          if (rec.alias && rec.alias !== existing.alias && hosts.some((h) => h !== existing && h.alias === rec.alias)) throw new Error(`alias "${rec.alias}" is taken`);
          saved = hosts[i] = { ...existing, ...rec, updatedAt: new Date(nowMs).toISOString() };
        } else {
          for (const [k, flag] of [["alias", "--alias"], ["provider", "--provider"], ["ip", "--ip"], ["plan", "--plan"], ["monthlyUsd", "--monthly"]] as const) {
            if (rec[k] === undefined) throw new Error(`${cmd} of a new host needs ${flag}`);
          }
          saved = {
            name: `${rec.alias} (${rec.ip})`, status: "active", hostId: rec.ip!, region: "unknown", sshHost: rec.alias,
            ...rec, updatedAt: new Date(nowMs).toISOString(),
          } as HostRecord;
          hosts.push(saved);
        }
        saveHosts(hosts, file);
        out(`${existing ? "Updated" : "Added"} ${saved.alias} (${saved.provider}, ${saved.ip}, ${fmtMoney(saved.monthlyUsd)}/mo, ${saved.status}) in ${file}`);
        return 0;
      }

      case "mark-cancelled": {
        const date = flags.get("date");
        if (typeof date !== "string") throw new Error("mark-cancelled needs --date YYYY-MM-DD (the provider's cancelDate)");
        need("mark-cancelled");
        const h = markHostCancelled(rest[0], date, typeof flags.get("note") === "string" ? (flags.get("note") as string) : undefined, file, nowMs);
        out(`Marked ${h.alias} (${h.name}) cancelled; service ends ${h.cancelDate}.`);
        return 0;
      }

      case "init": {
        const force = flags.has("force");
        if (existsSync(file) && !force) {
          out(`${file} already exists (${loadHosts(file).length} hosts); left unchanged. Pass --force to reset to an empty registry.`);
          return 0;
        }
        const hosts = initialSeedHosts(nowMs);
        saveHosts(hosts, file);
        out(`Wrote ${hosts.length} hosts to ${file}.`);
        return 0;
      }

      case "cancel":
        return await cancelHost(need("cancel"), { apply: flags.has("apply"), force: flags.has("force"), file, nowMs, out, err, redactor, signIn: deps.signIn ?? playwrightSignIn });

      default:
        err(`unknown subcommand "${cmd}"\n\n${USAGE}`);
        return 1;
    }
  } catch (e) {
    err(`compute host: ${(e as Error).message}`);
    return 1;
  }
}

interface CancelCtx {
  apply: boolean;
  force: boolean;
  file: string;
  nowMs: number;
  out: (s: string) => void;
  err: (s: string) => void;
  redactor: Redactor;
  signIn: ProviderSignIn;
}

async function cancelHost(h: HostRecord, c: CancelCtx): Promise<number> {
  const { out, err } = c;
  if (h.status === "cancelled") {
    out(`${h.alias} (${h.name}) is already cancelled; service ends ${h.cancelDate ?? "(no cancelDate recorded)"}. Nothing to do.`);
    return 0;
  }
  out(`${h.alias}  ${h.name}  [${h.status}]  ${h.provider}  ${h.ip}  hostId ${h.hostId}  ${fmtMoney(h.monthlyUsd)}/mo${h.billedCardLast4 ? `  card *${h.billedCardLast4}` : ""}`);
  if (h.status === "active") {
    out(`WARNING ${h.alias} is ACTIVE: it is a live primary box. Cancelling it ends service on its cancel date. Move workloads first (compute migrate).`);
  }
  out("Cancel steps:");
  cancelSteps(h).forEach((l) => out(l));

  if (!c.apply) {
    out(`\nDry run: nothing changed. ${neutralProvider(h.provider) === API_PROVIDER ? `Run with --apply to cancel through the ${providerName(API_PROVIDER)} API${h.status === "active" ? " (--force needed: host is active)" : ""}.` : `Cancel in the console above, then: compute host mark-cancelled ${h.alias} --date YYYY-MM-DD`}`);
    return 0;
  }
  if (h.status === "active" && !c.force) {
    err(`Refusing --apply: ${h.alias} is active. Mark it pending-cancel first (compute host set ${h.alias} --status pending-cancel) or pass --force.`);
    return 2;
  }
  if (neutralProvider(h.provider) !== API_PROVIDER) {
    out(`\n${h.provider} has no automated cancel here. Open ${h.consoleUrl ?? "the provider console"} and follow the steps above,`);
    out(`then record the provider's date: compute host mark-cancelled ${h.alias} --date YYYY-MM-DD`);
    return 0;
  }
  return await apiCancel(h, c);
}

async function apiCancel(h: HostRecord, c: CancelCtx): Promise<number> {
  const { out, err, redactor } = c;
  const endpoints = providerApi(API_PROVIDER) as ProviderEndpoints | null;
  if (!endpoints) throw new Error(`no API set up for ${API_PROVIDER}: add providers.${API_PROVIDER} { id, name, api, signIn } to machines.json`);
  const name = endpoints.name;
  if (!h.credsPath) throw new Error(`${h.alias} has no credsPath; set one: compute host set ${h.alias} --creds <file>`);
  const credsFile = expandHome(h.credsPath);
  if (!existsSync(credsFile)) throw new Error(`credential file ${h.credsPath} is missing`);
  const creds = parseCredsFile(readFileSync(credsFile, "utf8"));
  redactor.add(creds.login, creds.password, creds.totpSecret, ...creds.extraSecrets);
  let api: ProviderApi | undefined;
  try {
    api = await c.signIn({
      endpoints,
      login: creds.login,
      password: creds.password,
      otp: () => {
        const code = computeTotp(creds.totpSecret);
        redactor.add(code);
        return code;
      },
      log: (line) => out(`  ${line}`),
    });
    out(`  POST /v1/compute/instances/${h.hostId}/cancel`);
    let cancelDate: string | undefined;
    try {
      cancelDate = (await api.cancel(h.hostId)).cancelDate;
    } catch (e) {
      out(`  cancel call failed (${(e as Error).message}); checking whether it is already cancelled`);
    }
    const verified = await api.instanceCancelDate(h.hostId);
    if (!verified || !DATE_RE.test(verified.slice(0, 10))) {
      err(`${name} does not show a cancelDate for instance ${h.hostId}; ${h.alias} is NOT cancelled. Registry unchanged.`);
      return 1;
    }
    const date = verified.slice(0, 10);
    if (cancelDate && cancelDate.slice(0, 10) !== date) out(`  note: cancel response said ${cancelDate}, instance shows ${date}; recording ${date}`);
    const saved = markHostCancelled(h.alias, date, `Cancelled via ${name} API (compute host cancel) on ${localDate(c.nowMs)}.`, c.file, c.nowMs);
    out(`Cancelled ${saved.alias} (${saved.name}): ${name} cancelDate ${date}${saved.billedCardLast4 ? `; card *${saved.billedCardLast4} will not renew` : ""}.`);
    return 0;
  } catch (e) {
    err(`${name} cancel failed: ${(e as Error).message}. Registry unchanged.`);
    return 1;
  } finally {
    await api?.close().catch(() => {});
  }
}

if (import.meta.main) {
  process.exit(await runHostsCli(process.argv.slice(2)));
}
