import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// Sends one JSON-RPC tools/call request to the Worker, exactly as a client would.
async function callTool(id: number, name: string, args: Record<string, unknown>) {
  const response = await SELF.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      // The handler checks the Host header (DNS rebinding protection), and the
      // test runner doesn't send one, so we set it like a real client would.
      host: "localhost",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  if (response.status !== 200) throw new Error(`HTTP ${response.status}: ${await response.text()}`);

  // The reply is plain JSON or a one-event stream ("data: {...}"). Handle both.
  const text = await response.text();
  const json = text.trimStart().startsWith("{")
    ? text
    : text
        .split("\n")
        .find((line) => line.startsWith("data:"))!
        .slice("data:".length);
  return JSON.parse(json);
}

describe("stateless server", () => {
  it("answers 20 concurrent greet calls, each with its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Person${i}`);

    const replies = await Promise.all(
      names.map((name, i) => callTool(i + 1, "greet", { name })),
    );

    replies.forEach((reply, i) => {
      expect(reply.result.content[0].text).toBe(
        `Hello, ${names[i]}! Welcome to Stockroom.`,
      );
    });
  });

  it("rejects an empty name", async () => {
    const reply = await callTool(99, "greet", { name: "" });
    // An invalid input must never produce a greeting.
    const text = JSON.stringify(reply);
    expect(text).not.toContain("Hello,");
    expect(reply.error ?? reply.result?.isError).toBeTruthy();
  });
});
