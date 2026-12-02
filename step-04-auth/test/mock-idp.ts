// A pretend company identity provider (like Okta or Entra ID), good enough to run the whole
// single sign-on flow in a test with no network. It publishes a discovery document and its public
// keys, and its token endpoint signs real ID tokens. It works by answering the Worker's own
// fetch() calls to its address, and letting every other address go through as usual.

const b64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64urlJson = (value: unknown) => b64url(new TextEncoder().encode(JSON.stringify(value)));

export type IdTokenOptions = {
  email: string;
  sub: string;
  name?: string;
  nonce: string;
  audience?: string; // default: this provider's client ID
  issuer?: string; // default: this provider's address
  expiresInSeconds?: number; // default: 300
  extraClaims?: Record<string, unknown>;
  signWithOtherKey?: boolean;
};

export type MockIdpOptions = {
  // Change what the discovery document says, to model a provider that lies about where its endpoints are.
  discovery?: (doc: Record<string, unknown>) => Record<string, unknown>;
};

export async function createMockIdp(origin: string, clientId: string, options: MockIdpOptions = {}) {
  const generate = () => crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as Promise<CryptoKeyPair>;
  const keys = await generate();
  const strangerKeys = await generate();
  const publicJwk = { ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: "k1", alg: "ES256", use: "sig" };

  const pending = new Map<string, IdTokenOptions>();
  const requests: { path: string; method: string; form?: URLSearchParams }[] = [];

  async function signIdToken(opts: IdTokenOptions) {
    const now = Math.floor(Date.now() / 1000);
    const payload = {
      iss: opts.issuer ?? origin,
      sub: opts.sub,
      aud: opts.audience ?? clientId,
      iat: now,
      exp: now + (opts.expiresInSeconds ?? 300),
      nonce: opts.nonce,
      email: opts.email,
      email_verified: true, // claimed, and deliberately NOT trusted by the server
      name: opts.name ?? opts.email.split("@")[0],
      ...opts.extraClaims,
    };
    const signingInput = `${b64urlJson({ alg: "ES256", typ: "JWT", kid: "k1" })}.${b64urlJson(payload)}`;
    const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, (opts.signWithOtherKey ? strangerKeys : keys).privateKey, new TextEncoder().encode(signingInput));
    return `${signingInput}.${b64url(signature)}`;
  }

  async function handle(url: URL, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    requests.push({ path: url.pathname, method });
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

    if (url.pathname === "/.well-known/openid-configuration") {
      const doc = {
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        jwks_uri: `${origin}/jwks`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["ES256"],
        token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
        scopes_supported: ["openid", "email", "profile"],
      };
      return json(options.discovery ? options.discovery(doc) : doc);
    }
    if (url.pathname === "/jwks") return json({ keys: [publicJwk] });
    if (url.pathname === "/token" && method === "POST") {
      const raw = init?.body ?? (input instanceof Request ? await input.text() : "");
      const form = raw instanceof URLSearchParams ? raw : new URLSearchParams(String(raw));
      requests[requests.length - 1].form = form;
      const issued = pending.get(form.get("code") ?? "");
      if (!issued) return json({ error: "invalid_grant" }, 400);
      pending.delete(form.get("code")!); // a code works once, as at a real provider
      return json({ access_token: "idp-access-token", token_type: "Bearer", expires_in: 300, id_token: await signIdToken(issued) });
    }
    return json({ error: "not_found" }, 404);
  }

  // Several pretend providers can be installed at once: each one answers its own address and
  // passes everything else to whatever was installed before it.
  let previous: typeof fetch | undefined;
  let installed: typeof fetch | undefined;

  return {
    origin,
    clientId,
    requests,
    // What the provider would hand the browser after the person logs in there.
    issueCode(opts: IdTokenOptions) {
      const code = crypto.randomUUID();
      pending.set(code, opts);
      return code;
    },
    install() {
      previous = globalThis.fetch;
      const before = previous;
      installed = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const url = new URL(href);
        return url.origin === origin ? handle(url, input, init) : before(input, init);
      }) as typeof fetch;
      globalThis.fetch = installed;
    },
    // Undo in the reverse order of installing.
    restore() {
      if (previous && globalThis.fetch === installed) globalThis.fetch = previous;
    },
  };
}
