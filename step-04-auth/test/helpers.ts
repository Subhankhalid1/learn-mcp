import { env, SELF } from "cloudflare:test";
import { getAuth } from "../src/auth";
import { ORG_ID_CLAIM } from "../src/claims";

// ---------------------------------------------------------------------------------
// Real access tokens. /mcp now needs one, so the tests get theirs the way a client does:
// sign up, sign in, authorize with PKCE, and exchange the code. Nothing is faked.
// ---------------------------------------------------------------------------------

export const ORIGIN = "http://localhost";
export const RESOURCE = `${ORIGIN}/mcp`;
export const REDIRECT_URI = "https://client.example/callback";
export const PASSWORD = "correct-horse-battery";

export type Cookies = string;
export const cookiesFrom = (res: Response, existing: Cookies = ""): Cookies => {
  const jar = new Map(existing.split("; ").filter(Boolean).map((c) => [c.split("=")[0], c] as const));
  for (const c of res.headers.getSetCookie()) jar.set(c.split("=")[0], c.split(";")[0]);
  return [...jar.values()].join("; ");
};

// Each simulated caller gets an address of its own, as real people do. Rate limiting counts
// per address, so without this every test would share one address and be told to slow down.
export const freshIp = () => `10.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`;

export const browser = (path: string, init: RequestInit & { cookie?: Cookies } = {}) => {
  const { cookie, ...rest } = init;
  return SELF.fetch(ORIGIN + path, {
    redirect: "manual",
    ...rest,
    headers: { origin: ORIGIN, "cf-connecting-ip": freshIp(), ...(cookie ? { cookie } : {}), ...(rest.headers ?? {}) },
  });
};
export const postJson = (path: string, body: unknown, cookie?: Cookies) =>
  browser(path, { method: "POST", cookie, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

let counter = 0;
export const newEmail = () => `person-${Date.now()}-${counter++}@example.com`;

export async function signUpAndIn(name = "Test Person", email = newEmail()) {
  const created = await postJson("/api/auth/sign-up/email", { name, email, password: PASSWORD });
  if (!created.ok) throw new Error(`sign-up failed: ${created.status} ${await created.text()}`);
  const userId = ((await created.json()) as { user: { id: string } }).user.id;
  const signedIn = await postJson("/api/auth/sign-in/email", { email, password: PASSWORD });
  if (!signedIn.ok) throw new Error(`sign-in failed: ${signedIn.status}`);
  return { email, userId, cookie: cookiesFrom(signedIn) };
}

// One OAuth client, created once per test file, that every minted token belongs to.
let clientPromise: Promise<string> | undefined;
async function testClientId(): Promise<string> {
  clientPromise ??= (async () => {
    const admin = await signUpAndIn("Client Owner");
    const client = (await (getAuth().api as any).adminCreateOAuthClient({
      headers: new Headers({ cookie: admin.cookie, origin: ORIGIN }),
      body: {
        client_name: "Test client",
        redirect_uris: [REDIRECT_URI],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        skip_consent: true,
      },
    })) as { client_id: string };
    return client.client_id;
  })();
  return clientPromise;
}

export type Minted = { accessToken: string; refreshToken?: string; idToken?: string; userId: string; companyId: string; email: string; cookie: Cookies };

// Runs the whole connect flow for a person, in the company they pick, and returns the token.
// Pass `existing` to connect as someone who is already signed up and in, and `companyId` to
// choose a company other than their first.
export async function mintToken(options: { existing?: { email: string; userId: string; cookie: Cookies }; companyId?: string; resource?: string | null } = {}): Promise<Minted> {
  const person = options.existing ?? (await signUpAndIn());
  const clientId = await testClientId();
  let cookie = person.cookie;

  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const verifier = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const challenge = btoa(String.fromCharCode(...digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

  const params = new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: REDIRECT_URI, scope: "openid offline_access",
    state: "s", code_challenge: challenge, code_challenge_method: "S256",
  });
  const resource = options.resource === undefined ? RESOURCE : options.resource;
  if (resource) params.set("resource", resource);

  // If a company was asked for, make it this session's active one before authorizing.
  if (options.companyId) {
    const set = await postJson("/api/auth/organization/set-active", { organizationId: options.companyId }, cookie);
    if (!set.ok) throw new Error(`set-active failed: ${set.status} ${await set.text()}`);
    cookie = cookiesFrom(set, cookie);
  }

  let res = await browser(`/api/auth/oauth2/authorize?${params}`, { cookie });
  cookie = cookiesFrom(res, cookie);
  let next = (res.headers.get("location") ?? ((await res.json().catch(() => ({}))) as { url?: string }).url) ?? "";

  // Walk the steps Better Auth sends us through until we land back at the client's address.
  for (let step = 0; step < 5 && !next.startsWith(REDIRECT_URI); step++) {
    const query = new URL(next, ORIGIN).search.slice(1);
    if (next.startsWith("/select-organization")) {
      let companyId = options.companyId;
      if (!companyId) {
        const list = (await (await browser("/api/auth/organization/list", { cookie })).json()) as { id: string }[];
        companyId = list[0].id;
      }
      const set = await postJson("/api/auth/organization/set-active", { organizationId: companyId }, cookie);
      cookie = cookiesFrom(set, cookie);
      res = await postJson("/api/auth/oauth2/continue", { postLogin: true, oauth_query: query }, cookie);
    } else if (next.startsWith("/consent")) {
      res = await postJson("/api/auth/oauth2/consent", { accept: true, oauth_query: query }, cookie);
    } else {
      throw new Error(`unexpected step in the connect flow: ${next.slice(0, 120)}`);
    }
    cookie = cookiesFrom(res, cookie);
    const body = (await res.json()) as { url?: string };
    next = body.url ?? "";
  }
  if (!next.startsWith(REDIRECT_URI)) throw new Error(`the flow did not finish: ${next.slice(0, 160)}`);
  const code = new URL(next).searchParams.get("code");

  const tokenResponse = await browser("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code", code: code!, redirect_uri: REDIRECT_URI, client_id: clientId,
      code_verifier: verifier, ...(resource ? { resource } : {}),
    }),
  });
  const tokens = (await tokenResponse.json()) as { access_token?: string; refresh_token?: string; id_token?: string; error?: string };
  if (!tokens.access_token) throw new Error(`no token: ${JSON.stringify(tokens)}`);

  // A token issued without a resource is opaque (not a JWT), so there are no claims to read.
  const parts = tokens.access_token.split(".");
  const claims = parts.length === 3 ? JSON.parse(atob(parts[1].replace(/-/g, "+").replace(/_/g, "/"))) : {};
  return {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    idToken: tokens.id_token,
    userId: person.userId,
    companyId: claims[ORG_ID_CLAIM] ?? "",
    email: person.email,
    cookie,
  };
}

// The token the ordinary tests use: one person, in their own company (an admin), minted
// once per test file the first time a request needs it.
let defaultToken: Promise<Minted> | undefined;
export const defaultSession = () => (defaultToken ??= mintToken());

// Makes a person a member of a company, straight in the database.
export async function addMember(userId: string, companyId: string, role: string) {
  await env.DB.prepare('insert into "member" ("id","organizationId","userId","role","createdAt") values (?,?,?,?,?)')
    .bind(`m-${crypto.randomUUID().slice(0, 12)}`, companyId, userId, role, new Date().toISOString())
    .run();
}

// What a company's membership says right now, for tests that change it.
export const membershipOf = (userId: string, companyId: string) =>
  env.DB.prepare('select "role" from "member" where "userId" = ? and "organizationId" = ?').bind(userId, companyId).first<{ role: string }>();

// ----- helpers for walking the connect flow the way the real pages do ------------------

export const pkce = async () => {
  const verifier = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const challenge = btoa(String.fromCharCode(...digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return { verifier, challenge };
};

// A client that DOES ask for consent, with a name an attacker might choose.
export async function makeClient(name: string, redirect = REDIRECT_URI) {
  const owner = await signUpAndIn("Client Owner");
  const client = (await (getAuth().api as any).adminCreateOAuthClient({
    headers: new Headers({ cookie: owner.cookie, origin: ORIGIN }),
    body: {
      client_name: name, redirect_uris: [redirect], token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
    },
  })) as { client_id: string };
  return client.client_id;
}

export async function authorize(clientId: string, overrides: Record<string, string | undefined> = {}, cookie?: string) {
  const { challenge } = await pkce();
  const params: Record<string, string | undefined> = {
    response_type: "code", client_id: clientId, redirect_uri: REDIRECT_URI, scope: "openid offline_access",
    state: "s", code_challenge: challenge, code_challenge_method: "S256", resource: RESOURCE, ...overrides,
  };
  const query = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined) as [string, string][]);
  const res = await browser(`/api/auth/oauth2/authorize?${query}`, { cookie });
  const body = await res.json().catch(() => ({}) as { url?: string });
  return { status: res.status, location: res.headers.get("location") ?? (body as { url?: string }).url ?? "" };
}


// The headers every request needs. The handler checks the Host header (DNS
// rebinding protection), and the test runner doesn't send one, so we set it
// like a real client would.
export const headers = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
  host: "localhost",
};

// Headers for an authenticated call: the default test person's token, unless another is given.
async function authed(token?: string) {
  return { ...headers, authorization: `Bearer ${token ?? (await defaultSession()).accessToken}` };
}

// The reply is plain JSON or a one-event stream ("data: {...}"). Handle both.
export function parseReply(text: string) {
  const json = text.trimStart().startsWith("{")
    ? text
    : text
        .split("\n")
        .find((line) => line.startsWith("data:"))!
        .slice("data:".length);
  return JSON.parse(json);
}

// Sends one JSON-RPC request to the Worker, exactly as a client would, and returns the parsed reply.
export async function rpc(method: string, params: Record<string, unknown> = {}, id = 1, token?: string) {
  const response = await SELF.fetch("http://localhost/mcp", {
    method: "POST",
    headers: await authed(token),
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  if (response.status !== 200) {
    throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  }
  return parseReply(await response.text());
}

export const callTool = (name: string, args: Record<string, unknown>, id = 1, token?: string) =>
  rpc("tools/call", { name, arguments: args }, id, token);

// The text the model would read from a tool result.
export const textOf = (reply: any): string => reply.result.content[0].text;

// A modern (2026-07-28) request names its protocol version in a header and in its
// body, and tells the server who is asking. Only modern requests get cache hints
// (ttlMs / cacheScope) and can open subscriptions/listen.
// It also names the method in a header, so the body and the headers can be checked against each other.
// Requests about one named thing (a resource URI, a tool or prompt name) also repeat it as Mcp-Name.
export const modernHeadersFor = (method: string, name?: string) => ({
  ...headers,
  "mcp-protocol-version": "2026-07-28",
  "mcp-method": method,
  ...(name && { "mcp-name": name }),
});

export const meta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "test-client", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

export async function rpcModern(method: string, params: Record<string, unknown> = {}, id = 1) {
  const response = await SELF.fetch("http://localhost/mcp", {
    method: "POST",
    headers: { ...(await authed()), ...modernHeadersFor(method, (params.uri ?? params.name) as string | undefined) },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { _meta: meta, ...params } }),
  });
  if (response.status !== 200) {
    throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  }
  return parseReply(await response.text());
}
