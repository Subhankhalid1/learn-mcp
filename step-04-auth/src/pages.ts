import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { getAuth } from "./auth";

// The three small pages a person sees when they connect: sign in, choose a company,
// and approve the connection. Better Auth sends the browser to them, carrying the
// original request as a signed query that must be handed back unchanged.
//
// They are plain HTML with one short script each. The script talks to Better Auth's
// own endpoints on this same address, so no framework or build step is needed.

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

// A fresh random value for every page, so only OUR script and style may run.
const newNonce = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));

function html(title: string, body: string, script: string, status = 200): Response {
  const nonce = newNonce();
  const document = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style nonce="${nonce}">
  body{font:16px/1.5 system-ui,sans-serif;max-width:26rem;margin:3rem auto;padding:0 1rem;color:#1a1a1a}
  h1{font-size:1.4rem} label{display:block;margin:.8rem 0 .2rem;font-weight:600}
  input{width:100%;padding:.55rem;font-size:1rem;box-sizing:border-box}
  button{margin:1rem .5rem 0 0;padding:.6rem 1.1rem;font-size:1rem;cursor:pointer}
  #status{margin-top:1rem;min-height:1.4rem} .error{color:#b00020} .muted{color:#555;font-size:.9rem}
  ul{padding-left:1.2rem} hr{margin:2rem 0 1rem;border:0;border-top:1px solid #ccc}
</style></head><body>${body}<script nonce="${nonce}">${script}</script></body></html>`;
  return new Response(document, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      // Pages carry a signed request in their address, so keep them out of caches and referrers.
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "content-security-policy": [
        "default-src 'none'",
        `script-src 'nonce-${nonce}'`,
        `style-src 'nonce-${nonce}'`,
        "connect-src 'self'",
        "form-action 'self'",
        "base-uri 'none'",
        "frame-ancestors 'none'",
      ].join("; "),
    },
  });
}

// Script every page shares: send JSON to a Better Auth endpoint, and follow the redirect
// it answers with. The signed request in this page's address is passed back as
// `oauth_query`, which is what lets Better Auth resume the connection.
const sharedScript = `
const oauthQuery = location.search.slice(1);
const statusEl = document.getElementById("status");
function say(text, isError) { statusEl.textContent = text; statusEl.className = isError ? "error" : ""; }
async function post(path, body) {
  const response = await fetch("/api/auth" + path, {
    method: "POST", credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(oauthQuery ? { ...body, oauth_query: oauthQuery } : body),
  });
  const data = await response.json().catch(() => ({}));
  return { ok: response.ok, data };
}
// Better Auth answers { redirect: true, url } when the connection should carry on.
function carryOn(data) {
  if (data && data.redirect && typeof data.url === "string" && /^https?:/i.test(data.url)) {
    location.href = data.url; return true;
  }
  return false;
}`;

// Sign in, or create an account. Creating an account also gives the person a company.
export function signInPage(): Response {
  const body = `<h1>Sign in to Stockroom Notes</h1>
<p class="muted">Use your email and a password. New here? Fill in your name too and choose "Create account".</p>
<form id="form" autocomplete="on">
  <label for="name">Name (new accounts only)</label><input id="name" name="name" autocomplete="name">
  <label for="email">Email</label><input id="email" name="email" type="email" required autocomplete="email">
  <label for="password">Password (at least 8 characters)</label><input id="password" name="password" type="password" required minlength="8" autocomplete="current-password">
  <button type="submit" id="signin">Sign in</button><button type="button" id="signup">Create account</button>
</form>
<hr>
<form id="company-form" autocomplete="off">
  <p class="muted">Does your company use single sign-on? Enter your company's sign-in ID (your admin has it) to sign in with your company account instead.</p>
  <label for="company">Company sign-in ID</label><input id="company" name="company" pattern="[a-z0-9][a-z0-9\-]{1,38}[a-z0-9]" maxlength="40" autocapitalize="none" spellcheck="false">
  <button type="submit" id="company-signin">Sign in with your company</button>
</form><div id="status" role="status"></div>`;
  const script = `${sharedScript}
const form = document.getElementById("form");
const field = (id) => document.getElementById(id).value.trim();
async function finish(result, fallback) {
  if (!result.ok) { say(result.data.message || "That did not work. Check your details and try again.", true); return; }
  if (!carryOn(result.data)) say(fallback);
}
form.addEventListener("submit", async (event) => {
  event.preventDefault(); say("Signing in...");
  await finish(await post("/sign-in/email", { email: field("email"), password: document.getElementById("password").value }), "Signed in. You can close this page.");
});
// Sign in through the company's own identity provider. Only the provider's ID is sent: the
// server refuses to pick a provider by email address or domain. On success it answers with
// the identity provider's address, and carryOn sends the browser there.
document.getElementById("company-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  say("Taking you to your company's sign-in...");
  const result = await post("/sign-in/sso", { providerId: field("company").toLowerCase() });
  if (!result.ok) { say(result.data.message || "Could not start the company sign-in. Check the ID and try again.", true); return; }
  if (!carryOn(result.data)) say("Your company's sign-in did not start. Check the ID and try again.", true);
});
document.getElementById("signup").addEventListener("click", async () => {
  if (!form.reportValidity()) return;
  say("Creating your account...");
  const created = await post("/sign-up/email", { name: field("name") || field("email"), email: field("email"), password: document.getElementById("password").value });
  if (!created.ok) { say(created.data.message || "Could not create the account.", true); return; }
  say("Signing in...");
  await finish(await post("/sign-in/email", { email: field("email"), password: document.getElementById("password").value }), "Account created and signed in. You can close this page.");
});`;
  return html("Sign in", body, script);
}

// Which company is this connection for? A person with one company is taken straight through.
export async function selectOrganizationPage(request: Request): Promise<Response> {
  let companies: { id: string; name: string }[];
  try {
    companies = await getAuth().api.listOrganizations({ headers: request.headers });
  } catch {
    return html("Sign in first", `<h1>Please sign in first</h1><p><a href="/sign-in">Go to the sign-in page</a></p>`, "", 401);
  }
  const list = companies
    .map((company) => `<li><button type="button" class="pick" data-id="${escapeHtml(company.id)}">${escapeHtml(company.name)}</button></li>`)
    .join("");
  const body = `<h1>Which company is this for?</h1>
<p class="muted">This connection will only see notes that belong to the company you choose.</p>
<ul id="list" style="list-style:none;padding:0">${list || "<li>You do not belong to a company yet.</li>"}</ul><div id="status" role="status"></div>`;
  const script = `${sharedScript}
async function choose(id) {
  say("Saving your choice...");
  const set = await post("/organization/set-active", { organizationId: id });
  if (!set.ok) { say(set.data.message || "Could not choose that company.", true); return; }
  const next = await post("/oauth2/continue", { postLogin: true });
  if (!next.ok) { say(next.data.message || "Could not continue.", true); return; }
  if (!carryOn(next.data)) say("Done. You can close this page.");
}
const buttons = document.querySelectorAll(".pick");
buttons.forEach((button) => button.addEventListener("click", () => choose(button.dataset.id)));
// Only one company? There is nothing to decide, so carry on.
if (buttons.length === 1) choose(buttons[0].dataset.id);`;
  return html("Choose a company", body, script);
}

// Ask the person to approve the connection, showing who is asking and where the answer goes.
export async function consentPage(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  // Keep only the parameters Better Auth signed, then check nobody changed them.
  const signedKeys = new Set(["sig", "ba_param", ...params.getAll("ba_param")]);
  const signedQuery = new URLSearchParams([...params].filter(([key]) => signedKeys.has(key))).toString();
  const { secret } = await getAuth().$context;
  if (!(await verifyOAuthQueryParams(signedQuery, secret))) {
    return html("Link not valid", `<h1>This link is not valid</h1><p>It may have expired. Start the connection again from the app.</p>`, "", 400);
  }
  const query = new URLSearchParams(signedQuery);

  let clientName = "An app";
  try {
    const client = await getAuth().api.getOAuthClientPublic({
      query: { client_id: query.get("client_id") ?? "" },
      headers: request.headers,
    });
    clientName = client.client_name ?? clientName;
  } catch {
    return html("Sign in first", `<h1>Please sign in first</h1><p><a href="/sign-in">Go to the sign-in page</a></p>`, "", 401);
  }

  // Show where the app lives and where the answer will be sent, so the person can check.
  const hostOf = (value: string | null) => {
    try {
      return new URL(value ?? "").host;
    } catch {
      return value ?? "unknown";
    }
  };
  const scopes = (query.get("scope") ?? "").split(" ").filter(Boolean);
  const body = `<h1>Allow this connection?</h1>
<p><strong>${escapeHtml(clientName)}</strong> wants to use your Stockroom notes.</p>
<p class="muted">The app says it is called "${escapeHtml(clientName)}". It is identified by ${escapeHtml(hostOf(query.get("client_id")))}, and
will be sent back to ${escapeHtml(hostOf(query.get("redirect_uri")))}.</p>
${scopes.length ? `<p>It is asking for:</p><ul>${scopes.map((scope) => `<li>${escapeHtml(scope)}</li>`).join("")}</ul>` : ""}
<button type="button" id="allow">Allow</button><button type="button" id="deny">Deny</button><div id="status" role="status"></div>`;
  const script = `${sharedScript}
async function answer(accept) {
  say(accept ? "Allowing..." : "Denying...");
  const result = await post("/oauth2/consent", { accept });
  if (!result.ok) { say(result.data.message || "Could not save your answer.", true); return; }
  if (!carryOn(result.data)) say("Done. You can close this page.");
}
document.getElementById("allow").addEventListener("click", () => answer(true));
document.getElementById("deny").addEventListener("click", () => answer(false));`;
  return html("Allow connection", body, script);
}
