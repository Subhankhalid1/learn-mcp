// Two small defences for the parts of the Worker that Better Auth serves.

// 1. WHICH Better Auth routes are reachable at all.
//
// Better Auth ships many more routes than this server uses: inviting, removing and
// promoting members, reading a whole company, changing emails and passwords, listing and
// revoking sessions, and so on. They are protected by Better Auth's own permission checks,
// but each one is also more surface to get wrong. For example, `get-full-organization`
// lets ANY member read the whole member list, which would walk around the rule that
// `list_company_members` is for admins only. So everything is refused unless it is on this
// list, which holds exactly what the sign-in pages, the OAuth flow and the discovery
// documents need. Better Auth's own server-side calls inside the Worker are not affected.
//
// To add a feature that needs another route, add it here on purpose.
const ALLOWED_AUTH_ROUTES = new Set([
  // Signing in and out, and creating an account
  "POST /sign-in/email",
  "POST /sign-up/email",
  "POST /sign-out",
  "GET /get-session",
  // Choosing which company a connection is for
  "GET /organization/list",
  "POST /organization/set-active",
  // The OAuth server
  "GET /oauth2/authorize",
  "POST /oauth2/consent",
  "POST /oauth2/continue",
  "POST /oauth2/token",
  "POST /oauth2/revoke",
  "GET /oauth2/userinfo",
  // Only works when Dynamic Client Registration is switched on, which it is not by default
  "POST /oauth2/register",
  // Single sign-on with a company's own identity provider. Both POST routes are checked again,
  // field by field, in sso-policy.ts before Better Auth sees them. (The provider callback is
  // matched as a pattern below.) Nothing else of the SSO plugin is reachable: no listing,
  // updating or deleting providers, no SAML, no domain verification.
  "POST /sso/register",
  "POST /sign-in/sso",
  // The public keys that tokens are checked against, and the error page the flow ends on
  "GET /jwks",
  "GET /error",
]);

// `path` is the request path. Anything not exactly on the list is refused: no pattern
// matching, no trailing-slash or double-slash variants, no encoded variants.
// Where an identity provider sends the browser back to, once per provider. The provider ID in
// the address has the same strict shape as everywhere else (lowercase letters, digits, hyphens).
const SSO_CALLBACK = /^\/sso\/callback\/[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;

export function isAllowedAuthRoute(method: string, path: string): boolean {
  const prefix = "/api/auth";
  if (!path.startsWith(`${prefix}/`)) return false;
  const route = path.slice(prefix.length);
  if (method === "GET" && SSO_CALLBACK.test(route)) return true;
  return ALLOWED_AUTH_ROUTES.has(`${method} ${route}`);
}

// 2. Security headers on every answer.
//
// The pages we write set their own (see pages.ts). This adds the basics to everything else,
// including the pages Better Auth writes (its error page sets none), without overriding
// anything that is already set.
export function withSecurityHeaders(request: Request, response: Response): Response {
  const headers = new Headers(response.headers);
  const setIfMissing = (name: string, value: string) => {
    if (!headers.has(name)) headers.set(name, value);
  };

  // Do not guess a content type, and send no referrer.
  setIfMissing("x-content-type-options", "nosniff");
  setIfMissing("referrer-policy", "no-referrer");
  // Always use https from now on, for a year. Only sent on an https answer, because a browser ignores it otherwise.
  if (new URL(request.url).protocol === "https:") setIfMissing("strict-transport-security", "max-age=31536000");
  // Answers from Better Auth can hold tokens and sessions: never let a cache keep them.
  if (new URL(request.url).pathname.startsWith("/api/auth/")) setIfMissing("cache-control", "no-store");
  // A page that comes from elsewhere (Better Auth's error page) must not be framed.
  if ((headers.get("content-type") ?? "").includes("text/html")) {
    setIfMissing("x-frame-options", "DENY");
    if (!headers.has("content-security-policy")) headers.set("content-security-policy", "frame-ancestors 'none'");
  }

  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
