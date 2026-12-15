import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildBasicPageCsp, createBasicPageNonce, renderBasicPage } from "./basic-page";
import worker, { type Env } from "./index";

function makeEnv(overrides: Partial<Env> = {}): Env {
  const stub = {
    fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
  } as unknown as DurableObjectStub;
  return {
    ASSETS: { fetch: async () => new Response("spa-fallback", { status: 200 }) } as unknown as Fetcher,
    FLEET_HUB: {
      idFromName: () => "global" as unknown as DurableObjectId,
      get: () => stub,
    } as unknown as DurableObjectNamespace,
    ADMIN_TOKEN: "super-secret-admin-token-xyz",
    JOIN_TOKEN: "super-secret-join-token-xyz",
    CF_ACCESS_AUD: "test-aud-123",
    CF_ACCESS_TEAM_DOMAIN: "https://team.example.cloudflareaccess.com",
    ...overrides,
  };
}

it("checks the Windows app without fetching its body or offering the dashboard as a download", async () => {
  for (const type of ["application/octet-stream", "text/html"]) {
    const env = makeEnv({ ASSETS: { fetch: async (request: Request) => {
      expect(request.method).toBe("HEAD");
      return new Response(null, { headers: { "Content-Type": type } });
    } } as unknown as Fetcher });
    const response = await worker.fetch(new Request("https://compute.example.com/download/compute-give.exe", { method: "HEAD" }), env);
    expect(response.status).toBe(type === "text/html" ? 404 : 200);
  }
});

describe("GET /basic zero-build fleet page", () => {
  it("serves GET /basic and GET /basic/ as HTML with a strict per-request nonce CSP and no secrets", async () => {
    const env = makeEnv();
    const res1 = await worker.fetch(new Request("https://compute.example.com/basic"), env);
    const res2 = await worker.fetch(new Request("https://compute.example.com/basic/"), env);

    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    expect(res1.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(res1.headers.get("Cache-Control")).toBe("no-store");
    expect(res1.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res1.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(res1.headers.get("X-Frame-Options")).toBe("DENY");

    const csp1 = res1.headers.get("Content-Security-Policy") || "";
    const csp2 = res2.headers.get("Content-Security-Policy") || "";
    expect(csp1).toContain("default-src 'none'");
    expect(csp1).toContain("connect-src 'self'");
    expect(csp1).toContain("frame-ancestors 'none'");
    expect(csp1).not.toContain("unsafe-inline");
    expect(csp1).not.toContain("unsafe-eval");

    const nonceMatch1 = /script-src 'nonce-([^']+)'/.exec(csp1);
    const nonceMatch2 = /script-src 'nonce-([^']+)'/.exec(csp2);
    expect(nonceMatch1?.[1]).toBeTruthy();
    expect(nonceMatch2?.[1]).toBeTruthy();
    expect(nonceMatch1?.[1]).not.toBe(nonceMatch2?.[1]);

    const html1 = await res1.text();
    expect(html1).toContain("<!doctype html>");
    expect(html1).toContain(`<style nonce="${nonceMatch1![1]}">`);
    expect(html1).toContain(`<script nonce="${nonceMatch1![1]}">`);
    // Zero embedded secrets in the public HTML shell
    expect(html1).not.toContain(env.ADMIN_TOKEN);
    expect(html1).not.toContain(env.JOIN_TOKEN);
    expect(html1).not.toContain(env.CF_ACCESS_AUD!);
  });

  it("handles HEAD and rejects non-GET/HEAD methods cleanly", async () => {
    const env = makeEnv();
    const headRes = await worker.fetch(new Request("https://compute.example.com/basic", { method: "HEAD" }), env);
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(headRes.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    expect(await headRes.text()).toBe("");

    const postRes = await worker.fetch(new Request("https://compute.example.com/basic", { method: "POST" }), env);
    expect(postRes.status).toBe(405);
    expect(postRes.headers.get("Allow")).toBe("GET, HEAD");
  });

  it("keeps /api/fleet gated by Cloudflare Access while /basic HTML remains a public shell", async () => {
    const env = makeEnv();
    const pageRes = await worker.fetch(new Request("https://compute.example.com/basic"), env);
    expect(pageRes.status).toBe(200);

    const dataRes = await worker.fetch(
      new Request("https://compute.example.com/api/fleet", {
        headers: { Authorization: `Bearer ${env.ADMIN_TOKEN}` },
      }),
      env,
    );
    expect(dataRes.status).toBe(401);
  });

  it("contains no external assets, no unsafe DOM sinks, and covers token, polling, and empty-state contracts", () => {
    const nonce = createBasicPageNonce();
    const html = renderBasicPage(nonce);
    const csp = buildBasicPageCsp(nonce);

    expect(csp).toContain(`script-src 'nonce-${nonce}'`);
    expect(csp).toContain(`style-src 'nonce-${nonce}'`);

    // Zero external CDNs, fonts, or scripts
    expect(html).not.toMatch(/https?:\/\//i);
    // Zero unsafe DOM sinks (all dynamic content uses textContent + createElement)
    expect(html).not.toMatch(/\binnerHTML\b|\bouterHTML\b|\binsertAdjacentHTML\b|\bdocument\.write\b|\beval\s*\(|new\s+Function\b/);

    // Token handling + URL stripping + polling + empty state onboarding
    expect(html).toContain("history.replaceState");
    expect(html).toContain("localStorage");
    expect(html).toContain('"/api/fleet"');
    expect(html).toContain('"Authorization"');
    expect(html).toContain("compute-give.exe");
    expect(html).toContain("/install.sh");
    expect(html).toContain("/install.ps1");
  });

  it("registers /basic and /basic/ in run_worker_first for both dev-hub and alchemy deploy", () => {
    const root = join(import.meta.dirname, "..");
    const devHub = readFileSync(join(root, "scripts", "dev-hub.ts"), "utf8");
    const alchemy = readFileSync(join(root, "alchemy.run.ts"), "utf8");

    expect(devHub).toContain('"/basic"');
    expect(devHub).toContain('"/basic/"');
    expect(alchemy).toContain('"/basic"');
    expect(alchemy).toContain('"/basic/"');
  });
});
