import { describe, expect, it, vi } from "vitest";
import {
  ALLOWED_CLIENT_METADATA_HOSTS,
  createClientMetadataFetch,
  isAllowedClientMetadataUrl,
} from "../src/cimd-fetch";

describe("which client document addresses are allowed", () => {
  it("allows the real Claude and ChatGPT documents", () => {
    for (const url of [
      "https://claude.ai/oauth/mcp-oauth-client-metadata",
      "https://claude.ai/oauth/mcp-oauth-client-metadata/confidential_client",
      "https://claude.ai/oauth/claude-code-client-metadata",
      "https://chatgpt.com/oauth/client.json",
    ]) {
      expect(isAllowedClientMetadataUrl(url), url).toBe(true);
    }
  });

  it("rejects everything else", () => {
    for (const url of [
      "http://claude.ai/oauth/mcp-oauth-client-metadata", // not https
      "https://evil.example/oauth/client.json", // host not on the list
      "https://claude.ai.evil.example/x", // lookalike host
      "https://evilclaude.ai/x", // lookalike host
      "https://sub.claude.ai/x", // subdomains are not on the list
      "https://claude.ai@evil.example/x", // the real host is evil.example
      "https://user:pass@claude.ai/x", // credentials in the address
      "https://claude.ai:8443/x", // custom port
      "https://127.0.0.1/x", // internal address
      "https://169.254.169.254/latest/meta-data", // cloud metadata address
      "https://localhost/x",
      "https://claude.ai/x#fragment",
      "not a url",
      "",
    ]) {
      expect(isAllowedClientMetadataUrl(url), url).toBe(false);
    }
  });

  it("compares hosts without regard to capitals", () => {
    expect(isAllowedClientMetadataUrl("https://CLAUDE.AI/oauth/mcp-oauth-client-metadata")).toBe(true);
  });

  it("keeps the allowlist short", () => {
    expect(ALLOWED_CLIENT_METADATA_HOSTS).toEqual(["claude.ai", "chatgpt.com"]);
  });
});

describe("the client document fetch", () => {
  it("refuses a host that is not allowed, without making any request", async () => {
    const fake = vi.fn();
    const guarded = createClientMetadataFetch(undefined, fake);
    await expect(guarded("https://evil.example/client.json")).rejects.toThrow(/allowlist/);
    await expect(guarded("https://169.254.169.254/")).rejects.toThrow(/allowlist/);
    expect(fake).not.toHaveBeenCalled();
  });

  it("fetches an allowed host, and never follows redirects", async () => {
    const fake = vi.fn(async () => new Response("{}", { status: 200 }));
    const guarded = createClientMetadataFetch(undefined, fake as unknown as typeof fetch);
    await guarded("https://claude.ai/oauth/mcp-oauth-client-metadata", { headers: { accept: "application/json" } });
    const [target, init] = fake.mock.calls[0] as unknown as [string, RequestInit];
    expect(target).toBe("https://claude.ai/oauth/mcp-oauth-client-metadata");
    expect(init.redirect).toBe("manual");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(new Headers(init.headers).get("accept")).toBe("application/json");
  });

  it("identifies itself with a User-Agent, unless the caller set one", async () => {
    const fake = vi.fn(async () => new Response("{}"));
    const guarded = createClientMetadataFetch(undefined, fake as unknown as typeof fetch);
    await guarded("https://chatgpt.com/oauth/client.json");
    await guarded("https://chatgpt.com/oauth/client.json", { headers: { "user-agent": "custom/1" } });
    const [, first] = fake.mock.calls[0] as unknown as [string, RequestInit];
    const [, second] = fake.mock.calls[1] as unknown as [string, RequestInit];
    expect(new Headers(first.headers).get("user-agent")).toMatch(/^learn-mcp-oauth-client-metadata-fetch\//);
    expect(new Headers(second.headers).get("user-agent")).toBe("custom/1");
  });

  it("stops waiting when the caller aborts", async () => {
    const controller = new AbortController();
    const slow = vi.fn((_target: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal!.addEventListener("abort", () => reject(new Error("aborted")));
      }),
    );
    const guarded = createClientMetadataFetch(undefined, slow as unknown as typeof fetch);
    const pending = guarded("https://chatgpt.com/oauth/client.json", { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toThrow("aborted");
  });
});
