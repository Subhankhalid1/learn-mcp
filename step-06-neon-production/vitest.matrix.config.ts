import { defineConfig } from "vitest/config";

// The data matrix runs in Node, against a real Postgres engine in memory (PGlite).
export default defineConfig({ test: { include: ["matrix/**/*.test.ts"], testTimeout: 60_000, hookTimeout: 60_000 } });
