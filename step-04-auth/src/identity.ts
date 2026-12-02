import { env } from "cloudflare:workers";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { ORG_ID_CLAIM } from "./claims";

// Who is calling, as the tools see it. All three parts are decided by the server:
//  - userId and companyId come from the VERIFIED token (never from a tool argument),
//  - role is looked up in the database on EVERY request, never read from the token, so a
//    demotion or a removal takes effect on the very next call.
export type Role = "admin" | "member";
export type Identity = { userId: string; companyId: string; role: Role };

export type IdentityResult = { identity: Identity } | { denied: string };

// Turns the claims of a verified access token into an Identity, or says why not.
export async function resolveIdentity(claims: Record<string, unknown>): Promise<IdentityResult> {
  const userId = typeof claims.sub === "string" ? claims.sub : "";
  if (!userId) return { denied: "The access token does not say who is calling." };

  // The company the person chose when they connected. Only the token can say this.
  const companyId = typeof claims[ORG_ID_CLAIM] === "string" ? (claims[ORG_ID_CLAIM] as string) : "";
  if (!companyId) {
    return { denied: "This connection was not made for a company. Disconnect it, connect again, and choose a company." };
  }

  // Their role NOW. No row means they are not a member (any more) of that company.
  const row = await env.DB.prepare('select "role" from "member" where "organizationId" = ? and "userId" = ? limit 1')
    .bind(companyId, userId)
    .first<{ role: string }>();
  if (!row) {
    return {
      denied:
        "You are not a member of the company this connection was made for. Ask a company admin to add you, or connect again and choose another company.",
    };
  }

  // Better Auth may store several roles in one value, such as "admin,member". "owner" is
  // never given out here, but if it appears it outranks admin, so it counts as admin.
  const roles = row.role.split(",").map((role) => role.trim());
  if (roles.includes("admin") || roles.includes("owner")) return { identity: { userId, companyId, role: "admin" } };
  if (roles.includes("member")) return { identity: { userId, companyId, role: "member" } };
  return { denied: "Your role in this company does not allow access to this server." };
}

// The identity travels from the check on /mcp to the tools inside AuthInfo.extra.
// The bearer token itself is NOT passed along (a tool must never be able to forward it).
export function authInfoFor(claims: Record<string, unknown>, identity: Identity): AuthInfo {
  const scope = typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [];
  return {
    token: "",
    clientId: typeof claims.azp === "string" ? claims.azp : "unknown",
    scopes: scope,
    expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
    extra: { identity },
  };
}

// Read the identity back out when a server is built for a request. If there is none,
// refuse to build one at all: a tool must never run without knowing who is calling.
export function identityFrom(authInfo: AuthInfo | undefined): Identity {
  const identity = authInfo?.extra?.identity as Partial<Identity> | undefined;
  if (
    !identity ||
    typeof identity.userId !== "string" ||
    typeof identity.companyId !== "string" ||
    (identity.role !== "admin" && identity.role !== "member")
  ) {
    throw new Error("No signed-in identity for this request.");
  }
  return { userId: identity.userId, companyId: identity.companyId, role: identity.role };
}
