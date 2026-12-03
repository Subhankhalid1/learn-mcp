import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { freshIp } from "./helpers";

const ORIGIN = "http://localhost";

// Calls the Worker the way a browser on the same address would.
const call = (path: string, init: RequestInit = {}) =>
  SELF.fetch(`${ORIGIN}${path}`, { redirect: "manual", ...init, headers: { origin: ORIGIN, "cf-connecting-ip": freshIp(), ...(init.headers ?? {}) } });

const postJson = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  call(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

let counter = 0;
const newEmail = () => `person-${Date.now()}-${counter++}@example.com`;
const PASSWORD = "correct-horse-battery";

async function signUp(name = "Test Person") {
  const email = newEmail();
  const res = await postJson("/api/auth/sign-up/email", { name, email, password: PASSWORD });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { user: { id: string } };
  return { email, userId: body.user.id };
}

describe("discovery documents", () => {
  it("names this server's /mcp address as the protected resource, and points to Better Auth", async () => {
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const res = await call(path);
      expect(res.status, path).toBe(200);
      const doc = (await res.json()) as any;
      expect(doc.resource).toBe(`${ORIGIN}/mcp`);
      expect(doc.authorization_servers).toEqual([`${ORIGIN}/api/auth`]);
      expect(doc.bearer_methods_supported).toContain("header");
    }
  });

  it("describes the authorization server, with both conditions Claude needs for CIMD", async () => {
    const res = await call("/.well-known/oauth-authorization-server/api/auth");
    expect(res.status).toBe(200);
    const doc = (await res.json()) as any;
    expect(doc.issuer).toBe(`${ORIGIN}/api/auth`);
    expect(doc.authorization_endpoint).toBe(`${ORIGIN}/api/auth/oauth2/authorize`);
    expect(doc.token_endpoint).toBe(`${ORIGIN}/api/auth/oauth2/token`);
    expect(doc.jwks_uri).toBe(`${ORIGIN}/api/auth/jwks`);
    // Claude uses CIMD only if BOTH of these are advertised.
    expect(doc.client_id_metadata_document_supported).toBe(true);
    expect(doc.token_endpoint_auth_methods_supported).toContain("none");
    // PKCE with S256 only, and mix-up protection.
    expect(doc.code_challenge_methods_supported).toEqual(["S256"]);
    expect(doc.authorization_response_iss_parameter_supported).toBe(true);
  });

  it("does not offer Dynamic Client Registration unless it is turned on", async () => {
    const doc = (await (await call("/.well-known/oauth-authorization-server/api/auth")).json()) as any;
    expect(doc.registration_endpoint).toBeUndefined();

    const attempt = await postJson("/api/auth/oauth2/register", {
      client_name: "Anyone",
      redirect_uris: ["https://evil.example/callback"],
      token_endpoint_auth_method: "none",
    });
    expect(attempt.status).toBeGreaterThanOrEqual(400);
    expect(attempt.status).toBeLessThan(500);
  });

  it("lets any website read the discovery documents, but not the auth endpoints", async () => {
    const meta = await call("/.well-known/oauth-protected-resource");
    expect(meta.headers.get("access-control-allow-origin")).toBe("*");
    const preflight = await call("/.well-known/oauth-protected-resource", { method: "OPTIONS" });
    expect(preflight.status).toBe(204);

    const auth = await call("/api/auth/get-session");
    expect(auth.headers.get("access-control-allow-origin")).not.toBe("*");
  });

  it("publishes the signing keys at the address the metadata names", async () => {
    const res = await call("/api/auth/jwks");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { keys: { kid: string }[] };
    expect(Array.isArray(body.keys)).toBe(true);
  });
});

describe("companies and roles", () => {
  it("gives a new user a company of their own, with the user as its admin", async () => {
    const { userId } = await signUp("Ada Tester");
    const rows = await env.DB.prepare(
      'select o.name, o.slug, m.role from "member" m join "organization" o on o.id = m."organizationId" where m."userId" = ?',
    )
      .bind(userId)
      .all<{ name: string; slug: string; role: string }>();
    expect(rows.results).toHaveLength(1);
    expect(rows.results[0].role).toBe("admin");
    expect(rows.results[0].name).toBe("Ada Tester's company");
    expect(rows.results[0].slug).toMatch(/^company-[a-z0-9]+$/);
  });

  it("gives each user their own company, and never puts two users in the same one", async () => {
    const a = await signUp("First");
    const b = await signUp("Second");
    const companyOf = async (id: string) =>
      (await env.DB.prepare('select "organizationId" as id from "member" where "userId" = ?').bind(id).all<{ id: string }>()).results.map(
        (r) => r.id,
      );
    const [ca, cb] = [await companyOf(a.userId), await companyOf(b.userId)];
    expect(ca).toHaveLength(1);
    expect(cb).toHaveLength(1);
    expect(ca[0]).not.toBe(cb[0]);
  });

  it("starts each new sign-in in the person's company", async () => {
    const { email, userId } = await signUp();
    const res = await postJson("/api/auth/sign-in/email", { email, password: PASSWORD });
    expect(res.status).toBe(200);
    const company = await env.DB.prepare('select "organizationId" as id from "member" where "userId" = ?').bind(userId).first<{ id: string }>();
    const sessions = await env.DB.prepare('select "activeOrganizationId" as active from "session" where "userId" = ?').bind(userId).all<{ active: string | null }>();
    // The sign-in session (the latest one) starts in the person's own company.
    expect(sessions.results.some((s) => s.active === company!.id)).toBe(true);
  });

  it("does not let a signed-in user create more companies for themselves", async () => {
    const { email } = await signUp();
    const signIn = await postJson("/api/auth/sign-in/email", { email, password: PASSWORD });
    const cookie = signIn.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const res = await postJson("/api/auth/organization/create", { name: "Mine", slug: `mine-${Date.now()}` }, { cookie });
    expect(res.status).toBeGreaterThanOrEqual(400);
  });

  it("rejects a short password and a repeated email", async () => {
    const short = await postJson("/api/auth/sign-up/email", { name: "X", email: newEmail(), password: "short" });
    expect(short.status).toBeGreaterThanOrEqual(400);

    const { email } = await signUp();
    const again = await postJson("/api/auth/sign-up/email", { name: "Again", email, password: PASSWORD });
    expect(again.status).toBeGreaterThanOrEqual(400);
  });
});

describe("the sign-in, company and consent pages", () => {
  it("serves the sign-in page with a strict content security policy", async () => {
    const res = await call("/sign-in");
    expect(res.status).toBe(200);
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toMatch(/script-src 'nonce-[^']+'/);
    expect(csp).not.toContain("unsafe-inline");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    const html = await res.text();
    // The script carries the same random value the policy names, so only ours can run.
    const nonce = /script-src 'nonce-([^']+)'/.exec(csp)![1];
    expect(html).toContain(`<script nonce="${nonce}">`);
  });

  it("uses a different random value for every page", async () => {
    const nonce = async () => /nonce-([^']+)'/.exec((await call("/sign-in")).headers.get("content-security-policy")!)![1];
    expect(await nonce()).not.toBe(await nonce());
  });

  it("refuses the consent page for a link that was not signed by Better Auth", async () => {
    const res = await call("/consent?client_id=anything&scope=openid&sig=made-up");
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain("anything");
  });

  it("asks a person who is not signed in to sign in, on the company page", async () => {
    const res = await call("/select-organization");
    expect(res.status).toBe(401);
    expect(await res.text()).toContain("/sign-in");
  });

  it("only answers GET on the pages, and returns 404 for anything unknown", async () => {
    expect((await call("/sign-in", { method: "POST" })).status).toBe(404);
    expect((await call("/no-such-page")).status).toBe(404);
  });
});
