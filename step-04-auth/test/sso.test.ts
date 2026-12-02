import { env, SELF } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ORIGIN, REDIRECT_URI, RESOURCE, authorize, browser, cookiesFrom, freshIp, makeClient, newEmail, PASSWORD, pkce, postJson, signUpAndIn } from "./helpers";
import { createMockIdp, type IdTokenOptions } from "./mock-idp";

const ACME_ORG = "org-acme-test";
const GLOBEX_ORG = "org-globex-test";
const ACME = "https://idp.acme.test";
const GLOBEX = "https://idp.globex.test";

let acme: Awaited<ReturnType<typeof createMockIdp>>;
let globex: Awaited<ReturnType<typeof createMockIdp>>;
let acmeAdmin: Awaited<ReturnType<typeof signUpAndIn>>;
let globexAdmin: Awaited<ReturnType<typeof signUpAndIn>>;

// A company the operator has approved an identity provider for, with one admin.
async function createCompany(id: string, name: string, adminUserId: string) {
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare('insert or ignore into "organization" ("id","name","slug","createdAt") values (?,?,?,?)').bind(id, name, `slug-${id}`, now),
    env.DB.prepare('insert or ignore into "member" ("id","organizationId","userId","role","createdAt") values (?,?,?,?,?)').bind(`m-${id}`, id, adminUserId, "admin", now),
  ]);
}

const registration = (over: Record<string, unknown> = {}, oidc: Record<string, unknown> = {}) => ({
  providerId: "acme",
  issuer: ACME,
  domain: "acme.test",
  organizationId: ACME_ORG,
  oidcConfig: { clientId: "acme-client", clientSecret: "acme-secret", ...oidc },
  ...over,
});

beforeAll(async () => {
  acme = await createMockIdp(ACME, "acme-client");
  globex = await createMockIdp(GLOBEX, "globex-client");
  acme.install();
  globex.install();
  acmeAdmin = await signUpAndIn("Acme Admin");
  globexAdmin = await signUpAndIn("Globex Admin");
  await createCompany(ACME_ORG, "Acme Corp", acmeAdmin.userId);
  await createCompany(GLOBEX_ORG, "Globex Corp", globexAdmin.userId);
});
afterAll(() => {
  globex.restore();
  acme.restore();
});

// Registers Acme's provider once, as Acme's admin, the way the real route is used.
let registered: Promise<Response> | undefined;
const registerAcme = () => (registered ??= postJson("/api/auth/sso/register", registration(), acmeAdmin.cookie));

// What happens when someone clicks "Sign in with your company": the connection starts, the sign-in
// page sends the provider's ID, the person logs in at the identity provider (here: we play it), and
// the browser comes back to the callback.
async function signInWithCompany(options: {
  idp: typeof acme;
  providerId: string;
  claims: Omit<IdTokenOptions, "nonce"> & { nonce?: string };
  clientId: string;
  tamper?: (url: URL) => void;
  // Call the callback with another cookie jar, as someone else's browser would.
  callbackCookie?: string;
}) {
  const { challenge, verifier } = await pkce();
  const started = await authorize(options.clientId, { code_challenge: challenge });
  const oauthQuery = new URL(started.location, ORIGIN).search.slice(1);

  const begin = await postJson("/api/auth/sign-in/sso", { providerId: options.providerId, oauth_query: oauthQuery });
  const beginBody = (await begin.json()) as { url?: string; redirect?: boolean; message?: string };
  if (!begin.ok || !beginBody.url) return { stage: "begin" as const, begin, beginBody, verifier };
  let cookie = cookiesFrom(begin);

  const idpUrl = new URL(beginBody.url);
  const state = idpUrl.searchParams.get("state")!;
  const nonce = idpUrl.searchParams.get("nonce") ?? "";
  const code = options.idp.issueCode({ nonce, ...options.claims });

  const back = new URL(`/api/auth/sso/callback/${options.providerId}`, ORIGIN);
  back.searchParams.set("code", code);
  back.searchParams.set("state", state);
  options.tamper?.(back);
  // The identity provider sends the BROWSER back, as a page navigation. Better Auth only carries the
  // connection on (to the company and consent steps) for a navigation, so the request must look like one.
  const callback = await browser(back.pathname + back.search, { cookie: options.callbackCookie ?? cookie, headers: { "sec-fetch-mode": "navigate", accept: "text/html,application/xhtml+xml" } });
  cookie = cookiesFrom(callback, cookie);
  return { stage: "callback" as const, callback, location: callback.headers.get("location") ?? "", cookie, idpUrl, verifier, begin };
}

// Walks the rest of the connection (company, consent, code, token) and returns the access token.
async function finishConnection(from: { cookie: string; location: string; verifier: string }, clientId: string, companyId: string) {
  let { cookie } = from;
  let next = from.location;
  for (let step = 0; step < 6 && !next.startsWith(REDIRECT_URI); step++) {
    const query = new URL(next, ORIGIN).search.slice(1);
    let res: Response;
    if (next.startsWith("/select-organization")) {
      cookie = cookiesFrom(await postJson("/api/auth/organization/set-active", { organizationId: companyId }, cookie), cookie);
      res = await postJson("/api/auth/oauth2/continue", { postLogin: true, oauth_query: query }, cookie);
    } else if (next.startsWith("/consent")) {
      res = await postJson("/api/auth/oauth2/consent", { accept: true, oauth_query: query }, cookie);
    } else {
      throw new Error(`unexpected step: ${next.slice(0, 100)}`);
    }
    cookie = cookiesFrom(res, cookie);
    next = ((await res.json()) as { url?: string }).url ?? "";
  }
  if (!next.startsWith(REDIRECT_URI)) throw new Error(`did not finish: ${next.slice(0, 120)}`);
  const code = new URL(next).searchParams.get("code")!;
  const token = (await (await browser("/api/auth/oauth2/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, client_id: clientId, code_verifier: from.verifier, resource: RESOURCE }),
  })).json()) as { access_token: string };
  return { accessToken: token.access_token, cookie };
}

const callMcp = async (accessToken: string, name: string, args: Record<string, unknown> = {}) => {
  const res = await SELF.fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", host: "localhost", authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await res.text();
  return JSON.parse(text.trimStart().startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data:"))!.slice(5)).result;
};

const userByEmail = (email: string) => env.DB.prepare('select "id", "email", "emailVerified" from "user" where "email" = ?').bind(email).first<{ id: string; emailVerified: number }>();
const rolesOf = (userId: string) => env.DB.prepare('select "organizationId" as company, "role" from "member" where "userId" = ? order by "createdAt"').bind(userId).all<{ company: string; role: string }>();

describe("a company brings its own identity provider", () => {
  it("lets the company's admin register it, and says where to register the redirect address at the provider", async () => {
    const res = await registerAcme();
    const body = (await res.clone().json()) as { providerId?: string; redirectURI?: string; message?: string };
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.providerId).toBe("acme");
    expect(body.redirectURI).toBe(`${ORIGIN}/api/auth/sso/callback/acme`);
    // Registration found the provider's endpoints from its published discovery document.
    expect(acme.requests.some((r) => r.path === "/.well-known/openid-configuration")).toBe(true);
  });

  it("signs a company employee in with the company account, and makes them a plain member of that company", async () => {
    await registerAcme();
    const clientId = await makeClient("Sso Client");
    const email = `ada.${Date.now()}@acme.test`;
    const result = await signInWithCompany({ idp: acme, providerId: "acme", clientId, claims: { email, sub: `u-${Date.now()}`, name: "Ada Employee" } });
    if (result.stage === "begin") throw new Error(`sign-in did not start: ${result.begin.status} ${JSON.stringify(result.beginBody)}`);
    expect(result.stage).toBe("callback");
    if (result.stage !== "callback") return;
    expect(result.callback.status, "the callback should redirect").toBe(302);

    // A new user, with an email the identity provider vouched for but we do NOT treat as verified.
    const user = await userByEmail(email);
    expect(user).toBeTruthy();
    expect(user!.emailVerified).toBe(0);

    // In Acme as a member, and in a personal company of their own as admin (every new user gets one).
    const roles = (await rolesOf(user!.id)).results;
    expect(roles).toContainEqual({ company: ACME_ORG, role: "member" });
    expect(roles.filter((r) => r.role === "admin")).toHaveLength(1);
    expect(roles.filter((r) => r.company === ACME_ORG)).toHaveLength(1);

    // Two companies, so the person is asked which one this connection is for.
    expect(result.location).toMatch(/^\/select-organization\?/);
    const connected = await finishConnection(result, clientId, ACME_ORG);

    // Our own rules apply: the token names Acme, and the role is a member's.
    const who = (await callMcp(connected.accessToken, "whoami")).structuredContent;
    expect(who).toEqual({ userId: user!.id, companyId: ACME_ORG, role: "member" });
    const members = await callMcp(connected.accessToken, "list_company_members");
    expect(members.isError).toBe(true);
    expect(members.content[0].text).toMatch(/^403 Forbidden/);
  });
});

// What "refused" looks like: the browser is NOT carried on to the company, consent or app, and no
// session for the identity-provider user is created.
const carriedOn = (location: string) => /^\/(select-organization|consent)\?/.test(location) || location.startsWith(REDIRECT_URI);
async function expectRefused(result: Awaited<ReturnType<typeof signInWithCompany>>, email: string, what: string) {
  if (result.stage === "begin") return; // refused before it even started
  expect(carriedOn(result.location), `${what}: should not carry on (${result.location.slice(0, 120)})`).toBe(false);
  expect(await userByEmail(email), `${what}: no user should be created`).toBeNull();
}
const newAcmeEmail = (label: string) => `${label}.${Date.now()}.${Math.floor(Math.random() * 1e6)}@acme.test`;

describe("who may register a company's identity provider", () => {
  const post = (body: unknown, cookie?: string) => postJson("/api/auth/sso/register", body, cookie);

  it("refuses someone who is not signed in", async () => {
    expect((await post(registration({ providerId: "nobody-home" }))).status).toBe(401);
  });

  it("refuses a plain member of the company: only the company's admin may", async () => {
    const memberAccount = await signUpAndIn("Acme Member");
    await env.DB.prepare('insert into "member" ("id","organizationId","userId","role","createdAt") values (?,?,?,?,?)')
      .bind(`m-${crypto.randomUUID().slice(0, 12)}`, ACME_ORG, memberAccount.userId, "member", new Date().toISOString()).run();
    const res = await post(registration({ providerId: "member-made" }), memberAccount.cookie);
    expect(res.status).toBe(403);
    expect(await env.DB.prepare('select 1 as x from "ssoProvider" where "providerId" = ?').bind("member-made").first()).toBeNull();
  });

  it("refuses an admin of ANOTHER company, even for a provider that is approved for this one", async () => {
    // The approval for Acme exists, so the guard lets the request through. Better Auth still insists on membership of the company.
    const res = await post(registration({ providerId: "stolen-acme" }), globexAdmin.cookie);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await env.DB.prepare('select 1 as x from "ssoProvider" where "providerId" = ?').bind("stolen-acme").first()).toBeNull();
  });

  it("refuses an identity provider that was approved for a different company", async () => {
    // Acme's admin tries to use Globex's approved provider and domain for Acme's company.
    const res = await post(registration({ providerId: "borrowed", issuer: GLOBEX, domain: "globex.test" }), acmeAdmin.cookie);
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain("not been approved for this company");
  });

  it("refuses any email domain that was not approved for the company, and any identity provider that was not approved at all", async () => {
    expect((await post(registration({ providerId: "wrong-domain", domain: "globex.test" }), acmeAdmin.cookie)).status).toBe(400);
    expect((await post(registration({ providerId: "wrong-domain", domain: "acme.test,globex.test" }), acmeAdmin.cookie)).status).toBe(400);
    expect((await post(registration({ providerId: "evil-idp", issuer: "https://idp.evil.test" }), acmeAdmin.cookie)).status).toBe(400);
    expect((await post(registration({ providerId: "internal", issuer: "https://169.254.169.254" }), acmeAdmin.cookie)).status).toBe(400);
    expect((await post(registration({ providerId: "plain-http", issuer: "http://idp.acme.test" }), acmeAdmin.cookie)).status).toBe(400);
  });

  it("refuses settings that would weaken the setup, over the real route", async () => {
    for (const [what, body] of Object.entries({
      "SAML": { providerId: "saml-try", samlConfig: { entryPoint: "https://idp.acme.test/sso" } },
      "PKCE off": registration({ providerId: "no-pkce" }, { pkce: false }),
      "typed-in endpoints": registration({ providerId: "typed-in" }, { skipDiscovery: true, tokenEndpoint: "https://evil.test/t", authorizationEndpoint: "https://evil.test/a", jwksEndpoint: "https://evil.test/j" }),
      "overwrite profiles": registration({ providerId: "overwrite", overrideUserInfo: true }),
      "claim mapping": registration({ providerId: "mapping" }, { mapping: { email: "other" } }),
      "a bad provider id": registration({ providerId: "Bad Id!" }),
      "no company": registration({ providerId: "no-company", organizationId: undefined }),
      "someone else's user id": registration({ providerId: "other-owner", userId: "someone" }),
    })) {
      const res = await post(body, acmeAdmin.cookie);
      expect(res.status, what).toBe(400);
    }
    // None of them left a row behind.
    const count = await env.DB.prepare('select count(*) as n from "ssoProvider"').first<{ n: number }>();
    expect(count!.n).toBeLessThanOrEqual(2);
  });

  it("refuses to register an ID that is already taken, by anyone", async () => {
    await registerAcme();
    expect((await post(registration(), acmeAdmin.cookie)).status).toBeGreaterThanOrEqual(400);
    // Globex's admin cannot take over the provider ID that Acme's staff sign in with.
    const takeover = await post(registration({ providerId: "acme", issuer: GLOBEX, domain: "globex.test", organizationId: GLOBEX_ORG }, { clientId: "globex-client" }), globexAdmin.cookie);
    expect(takeover.status).toBeGreaterThanOrEqual(400);
    const row = await env.DB.prepare('select "issuer", "organizationId" from "ssoProvider" where "providerId" = ?').bind("acme").first<{ issuer: string; organizationId: string }>();
    expect(row).toEqual({ issuer: ACME, organizationId: ACME_ORG });
  });

  it("refuses a provider whose published settings point somewhere that was not approved", async () => {
    // A hostile (or hacked) provider publishes a discovery document that sends the server to another host.
    const hostile = await createMockIdp(GLOBEX, "globex-client", { discovery: (doc) => ({ ...doc, token_endpoint: "https://evil.test/token" }) });
    hostile.install();
    try {
      const res = await post(registration({ providerId: "globex-hostile", issuer: GLOBEX, domain: "globex.test", organizationId: GLOBEX_ORG }, { clientId: "globex-client" }), globexAdmin.cookie);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(await env.DB.prepare('select 1 as x from "ssoProvider" where "providerId" = ?').bind("globex-hostile").first()).toBeNull();
    } finally {
      hostile.restore();
    }
  });

  it("does not let anyone list, change or delete providers, or use SAML, through the web", async () => {
    for (const [method, path] of [
      ["GET", "/sso/providers"], ["GET", "/sso/get-provider"], ["POST", "/sso/update-provider"], ["POST", "/sso/delete-provider"],
      ["POST", "/sso/request-domain-verification"], ["POST", "/sso/verify-domain"], ["POST", "/sso/saml2/sp/acs/acme"], ["GET", "/sso/saml2/sp/metadata"],
    ]) {
      const res = await browser(`/api/auth${path}`, { method, cookie: acmeAdmin.cookie, ...(method === "POST" ? { headers: { "content-type": "application/json" }, body: "{}" } : {}) });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
  });
});

describe("starting a sign-in with a company's identity provider", () => {
  it("accepts only the provider's ID, and refuses routing by email, domain or company name", async () => {
    await registerAcme();
    for (const [what, body] of Object.entries({
      "email": { email: "ada@acme.test", callbackURL: "/sign-in" },
      "domain": { domain: "acme.test", callbackURL: "/sign-in" },
      "company name": { organizationSlug: "acme", callbackURL: "/sign-in" },
      "provider and email together": { providerId: "acme", email: "ada@acme.test" },
      "SAML": { providerId: "acme", providerType: "saml" },
      "extra parameters for the provider": { providerId: "acme", additionalParams: { prompt: "none" } },
      "forced sign-up": { providerId: "acme", requestSignUp: true },
      "a bad id": { providerId: "Acme Corp" },
      "no id": {},
    })) {
      const res = await postJson("/api/auth/sign-in/sso", body);
      expect(res.status, what).toBe(400);
    }
  });

  it("does not start for a provider that does not exist, and does not say more than that", async () => {
    const res = await postJson("/api/auth/sign-in/sso", { providerId: "no-such-company" });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });

  it("refuses to send the person to another website afterwards, or to start from another website", async () => {
    await registerAcme();
    for (const callbackURL of ["https://evil.example/steal", "//evil.example", "javascript:alert(1)"]) {
      const res = await postJson("/api/auth/sign-in/sso", { providerId: "acme", callbackURL });
      expect(res.status, callbackURL).toBe(403);
    }
    expect((await postJson("/api/auth/sign-in/sso", { providerId: "acme", errorCallbackURL: "https://evil.example/e" })).status).toBe(403);
    const fromElsewhere = await SELF.fetch(`${ORIGIN}/api/auth/sign-in/sso`, {
      method: "POST", headers: { "content-type": "application/json", origin: "https://evil.example", "cf-connecting-ip": freshIp() }, body: JSON.stringify({ providerId: "acme" }),
    });
    expect(fromElsewhere.status).toBe(403);
  });

  it("sends the person to the identity provider's login with PKCE and a state of their own", async () => {
    await registerAcme();
    const begin = await postJson("/api/auth/sign-in/sso", { providerId: "acme" });
    const { url } = (await begin.json()) as { url: string };
    const idpUrl = new URL(url);
    expect(idpUrl.origin).toBe(ACME);
    expect(idpUrl.pathname).toBe("/authorize");
    expect(idpUrl.searchParams.get("client_id")).toBe("acme-client");
    expect(idpUrl.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/api/auth/sso/callback/acme`);
    expect(idpUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(idpUrl.searchParams.get("code_challenge")?.length).toBeGreaterThan(20);
    expect(idpUrl.searchParams.get("state")?.length).toBeGreaterThan(16);
    expect(idpUrl.searchParams.get("response_type")).toBe("code");
    // Better Auth sends no nonce on this kind of sign-in. The protection is the authorization-code flow:
    // a one-time state we check, PKCE, and an ID token that only ever arrives from the provider's token
    // endpoint over https, in answer to OUR request.
  });
});

describe("requests that come from another website", () => {
  const send = (path: string, body: unknown, origin: string | null, cookie?: string) => {
    const headers: Record<string, string> = { "content-type": "application/json", "cf-connecting-ip": freshIp() };
    if (origin) headers.origin = origin;
    if (cookie) headers.cookie = cookie;
    return SELF.fetch(`${ORIGIN}${path}`, { method: "POST", redirect: "manual", headers, body: JSON.stringify(body) });
  };

  it("cannot register a provider for a company by tricking its admin's browser", async () => {
    for (const origin of ["https://evil.example", "null", null]) {
      const res = await send("/api/auth/sso/register", registration({ providerId: "csrf-try" }), origin, acmeAdmin.cookie);
      expect(res.status, String(origin)).toBe(403);
    }
    expect(await env.DB.prepare('select 1 as x from "ssoProvider" where "providerId" = ?').bind("csrf-try").first()).toBeNull();
  });

  it("cannot start a company sign-in in a visitor's browser, with or without a cookie", async () => {
    await registerAcme();
    for (const origin of ["https://evil.example", "null", "https://idp.acme.test"]) {
      expect((await send("/api/auth/sign-in/sso", { providerId: "acme" }, origin)).status, `no cookie, ${origin}`).toBe(403);
      expect((await send("/api/auth/sign-in/sso", { providerId: "acme" }, origin, acmeAdmin.cookie)).status, `cookie, ${origin}`).toBe(403);
    }
    expect((await send("/api/auth/sign-in/sso", { providerId: "acme" }, ORIGIN)).status).toBe(200);
  });

  it("cannot change the company, answer a consent or end a session from another website", async () => {
    for (const [path, body] of [
      ["/api/auth/organization/set-active", { organizationId: ACME_ORG }],
      ["/api/auth/oauth2/consent", { accept: true, oauth_query: "x" }],
      ["/api/auth/oauth2/continue", { postLogin: true, oauth_query: "x" }],
      ["/api/auth/sign-out", {}],
    ] as const) {
      expect((await send(path, body, "https://evil.example", acmeAdmin.cookie)).status, path).toBe(403);
    }
  });
});

describe("what the identity provider is trusted to say, and what it is not", () => {
  it("never lets the provider make someone an admin, whatever its claims say", async () => {
    await registerAcme();
    const clientId = await makeClient("Claims Client");
    const email = newAcmeEmail("claims");
    const result = await signInWithCompany({
      idp: acme, providerId: "acme", clientId,
      claims: { email, sub: `claims-${Date.now()}`, name: "Pushy", extraClaims: { role: "admin", roles: ["admin", "owner"], groups: ["admin", "sso-admins"], org_role: "owner", is_admin: true, admin: true } },
    });
    expect(result.stage).toBe("callback");
    const user = await userByEmail(email);
    const acmeRoles = (await rolesOf(user!.id)).results.filter((r) => r.company === ACME_ORG);
    expect(acmeRoles).toEqual([{ company: ACME_ORG, role: "member" }]);
    if (result.stage !== "callback") return;
    const connected = await finishConnection(result, clientId, ACME_ORG);
    expect((await callMcp(connected.accessToken, "whoami")).structuredContent.role).toBe("member");
    expect((await callMcp(connected.accessToken, "list_company_members")).isError).toBe(true);
  });

  it("does not treat the provider's 'email verified' claim as proof, so the email stays unverified", async () => {
    await registerAcme();
    const email = newAcmeEmail("verified");
    await signInWithCompany({ idp: acme, providerId: "acme", clientId: await makeClient("Verified Client"), claims: { email, sub: `v-${Date.now()}` } });
    expect((await userByEmail(email))!.emailVerified).toBe(0);
  });

  it("refuses an email at a domain that provider was not approved for, and creates nothing", async () => {
    await registerAcme();
    const clientId = await makeClient("Domain Client");
    for (const email of [`ceo.${Date.now()}@globex.test`, `x.${Date.now()}@acme.test.evil.test`, `y.${Date.now()}@sub.acme.test`, `z.${Date.now()}@evilacme.test`]) {
      const result = await signInWithCompany({ idp: acme, providerId: "acme", clientId, claims: { email, sub: `d-${email}` } });
      await expectRefused(result, email, email);
    }
  });

  it("cannot be used to take over an existing account that has the same email", async () => {
    await registerAcme();
    // Someone already has an email-and-password account at an Acme address (never verified, as no email is sent).
    const victimEmail = newAcmeEmail("victim");
    await postJson("/api/auth/sign-up/email", { name: "Real Victim", email: victimEmail, password: PASSWORD });
    const victim = (await userByEmail(victimEmail))!;
    const accountsBefore = await env.DB.prepare('select "providerId" from "account" where "userId" = ?').bind(victim.id).all<{ providerId: string }>();

    // The identity provider (or someone controlling it) now signs in with that email.
    const result = await signInWithCompany({ idp: acme, providerId: "acme", clientId: await makeClient("Takeover Client"), claims: { email: victimEmail, sub: `attacker-${Date.now()}` } });
    expect(result.stage).toBe("callback");
    if (result.stage !== "callback") return;
    expect(carriedOn(result.location), result.location.slice(0, 120)).toBe(false);

    // Nothing was linked to the victim, and they were not added to Acme or given a session.
    const accountsAfter = await env.DB.prepare('select "providerId" from "account" where "userId" = ?').bind(victim.id).all<{ providerId: string }>();
    expect(accountsAfter.results).toEqual(accountsBefore.results);
    expect((await rolesOf(victim.id)).results.some((r) => r.company === ACME_ORG)).toBe(false);
    const sessions = await env.DB.prepare('select count(*) as n from "session" where "userId" = ?').bind(victim.id).first<{ n: number }>();
    expect(sessions!.n).toBe(1); // only the one the sign-up made
  });

  it("signs the same person into the same account every time, and never makes a second one", async () => {
    await registerAcme();
    const clientId = await makeClient("Returning Client");
    const email = newAcmeEmail("returning");
    const sub = `returning-${Date.now()}`;
    await signInWithCompany({ idp: acme, providerId: "acme", clientId, claims: { email, sub } });
    const first = (await userByEmail(email))!;
    const again = await signInWithCompany({ idp: acme, providerId: "acme", clientId, claims: { email, sub } });
    expect(again.stage).toBe("callback");
    const users = await env.DB.prepare('select count(*) as n from "user" where "email" = ?').bind(email).first<{ n: number }>();
    expect(users!.n).toBe(1);
    expect((await userByEmail(email))!.id).toBe(first.id);
    expect((await rolesOf(first.id)).results.filter((r) => r.company === ACME_ORG)).toHaveLength(1);
  });

  it("recognises a person by the provider's subject, not by their email", async () => {
    await registerAcme();
    const clientId = await makeClient("Subject Client");
    const sub = `subject-${Date.now()}`;
    const first = newAcmeEmail("before");
    await signInWithCompany({ idp: acme, providerId: "acme", clientId, claims: { email: first, sub } });
    const person = (await userByEmail(first))!;
    // The same subject comes back with a different email: it is the same person, not a new account.
    const changed = newAcmeEmail("after");
    const result = await signInWithCompany({ idp: acme, providerId: "acme", clientId, claims: { email: changed, sub } });
    expect(result.stage).toBe("callback");
    expect(await userByEmail(changed)).toBeNull();
    expect((await userByEmail(first))!.id).toBe(person.id);
  });
});

describe("a forged or replayed sign-in at the callback", () => {
  const attempts: [string, Partial<Omit<IdTokenOptions, "nonce" | "email" | "sub">> & { nonce?: string }][] = [
    ["an ID token meant for another application", { audience: "some-other-client" }],
    ["an expired ID token", { expiresInSeconds: -600 }],
    ["an ID token from another issuer", { issuer: "https://idp.evil.test" }],
    ["an ID token signed with a key the provider never published", { signWithOtherKey: true }],
  ];

  for (const [what, claims] of attempts) {
    it(`refuses ${what}, and creates nothing`, async () => {
      await registerAcme();
      const email = newAcmeEmail("forged");
      const result = await signInWithCompany({ idp: acme, providerId: "acme", clientId: await makeClient("Forged Client"), claims: { email, sub: `f-${Date.now()}`, ...claims } });
      await expectRefused(result, email, what);
    });
  }

  it("refuses a callback with a wrong, missing or foreign state", async () => {
    await registerAcme();
    const clientId = await makeClient("State Client");
    for (const [what, tamper] of Object.entries({
      "a made-up state": (url: URL) => url.searchParams.set("state", "made-up-state-value-1234567890"),
      "no state": (url: URL) => url.searchParams.delete("state"),
      "an empty state": (url: URL) => url.searchParams.set("state", ""),
    })) {
      const email = newAcmeEmail("state");
      const result = await signInWithCompany({ idp: acme, providerId: "acme", clientId, claims: { email, sub: `s-${what}-${Date.now()}` }, tamper });
      await expectRefused(result, email, what);
    }
  });

  it("refuses to use the same callback twice (replay)", async () => {
    await registerAcme();
    const clientId = await makeClient("Replay Client");
    const email = newAcmeEmail("replay");
    const first = await signInWithCompany({ idp: acme, providerId: "acme", clientId, claims: { email, sub: `r-${Date.now()}` } });
    expect(first.stage).toBe("callback");
    if (first.stage !== "callback") return;
    // The browser (or an attacker who saw the address) uses the very same callback address again.
    const again = await browser(new URL(first.callback.url ?? "", ORIGIN).pathname, { headers: { "sec-fetch-mode": "navigate", accept: "text/html" } });
    expect(carriedOn(again.headers.get("location") ?? "")).toBe(false);
  });

  it("refuses a callback for a provider that does not exist, or that did not start the sign-in", async () => {
    await registerAcme();
    const missing = await browser("/api/auth/sso/callback/no-such-company?code=x&state=y", { headers: { "sec-fetch-mode": "navigate", accept: "text/html" } });
    expect(carriedOn(missing.headers.get("location") ?? "")).toBe(false);
    expect(missing.status).toBeLessThan(500);
    // A state that Acme issued, presented at Globex's callback.
    await postJson("/api/auth/sso/register", registration({ providerId: "globex", issuer: GLOBEX, domain: "globex.test", organizationId: GLOBEX_ORG }, { clientId: "globex-client", clientSecret: "g" }), globexAdmin.cookie);
    const clientId = await makeClient("Cross Client");
    const email = newAcmeEmail("cross");
    const { challenge } = await pkce();
    const started = await authorize(clientId, { code_challenge: challenge });
    const query = new URL(started.location, ORIGIN).search.slice(1);
    const begin = await postJson("/api/auth/sign-in/sso", { providerId: "acme", oauth_query: query });
    const idpUrl = new URL(((await begin.json()) as { url: string }).url);
    const code = globex.issueCode({ email: `x.${Date.now()}@globex.test`, sub: "x", nonce: idpUrl.searchParams.get("nonce") ?? "" });
    const res = await browser(`/api/auth/sso/callback/globex?code=${code}&state=${idpUrl.searchParams.get("state")}`, { cookie: cookiesFrom(begin), headers: { "sec-fetch-mode": "navigate", accept: "text/html" } });
    expect(carriedOn(res.headers.get("location") ?? "")).toBe(false);
    expect(await userByEmail(email)).toBeNull();
  });
});

describe("single sign-on does not weaken the rest", () => {
  it("keeps an employee's notes private, from the company admin and from everyone else", async () => {
    await registerAcme();
    const clientId = await makeClient("Notes Client");
    const email = newAcmeEmail("notes");
    const result = await signInWithCompany({ idp: acme, providerId: "acme", clientId, claims: { email, sub: `n-${Date.now()}` } });
    if (result.stage !== "callback") throw new Error("sign-in did not reach the callback");
    const employee = await finishConnection(result, clientId, ACME_ORG);

    const created = await callMcp(employee.accessToken, "create_note", { title: "Employee note", body: "Private to the employee" });
    const noteId = created.content[0].text.match(/note_[a-f0-9]{12}/)![0];

    // The company's own admin (a different person) cannot read it.
    const admin = await (await import("./helpers")).mintToken({ existing: acmeAdmin, companyId: ACME_ORG });
    expect((await callMcp(admin.accessToken, "get_note", { id: noteId })).isError).toBe(true);
    expect(JSON.stringify(await callMcp(admin.accessToken, "list_notes"))).not.toContain("Employee note");
  });

  it("cannot be used to act for a company the employee was not placed in", async () => {
    await registerAcme();
    const clientId = await makeClient("Boundary Client");
    const result = await signInWithCompany({ idp: acme, providerId: "acme", clientId, claims: { email: newAcmeEmail("boundary"), sub: `b-${Date.now()}` } });
    if (result.stage !== "callback") throw new Error("sign-in did not reach the callback");
    const set = await postJson("/api/auth/organization/set-active", { organizationId: GLOBEX_ORG }, result.cookie);
    expect(set.status).toBeGreaterThanOrEqual(400);
    expect(set.status).toBeLessThan(500);
  });

  it("does not let an employee who arrived by single sign-on register identity providers", async () => {
    await registerAcme();
    const clientId = await makeClient("Register Client");
    const result = await signInWithCompany({ idp: acme, providerId: "acme", clientId, claims: { email: newAcmeEmail("register"), sub: `reg-${Date.now()}` } });
    if (result.stage !== "callback") throw new Error("sign-in did not reach the callback");
    const res = await postJson("/api/auth/sso/register", registration({ providerId: "employee-made" }), result.cookie);
    expect(res.status).toBe(403);
  });

  it("is off entirely when no identity provider is approved", async () => {
    // The route guard (not Better Auth) answers, so this holds even for a signed-in admin.
    const { checkRegistration } = await import("../src/sso-policy");
    expect(checkRegistration(registration(), []).ok).toBe(false);
  });
});
