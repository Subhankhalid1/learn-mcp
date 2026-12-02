// Secrets are not in wrangler.jsonc, so `wrangler types` only knows them when a local
// .dev.vars file exists. Declaring them here keeps type-checking working on a fresh
// clone that has no .dev.vars yet. (If .dev.vars exists too, the two declarations agree.)
declare namespace Cloudflare {
  interface Env {
    // Set with: npx wrangler secret put BETTER_AUTH_SECRET
    BETTER_AUTH_SECRET: string;
    // The Neon connection string (it holds the database password).
    // Set with: npx wrangler secret put DATABASE_URL
    DATABASE_URL: string;
  }
}
