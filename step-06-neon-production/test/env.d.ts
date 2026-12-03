import type { D1Migration } from "cloudflare:test";

// The test config passes the migrations in as a binding (see vitest.config.ts).
declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}
