import { beforeEach, describe, expect, it } from "vitest";
import { clearJwksCache, hasAccessAppsConfig, loadCfAuth, ownerAuth, publicBypassApp, verifyAccessJwt } from "./cf-auth";

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function encodeJson(obj: unknown): string {
  return toBase64Url(new TextEncoder().encode(JSON.stringify(obj)));
}

async function makeSignedJwt(payload: Record<string, unknown>, kid = "kid-1") {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const pubJwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  const headerB64 = encodeJson({ alg: "RS256", kid });
  const payloadB64 = encodeJson(payload);
  const input = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, input));
  const jwt = `${headerB64}.${payloadB64}.${toBase64Url(sig)}`;
  const fetchImpl: typeof fetch = async () =>
    new Response(JSON.stringify({ keys: [{ ...pubJwk, kid, kty: "RSA", alg: "RS256" }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  return { jwt, fetchImpl };
}

describe("cf-auth generic loader and Access JWT verifier", () => {
  beforeEach(() => clearJwksCache());

  it("loads empty defaults with zero hardcoded personal IDs and honors env overrides over config", () => {
    const empty = loadCfAuth({});
    expect(empty.teamDomain).toBe("");
    expect(empty.allowedEmails).toEqual([]);
    expect(hasAccessAppsConfig(empty)).toBe(false);

    const merged = loadCfAuth(
      {
        CF_ACCESS_TEAM_DOMAIN: "https://env-team.cloudflareaccess.com/",
        CF_ACCESS_ALLOWED_EMAILS: "alice@example.com, bob@example.com",
        CF_ACCESS_IDP_ID: "idp-env",
      },
      {
        teamDomain: "https://cfg-team.cloudflareaccess.com",
        allowedEmails: ["cfg@example.com"],
        googleIdpId: "idp-cfg",
        ownerPolicyId: "owner-pol",
        automationPolicyId: "auto-pol",
        publicBypassPolicyId: "bypass-pol",
        automationClientId: "svc-client.access",
      },
    );
    expect(merged.teamDomain).toBe("https://env-team.cloudflareaccess.com");
    expect(merged.allowedEmails).toEqual(["alice@example.com", "bob@example.com"]);
    expect(merged.googleIdpId).toBe("idp-env");
    expect(merged.ownerPolicyId).toBe("owner-pol");
    expect(hasAccessAppsConfig(merged)).toBe(true);
    expect(ownerAuth(merged, { allowAutomation: true }).policies).toEqual(["owner-pol", "auto-pol"]);
    expect(publicBypassApp(merged, "compute.example.com/install.sh").policies).toEqual(["bypass-pol"]);
  });

  it("verifies a valid RS256 Access JWT and enforces email whitelist", async () => {
    const now = 1_800_000_000;
    const teamDomain = "https://team.example.cloudflareaccess.com";
    const { jwt, fetchImpl } = await makeSignedJwt({
      iss: teamDomain,
      aud: ["aud-test"],
      exp: now + 300,
      email: "owner@example.com",
    });

    const ok = await verifyAccessJwt(jwt, {
      aud: "aud-test",
      teamDomain,
      allowedEmails: ["owner@example.com"],
      fetchImpl,
      nowSec: now,
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.email).toBe("owner@example.com");

    const denied = await verifyAccessJwt(jwt, {
      aud: "aud-test",
      teamDomain,
      allowedEmails: ["other@example.com"],
      fetchImpl,
      nowSec: now,
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.status).toBe(403);
  });

  it("fails closed with 503 when teamDomain or aud is missing", async () => {
    const noDomain = await verifyAccessJwt("a.b.c", { aud: "aud-test", teamDomain: "" });
    expect(noDomain.ok).toBe(false);
    if (!noDomain.ok) expect(noDomain.status).toBe(503);

    const noAud = await verifyAccessJwt("a.b.c", { aud: "", teamDomain: "https://team.example.cloudflareaccess.com" });
    expect(noAud.ok).toBe(false);
    if (!noAud.ok) expect(noAud.status).toBe(503);
  });
});
