// How this server fetches a client's identity document (CIMD) when a client such as
// Claude or ChatGPT connects. Fetching a URL that someone else supplies is dangerous
// (it can be pointed at internal addresses, or at a host that changes where it
// resolves), so this is deliberately strict.
//
// Better Auth's own docs ask for a transport that resolves the host once, rejects
// private addresses and pins the connection to the address it checked. Workers cannot
// do that: fetch() gives no control over the address it connects to. So this server
// uses a different, stricter guard: it only ever fetches from a short list of hosts it
// already trusts (the ones Claude and ChatGPT publish their documents on). A client
// that is not on the list cannot use CIMD, and has to use another way in.

// Claude publishes its documents on claude.ai, and ChatGPT publishes its at
// https://chatgpt.com/oauth/client.json.
export const ALLOWED_CLIENT_METADATA_HOSTS = ["claude.ai", "chatgpt.com"];

const FETCH_TIMEOUT_MS = 5000;

const USER_AGENT = "learn-mcp-oauth-client-metadata-fetch/1.0";

// True only for https://<allowed host>/..., with no username or password in the
// address and no custom port. Used for the client_id URL, and again for every
// address the fetch below is asked to load.
export function isAllowedClientMetadataUrl(
  value: string,
  allowedHosts: readonly string[] = ALLOWED_CLIENT_METADATA_HOSTS,
): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    url.hash === "" &&
    allowedHosts.includes(url.hostname.toLowerCase())
  );
}

// The fetch function Better Auth uses for client documents and their key sets.
// It refuses anything that is not on the allowlist, never follows a redirect (a
// redirect could lead somewhere that is not on the list), and gives up after five
// seconds. Redirect responses are returned to Better Auth, which rejects them.
export function createClientMetadataFetch(
  allowedHosts: readonly string[] = ALLOWED_CLIENT_METADATA_HOSTS,
  fetchImpl: typeof fetch = fetch,
): (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> {
  return async (input, init) => {
    const target = input instanceof Request ? input.url : String(input);
    if (!isAllowedClientMetadataUrl(target, allowedHosts)) {
      throw new Error("Refusing to fetch a client document from a host that is not on the allowlist.");
    }
    const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    // Say who is asking. Some hosts (ChatGPT's among them) answer 403 to a request that
    // has no User-Agent at all, which is what a Worker sends by default.
    const headers = new Headers(init?.headers);
    if (!headers.has("user-agent")) headers.set("user-agent", USER_AGENT);
    return fetchImpl(target, { ...init, headers, redirect: "manual", signal });
  };
}
