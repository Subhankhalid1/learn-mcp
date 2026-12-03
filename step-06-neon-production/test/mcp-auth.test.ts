import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ORG_ID_CLAIM } from "../src/claims";
import { authInfoFor, identityFrom, resolveIdentity } from "../src/identity";
import { callTool, headers, membershipOf, mintToken, signUpAndIn } from "./helpers";

const ORIGIN = "http://localhost";
const initialize = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };

// Calls /mcp with whatever Authorization header the test wants (or none).
const mcp = (authorization?: string, init: RequestInit = {}) =>
  SELF.fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: { ...headers, ...(authorization ? { authorization } : {}) },
    body: JSON.stringify(initialize),
    ...init,
  });

const parse = async (res: Response) => {
  const text = await res.text();
  return JSON.parse(text.trimStart().startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data:")) ?? "data:{}").slice(5));
};

const b64 = (value: unknown) => btoa(JSON.stringify(value)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const claimsOf = (jwt: string) => JSON.parse(atob(jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));

// Puts a person in one more company, with the given role, straight into the database.
async function addCompany(userId: string, role: string, name = "Second company") {
  const id = `co-${crypto.randomUUID().slice(0, 12)}`;
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare('insert into "organization" ("id","name","slug","createdAt") values (?,?,?,?)').bind(id, name, `slug-${id}`, now),
    env.DB.prepare('insert into "member" ("id","organizationId","userId","role","createdAt") values (?,?,?,?,?)').bind(`m-${id}`, id, userId, role, now),
  ]);
  return id;
}

describe("a request with no valid token is turned away, with a way to sign in", () => {
  it("answers 401 and points to the protected-resource metadata", async () => {
    const res = await mcp();
    expect(res.status).toBe(401);
    const challenge = res.headers.get("www-authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
    // The error is JSON-RPC, so an MCP client can read it.
    const body = await parse(res);
    expect(body.jsonrpc).toBe("2.0");
    expect(body.error).toBeTruthy();
    // No tool list, and nothing from the server, leaked through.
    expect(JSON.stringify(body)).not.toContain("describe_schema");
  });

  it("names a metadata address that really serves the document", async () => {
    const challenge = (await mcp()).headers.get("www-authenticate")!;
    const url = /resource_metadata="([^"]+)"/.exec(challenge)![1];
    const doc = (await (await SELF.fetch(url)).json()) as any;
    expect(doc.resource).toBe(`${ORIGIN}/mcp`);
    expect(doc.authorization_servers).toEqual([`${ORIGIN}/api/auth`]);
  });

  it("lets a browser-based client read the challenge", async () => {
    const res = await mcp();
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    const exposed = res.headers.get("access-control-expose-headers")?.toLowerCase() ?? "";
    expect(exposed).toContain("www-authenticate");
    // Named once, not repeated.
    expect(exposed.match(/www-authenticate/g)).toHaveLength(1);
  });

  it("asks for a token on every kind of request, not only POST", async () => {
    expect((await SELF.fetch(`${ORIGIN}/mcp`, { method: "GET", headers: { host: "localhost" } })).status).toBe(401);
    expect((await SELF.fetch(`${ORIGIN}/mcp`, { method: "DELETE", headers: { host: "localhost" } })).status).toBe(401);
  });

  it("still answers a browser's CORS preflight, which can never carry a token", async () => {
    // The MCP Inspector runs in a browser at http://localhost:6274.
    const res = await SELF.fetch(`${ORIGIN}/mcp`, {
      method: "OPTIONS",
      headers: { host: "localhost", origin: "http://localhost:6274", "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" },
    });
    expect(res.status).toBeLessThan(300);
    expect(res.headers.get("access-control-allow-origin")).toBeTruthy();
  });

  it("refuses a request from a website the MCP library does not recognise", async () => {
    // Protection against a malicious web page driving a visitor's browser to call this server.
    const res = await SELF.fetch(`${ORIGIN}/mcp`, {
      method: "OPTIONS",
      headers: { host: "localhost", origin: "https://some-other-site.example", "access-control-request-method": "POST" },
    });
    expect(res.status).toBe(403);
  });

  it("rejects a token that is not a real token, in several shapes", async () => {
    for (const authorization of [
      "Bearer not-a-token",
      "Bearer a.b.c",
      "Bearer ",
      "Basic dXNlcjpwYXNz",
      "Token abc",
      "bearer",
    ]) {
      const res = await mcp(authorization);
      expect(res.status, authorization).toBe(401);
    }
  });

  it("rejects a real token whose contents were changed", async () => {
    const { accessToken } = await mintToken();
    const [header, payload, signature] = accessToken.split(".");
    // Change who the token says it is for, keeping the old signature.
    const changed = { ...claimsOf(accessToken), sub: "someone-else" };
    expect((await mcp(`Bearer ${header}.${b64(changed)}.${signature}`)).status).toBe(401);
    // Damage the signature itself.
    const damaged = signature.slice(0, -2) + (signature.endsWith("A") ? "BB" : "AA");
    expect((await mcp(`Bearer ${header}.${payload}.${damaged}`)).status).toBe(401);
  });

  it("rejects tokens signed with the wrong kind of key, or with none", async () => {
    const { accessToken } = await mintToken();
    const claims = claimsOf(accessToken);

    // "alg: none": a token that claims it needs no signature.
    const unsigned = `${b64({ alg: "none", typ: "at+jwt" })}.${b64(claims)}.`;
    expect((await mcp(`Bearer ${unsigned}`)).status).toBe(401);

    // HS256 signed with the server's own secret: a classic trick against servers that
    // let the token choose how it is checked.
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.BETTER_AUTH_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const signingInput = `${b64({ alg: "HS256", typ: "at+jwt" })}.${b64(claims)}`;
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signingInput)));
    const forged = `${signingInput}.${btoa(String.fromCharCode(...mac)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
    expect((await mcp(`Bearer ${forged}`)).status).toBe(401);
  });

  it("rejects a token that was not issued for this server", async () => {
    // Asked for without naming /mcp as the resource, the token is opaque and has no audience.
    const { accessToken } = await mintToken({ resource: null });
    expect((await mcp(`Bearer ${accessToken}`)).status).toBe(401);
  });

  it("rejects a genuine token whose audience is some other server (checked on the claims)", async () => {
    const { accessToken } = await mintToken();
    const claims = claimsOf(accessToken);
    expect([claims.aud].flat()).toContain(`${ORIGIN}/mcp`);
    // Same header and signature, different audience: the signature no longer matches.
    const [header, , signature] = accessToken.split(".");
    const other = { ...claims, aud: "https://other-server.example/mcp" };
    expect((await mcp(`Bearer ${header}.${b64(other)}.${signature}`)).status).toBe(401);
  });
});

describe("a valid token reaches the tools, with who is calling", () => {
  it("accepts a real token, and tells the tools who is calling", async () => {
    const me = await mintToken();
    const reply = await callTool("whoami", {}, 1, me.accessToken);
    expect(reply.result.structuredContent).toEqual({ userId: me.userId, companyId: me.companyId, role: "admin" });
  });

  it("takes the user and company from the token, and ignores anything a caller passes in", async () => {
    const me = await mintToken();
    const other = await mintToken();
    const reply = await callTool("whoami", { userId: other.userId, companyId: other.companyId, role: "admin" }, 1, me.accessToken);
    expect(reply.result.structuredContent).toEqual({ userId: me.userId, companyId: me.companyId, role: "admin" });
  });

  it("keeps two people apart when they call at the same moment", async () => {
    const people = await Promise.all(Array.from({ length: 6 }, () => mintToken()));
    const replies = await Promise.all(people.map((p) => callTool("whoami", {}, 1, p.accessToken)));
    replies.forEach((reply, i) => {
      expect(reply.result.structuredContent.userId).toBe(people[i].userId);
      expect(reply.result.structuredContent.companyId).toBe(people[i].companyId);
    });
  });

  it("uses the company the person chose when they connected", async () => {
    const person = await signUpAndIn("Two Companies");
    const second = await addCompany(person.userId, "member");
    const first = await mintToken({ existing: person });
    const chosen = await mintToken({ existing: person, companyId: second });

    expect(chosen.companyId).toBe(second);
    expect(first.companyId).not.toBe(second);
    // Same person, two connections, two companies, two different roles.
    expect((await callTool("whoami", {}, 1, first.accessToken)).result.structuredContent).toMatchObject({ companyId: first.companyId, role: "admin" });
    expect((await callTool("whoami", {}, 1, chosen.accessToken)).result.structuredContent).toMatchObject({ companyId: second, role: "member" });
  });

  it("looks the role up on every request, so a demotion applies to a token already issued", async () => {
    const me = await mintToken();
    expect((await callTool("whoami", {}, 1, me.accessToken)).result.structuredContent.role).toBe("admin");
    // The token is NOT replaced. Only the database changes.
    expect(claimsOf(me.accessToken)).not.toHaveProperty("role");

    await env.DB.prepare('update "member" set "role" = ? where "userId" = ? and "organizationId" = ?').bind("member", me.userId, me.companyId).run();
    expect((await membershipOf(me.userId, me.companyId))!.role).toBe("member");
    expect((await callTool("whoami", {}, 1, me.accessToken)).result.structuredContent.role).toBe("member");

    await env.DB.prepare('update "member" set "role" = ? where "userId" = ? and "organizationId" = ?').bind("admin", me.userId, me.companyId).run();
    expect((await callTool("whoami", {}, 1, me.accessToken)).result.structuredContent.role).toBe("admin");
  });

  it("turns a removed member away on the very next call, with a 403 that says why", async () => {
    const me = await mintToken();
    expect((await mcp(`Bearer ${me.accessToken}`)).status).toBe(200);

    await env.DB.prepare('delete from "member" where "userId" = ? and "organizationId" = ?').bind(me.userId, me.companyId).run();
    const after = await mcp(`Bearer ${me.accessToken}`);
    // The token is still genuine, so this is NOT a 401 (signing in again would not help).
    expect(after.status).toBe(403);
    expect(after.headers.get("www-authenticate")).toBeNull();
    const body = await parse(after);
    expect(body.error.message).toContain("not a member of the company");
    expect(JSON.stringify(body)).not.toContain(me.companyId);
  });
});

describe("working out who is calling from verified claims", () => {
  const withClaims = (claims: Record<string, unknown>) => resolveIdentity(claims);

  it("needs a user and a company, and both must come from the claims", async () => {
    const person = await signUpAndIn();
    const company = (await env.DB.prepare('select "organizationId" as id from "member" where "userId" = ?').bind(person.userId).first<{ id: string }>())!.id;

    expect(await withClaims({ sub: person.userId, [ORG_ID_CLAIM]: company })).toEqual({
      identity: { userId: person.userId, companyId: company, role: "admin" },
    });
    expect(await withClaims({ [ORG_ID_CLAIM]: company })).toHaveProperty("denied");
    expect(await withClaims({ sub: person.userId })).toHaveProperty("denied");
    expect(await withClaims({ sub: "", [ORG_ID_CLAIM]: company })).toHaveProperty("denied");
    expect(await withClaims({ sub: 42, [ORG_ID_CLAIM]: company })).toHaveProperty("denied");
    expect(await withClaims({ sub: person.userId, [ORG_ID_CLAIM]: 7 })).toHaveProperty("denied");
  });

  it("does not let one person act for a company they are not in", async () => {
    const a = await signUpAndIn();
    const b = await signUpAndIn();
    const companyOfB = (await env.DB.prepare('select "organizationId" as id from "member" where "userId" = ?').bind(b.userId).first<{ id: string }>())!.id;
    const result = await withClaims({ sub: a.userId, [ORG_ID_CLAIM]: companyOfB });
    expect(result).toHaveProperty("denied");
  });

  it("understands the role values Better Auth can store", async () => {
    const person = await signUpAndIn();
    const roles: [string, "admin" | "member" | undefined][] = [
      ["admin", "admin"],
      ["member", "member"],
      ["admin,member", "admin"],
      ["member,admin", "admin"],
      ["owner", "admin"],
      [" member ", "member"],
      ["guest", undefined],
      ["", undefined],
    ];
    for (const [stored, expected] of roles) {
      const company = await addCompany(person.userId, stored, `Role test ${stored}`);
      const result = await withClaims({ sub: person.userId, [ORG_ID_CLAIM]: company });
      if (expected) expect((result as any).identity.role, JSON.stringify(stored)).toBe(expected);
      else expect(result, JSON.stringify(stored)).toHaveProperty("denied");
    }
  });
});

describe("what the tools are handed", () => {
  it("never passes the bearer token on", () => {
    const info = authInfoFor({ sub: "u", azp: "client-1", scope: "openid offline_access", exp: 123, jti: "abc" }, { userId: "u", companyId: "c", role: "member" });
    expect(info.token).toBe("");
    expect(info.clientId).toBe("client-1");
    expect(info.scopes).toEqual(["openid", "offline_access"]);
    expect(JSON.stringify(info)).not.toContain("abc");
  });

  it("refuses to build a server when there is no identity at all", () => {
    expect(() => identityFrom(undefined)).toThrow(/No signed-in identity/);
    expect(() => identityFrom({ token: "", clientId: "x", scopes: [] })).toThrow();
    expect(() => identityFrom({ token: "", clientId: "x", scopes: [], extra: { identity: { userId: "u" } } })).toThrow();
    expect(() => identityFrom({ token: "", clientId: "x", scopes: [], extra: { identity: { userId: "u", companyId: "c", role: "root" } } })).toThrow();
    expect(identityFrom({ token: "", clientId: "x", scopes: [], extra: { identity: { userId: "u", companyId: "c", role: "admin" } } })).toEqual({
      userId: "u",
      companyId: "c",
      role: "admin",
    });
  });
});
