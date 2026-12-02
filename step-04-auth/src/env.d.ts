// Secrets are not in wrangler.jsonc, so `wrangler types` only knows them when a local
// .dev.vars file exists. Declaring them here keeps type-checking working on a fresh
// clone that has no .dev.vars yet. (If .dev.vars exists too, the two declarations agree.)
declare namespace Cloudflare {
  interface Env {
    // Set with: npx wrangler secret put BETTER_AUTH_SECRET
    BETTER_AUTH_SECRET: string;
  }
}
