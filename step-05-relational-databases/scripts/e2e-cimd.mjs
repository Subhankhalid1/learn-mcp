// Starts a connection the way Claude and ChatGPT do: client_id is a URL to their own
// published document, and no registration happens first. Run it against a LOCAL Worker
// (npm run dev) that can reach the internet: the Worker fetches the real documents.
//   node scripts/e2e-cimd.mjs
import { createHash, randomBytes } from "node:crypto";

const BASE = process.env.BASE_URL ?? "http://localhost:8787";
const resource = `${BASE}/mcp`;
const ok = (label, cond, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${extra ? "  -> " + extra : ""}`);
  if (!cond) process.exitCode = 1;
};

let cookie = "";
const call = async (path, init = {}) => {
  const res = await fetch(BASE + path, { redirect: "manual", ...init, headers: { origin: BASE, cookie, ...(init.headers ?? {}) } });
  for (const c of res.headers.getSetCookie?.() ?? []) cookie = [...new Set([...cookie.split("; ").filter(Boolean), c.split(";")[0]])].join("; ");
  return res;
};
const json = (body) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

// A signed-in person, signed in twice the way the sign-in page does (sign up, then sign in).
const email = `cimd-${randomBytes(4).toString("hex")}@example.com`;
await call("/api/auth/sign-up/email", json({ name: "Cimd Tester", email, password: "correct-horse-battery" }));
await call("/api/auth/sign-in/email", json({ email, password: "correct-horse-battery" }));

async function start(clientId, redirectUri) {
  const challenge = createHash("sha256").update(randomBytes(32)).digest("base64url");
  const res = await call(`/api/auth/oauth2/authorize?${new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: redirectUri, scope: "openid offline_access",
    state: "s", code_challenge: challenge, code_challenge_method: "S256", resource,
  })}`);
  const text = await res.text();
  let body = {};
  try { body = JSON.parse(text); } catch {}
  return { status: res.status, location: res.headers.get("location") ?? body.url ?? "", body, text: text.slice(0, 200) };
}

const claude = await start("https://claude.ai/oauth/mcp-oauth-client-metadata", "https://claude.ai/api/mcp/auth_callback");
console.log("      claude  ->", claude.status, claude.location.replace(BASE, "").slice(0, 60) || claude.text);
ok("Claude's real client document is accepted (CIMD), and the flow carries on", /\/(consent|select-organization)/.test(claude.location));

const chatgpt = await start("https://chatgpt.com/oauth/client.json", "https://chatgpt.com/connector_platform_oauth_redirect");
console.log("      chatgpt ->", chatgpt.status, chatgpt.location.replace(BASE, "").slice(0, 60) || chatgpt.text);
// Known issue, found while building this step: when a Worker runs on your own computer,
// chatgpt.com answers 403 to its request for the client document (Cloudflare's bot
// protection), although curl gets 200. The DEPLOYED Worker is not affected. If this reports
// KNOWN ISSUE locally, run the script against the deployed address (BASE_URL=...), which
// needs no account for this check. See NOTES.md. It is reported but does not fail the run.
const chatgptOk = /\/(consent|select-organization)/.test(chatgpt.location);
console.log(`${chatgptOk ? "PASS" : "KNOWN ISSUE"}  ChatGPT's real client document is accepted (CIMD)`);

const stranger = await start("https://example.com/client.json", "https://example.com/callback");
console.log("      example ->", stranger.status, stranger.location.replace(BASE, "").slice(0, 60) || stranger.text);
ok("a client document from a host that is not allowed is refused", !/\/(consent|select-organization)/.test(stranger.location));

const wrongRedirect = await start("https://claude.ai/oauth/mcp-oauth-client-metadata", "https://evil.example/callback");
console.log("      claude, wrong redirect ->", wrongRedirect.status, wrongRedirect.location.replace(BASE, "").slice(0, 60) || wrongRedirect.text);
ok("Claude's client ID with a redirect address it did not declare is refused", !/\/(consent|select-organization)/.test(wrongRedirect.location) && !wrongRedirect.location.startsWith("https://evil.example"));

const plainHttp = await start("http://claude.ai/oauth/mcp-oauth-client-metadata", "https://claude.ai/api/mcp/auth_callback");
ok("a plain-http client ID is refused", !/\/(consent|select-organization)/.test(plainHttp.location));
