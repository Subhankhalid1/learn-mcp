import { describe, expect, it } from "vitest";
import { isAllowedAuthRoute } from "../src/http-security";
import {
  PROVIDER_ID_PATTERN, approvedOrigins, checkRegistration, checkSsoSignIn, emailAllowedForProvider, parseApprovedIdps, type ApprovedIdp,
} from "../src/sso-policy";

const ACME: ApprovedIdp = { organizationId: "org-acme", origin: "https://idp.acme.test", domains: ["acme.test", "acme-staff.test"] };
const valid = () => ({
  providerId: "acme",
  issuer: "https://idp.acme.test",
  domain: "acme.test",
  organizationId: "org-acme",
  oidcConfig: { clientId: "client-1", clientSecret: "secret-1" },
});
const rejected = (body: unknown, approved = [ACME]) => {
  const result = checkRegistration(body, approved);
  expect(result.ok, JSON.stringify(body)).toBe(false);
  return (result as { message: string }).message;
};

describe("the list of approved identity providers", () => {
  it("reads a well-formed list, one entry per company, provider and domains", () => {
    const list = parseApprovedIdps('[{"organizationId":"org-acme","origin":"https://idp.acme.test","domains":["acme.test"]}]');
    expect(list).toEqual([{ organizationId: "org-acme", origin: "https://idp.acme.test", domains: ["acme.test"] }]);
    expect(approvedOrigins([...list, ...list])).toEqual(["https://idp.acme.test"]);
  });

  it("means no single sign-on when it is empty or missing", () => {
    for (const nothing of [undefined, "", "   ", "[]"]) expect(parseApprovedIdps(nothing)).toEqual([]);
  });

  it("throws on a mistake, so a typo can never quietly approve more than intended", () => {
    const entry = (over: Record<string, unknown>) => JSON.stringify([{ organizationId: "org-a", origin: "https://idp.acme.test", domains: ["acme.test"], ...over }]);
    expect(() => parseApprovedIdps("not json")).toThrow(/valid JSON/);
    expect(() => parseApprovedIdps("{}")).toThrow(/list/);
    expect(() => parseApprovedIdps("[1]")).toThrow(/object/);
    expect(() => parseApprovedIdps(entry({ extra: 1 }))).toThrow(/should not have/);
    expect(() => parseApprovedIdps(entry({ organizationId: "" }))).toThrow(/organizationId/);
    expect(() => parseApprovedIdps(entry({ organizationId: "a b" }))).toThrow(/organizationId/);
    expect(() => parseApprovedIdps(entry({ organizationId: "a:b" }))).toThrow(/organizationId/);
    expect(() => parseApprovedIdps(entry({ domains: [] }))).toThrow(/email domains/);
    expect(() => parseApprovedIdps(entry({ domains: ["Not A Domain"] }))).toThrow(/invalid email domain/);
    expect(() => parseApprovedIdps(entry({ domains: ["nodot"] }))).toThrow(/invalid email domain/);
    expect(() => parseApprovedIdps(entry({ domains: ["a.test,b.test"] }))).toThrow(/invalid email domain/);
    expect(() => parseApprovedIdps(JSON.stringify(Array.from({ length: 101 }, () => ({})))).toString()).toThrow(/at most 100/);
  });

  it("refuses origins that are not a plain public https host", () => {
    for (const origin of [
      "http://idp.acme.test", "https://idp.acme.test/path", "https://idp.acme.test/?x=1", "https://user:pass@idp.acme.test",
      "https://idp.acme.test:8443", "https://localhost", "https://127.0.0.1", "https://10.0.0.5", "https://[::1]", "https://169.254.169.254",
      "https://intranet", "https://idp.acme.local", "https://db.internal", "https://x.localhost", "not a url", "",
    ]) {
      expect(() => parseApprovedIdps(JSON.stringify([{ organizationId: "o", origin, domains: ["acme.test"] }])), origin).toThrow();
    }
  });
});

describe("what a company may register", () => {
  it("accepts a complete, approved registration, and returns only the fields it checked", () => {
    const result = checkRegistration(valid(), [ACME]);
    expect(result).toEqual({
      ok: true,
      value: { providerId: "acme", issuer: "https://idp.acme.test", domain: "acme.test", organizationId: "org-acme", oidcConfig: { clientId: "client-1", clientSecret: "secret-1", pkce: true } },
    });
  });

  it("accepts the optional settings that are safe", () => {
    const result = checkRegistration({ ...valid(), oidcConfig: { ...valid().oidcConfig, scopes: ["openid", "email"], discoveryEndpoint: "https://idp.acme.test/.well-known/openid-configuration", tokenEndpointAuthentication: "client_secret_post", pkce: true, skipDiscovery: false } }, [ACME]);
    expect(result.ok).toBe(true);
    expect((result as any).value.oidcConfig).toMatchObject({ scopes: ["openid", "email"], tokenEndpointAuthentication: "client_secret_post", pkce: true });
    expect((result as any).value.oidcConfig).not.toHaveProperty("skipDiscovery");
  });

  it("is off when nothing is approved", () => {
    expect(checkRegistration(valid(), []).ok).toBe(false);
  });

  it("refuses an identity provider that was approved for a DIFFERENT company", () => {
    expect(rejected({ ...valid(), organizationId: "org-someone-else" })).toContain("not been approved for this company");
  });

  it("refuses an identity provider that was not approved at all, however it is written", () => {
    for (const issuer of [
      "https://idp.evil.test", "https://idp.acme.test.evil.test", "https://evil.test/idp.acme.test", "http://idp.acme.test",
      "https://idp.acme.test:8443", "https://user@idp.acme.test", "https://IDP.ACME.TEST.evil.test", "ftp://idp.acme.test", "javascript:alert(1)", "", 7,
    ]) rejected({ ...valid(), issuer });
  });

  it("accepts an issuer with a path on the approved host, such as an Okta authorization server", () => {
    expect(checkRegistration({ ...valid(), issuer: "https://idp.acme.test/oauth2/default" }, [ACME]).ok).toBe(true);
  });

  it("only lets a company claim the email domains that were approved for it", () => {
    expect(checkRegistration({ ...valid(), domain: "acme-staff.test" }, [ACME]).ok).toBe(true);
    for (const domain of ["victim.test", "acme.test,victim.test", "sub.acme.test", "ACME.TEST", "acme.test ", "", "acme", 7]) rejected({ ...valid(), domain });
  });

  it("requires a provider ID of a safe shape, and the company it signs people in to", () => {
    for (const providerId of ["a", "ab", "-acme", "acme-", "Acme", "acme corp", "acme/evil", "acme.evil", "../x", "a".repeat(41), "", 7]) rejected({ ...valid(), providerId });
    for (const organizationId of ["", undefined, 5, "x".repeat(201)]) rejected({ ...valid(), organizationId });
    expect(PROVIDER_ID_PATTERN.test("acme-corp-2")).toBe(true);
  });

  it("refuses every field that would weaken or redirect the setup, instead of ignoring it", () => {
    const reasons: Record<string, unknown>[] = [
      { samlConfig: { entryPoint: "https://idp.acme.test/sso" } },
      { overrideUserInfo: true },
      { skipDiscovery: true },
      { mapping: { email: "other" } },
      { userId: "someone" },
      { id: "x" },
      { domainVerified: true },
      { trustEmailVerified: true },
      { __proto__: { admin: true }, constructor: "x" },
    ];
    for (const extra of reasons) {
      const body = JSON.parse(JSON.stringify({ ...valid() }));
      Object.assign(body, JSON.parse(JSON.stringify(extra)));
      if (Object.keys(extra).length && Object.keys(JSON.parse(JSON.stringify(extra))).length) rejected(body);
    }
    for (const oidcExtra of [
      { skipDiscovery: true }, { pkce: false }, { authorizationEndpoint: "https://evil.test/a" }, { tokenEndpoint: "https://evil.test/t" },
      { jwksEndpoint: "https://evil.test/j" }, { userInfoEndpoint: "https://evil.test/u" }, { mapping: { id: "sub" } }, { overrideUserInfo: true },
      { privateKeyJwk: {} }, { scopes: ["openid", "admin"] }, { scopes: "openid" }, { tokenEndpointAuthentication: "none" },
      { discoveryEndpoint: "https://evil.test/.well-known/openid-configuration" }, { discoveryEndpoint: "http://idp.acme.test/x" }, { discoveryEndpoint: "https://127.0.0.1/x" },
      { clientId: "" }, { clientId: 5 }, { clientSecret: "" }, { clientSecret: "x".repeat(1001) },
    ]) rejected({ ...valid(), oidcConfig: { ...valid().oidcConfig, ...oidcExtra } });
  });

  it("refuses a body that is not an object, or lacks the OpenID Connect settings", () => {
    for (const body of [null, undefined, "x", 5, [], [valid()]]) rejected(body);
    rejected({ ...valid(), oidcConfig: undefined });
    rejected({ ...valid(), oidcConfig: "x" });
    rejected({ ...valid(), oidcConfig: [] });
  });
});

describe("how a sign-in with a company's identity provider may start", () => {
  it("takes only the provider's ID, plus the signed request and the redirect fields", () => {
    // Better Auth needs a callbackURL, so a safe relative one is filled in when none is given.
    expect(checkSsoSignIn({ providerId: "acme" })).toEqual({ ok: true, value: { providerId: "acme", callbackURL: "/sign-in" } });
    expect(checkSsoSignIn({ providerId: "acme", oauth_query: "a=b&sig=c", callbackURL: "/consent", loginHint: "a@acme.test" })).toEqual({
      ok: true,
      value: { providerId: "acme", oauth_query: "a=b&sig=c", callbackURL: "/consent", loginHint: "a@acme.test" },
    });
  });

  it("refuses routing by email, domain or company name, and every other field", () => {
    for (const extra of [
      { email: "a@acme.test" }, { domain: "acme.test" }, { organizationSlug: "acme" }, { providerType: "saml" },
      { additionalParams: { prompt: "none" } }, { requestSignUp: true }, { scopes: ["openid"] },
    ]) {
      const result = checkSsoSignIn({ providerId: "acme", ...extra });
      expect(result.ok, JSON.stringify(extra)).toBe(false);
    }
    // No provider ID at all, so there is nothing else it could be routed by.
    for (const body of [{ email: "a@acme.test" }, { domain: "acme.test" }, {}, null, "x", []]) expect(checkSsoSignIn(body).ok).toBe(false);
  });

  it("refuses a provider ID of the wrong shape, and oversized fields", () => {
    for (const providerId of ["A", "Acme", "acme corp", "acme/../x", "", "a".repeat(41), 7, undefined]) expect(checkSsoSignIn({ providerId }).ok, String(providerId)).toBe(false);
    expect(checkSsoSignIn({ providerId: "acme", oauth_query: "x".repeat(4097) }).ok).toBe(false);
    expect(checkSsoSignIn({ providerId: "acme", loginHint: "x".repeat(321) }).ok).toBe(false);
    expect(checkSsoSignIn({ providerId: "acme", callbackURL: 5 }).ok).toBe(false);
  });
});

describe("whose email may arrive through a company's identity provider", () => {
  it("accepts only an address at one of the provider's approved domains", () => {
    expect(emailAllowedForProvider("ada@acme.test", "acme.test")).toBe(true);
    expect(emailAllowedForProvider("ADA@ACME.TEST", "acme.test")).toBe(true);
    expect(emailAllowedForProvider("ada@acme-staff.test", "acme.test, acme-staff.test")).toBe(true);
  });

  it("refuses everything else, including look-alikes, subdomains and a missing provider", () => {
    for (const email of ["ada@victim.test", "ada@sub.acme.test", "ada@acme.test.evil.test", "ada@evilacme.test", "ada@acme.testx", "acme.test", "@acme.test", "ada@", "", "ada@acme.test@evil.test"]) {
      expect(emailAllowedForProvider(email, "acme.test"), email).toBe(false);
    }
    expect(emailAllowedForProvider("ada@acme.test", undefined)).toBe(false);
    expect(emailAllowedForProvider("ada@acme.test", "")).toBe(false);
    expect(emailAllowedForProvider("ada@acme.test", null)).toBe(false);
  });
});

describe("which single sign-on routes are reachable", () => {
  it("opens exactly register, company sign-in and the provider callback", () => {
    expect(isAllowedAuthRoute("POST", "/api/auth/sso/register")).toBe(true);
    expect(isAllowedAuthRoute("POST", "/api/auth/sign-in/sso")).toBe(true);
    expect(isAllowedAuthRoute("GET", "/api/auth/sso/callback/acme")).toBe(true);
    expect(isAllowedAuthRoute("GET", "/api/auth/sso/callback/acme-corp-2")).toBe(true);
  });

  it("keeps everything else of the plugin closed, and the callback pattern strict", () => {
    for (const [method, path] of [
      ["GET", "/api/auth/sso/providers"], ["GET", "/api/auth/sso/get-provider"], ["POST", "/api/auth/sso/update-provider"], ["POST", "/api/auth/sso/delete-provider"],
      ["POST", "/api/auth/sso/request-domain-verification"], ["POST", "/api/auth/sso/verify-domain"], ["GET", "/api/auth/sso/saml2/callback/acme"],
      ["POST", "/api/auth/sso/saml2/callback/acme"], ["POST", "/api/auth/sso/saml2/sp/acs/acme"], ["GET", "/api/auth/sso/saml2/sp/metadata"],
      ["GET", "/api/auth/sso/callback"], ["GET", "/api/auth/sso/callback/"], ["POST", "/api/auth/sso/callback/acme"],
      ["GET", "/api/auth/sso/callback/Acme"], ["GET", "/api/auth/sso/callback/a"], ["GET", "/api/auth/sso/callback/acme/extra"],
      ["GET", "/api/auth/sso/callback/acme%2Fx"], ["GET", "/api/auth/sso/callback/../register"], ["GET", "/api/auth/sso/callback/acme?x=1"],
      ["GET", "/api/auth/sso/callback/-acme"], ["GET", "/api/auth/sso/callback/acme-"], ["GET", `/api/auth/sso/callback/${"a".repeat(41)}`],
      ["GET", "/api/auth/sso/register"], ["PUT", "/api/auth/sso/register"], ["GET", "/api/auth/sign-in/sso"],
    ]) expect(isAllowedAuthRoute(method, path), `${method} ${path}`).toBe(false);
  });
});
