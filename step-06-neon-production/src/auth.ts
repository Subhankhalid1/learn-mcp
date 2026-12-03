import { betterAuth } from "better-auth";
import { env } from "cloudflare:workers";
import { assertUsableSecret, buildAuthOptions } from "./auth-options";
import { createClientMetadataFetch } from "./cimd-fetch";
import { ssoConfig } from "./sso-config";
import { approvedOrigins } from "./sso-policy";

// The two Better Auth calls the lookups below need. Typed by hand, because the auth
// instance cannot name its own type while it is still being built.
type AuthApi = {
  api: {
    createOrganization(input: {
      body: { name: string; slug: string; userId: string };
    }): Promise<unknown>;
  };
};

let authForLookups: AuthApi | undefined;
const api = () => {
  if (!authForLookups) throw new Error("Better Auth is not ready yet.");
  return authForLookups.api;
};

// Builds the Better Auth instance. It is NOT built when the Worker loads, because Better
// Auth reads the database as it starts, and Workers do not allow that kind of work while
// loading. It is built on the first request instead (see getAuth below).
function createAuth() {
  return betterAuth(
    buildAuthOptions({
      database: env.DB,
      secret: assertUsableSecret(env.BETTER_AUTH_SECRET),
      baseURL: env.BETTER_AUTH_URL,
      fetchClientMetadataResource: createClientMetadataFetch(),
      allowDynamicClientRegistration: String(env.ALLOW_DYNAMIC_CLIENT_REGISTRATION) === "true",
      sso: {
        approvedOrigins: () => approvedOrigins(ssoConfig().idps),
        async providerDomain(providerId) {
          const row = await env.DB.prepare('select "domain" from "ssoProvider" where "providerId" = ?')
            .bind(providerId)
            .first<{ domain: string }>();
          return row?.domain;
        },
      },
      companies: {
        // A company of their own, with the new user as its admin. The slug comes from the
        // user's ID, so it is unique and never depends on what the person typed.
        async createPersonalCompany(user) {
          await api().createOrganization({
            body: {
              name: `${user.name || user.email}'s company`,
              slug: `company-${user.id.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 16)}`,
              userId: user.id,
            },
          });
        },
        async firstCompanyId(userId) {
          const row = await env.DB.prepare(
            'select "organizationId" from "member" where "userId" = ? order by "createdAt" limit 1',
          )
            .bind(userId)
            .first<{ organizationId: string }>();
          return row?.organizationId;
        },
        async companyIdsFor(userId) {
          const rows = await env.DB.prepare('select "organizationId" as id from "member" where "userId" = ?')
            .bind(userId)
            .all<{ id: string }>();
          return rows.results.map((row) => row.id);
        },
      },
    }),
  );
}

type AuthInstance = ReturnType<typeof createAuth>;

// The Better Auth instance for this Worker, built once on first use and then reused.
// It holds settings and the D1 binding, and nothing about any one request.
let instance: AuthInstance | undefined;
export function getAuth(): AuthInstance {
  if (!instance) {
    instance = createAuth();
    authForLookups = instance as unknown as AuthApi;
  }
  return instance;
}
