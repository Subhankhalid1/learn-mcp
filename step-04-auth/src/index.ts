// Must stay first: it makes zod ready before the MCP library loads (see zod-first.ts).
import "./zod-first";
import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { getAuth } from "./auth";
import { isAllowedAuthRoute, withSecurityHeaders } from "./http-security";
import { ssoConfig } from "./sso-config";
import { checkRegistration, checkSsoSignIn } from "./sso-policy";
import { authInfoFor, identityFrom, resolveIdentity } from "./identity";
import { consentPage, selectOrganizationPage, signInPage } from "./pages";
import { createServer } from "./server";

// Created ONCE, when the Worker starts. We pass the factory itself, never a server
// instance: the handler calls it to build a fresh server per request. The factory reads
// WHO is calling from the verified request (see serveVerified below) and refuses to build a
// server at all if there is nobody, so no tool can ever run without an identity.
const handler = createMcpHandler((context) => createServer(identityFrom(context.authInfo)));

// Discovery documents are public and carry no cookies, so any origin may read them.
// Without this, a browser-based client could not fetch them.
function withOpenCors(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("access-control-allow-origin", "*");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

// A denial that signing in again cannot fix: the token is genuine, but this person may not
// use this company's server (for example, they were removed). It is an ordinary 403, with no
// scope challenge, because asking for more scopes would not help.
function forbidden(message: string): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32003, message }, id: null }), {
    status: 403,
    headers: { "content-type": "application/json" },
  });
}

// Runs only for a request whose token has ALREADY been verified (signature, issuer,
// audience and expiry). It works out who is calling and hands that to the tools.
async function serveVerified(request: Request, claims: Record<string, unknown>): Promise<Response> {
  const result = await resolveIdentity(claims);
  if ("denied" in result) return forbidden(result.denied);
  return handler.fetch(request, { authInfo: authInfoFor(claims, result.identity) });
}

// The /mcp entry point with the token check in front, built once on first use (it needs the
// auth instance). It holds no request data. The resource must match the one named in
// auth-options.ts, because the token must have been issued FOR this server.
let protectedMcp: ((request: Request) => Promise<Response>) | undefined;
function mcpEndpoint(env: Env) {
  protectedMcp ??= requireMcpAuth(getAuth(), serveVerified, { resource: `${env.BETTER_AUTH_URL}/mcp` });
  return protectedMcp;
}

// The 401 and 403 answers come from outside the MCP handler, so they need the same open
// CORS the handler adds, and the WWW-Authenticate header must be readable by a browser-based
// client, or it cannot find out where to sign in.
function withMcpCors(response: Response): Response {
  if (response.status !== 401 && response.status !== 403) return response;
  const headers = new Headers(response.headers);
  headers.set("access-control-allow-origin", "*");
  // Better Auth may already expose it, so only add it if it is missing.
  const exposed = headers.get("access-control-expose-headers") ?? "";
  if (!/(^|,\s*)www-authenticate(\s*,|$)/i.test(exposed)) {
    headers.set("access-control-expose-headers", exposed ? `${exposed}, WWW-Authenticate` : "WWW-Authenticate");
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

// A refusal that says what is wrong, for the person (or the company's admin) to act on.
const badRequest = (message: string, status = 400) =>
  new Response(JSON.stringify({ error: "invalid_request", message }), { status, headers: { "content-type": "application/json" } });

// The two single sign-on routes that take a body are checked here, field by field, BEFORE
// Better Auth sees them (see sso-policy.ts for the reasons). The request is then passed on with
// the cleaned-up body, so a field that was not checked can never reach Better Auth.
async function guardedSsoRequest(request: Request, env: Env, kind: "register" | "sign-in"): Promise<Request | Response> {
  // Both routes are called by our own pages. A browser always says which website a request comes
  // from, so one that names any other website (or "null") is refused. Better Auth already does
  // this when a signed-in cookie is present, but not for a sign-in that has none, which would
  // let another website start a company sign-in in a visitor's browser.
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== new URL(env.BETTER_AUTH_URL).origin) return badRequest("This request must come from the sign-in page.", 403);

  const config = ssoConfig();
  if (config.error) return badRequest("Single sign-on is switched off because its configuration has a mistake. Tell the server's operator.", 503);

  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > 16_384) return badRequest("That request is too large.", 413);
  const raw = await request.text();
  if (raw.length > 16_384) return badRequest("That request is too large.", 413);
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return badRequest("Send JSON.");
  }

  const checked = kind === "register" ? checkRegistration(body, config.idps) : checkSsoSignIn(body);
  if (!checked.ok) return badRequest(checked.message);

  const headers = new Headers(request.headers);
  headers.delete("content-length");
  headers.set("content-type", "application/json");
  return new Request(request.url, { method: "POST", headers, body: JSON.stringify(checked.value) });
}

// Decides which part of the server answers a request.
async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const { pathname } = new URL(request.url);

  // The MCP server. Every call needs a valid access token, and without one the answer is a
  // 401 that points to the discovery documents. The one exception is a browser's CORS
  // preflight (OPTIONS), which never carries a token and carries no data.
  if (pathname === "/mcp") {
    if (request.method === "OPTIONS") return handler(request, env, ctx);
    return withMcpCors(await mcpEndpoint(env)(request));
  }

  // Better Auth's own endpoints: sign-in, sessions, the OAuth server, its keys. Only the
  // routes this server uses are reachable (see http-security.ts); the rest answer 404.
  if (pathname.startsWith("/api/auth/")) {
    if (!isAllowedAuthRoute(request.method, pathname)) return new Response("Not found", { status: 404 });
    if (request.method === "POST" && (pathname === "/api/auth/sso/register" || pathname === "/api/auth/sign-in/sso")) {
      const guarded = await guardedSsoRequest(request, env, pathname.endsWith("/register") ? "register" : "sign-in");
      return guarded instanceof Response ? guarded : getAuth().handler(guarded);
    }
    return getAuth().handler(request);
  }

  // The discovery documents clients look for. Better Auth serves both kinds:
  // where the authorization server is, and what this protected resource needs.
  if (pathname.startsWith("/.well-known/")) {
    if (request.method === "OPTIONS") return withOpenCors(new Response(null, { status: 204 }));
    return withOpenCors(await getAuth().handler(request));
  }

  // The pages people see while connecting.
  if (request.method === "GET") {
    if (pathname === "/sign-in") return signInPage();
    if (pathname === "/select-organization") return selectOrganizationPage(request);
    if (pathname === "/consent") return consentPage(request);
  }

  return new Response("Not found", { status: 404 });
}

// An object with a fetch method, not the handler itself: Wrangler treats a
// function default export as a different kind of entrypoint. Every answer, whichever part
// produced it, gets the basic security headers.
export default {
  async fetch(request, env, ctx) {
    return withSecurityHeaders(request, await route(request, env, ctx));
  },
} satisfies ExportedHandler<Env>;
