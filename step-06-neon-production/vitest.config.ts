import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime, using our wrangler config.
// A dead local address on purpose: the tests must never reach a real database.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = "postgresql://none:none@127.0.0.1:1/none";

export default defineConfig(async () => {
  // The SQL that creates Better Auth's tables. test/apply-migrations.ts runs it on the
  // test database before any test starts.
  const migrations = await readD1Migrations(path.join(__dirname, "migrations"));

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Test-only values. The tests call the Worker as http://localhost.
            BETTER_AUTH_SECRET: "test-only-secret-that-is-at-least-32-characters-long",
            BETTER_AUTH_URL: "http://localhost",
            ALLOW_DYNAMIC_CLIENT_REGISTRATION: "false",
            // Two pretend company identity providers (see test/mock-idp.ts), each approved for one
            // fixed company that the tests create, and for one email domain.
            SSO_APPROVED_IDPS: JSON.stringify([
              { organizationId: "org-acme-test", origin: "https://idp.acme.test", domains: ["acme.test"] },
              { organizationId: "org-globex-test", origin: "https://idp.globex.test", domains: ["globex.test"] },
            ]),
          },
        },
      }),
    ],
    // Only test/: db-tests/ needs a real database and runs with `npm run test:db`.
    test: { include: ["test/**/*.test.ts"], setupFiles: ["./test/apply-migrations.ts"] },
  };
});
