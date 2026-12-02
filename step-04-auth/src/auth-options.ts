import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { sso } from "@better-auth/sso";
import type { BetterAuthOptions } from "better-auth";
import { APIError } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { ALLOWED_CLIENT_METADATA_HOSTS, isAllowedClientMetadataUrl } from "./cimd-fetch";
import { ORG_ID_CLAIM } from "./claims";
import { emailAllowedForProvider } from "./sso-policy";


// How Better Auth fetches a client's metadata document (CIMD). Its safety matters, so
// the caller must supply it: the Worker passes the allowlisted one from cimd-fetch.ts,
// and the schema script passes a stub that is never called.
type FetchClientMetadata = Parameters<typeof cimd>[0]["fetchClientMetadataResource"];

// Things the settings need from the running app. They are passed in, because they use
// the auth instance itself (an import loop otherwise) and the schema script has no use for them.
export type CompanyLookups = {
  // Called once, when a user first signs up. Creates their personal company.
  createPersonalCompany(user: { id: string; name: string; email: string }): Promise<void>;
  // The company a new session starts in, or undefined if the user has none.
  firstCompanyId(userId: string): Promise<string | undefined>;
  // The companies a person belongs to, looked up by their user ID. It must NOT depend on
  // the request's cookies: while a sign-in is being finished, the new session cookie is not
  // on the request yet, so a lookup that needs it fails and the sign-in returns a 401.
  companyIdsFor(userId: string): Promise<string[]>;
};

// Refuses to start with a missing, short or placeholder secret. A weak secret would let
// someone forge cookies and tokens, so it is better that nothing works than that it
// works insecurely. The message never contains the secret.
export function assertUsableSecret(secret: string | undefined): string {
  if (!secret || secret.length < 32) {
    throw new Error("BETTER_AUTH_SECRET is missing or shorter than 32 characters. Set it with: npx wrangler secret put BETTER_AUTH_SECRET");
  }
  if (/replace-with|changeme|change-me|secret-here|example|password/i.test(secret)) {
    throw new Error("BETTER_AUTH_SECRET looks like a placeholder. Set a real random value: openssl rand -base64 32");
  }
  return secret;
}

// What single sign-on needs from the running app (see sso-policy.ts for why).
export type SsoLookups = {
  // The origins of the identity providers Stockroom has approved. Only these may be contacted.
  approvedOrigins(): string[];
  // The email domain(s) a registered provider speaks for, or undefined if there is no such provider.
  providerDomain(providerId: string): Promise<string | undefined>;
};

type AuthSetup = {
  // Where users and sessions are stored: the D1 binding in the Worker, or a
  // throwaway local SQLite database when only the table layout is wanted.
  database: BetterAuthOptions["database"];
  secret: string;
  // The public address of this Worker, with no trailing slash and no path.
  baseURL: string;
  fetchClientMetadataResource: FetchClientMetadata;
  // Hosts whose client documents may be fetched. Defaults to the Claude and ChatGPT ones.
  allowedClientHosts?: readonly string[];
  // Dynamic Client Registration is the fallback the spec still allows. It lets anyone
  // on the internet register a client, so it is off unless you turn it on.
  allowDynamicClientRegistration?: boolean;
  companies: CompanyLookups;
  sso: SsoLookups;
};

// The Better Auth settings, kept apart from the Worker so the same plugins are used to
// generate the D1 migration (scripts/auth-schema.config.ts) and to run the server.
// If you add or remove a plugin here, generate a new migration (see NOTES.md).
export function buildAuthOptions(setup: AuthSetup) {
  const allowedHosts = setup.allowedClientHosts ?? ALLOWED_CLIENT_METADATA_HOSTS;
  const allowDcr = setup.allowDynamicClientRegistration ?? false;

  return {
    database: setup.database,
    secret: setup.secret,
    baseURL: setup.baseURL,
    // Which websites may send this server requests, and be sent back to. Only this server
    // itself, plus (on the three routes that talk to a company's identity provider, and nowhere
    // else) the identity providers Stockroom has approved. Better Auth also uses this list to
    // decide which identity-provider addresses it may fetch from, which keeps a registrant from
    // pointing it at an internal service.
    trustedOrigins: async (request?: Request) => {
      const own = [setup.baseURL];
      if (!request) return own;
      const { pathname } = new URL(request.url);
      const talksToIdp =
        pathname === "/api/auth/sso/register" || pathname === "/api/auth/sign-in/sso" || pathname.startsWith("/api/auth/sso/callback/");
      return talksToIdp ? [...own, ...setup.sso.approvedOrigins()] : own;
    },
    // People sign in with an email and a password. Better Auth hashes the password.
    emailAndPassword: { enabled: true },
    // Better Auth would otherwise serve its own /token. The MCP plugin's OAuth
    // token endpoint (/oauth2/token) is the one clients use.
    disabledPaths: ["/token"],
    // Slows down password guessing and sign-up spam. Better Auth has sensible built-in limits
    // (3 sign-ins or sign-ups per 10 seconds from one address) but only switches them on when
    // it detects production, which a Worker never does, so they must be turned on here.
    // The counts live in the database ("rateLimit" table), because each Worker copy has its
    // own memory and a limit kept there would reset whenever a different copy answers.
    rateLimit: { enabled: true, storage: "database" },
    // Workers do not receive X-Forwarded-For, which Better Auth reads by default to tell
    // callers apart for rate limiting. Cloudflare puts the caller's address here.
    advanced: { ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } },
    databaseHooks: {
      user: {
        create: {
          // A NEW person arriving through a company's identity provider must have an email at the
          // domain Stockroom approved for that provider. Otherwise an identity provider could
          // create accounts for other people's addresses, and so take those addresses away from
          // them. (The ordinary email-and-password sign-up has no provider, so it is not checked here.)
          before: async (user, context) => {
            const path = context?.path ?? "";
            if (!path.startsWith("/sso/callback")) return;
            const providerId = (context?.params as { providerId?: string } | undefined)?.providerId;
            const domain = providerId ? await setup.sso.providerDomain(providerId) : undefined;
            if (!emailAllowedForProvider(user.email, domain)) {
              throw new APIError("FORBIDDEN", { message: "That email address does not belong to this company's approved domain." });
            }
          },
          // First sign-up: give the person a company of their own to belong to.
          after: async (user) => {
            await setup.companies.createPersonalCompany(user);
          },
        },
      },
      session: {
        create: {
          // Start each new session in the person's company, so "the active company" is set.
          before: async (session) => {
            const companyId = await setup.companies.firstCompanyId(session.userId);
            return { data: { ...session, activeOrganizationId: companyId } };
          },
        },
      },
    },
    plugins: [
      // Signs the access tokens, and publishes the keys at /jwks so the server can verify them.
      jwt({ disableSettingJwtHeader: true }),
      // Companies (tenants), members and roles. The person who creates a company is its
      // admin, and people added later are members. Only the first sign-up hook above
      // creates companies, so signed-in users cannot create more of their own.
      organization({ creatorRole: "admin", allowUserToCreateOrganization: false }),
      // Makes Better Auth the OAuth server for MCP clients, and binds tokens to our /mcp address.
      mcp({
        loginPage: "/sign-in",
        consentPage: "/consent",
        resource: `${setup.baseURL}/mcp`,
        // After sign-in and before consent, the person confirms which company this
        // connection is for. The choice is stored with the consent, and copied into the token.
        postLogin: {
          page: "/select-organization",
          shouldRedirect: async ({ user, session, isContinuation }) => {
            const companyIds = await setup.companies.companyIdsFor(user.id);
            // No valid active company yet: ask (the page picks the only one automatically).
            if (!session.activeOrganizationId || !companyIds.includes(session.activeOrganizationId as string)) {
              return true;
            }
            // Ask people with several companies on each new connection, once.
            return !isContinuation && companyIds.length > 1;
          },
          consentReferenceId: ({ session }) => session.activeOrganizationId as string | undefined,
        },
        // Put the chosen company into the access token, where /mcp reads it from. The
        // role is not copied here: it is looked up in the database on every request.
        customAccessTokenClaims: ({ referenceId }) => (referenceId ? { [ORG_ID_CLAIM]: referenceId } : {}),
        // The spec's fallback for clients that cannot use CIMD. Off unless turned on.
        allowDynamicClientRegistration: allowDcr,
        allowUnauthenticatedClientRegistration: allowDcr,
      }),
      // Lets a company bring its own identity provider (OpenID Connect), so its staff sign in
      // with their company accounts. It proves WHO someone is. What they may DO is still decided
      // here: they join the company as a plain `member`, and our own role and notes rules apply.
      sso({
        // A company's admin registers its own provider (checked below and in sso-policy.ts).
        providersLimit: 3,
        // People who sign in through a company's provider join THAT company, as a member. The
        // role is fixed, never taken from the identity provider: a group claim there must not be
        // able to make someone an admin here.
        organizationProvisioning: { disabled: false, defaultRole: "member" },
        // Never copy the provider's version of someone's name or email over ours on later sign-ins.
        defaultOverrideUserInfo: false,
        // Do not trust a provider's claim that an email is verified. With this off, and without
        // domain verification, an SSO sign-in is never linked to an existing account by email,
        // so a company cannot take over someone's account by naming their email address.
        trustEmailVerified: false,
      }),
      // Lets clients identify themselves with a URL (Client ID Metadata Document).
      cimd({
        fetchClientMetadataResource: setup.fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
        // Only hosts we trust may supply a client document.
        isMetadataDocumentUrlAllowed: (clientIdUrl) => isAllowedClientMetadataUrl(clientIdUrl, allowedHosts),
      }),
    ],
  } satisfies BetterAuthOptions;
}
