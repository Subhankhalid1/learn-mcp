import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { assertUsableSecret } from "../src/auth-options";
import { isAllowedAuthRoute, withSecurityHeaders } from "../src/http-security";
import {
  ORIGIN, PASSWORD, REDIRECT_URI, RESOURCE, authorize, browser, cookiesFrom, freshIp, makeClient, mintToken, newEmail, pkce, postJson, signUpAndIn,
} from "./helpers";

// Where a refused request is sent, as a host, so we can say it is never the attacker's.
const hostOf = (location: string) => new URL(location, ORIGIN).host;

// ----------------------------------------------------------------------------------------

describe("signing in through the real sign-in page", () => {
  it("carries the connection on after the FIRST sign-in (the page sends the signed request with the sign-in)", async () => {
    // A fresh browser with no cookie, as a person arriving from Claude or ChatGPT.
    const clientId = await makeClient("Page Flow Client");
    const email = newEmail();
    await postJson("/api/auth/sign-up/email", { name: "New Person", email, password: PASSWORD }); // account exists; this "browser" has no cookie

    const started = await authorize(clientId);
    expect(started.location).toMatch(/^\/sign-in\?/);
    const query = new URL(started.location, ORIGIN).search.slice(1);

    // Exactly what the sign-in page sends. This used to answer 401 even though it signed the person in.
    const signIn = await postJson("/api/auth/sign-in/email", { email, password: PASSWORD, oauth_query: query });
    expect(signIn.status).toBe(200);
    const body = (await signIn.json()) as { redirect: boolean; url: string };
    expect(body.redirect).toBe(true);
    // One company, so the company step is skipped and the person goes straight to consent.
    expect(body.url).toMatch(/^\/consent\?/);
  });

  it("finishes the whole connection from the page: consent, code and a token that works on /mcp", async () => {
    const clientId = await makeClient("Whole Flow Client");
    const email = newEmail();
    await postJson("/api/auth/sign-up/email", { name: "Whole Flow", email, password: PASSWORD });
    const { verifier, challenge } = await pkce();

    const started = await authorize(clientId, { code_challenge: challenge });
    const query = new URL(started.location, ORIGIN).search.slice(1);
    const signIn = await postJson("/api/auth/sign-in/email", { email, password: PASSWORD, oauth_query: query });
    const cookie = cookiesFrom(signIn);
    const consentQuery = new URL(((await signIn.json()) as { url: string }).url, ORIGIN).search.slice(1);

    const page = await browser(`/consent?${consentQuery}`, { cookie });
    expect(page.status).toBe(200);

    const consent = await postJson("/api/auth/oauth2/consent", { accept: true, oauth_query: consentQuery }, cookie);
    const code = new URL(((await consent.json()) as { url: string }).url).searchParams.get("code")!;
    const token = (await (await browser("/api/auth/oauth2/token", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, client_id: clientId, code_verifier: verifier, resource: RESOURCE }),
    })).json()) as { access_token: string };

    const whoami = await SELF.fetch(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", host: "localhost", authorization: `Bearer ${token.access_token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } }),
    });
    expect(whoami.status).toBe(200);
  });

  it("sends a denial back to the app, with an error and no code", async () => {
    const clientId = await makeClient("Denied Client");
    const { email, cookie } = await signUpAndIn();
    void email;
    const started = await authorize(clientId, {}, cookie);
    const query = new URL(started.location, ORIGIN).search.slice(1);
    const denied = await postJson("/api/auth/oauth2/consent", { accept: false, oauth_query: query }, cookie);
    const url = new URL(((await denied.json()) as { url: string }).url);
    expect(url.origin + url.pathname).toBe(REDIRECT_URI);
    expect(url.searchParams.get("error")).toBe("access_denied");
    expect(url.searchParams.get("code")).toBeNull();
  });
});

describe("the signed request that travels through the pages cannot be changed", () => {
  it("rejects any change to the redirect address, the state, the scope or the signature", async () => {
    const clientId = await makeClient("Tamper Client");
    const email = newEmail();
    await postJson("/api/auth/sign-up/email", { name: "Tamper", email, password: PASSWORD });
    const started = await authorize(clientId);
    const query = new URL(started.location, ORIGIN).search.slice(1);

    const attempt = async (q: string) => {
      const res = await postJson("/api/auth/sign-in/email", { email, password: PASSWORD, oauth_query: q });
      return { status: res.status, body: JSON.stringify(await res.json()) };
    };
    const variants: Record<string, string> = {
      "another redirect address": query.replace(encodeURIComponent(REDIRECT_URI), encodeURIComponent("https://evil.example/cb")),
      "another state": query.replace("state=s", "state=hijack"),
      "a wider scope": query.replace("scope=openid+offline_access", "scope=openid+offline_access+admin"),
      "a broken signature": query.replace(/sig=[^&]+/, "sig=AAAA"),
      "no signature": query.replace(/&?sig=[^&]+/, ""),
    };
    for (const [what, q] of Object.entries(variants)) {
      const result = await attempt(q);
      expect(result.status, what).toBe(400);
      expect(result.body, what).toContain("invalid_signature");
    }
  });

  it("refuses the consent page for a link someone made up or changed", async () => {
    const { cookie } = await signUpAndIn();
    for (const q of ["client_id=x&scope=openid&sig=made-up", "", "sig=only"]) {
      const res = await browser(`/consent?${q}`, { cookie });
      expect(res.status, q).toBe(400);
    }
  });
});

describe("redirect addresses", () => {
  it("accepts only the exact address the client registered, and sends every other to OUR error page", async () => {
    const clientId = await makeClient("Redirect Client");
    const ok = await authorize(clientId);
    expect(ok.location).toMatch(/^\/sign-in\?/);

    const bad: Record<string, string> = {
      "a trailing slash": `${REDIRECT_URI}/`,
      "an added query string": `${REDIRECT_URI}?next=https://evil.example`,
      "another path": "https://client.example/other",
      "another host": "https://evil.example/cb",
      "a host that starts with the real one": "https://client.example.evil.example/callback",
      "plain http": "http://client.example/callback",
      "a capitalised host": "https://CLIENT.EXAMPLE/callback",
      "an added port": "https://client.example:8443/callback",
      "an added fragment": `${REDIRECT_URI}#x`,
      "the real host as a username": "https://client.example@evil.example/callback",
      "a javascript: address": "javascript:alert(1)",
      "an empty address": "",
    };
    for (const [what, uri] of Object.entries(bad)) {
      const result = await authorize(clientId, { redirect_uri: uri });
      expect(hostOf(result.location), what).toBe("localhost"); // our own site: the error page
      expect(result.location, what).toContain("/api/auth/error");
      expect(result.location, what).not.toContain("evil.example/cb");
    }
  });

  it("does not echo what an attacker put in a redirect address onto the error page", async () => {
    const clientId = await makeClient("Echo Client");
    const result = await authorize(clientId, { redirect_uri: "https://evil.example/<script>alert(1)</script>" });
    const page = await (await browser(result.location)).text();
    expect(page).not.toContain("<script>alert(1)");
  });

  it("requires PKCE with S256, and answers a downgrade with an error sent to the REGISTERED address", async () => {
    const clientId = await makeClient("Pkce Client");
    for (const [what, overrides] of [
      ["the plain method", { code_challenge_method: "plain" }],
      ["no challenge", { code_challenge: undefined, code_challenge_method: undefined }],
      ["a method that does not exist", { code_challenge_method: "S512" }],
    ] as const) {
      const result = await authorize(clientId, overrides as Record<string, string | undefined>);
      const url = new URL(result.location);
      expect(url.origin + url.pathname, what).toBe(REDIRECT_URI);
      expect(url.searchParams.get("error"), what).toBe("invalid_request");
      expect(url.searchParams.get("code"), what).toBeNull();
      expect(url.searchParams.get("iss"), what).toBe(`${ORIGIN}/api/auth`); // lets the client spot a mix-up
    }
  });

  it("refuses an unknown client, and a client id that is not a safe address", async () => {
    for (const clientId of ["no-such-client", "https://example.com/client.json", "https://claude.ai/../evil/client.json", "http://claude.ai/oauth/mcp-oauth-client-metadata"]) {
      const result = await authorize(clientId);
      expect(result.location, clientId).not.toMatch(/^\/sign-in\?/);
    }
  });
});

describe("cross-site requests and open redirects on sign-in", () => {
  it("refuses a sign-in that comes from another website, or from a null origin", async () => {
    const { email } = await signUpAndIn();
    const post = (origin?: string) =>
      SELF.fetch(`${ORIGIN}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": freshIp(), ...(origin ? { origin } : {}) },
        body: JSON.stringify({ email, password: PASSWORD }),
      });
    expect((await post("https://evil.example")).status).toBe(403);
    expect((await post("null")).status).toBe(403);
    expect((await post(ORIGIN)).status).toBe(200);
  });

  it("will not send a person to another website after sign-in", async () => {
    const { email } = await signUpAndIn();
    for (const callbackURL of ["https://evil.example/steal", "//evil.example", "javascript:alert(1)", "https://localhost.evil.example/"]) {
      const res = await postJson("/api/auth/sign-in/email", { email, password: PASSWORD, callbackURL });
      expect(res.status, callbackURL).toBe(403);
    }
    const relative = await postJson("/api/auth/sign-in/email", { email, password: PASSWORD, callbackURL: "/consent" });
    expect(relative.status).toBe(200);
  });

  it("does not let another website read the auth endpoints", async () => {
    const res = await browser("/api/auth/get-session", { headers: { origin: "https://evil.example" } });
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("rate limiting", () => {
  const signIn = (ip: string, email = "nobody@example.com", password = "wrong-password") =>
    SELF.fetch(`${ORIGIN}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, "cf-connecting-ip": ip },
      body: JSON.stringify({ email, password }),
    });

  it("slows down password guessing from one address, and says how long to wait", async () => {
    const ip = "198.51.100.7";
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await signIn(ip)).status);
    expect(statuses.slice(0, 3)).toEqual([401, 401, 401]);
    expect(statuses.slice(3)).toEqual([429, 429, 429]);
    const limited = await signIn(ip);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("x-retry-after"))).toBeGreaterThan(0);
    expect(await limited.json()).toMatchObject({ message: expect.stringContaining("Too many requests") });
  });

  it("limits one address without affecting others, and keeps the count in the database", async () => {
    const noisy = "198.51.100.8";
    for (let i = 0; i < 5; i++) await signIn(noisy);
    expect((await signIn(noisy)).status).toBe(429);
    expect((await signIn("198.51.100.9")).status).toBe(401); // a different address is not affected

    const rows = await env.DB.prepare('select "key", "count" from "rateLimit"').all<{ key: string; count: number }>();
    expect(rows.results.length).toBeGreaterThan(0);
    expect(JSON.stringify(rows.results)).toContain("198.51.100.8");
  });

  it("limits account creation from one address", async () => {
    const ip = "198.51.100.10";
    const signUp = () =>
      SELF.fetch(`${ORIGIN}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN, "cf-connecting-ip": ip },
        body: JSON.stringify({ name: "Spam", email: newEmail(), password: PASSWORD }),
      });
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) statuses.push((await signUp()).status);
    expect(statuses.slice(0, 3)).toEqual([200, 200, 200]);
    expect(statuses.slice(3)).toEqual([429, 429]);
  });

  it("counts a wrong password the same as a right one, so guessing cannot be told apart by speed", async () => {
    const { email } = await signUpAndIn();
    const ip = "198.51.100.11";
    expect((await signIn(ip, email, PASSWORD)).status).toBe(200);
    expect((await signIn(ip, email, "wrong-1")).status).toBe(401);
    expect((await signIn(ip, email, "wrong-2")).status).toBe(401);
    expect((await signIn(ip, email, PASSWORD)).status).toBe(429); // the fourth try is refused, whatever it holds
  });
});

describe("only the Better Auth routes this server uses are reachable", () => {
  const blockedRoutes: [string, string][] = [
    ["GET", "/organization/get-full-organization"], // would let any member read the member list
    ["GET", "/organization/list-members"],
    ["POST", "/organization/invite-member"],
    ["POST", "/organization/remove-member"],
    ["POST", "/organization/update-member-role"],
    ["POST", "/organization/update"],
    ["POST", "/organization/delete"],
    ["POST", "/organization/create"],
    ["POST", "/organization/leave"],
    ["POST", "/change-password"],
    ["POST", "/change-email"],
    ["POST", "/update-user"],
    ["POST", "/delete-user"],
    ["GET", "/list-sessions"],
    ["POST", "/revoke-session"],
    ["POST", "/revoke-sessions"],
    ["POST", "/token"],
    ["POST", "/oauth2/introspect"],
    ["GET", "/oauth2/get-clients"],
    ["POST", "/oauth2/create-client"],
    ["POST", "/oauth2/delete-client"],
    ["GET", "/reference/openapi.json"],
  ];

  it("answers 404 to every other route, even for a signed-in admin", async () => {
    const admin = await mintToken();
    for (const [method, path] of blockedRoutes) {
      const res = await browser(`/api/auth${path}`, {
        method, cookie: admin.cookie,
        ...(method === "POST" ? { headers: { "content-type": "application/json" }, body: JSON.stringify({ organizationId: admin.companyId }) } : {}),
      });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
  });

  it("does not let a member read the member list through Better Auth, which would get around the admin-only tool", async () => {
    const admin = await mintToken();
    const memberAccount = await signUpAndIn("Member");
    await env.DB.prepare('insert into "member" ("id","organizationId","userId","role","createdAt") values (?,?,?,?,?)')
      .bind(`m-${crypto.randomUUID().slice(0, 12)}`, admin.companyId, memberAccount.userId, "member", new Date().toISOString()).run();
    const res = await browser(`/api/auth/organization/get-full-organization?organizationId=${admin.companyId}`, { cookie: memberAccount.cookie });
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain(admin.email);
  });

  it("matches the allowed routes exactly: no variants by case, slash, encoding or method", () => {
    expect(isAllowedAuthRoute("POST", "/api/auth/sign-in/email")).toBe(true);
    expect(isAllowedAuthRoute("GET", "/api/auth/jwks")).toBe(true);
    for (const [method, path] of [
      ["POST", "/api/auth/sign-in/email/"],
      ["POST", "/api/auth//sign-in/email"],
      ["POST", "/api/auth/Sign-In/email"],
      ["POST", "/api/auth/sign-in/email%2F"],
      ["POST", "/api/auth/sign-in/%65mail"],
      ["POST", "/api/auth/sign-in/email?x=1"],
      ["GET", "/api/auth/sign-in/email"],
      ["PUT", "/api/auth/sign-in/email"],
      ["DELETE", "/api/auth/jwks"],
      ["HEAD", "/api/auth/jwks"],
      ["GET", "/api/auth/"],
      ["GET", "/api/auth"],
      ["GET", "/api/authx/jwks"],
      ["GET", "/api/auth/../auth/organization/get-full-organization"],
    ]) {
      expect(isAllowedAuthRoute(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it("still serves everything the sign-in pages and the OAuth flow need", async () => {
    // These all work through the rest of this suite; here we only check they are not blocked.
    for (const [method, path] of [
      ["GET", "/get-session"], ["GET", "/jwks"], ["GET", "/organization/list"],
      ["POST", "/oauth2/token"], ["POST", "/oauth2/consent"], ["POST", "/oauth2/continue"],
    ]) {
      const res = await browser(`/api/auth${path}`, { method, ...(method === "POST" ? { headers: { "content-type": "application/json" }, body: "{}" } : {}) });
      expect(res.status, `${method} ${path}`).not.toBe(404);
    }
  });
});

describe("secrets", () => {
  it("refuses a missing, short or placeholder secret, and never repeats it", () => {
    for (const bad of [undefined, "", "short", "a".repeat(31)]) expect(() => assertUsableSecret(bad), String(bad)).toThrow(/missing or shorter than 32/);
    // The placeholder from .dev.vars.example, and other values that are obviously not random.
    for (const placeholder of [
      "replace-with-a-long-random-string-from-openssl-rand-base64-32",
      "changeme-changeme-changeme-changeme-1234",
      "my-example-secret-value-that-is-long-enough-12345",
      "Password-Password-Password-Password-12345",
    ]) expect(() => assertUsableSecret(placeholder), placeholder).toThrow(/placeholder/);

    const weak = "abc123-very-private";
    try {
      assertUsableSecret(weak);
    } catch (error) {
      expect(String(error)).not.toContain(weak);
    }
    expect(assertUsableSecret("0123456789abcdefghijklmnopqrstuvwxyz+/ABCD=")).toBe("0123456789abcdefghijklmnopqrstuvwxyz+/ABCD=");
  });

  it("does not put the secret, a token or a password in any response or error the server sends", async () => {
    const me = await mintToken();
    const responses = [
      await browser("/api/auth/error?error=invalid_redirect"),
      await browser("/api/auth/jwks"),
      await browser("/.well-known/oauth-authorization-server/api/auth"),
      await browser("/.well-known/oauth-protected-resource/mcp"),
      await postJson("/api/auth/sign-in/email", { email: "nobody@example.com", password: "wrong" }),
      await browser("/sign-in"),
      await browser("/consent?x=1"),
      await SELF.fetch(`${ORIGIN}/mcp`, { method: "POST", headers: { "content-type": "application/json", host: "localhost", authorization: "Bearer broken" }, body: "{}" }),
    ];
    for (const res of responses) {
      const text = await res.text();
      expect(text).not.toContain(env.BETTER_AUTH_SECRET);
      expect(text).not.toContain(me.accessToken);
      expect(text).not.toContain(PASSWORD);
      expect(text.toLowerCase()).not.toContain("privatekey");
    }
  });

  it("keeps the private signing key out of the published key set", async () => {
    const keys = (await (await browser("/api/auth/jwks")).json()) as { keys: Record<string, string>[] };
    expect(keys.keys.length).toBeGreaterThan(0);
    for (const key of keys.keys) {
      for (const privatePart of ["d", "p", "q", "dp", "dq", "qi", "k"]) expect(key, privatePart).not.toHaveProperty(privatePart);
      expect(key.kty).toBeTruthy();
    }
  });
});

describe("security headers", () => {
  it("adds the basics to what Better Auth sends, including its own error page", async () => {
    const page = await browser("/api/auth/error?error=invalid_redirect");
    expect(page.headers.get("x-content-type-options")).toBe("nosniff");
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(page.headers.get("cache-control")).toBe("no-store");

    const json = await postJson("/api/auth/sign-in/email", { email: "nobody@example.com", password: "wrong" });
    expect(json.headers.get("x-content-type-options")).toBe("nosniff");
    expect(json.headers.get("cache-control")).toBe("no-store");
  });

  it("keeps the stricter headers the pages set for themselves", async () => {
    const res = await browser("/sign-in");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(res.headers.get("content-security-policy")).toMatch(/script-src 'nonce-/);
  });

  it("sends Strict-Transport-Security only on an https answer, and never overrides one already set", () => {
    const answer = () => new Response("x", { headers: { "content-type": "text/plain" } });
    expect(withSecurityHeaders(new Request("https://example.com/x"), answer()).headers.get("strict-transport-security")).toBe("max-age=31536000");
    expect(withSecurityHeaders(new Request("http://example.com/x"), answer()).headers.get("strict-transport-security")).toBeNull();
    const own = new Response("x", { headers: { "x-content-type-options": "custom", "content-type": "text/html", "content-security-policy": "default-src 'self'" } });
    const result = withSecurityHeaders(new Request("https://example.com/x"), own);
    expect(result.headers.get("x-content-type-options")).toBe("custom");
    expect(result.headers.get("content-security-policy")).toBe("default-src 'self'");
  });

  it("keeps streamed answers streaming", async () => {
    const stream = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("data: hi\n\n")); controller.close(); } });
    const result = withSecurityHeaders(new Request("https://example.com/mcp"), new Response(stream, { headers: { "content-type": "text/event-stream" } }));
    expect(await result.text()).toBe("data: hi\n\n");
  });
});

describe("what a token can and cannot be used for", () => {
  it("does not accept an ID token, or a refresh token, as a bearer token on /mcp", async () => {
    const me = await mintToken();
    expect(me.idToken, "the token response should include an ID token for the openid scope").toBeTruthy();
    for (const [what, token] of [["id token", me.idToken!], ["refresh token", me.refreshToken!]] as const) {
      const res = await SELF.fetch(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", host: "localhost", authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(res.status, what).toBe(401);
    }
  });

  it("does not turn an access token into a signed-in browser session", async () => {
    const me = await mintToken();
    const res = await browser("/api/auth/get-session", { headers: { authorization: `Bearer ${me.accessToken}` } });
    expect(await res.json()).toBeNull();
  });

  it("is audience-bound and short-lived, and carries no role or password", async () => {
    const me = await mintToken();
    const claims = JSON.parse(atob(me.accessToken.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    expect([claims.aud].flat()).toContain(RESOURCE);
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(3600);
    expect(claims.iss).toBe(`${ORIGIN}/api/auth`);
    for (const forbidden of ["role", "password", "email"]) expect(claims, forbidden).not.toHaveProperty(forbidden);
  });

  it("cannot be used by a person who set another company active after the token was issued", async () => {
    // The company comes from the token, so changing the browser session afterwards changes nothing.
    const me = await mintToken();
    const other = await mintToken();
    await postJson("/api/auth/organization/set-active", { organizationId: other.companyId }, me.cookie).catch(() => null);
    const res = await SELF.fetch(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", host: "localhost", authorization: `Bearer ${me.accessToken}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } }),
    });
    const text = await res.text();
    const json = JSON.parse(text.trimStart().startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data:"))!.slice(5));
    expect(json.result.structuredContent.companyId).toBe(me.companyId);
  });
});

describe("text that a client supplies is never run as code on our pages", () => {
  it("escapes a malicious client name on the consent page", async () => {
    const evilName = `"><img src=x onerror=alert(1)><script>alert(2)</script> & Co`;
    const clientId = await makeClient(evilName);
    const email = newEmail();
    await postJson("/api/auth/sign-up/email", { name: "Victim", email, password: PASSWORD });
    const started = await authorize(clientId);
    const query = new URL(started.location, ORIGIN).search.slice(1);
    const signIn = await postJson("/api/auth/sign-in/email", { email, password: PASSWORD, oauth_query: query });
    const cookie = cookiesFrom(signIn);
    const consentUrl = ((await signIn.json()) as { url: string }).url;

    const page = await browser(consentUrl, { cookie });
    const html = await page.text();
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("<script>alert(2)");
    expect(html).not.toContain("onerror=alert(1)>");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("&amp; Co");
    // Only our own script, carrying the page's random value, may run.
    const nonce = /script-src 'nonce-([^']+)'/.exec(page.headers.get("content-security-policy")!)![1];
    expect((html.match(/<script/g) ?? []).length).toBe(1);
    expect(html).toContain(`<script nonce="${nonce}">`);
  });

  it("escapes a company name on the company page", async () => {
    const person = await signUpAndIn("Escape Test");
    await env.DB.prepare('update "organization" set "name" = ? where "id" = (select "organizationId" from "member" where "userId" = ? limit 1)')
      .bind(`<script>alert("company")</script>`, person.userId).run();
    const html = await (await browser("/select-organization", { cookie: person.cookie })).text();
    expect(html).not.toContain(`<script>alert("company")`);
    expect(html).toContain("&lt;script&gt;alert(&quot;company&quot;)&lt;/script&gt;");
  });
});

describe("CORS on /mcp", () => {
  const preflight = (origin: string) =>
    SELF.fetch(`${ORIGIN}/mcp`, { method: "OPTIONS", headers: { host: "localhost", origin, "access-control-request-method": "POST" } });

  it("answers only this server's own address and localhost tools, not other websites", async () => {
    for (const origin of ["https://evil.example", "https://attacker.workers.dev", "https://learn-mcp-step-01.mcp-forall.workers.dev", "null", "http://localhost.evil.example"]) {
      expect((await preflight(origin)).status, origin).toBe(403);
    }
    for (const origin of ["http://localhost:6274", "http://localhost"]) {
      expect((await preflight(origin)).status, origin).toBeLessThan(300);
    }
  });
});
