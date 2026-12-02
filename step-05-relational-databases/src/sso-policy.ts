// Rules for single sign-on (SSO), so that a company can bring its own identity provider
// (IdP) without being able to harm anyone else. Everything here is plain checking code with
// no Better Auth in it, so it is easy to read and to test.
//
// The risks, and what answers each:
//
//  1. A company could register an IdP at ANY address, and Better Auth's server would then fetch
//     from it (a way to reach internal services). So only IdPs that Stockroom has APPROVED
//     can be registered. The operator lists them in the SSO_APPROVED_IDPS setting.
//  2. A company could claim someone else's email domain, and either capture their staff's
//     sign-ins or create accounts that squat on their email addresses. So each approval names
//     the COMPANY it is for, the identity provider, and the email domains that provider may
//     speak for. A different company cannot use that approval, and nothing else is accepted.
//  3. Signing in by email domain would let a company register the domain of another and
//     redirect that company's staff to its own login page. So a sign-in must name the
//     provider's ID, and domain-based routing is refused.
//  4. A registrant could weaken the settings (turn PKCE off, map claims, overwrite profiles,
//     point endpoints anywhere). So only a short list of fields is accepted, and the rest is
//     refused, not ignored.

export type ApprovedIdp = { organizationId: string; origin: string; domains: string[] };

// A provider ID is what people type to sign in with their company: short, lowercase, no spaces.
export const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;

const DOMAIN_PATTERN = /^(?!-)[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63})+$/;

export type Checked<T> = { ok: true; value: T } | { ok: false; message: string };
const fail = (message: string): { ok: false; message: string } => ({ ok: false, message });

// A host that is an IP address, or a name that only makes sense inside a network.
function isInternalHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".lan") ||
    !host.includes(".") ||
    /^\d{1,3}(\.\d{1,3}){3}$/.test(host) ||
    host.includes(":") ||
    host.startsWith("[")
  );
}

// An https address with a real host, no username, password or port, and (when `bare`) no path.
function parseSafeHttpsUrl(value: unknown, what: string, bare = false): Checked<URL> {
  if (typeof value !== "string" || value.length > 2000) return fail(`${what} must be an https address.`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return fail(`${what} is not a valid address.`);
  }
  if (url.protocol !== "https:") return fail(`${what} must use https.`);
  if (url.username || url.password) return fail(`${what} must not contain a username or password.`);
  if (url.port) return fail(`${what} must not use a custom port.`);
  if (url.hash) return fail(`${what} must not contain a fragment.`);
  if (isInternalHost(url.hostname)) return fail(`${what} must be a public host name.`);
  if (bare && (url.pathname !== "/" || url.search)) return fail(`${what} must be just an origin, such as https://idp.example.com.`);
  return { ok: true, value: url };
}

// Reads the SSO_APPROVED_IDPS setting. If it is present but malformed this THROWS, so a typo
// can never quietly widen what is approved. An empty or missing setting means no SSO at all.
export function parseApprovedIdps(raw: string | undefined): ApprovedIdp[] {
  if (!raw || !raw.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("SSO_APPROVED_IDPS is not valid JSON.");
  }
  if (!Array.isArray(parsed) || parsed.length > 100) throw new Error("SSO_APPROVED_IDPS must be a list of at most 100 entries.");

  return parsed.map((entry, index) => {
    const label = `SSO_APPROVED_IDPS entry ${index + 1}`;
    if (!entry || typeof entry !== "object") throw new Error(`${label} must be an object.`);
    const { organizationId, origin, domains, ...extra } = entry as Record<string, unknown>;
    if (Object.keys(extra).length) throw new Error(`${label} has fields it should not have: ${Object.keys(extra).join(", ")}.`);
    if (typeof organizationId !== "string" || organizationId.length < 1 || organizationId.length > 200 || /\s|:/.test(organizationId)) {
      throw new Error(`${label} needs the organizationId of the company it is for.`);
    }
    const url = parseSafeHttpsUrl(origin, `${label} origin`, true);
    if (!url.ok) throw new Error(url.message);
    if (!Array.isArray(domains) || domains.length === 0 || domains.length > 20) throw new Error(`${label} needs a list of 1 to 20 email domains.`);
    for (const domain of domains) {
      if (typeof domain !== "string" || !DOMAIN_PATTERN.test(domain)) throw new Error(`${label} has an invalid email domain: ${String(domain).slice(0, 60)}.`);
    }
    return { organizationId, origin: url.value.origin, domains: domains as string[] };
  });
}

export const approvedOrigins = (idps: ApprovedIdp[]) => [...new Set(idps.map((idp) => idp.origin))];

// What a company may register. Anything not on this list is refused.
export type SanitizedRegistration = {
  providerId: string;
  issuer: string;
  domain: string;
  organizationId: string;
  oidcConfig: {
    clientId: string;
    clientSecret: string;
    scopes?: string[];
    discoveryEndpoint?: string;
    tokenEndpointAuthentication?: "client_secret_basic" | "client_secret_post";
    pkce: true;
  };
};

const REGISTRATION_FIELDS = new Set(["providerId", "issuer", "domain", "organizationId", "oidcConfig"]);
const OIDC_FIELDS = new Set(["clientId", "clientSecret", "scopes", "discoveryEndpoint", "tokenEndpointAuthentication", "pkce", "skipDiscovery"]);
const ALLOWED_SCOPES = new Set(["openid", "email", "profile"]);

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown, min: number, max: number) => typeof value === "string" && value.length >= min && value.length <= max;

export function checkRegistration(body: unknown, approved: ApprovedIdp[]): Checked<SanitizedRegistration> {
  if (approved.length === 0) return fail("Single sign-in is not switched on for this server.");
  if (!isObject(body)) return fail("Send a JSON object.");
  for (const key of Object.keys(body)) {
    if (!REGISTRATION_FIELDS.has(key)) {
      return fail(`The field '${key}' is not accepted. Only OpenID Connect providers can be registered, with: providerId, issuer, domain, organizationId and oidcConfig.`);
    }
  }

  if (typeof body.providerId !== "string" || !PROVIDER_ID_PATTERN.test(body.providerId)) {
    return fail("providerId must be 3 to 40 characters: lowercase letters, digits and hyphens, not starting or ending with a hyphen.");
  }
  if (!text(body.organizationId, 1, 200)) return fail("organizationId is required: the company this provider signs people in to.");

  const issuer = parseSafeHttpsUrl(body.issuer, "issuer");
  if (!issuer.ok) return issuer;
  // The approval must be for THIS company and THIS identity provider.
  const idp = approved.find((entry) => entry.origin === issuer.value.origin && entry.organizationId === body.organizationId);
  if (!idp) return fail("That identity provider has not been approved for this company. Ask Stockroom to review and approve it first.");

  if (typeof body.domain !== "string" || body.domain.includes(",") || !DOMAIN_PATTERN.test(body.domain)) {
    return fail("domain must be one email domain, such as acme.com.");
  }
  if (!idp.domains.includes(body.domain)) {
    return fail(`Stockroom has not approved ${body.domain} for that identity provider.`);
  }

  if (!isObject(body.oidcConfig)) return fail("oidcConfig is required: only OpenID Connect providers are supported.");
  for (const key of Object.keys(body.oidcConfig)) {
    if (!OIDC_FIELDS.has(key)) return fail(`oidcConfig.${key} is not accepted.`);
  }
  const oidc = body.oidcConfig;
  if (!text(oidc.clientId, 1, 300)) return fail("oidcConfig.clientId is required.");
  if (!text(oidc.clientSecret, 1, 1000)) return fail("oidcConfig.clientSecret is required.");
  if (oidc.pkce !== undefined && oidc.pkce !== true) return fail("PKCE cannot be turned off.");
  if (oidc.skipDiscovery !== undefined && oidc.skipDiscovery !== false) {
    return fail("The provider's endpoints are found from its published discovery document, and cannot be typed in.");
  }

  const value: SanitizedRegistration = {
    providerId: body.providerId,
    issuer: body.issuer as string,
    domain: body.domain,
    organizationId: body.organizationId as string,
    oidcConfig: { clientId: oidc.clientId as string, clientSecret: oidc.clientSecret as string, pkce: true },
  };

  if (oidc.scopes !== undefined) {
    if (!Array.isArray(oidc.scopes) || oidc.scopes.length > 5 || oidc.scopes.some((scope) => typeof scope !== "string" || !ALLOWED_SCOPES.has(scope))) {
      return fail("oidcConfig.scopes may only contain openid, email and profile.");
    }
    value.oidcConfig.scopes = oidc.scopes as string[];
  }
  if (oidc.discoveryEndpoint !== undefined) {
    const endpoint = parseSafeHttpsUrl(oidc.discoveryEndpoint, "oidcConfig.discoveryEndpoint");
    if (!endpoint.ok) return endpoint;
    if (endpoint.value.origin !== idp.origin) return fail("oidcConfig.discoveryEndpoint must be on the same host as the issuer.");
    value.oidcConfig.discoveryEndpoint = oidc.discoveryEndpoint as string;
  }
  if (oidc.tokenEndpointAuthentication !== undefined) {
    if (oidc.tokenEndpointAuthentication !== "client_secret_basic" && oidc.tokenEndpointAuthentication !== "client_secret_post") {
      return fail("oidcConfig.tokenEndpointAuthentication must be client_secret_basic or client_secret_post.");
    }
    value.oidcConfig.tokenEndpointAuthentication = oidc.tokenEndpointAuthentication;
  }
  return { ok: true, value };
}

// How a sign-in with a company's identity provider may start. Only the provider's ID picks
// the provider. Email, domain and company-name routing are refused, because they would let
// one company capture the staff of another by registering the same domain.
export type SanitizedSsoSignIn = {
  providerId: string;
  oauth_query?: string;
  // Better Auth requires one. It is where the person lands if this sign-in is not part of
  // connecting an app (when it is, the connection carries on instead). A relative address, so
  // it can only be on this server.
  callbackURL: string;
  errorCallbackURL?: string;
  newUserCallbackURL?: string;
  loginHint?: string;
};

const SIGN_IN_FIELDS = new Set(["providerId", "oauth_query", "callbackURL", "errorCallbackURL", "newUserCallbackURL", "loginHint"]);

export function checkSsoSignIn(body: unknown): Checked<SanitizedSsoSignIn> {
  if (!isObject(body)) return fail("Send a JSON object.");
  for (const key of Object.keys(body)) {
    if (!SIGN_IN_FIELDS.has(key)) {
      return fail(`The field '${key}' is not accepted. Sign in with your company by its ID (providerId), not by email or domain.`);
    }
  }
  if (typeof body.providerId !== "string" || !PROVIDER_ID_PATTERN.test(body.providerId)) {
    return fail("Enter your company's sign-in ID: lowercase letters, digits and hyphens.");
  }
  const value: SanitizedSsoSignIn = { providerId: body.providerId, callbackURL: "/sign-in" };
  for (const key of ["oauth_query", "callbackURL", "errorCallbackURL", "newUserCallbackURL"] as const) {
    if (body[key] !== undefined) {
      if (!text(body[key], 0, 4096)) return fail(`${key} is not valid.`);
      value[key] = body[key] as string;
    }
  }
  if (body.loginHint !== undefined) {
    if (!text(body.loginHint, 0, 320)) return fail("loginHint is not valid.");
    value.loginHint = body.loginHint as string;
  }
  return { ok: true, value };
}

// Checked when a NEW person signs in through a company's identity provider. Their email
// must be at the domain Stockroom approved for that provider (exact match, no subdomains),
// so an identity provider cannot create accounts for addresses that belong to other people.
export function emailAllowedForProvider(email: string, providerDomain: string | undefined | null): boolean {
  if (!providerDomain) return false;
  const at = email.lastIndexOf("@");
  if (at < 1) return false;
  const emailDomain = email.slice(at + 1).toLowerCase();
  return providerDomain.split(",").map((domain) => domain.trim().toLowerCase()).includes(emailDomain);
}
