// Walks the whole connect flow against a LOCAL Worker: register a client, sign up,
// authorize, consent, exchange the code, and inspect the access token.
//
// To run it:
//   1. In .dev.vars set ALLOW_DYNAMIC_CLIENT_REGISTRATION=true (this script registers its
//      own test client; set it back to false afterwards), and BETTER_AUTH_URL to the
//      address below.
//   2. npm run db:migrate:local, then npm run dev
//   3. node scripts/e2e-oauth.mjs
// It creates a throwaway user and company in the LOCAL database only.
import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";

const BASE = process.env.BASE_URL ?? "http://localhost:8787";
const resolveFromProject = createRequire(import.meta.url);
const { createRemoteJWKSet, jwtVerify } = await import(resolveFromProject.resolve("jose"));

const ok = (label, cond, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${extra ? "  -> " + extra : ""}`);
  if (!cond) process.exitCode = 1;
};

// A tiny cookie jar, so the sign-in cookie rides along on every call.
let cookie = "";
const keep = (res) => {
  for (const c of res.headers.getSetCookie?.() ?? []) cookie = [...new Set([...cookie.split("; ").filter(Boolean), c.split(";")[0]])].join("; ");
};
const call = async (path, init = {}) => {
  const res = await fetch(BASE + path, {
    redirect: "manual",
    ...init,
    headers: { origin: BASE, cookie, ...(init.headers ?? {}) },
  });
  keep(res);
  return res;
};
const json = (body) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

const email = `e2e-${randomBytes(4).toString("hex")}@example.com`;
const redirectUri = "http://127.0.0.1:9999/callback";
const resource = `${BASE}/mcp`;

// 1. Register a client the way a DCR client would.
let res = await call("/api/auth/oauth2/register", json({
  client_name: "E2E Test Client", application_type: "native",
  redirect_uris: [redirectUri],
  token_endpoint_auth_method: "none",
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
}));
const client = await res.json();
ok("client registered (DCR on for this run)", res.ok && !!client.client_id, client.client_id?.slice(0, 12));

// 2. Sign up. This must also create the person's company.
res = await call("/api/auth/sign-up/email", json({ name: "Ada Tester", email, password: "correct-horse-battery" }));
const signUp = await res.json();
ok("sign-up works", res.ok && !!signUp.user?.id, signUp.user?.id?.slice(0, 8));
const userId = signUp.user?.id;

// 3. Start authorization with PKCE.
const verifier = randomBytes(32).toString("base64url");
const challenge = createHash("sha256").update(verifier).digest("base64url");
const authorize = `/api/auth/oauth2/authorize?${new URLSearchParams({
  response_type: "code", client_id: client.client_id, redirect_uri: redirectUri,
  scope: "openid offline_access", state: "xyz", code_challenge: challenge,
  code_challenge_method: "S256", resource,
})}`;
res = await call(authorize);
let location = res.headers.get("location") ?? "";
if (res.status === 200) { const body = await res.json().catch(() => ({})); console.log("      authorize body:", JSON.stringify(body).slice(0, 160)); location = body.url ?? ""; }
console.log("      authorize ->", res.status, location.replace(BASE, "").slice(0, 70));

// With one company the company step is skipped and we land on the consent page. A person
// with several companies would be sent to /select-organization first.
if (location.includes("/select-organization")) {
  console.log("      (sent to /select-organization first)");
  const q = new URL(location, BASE).search.slice(1);
  const page = await call(`/select-organization?${q}`);
  ok("select-organization page renders", page.status === 200);
  const orgs = await (await call("/api/auth/organization/list")).json();
  await call("/api/auth/organization/set-active", json({ organizationId: orgs[0].id }));
  const cont = await (await call("/api/auth/oauth2/continue", json({ postLogin: true, oauth_query: q }))).json();
  location = cont.url;
  console.log("      continue ->", String(location).replace(BASE, "").slice(0, 70));
}
ok("authorization asks for consent", location.includes("/consent"));
const consentQuery = new URL(location, BASE).search.slice(1);

// 4. The consent and sign-in pages render, and say who is asking.
let page = await call(`/consent?${consentQuery}`);
const consentHtml = await page.text();
ok("consent page renders for a signed-in person", page.status === 200 && consentHtml.includes("E2E Test Client"));
ok("consent page shows where the answer goes", consentHtml.includes("127.0.0.1:9999"));
ok("consent page is protected by a content security policy", (page.headers.get("content-security-policy") ?? "").includes("default-src 'none'"));
page = await call(`/consent?${consentQuery.replace(/sig=[^&]+/, "sig=tampered")}`);
ok("a tampered consent link is refused", page.status === 400);
page = await call(`/sign-in?${consentQuery}`);
ok("sign-in page renders", page.status === 200);

// 5. Approve, and get the authorization code.
res = await call("/api/auth/oauth2/consent", json({ accept: true, oauth_query: consentQuery }));
const consent = await res.json();
const codeUrl = new URL(consent.url);
const code = codeUrl.searchParams.get("code");
ok("consent returns a code at the client's redirect address", codeUrl.origin + codeUrl.pathname === redirectUri && !!code);
ok("the response names its issuer (mix-up protection)", !!codeUrl.searchParams.get("iss"));

// 6. Exchange the code. The token endpoint takes a form body.
res = await call("/api/auth/oauth2/token", {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({
    grant_type: "authorization_code", code, redirect_uri: redirectUri,
    client_id: client.client_id, code_verifier: verifier, resource,
  }),
});
const tokens = await res.json();
ok("token endpoint accepts a form body and issues tokens", res.ok && !!tokens.access_token, tokens.error ?? "");
ok("a refresh token is issued (offline_access)", !!tokens.refresh_token);

// 7. Inspect and verify the access token, the way the /mcp check will.
const jwks = createRemoteJWKSet(new URL(`${BASE}/api/auth/jwks`));
const { payload, protectedHeader } = await jwtVerify(tokens.access_token, jwks, {
  issuer: `${BASE}/api/auth`, audience: resource,
});
ok("access token verifies against the published keys", true, protectedHeader.alg);
ok("audience is this server's /mcp address", [payload.aud].flat().includes(resource), JSON.stringify(payload.aud));
ok("subject is the signed-up user", payload.sub === userId);
const orgClaim = payload["https://stockroom.example/org_id"];
ok("token carries the chosen company", typeof orgClaim === "string" && orgClaim.length > 0, orgClaim);
ok("token does NOT carry a role (it is looked up per request)", !("role" in payload) && !JSON.stringify(payload).includes('"admin"'));

// 8. Refresh rotation.
res = await call("/api/auth/oauth2/token", {
  method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id, resource }),
});
const refreshed = await res.json();
ok("refresh works and rotates the refresh token", res.ok && !!refreshed.refresh_token && refreshed.refresh_token !== tokens.refresh_token);

// 9. /mcp itself. No token gets a 401 that points to the discovery document; the real
//    token gets in, and the tools know who is calling.
const mcp = (authorization, body) => fetch(`${BASE}/mcp`, {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(authorization ? { authorization } : {}) },
  body: JSON.stringify(body),
});
const toolsList = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
res = await mcp(undefined, toolsList);
ok("/mcp with no token answers 401", res.status === 401);
const wwwAuthenticate = res.headers.get("www-authenticate") ?? "";
ok("the 401 points to the protected-resource metadata", wwwAuthenticate.includes(`resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`), wwwAuthenticate.slice(0, 90));
res = await mcp("Bearer " + tokens.access_token.slice(0, -3) + "abc", toolsList);
ok("/mcp with a damaged token answers 401", res.status === 401);
res = await mcp(`Bearer ${tokens.access_token}`, toolsList);
ok("/mcp with the real token answers 200", res.status === 200);
res = await mcp(`Bearer ${tokens.access_token}`, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "whoami", arguments: {} } });
const whoText = await res.text();
const who = JSON.parse(whoText.trimStart().startsWith("{") ? whoText : whoText.split("\n").find((l) => l.startsWith("data:")).slice(5));
ok("whoami says who is calling: the user, the chosen company, and the admin role",
  who.result?.structuredContent?.userId === userId && who.result?.structuredContent?.companyId === orgClaim && who.result?.structuredContent?.role === "admin",
  JSON.stringify(who.result?.structuredContent));

console.log(JSON.stringify({ userId, email, orgClaim }));
