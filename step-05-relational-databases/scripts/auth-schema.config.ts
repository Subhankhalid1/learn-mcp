import { betterAuth } from "better-auth";
import { DatabaseSync } from "node:sqlite";
import { buildAuthOptions } from "../src/auth-options";

// Used ONLY to generate the D1 migration (see NOTES.md). It builds the same Better Auth
// settings as the Worker, but on a throwaway in-memory SQLite database, because the
// Better Auth command line cannot reach D1 and cannot load Cloudflare-only imports.
// Nothing here runs on the Worker, and nothing here is a real secret.
export const auth = betterAuth(
  buildAuthOptions({
    database: new DatabaseSync(":memory:"),
    secret: "schema-generation-only-not-a-real-secret",
    baseURL: "http://localhost:8787",
    fetchClientMetadataResource: async () => {
      throw new Error("The schema script never fetches client metadata.");
    },
    sso: { approvedOrigins: () => [], providerDomain: async () => undefined },
    companies: {
      createPersonalCompany: async () => {},
      firstCompanyId: async () => undefined,
      companyIdsFor: async () => [],
    },
  }),
);
