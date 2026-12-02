import { applyD1Migrations, env } from "cloudflare:test";

// Create Better Auth's tables on the test database before the tests run.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
