// Generic Cloudflare Access helper for Compute Fleet: env/config-driven Access helpers for Alchemy + Web Crypto JWKS verifyAccessJwt() for the Worker.

export interface CfAuthConfig {
  teamDomain: string;
  allowedEmails: readonly string[];
  googleIdpId: string;
  ownerPolicyId: string;
  automationPolicyId: string;
  publicBypassPolicyId: string;
  automationClientId: string;
}

export interface CfAuthEnv {
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_ALLOWED_EMAILS?: string;
  CF_ACCESS_IDP_ID?: string;
  CF_ACCESS_OWNER_POLICY_ID?: string;
  CF_ACCESS_AUTOMATION_POLICY_ID?: string;
  CF_ACCESS_PUBLIC_BYPASS_POLICY_ID?: string;
  CF_ACCESS_AUTOMATION_CLIENT_ID?: string;
}

function cleanStr(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function parseList(raw: string | readonly string[] | undefined): readonly string[] {
  if (Array.isArray(raw)) return raw.map((x) => String(x ?? "").trim()).filter(Boolean);
  if (typeof raw === "string") return raw.split(",").map((x) => x.trim()).filter(Boolean);
  return [];
}

/**
 * Load Cloudflare Access settings from env vars with optional config overrides.
 * Env vars always take precedence; defaults are empty (zero hardcoded personal IDs).
 */
export function loadCfAuth(
  env: CfAuthEnv = {},
  config?: Partial<CfAuthConfig> | null,
): CfAuthConfig {
  const c = config ?? {};
  const teamDomain = (cleanStr(env.CF_ACCESS_TEAM_DOMAIN) || cleanStr(c.teamDomain)).replace(/\/+$/, "");
  const allowedEmails = env.CF_ACCESS_ALLOWED_EMAILS !== undefined
    ? parseList(env.CF_ACCESS_ALLOWED_EMAILS)
    : parseList(c.allowedEmails);
  return {
    teamDomain,
    allowedEmails,
    googleIdpId: cleanStr(env.CF_ACCESS_IDP_ID) || cleanStr(c.googleIdpId),
    ownerPolicyId: cleanStr(env.CF_ACCESS_OWNER_POLICY_ID) || cleanStr(c.ownerPolicyId),
    automationPolicyId: cleanStr(env.CF_ACCESS_AUTOMATION_POLICY_ID) || cleanStr(c.automationPolicyId),
    publicBypassPolicyId: cleanStr(env.CF_ACCESS_PUBLIC_BYPASS_POLICY_ID) || cleanStr(c.publicBypassPolicyId),
    automationClientId: cleanStr(env.CF_ACCESS_AUTOMATION_CLIENT_ID) || cleanStr(c.automationClientId),
  };
}

/** True when all required Cloudflare Access policy IDs are configured for custom-domain Access apps. */
export function hasAccessAppsConfig(cfg: CfAuthConfig): boolean {
  return Boolean(cfg.teamDomain && cfg.googleIdpId && cfg.ownerPolicyId && cfg.publicBypassPolicyId);
}

export interface OwnerAuthOptions {
  allowAutomation?: boolean;
  name?: string;
  sessionDuration?: string;
  appLauncherVisible?: boolean;
}

/**
 * One-line Alchemy Access config for `Cloudflare.Worker({ access: ownerAuth(...) })`
 * or `Cloudflare.Access.Application({ type: "self_hosted", domain, ...ownerAuth(...) })`.
 */
export function ownerAuth(cfg: CfAuthConfig, opts?: OwnerAuthOptions) {
  if (!cfg.googleIdpId || !cfg.ownerPolicyId) {
    throw new Error("CF Access IDs are not configured: set CF_ACCESS_IDP_ID and CF_ACCESS_OWNER_POLICY_ID (or ~/.compute-fleet/config.json).");
  }
  const policies = opts?.allowAutomation && cfg.automationPolicyId
    ? [cfg.ownerPolicyId, cfg.automationPolicyId]
    : [cfg.ownerPolicyId];
  return {
    ...(opts?.name ? { name: opts.name } : {}),
    allowedIdps: [cfg.googleIdpId],
    autoRedirectToIdentity: true,
    sessionDuration: opts?.sessionDuration ?? "720h",
    appLauncherVisible: opts?.appLauncherVisible ?? true,
    policies,
  };
}

/**
 * Reusable props for a narrow hostname+path bypass Access Application
 * (e.g. `compute.example.com/install.ps1`).
 */
export function publicBypassApp(cfg: CfAuthConfig, domain: string, name?: string) {
  if (!cfg.publicBypassPolicyId) {
    throw new Error("CF_ACCESS_PUBLIC_BYPASS_POLICY_ID is not configured.");
  }
  return {
    type: "self_hosted" as const,
    ...(name ? { name } : {}),
    domain,
    appLauncherVisible: false,
    policies: [cfg.publicBypassPolicyId],
  };
}

export interface AccessJwtPayload {
  aud?: string | string[];
  iss?: string;
  exp?: number;
  nbf?: number;
  iat?: number;
  sub?: string;
  email?: string;
  common_name?: string;
  type?: string;
  [key: string]: unknown;
}

export type VerifyAccessResult =
  | {
      ok: true;
      kind: "user" | "service_token";
      email?: string;
      serviceTokenClientId?: string;
      payload: AccessJwtPayload;
    }
  | {
      ok: false;
      status: 403 | 503;
      error: string;
    };

export interface VerifyAccessOptions {
  /** Expected Access Application AUD tag(s). Required — fails closed (503) if empty. */
  aud: string | readonly string[] | undefined;
  /** Team domain issuer, e.g. `https://your-team.cloudflareaccess.com`. Required — fails closed (503) if empty. */
  teamDomain?: string;
  /** Whitelisted human emails (case-insensitive). Empty array allows any email already verified by Access. */
  allowedEmails?: readonly string[];
  /** Allowed Service Token client IDs (`common_name` claim). Empty array allows any service token already verified by Access. */
  allowedServiceTokens?: readonly string[];
  /** Custom fetch implementation (for tests). */
  fetchImpl?: typeof fetch;
  /** Current Unix timestamp in seconds (for tests). */
  nowSec?: number;
}

interface JwkEntry extends JsonWebKey {
  kid?: string;
  kty?: string;
  alg?: string;
}

interface CachedJwks {
  keys: Map<string, CryptoKey>;
  fetchedAt: number;
}

const jwksCache = new Map<string, CachedJwks>();
const JWKS_TTL_MS = 10 * 60 * 1000;

export function clearJwksCache(): void {
  jwksCache.clear();
}

function base64UrlToBytes(input: string): Uint8Array<ArrayBuffer> {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4);
  const bin = atob(padded);
  const buf = new ArrayBuffer(bin.length);
  const out = new Uint8Array(buf);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function decodeJsonSegment<T>(seg: string): T | null {
  try {
    const bytes = base64UrlToBytes(seg);
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  } catch {
    return null;
  }
}

async function fetchJwks(certsUrl: string, fetchImpl: typeof fetch): Promise<Map<string, CryptoKey>> {
  const res = await fetchImpl(certsUrl, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`JWKS fetch failed (${res.status})`);
  const data = (await res.json()) as { keys?: JwkEntry[] };
  const keys = new Map<string, CryptoKey>();
  for (const jwk of data.keys ?? []) {
    if (!jwk.kid || jwk.kty !== "RSA") continue;
    const cryptoKey = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    keys.set(jwk.kid, cryptoKey);
  }
  jwksCache.set(certsUrl, { keys, fetchedAt: Date.now() });
  return keys;
}

async function getSigningKey(certsUrl: string, kid: string, fetchImpl: typeof fetch): Promise<CryptoKey | null> {
  const cached = jwksCache.get(certsUrl);
  if (cached && Date.now() - cached.fetchedAt < JWKS_TTL_MS) {
    const found = cached.keys.get(kid);
    if (found) return found;
  }
  // Cache miss, expired, or unknown kid (key rotation) — refresh once.
  const fresh = await fetchJwks(certsUrl, fetchImpl);
  return fresh.get(kid) ?? null;
}

/**
 * Verify a Cloudflare Access `Cf-Access-Jwt-Assertion` JWT using Web Crypto + remote JWKS.
 * Works inside Static Assets Workers where `ctx.access` is `undefined`.
 */
export async function verifyAccessJwt(
  tokenOrRequest: string | Request | null | undefined,
  opts: VerifyAccessOptions,
): Promise<VerifyAccessResult> {
  const expectedAuds = (Array.isArray(opts.aud) ? opts.aud : opts.aud ? [opts.aud] : [])
    .map((a) => a.trim())
    .filter(Boolean);
  if (expectedAuds.length === 0) {
    return { ok: false, status: 503, error: "Access AUD is not configured (fail closed)" };
  }

  const teamDomain = cleanStr(opts.teamDomain).replace(/\/+$/, "");
  if (!teamDomain) {
    return { ok: false, status: 503, error: "Access team domain is not configured (fail closed)" };
  }

  const raw =
    typeof tokenOrRequest === "string"
      ? tokenOrRequest.trim()
      : tokenOrRequest instanceof Request
        ? (tokenOrRequest.headers.get("Cf-Access-Jwt-Assertion") || "").trim()
        : "";
  if (!raw) {
    return { ok: false, status: 403, error: "Missing Cf-Access-Jwt-Assertion header" };
  }

  const parts = raw.split(".");
  if (parts.length !== 3) {
    return { ok: false, status: 403, error: "Malformed Access JWT" };
  }
  const [headerB64, payloadB64, sigB64] = parts;
  const header = decodeJsonSegment<{ alg?: string; kid?: string }>(headerB64);
  const payload = decodeJsonSegment<AccessJwtPayload>(payloadB64);
  if (!header || !payload || header.alg !== "RS256" || !header.kid) {
    return { ok: false, status: 403, error: "Unsupported or invalid Access JWT header" };
  }

  if (payload.iss !== teamDomain) {
    return { ok: false, status: 403, error: "Access JWT issuer mismatch" };
  }

  const tokenAuds = Array.isArray(payload.aud)
    ? payload.aud
    : typeof payload.aud === "string"
      ? [payload.aud]
      : [];
  if (!expectedAuds.some((a) => tokenAuds.includes(a))) {
    return { ok: false, status: 403, error: "Access JWT audience mismatch" };
  }

  const now = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const clockSkewSec = 60;
  if (typeof payload.exp !== "number" || payload.exp + clockSkewSec <= now) {
    return { ok: false, status: 403, error: "Access JWT expired" };
  }
  if (typeof payload.nbf === "number" && payload.nbf - clockSkewSec > now) {
    return { ok: false, status: 403, error: "Access JWT not yet valid" };
  }

  const certsUrl = `${teamDomain}/cdn-cgi/access/certs`;
  const fetchImpl = opts.fetchImpl ?? fetch;
  let key: CryptoKey | null;
  try {
    key = await getSigningKey(certsUrl, header.kid, fetchImpl);
  } catch (err) {
    return { ok: false, status: 503, error: `Could not fetch Access certs: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!key) {
    return { ok: false, status: 403, error: "Unknown Access signing key" };
  }

  const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const sigBytes = base64UrlToBytes(sigB64);
  const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sigBytes, signingInput);
  if (!valid) {
    return { ok: false, status: 403, error: "Invalid Access JWT signature" };
  }

  const allowedEmails = (opts.allowedEmails ?? []).map((e) => e.toLowerCase());
  const allowedServiceTokens = opts.allowedServiceTokens ?? [];

  if (typeof payload.email === "string" && payload.email.trim()) {
    const email = payload.email.trim().toLowerCase();
    if (allowedEmails.length > 0 && !allowedEmails.includes(email)) {
      return { ok: false, status: 403, error: "Email not on whitelist" };
    }
    return { ok: true, kind: "user", email, payload };
  }

  if (typeof payload.common_name === "string" && payload.common_name.trim()) {
    const cn = payload.common_name.trim();
    if (allowedServiceTokens.length > 0 && !allowedServiceTokens.includes(cn)) {
      return { ok: false, status: 403, error: "Service token not allowed" };
    }
    return { ok: true, kind: "service_token", serviceTokenClientId: cn, payload };
  }

  return { ok: false, status: 403, error: "Access JWT carries neither email nor service token identity" };
}

/**
 * Convenience middleware for Cloudflare Workers: returns `{ ok: true, auth }` if authorized,
 * or a JSON 403/503 Response to return directly if unauthorized.
 */
export async function requireAccessJwt(
  req: Request,
  opts: VerifyAccessOptions,
): Promise<{ ok: true; auth: Extract<VerifyAccessResult, { ok: true }> } | { ok: false; response: Response }> {
  const res = await verifyAccessJwt(req, opts);
  if (res.ok) return { ok: true, auth: res };
  return {
    ok: false,
    response: new Response(JSON.stringify({ error: res.error }), {
      status: res.status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    }),
  };
}
