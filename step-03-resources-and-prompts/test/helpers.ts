import { SELF } from "cloudflare:test";

// The headers every request needs. The handler checks the Host header (DNS
// rebinding protection), and the test runner doesn't send one, so we set it
// like a real client would.
export const headers = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
  host: "localhost",
};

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
export async function rpc(method: string, params: Record<string, unknown> = {}, id = 1) {
  const response = await SELF.fetch("http://localhost/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  if (response.status !== 200) {
    throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  }
  return parseReply(await response.text());
}

export const callTool = (name: string, args: Record<string, unknown>, id = 1) =>
  rpc("tools/call", { name, arguments: args }, id);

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
    headers: modernHeadersFor(method, (params.uri ?? params.name) as string | undefined),
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { _meta: meta, ...params } }),
  });
  if (response.status !== 200) {
    throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  }
  return parseReply(await response.text());
}
