// Applies the numbered SQL files in db/migrations/ to a Neon database, in order, and
// remembers which ones ran so each runs once. Used from your computer, never in the Worker.
//
//   npm run db:migrate                  uses DATABASE_URL (from the environment, or .dev.vars)
//   npm run db:migrate -- --url-env X   uses the variable X instead, e.g. a fresh branch
//
// The connection string holds the database password, so this script never prints it.
import { neonConfig, Pool } from "@neondatabase/serverless";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { databaseUrl, root } from "./db-url.mjs";

const dir = join(root, "db", "migrations");

// The driver talks to Neon over a WebSocket. Node 22 and later have one built in.
neonConfig.webSocketConstructor = WebSocket;

const url = databaseUrl();

const files = readdirSync(dir).filter((name) => /^\d{4}_.+\.sql$/.test(name)).sort();
// Says which database is about to change. The host holds no password.
console.log(`Database host: ${new URL(url).hostname}`);
const pool = new Pool({ connectionString: url });

try {
  await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    filename   text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`);
  const done = new Set((await pool.query("SELECT filename FROM schema_migrations")).rows.map((row) => row.filename));

  let ran = 0;
  for (const name of files) {
    if (done.has(name)) {
      console.log(`skip   ${name} (already applied)`);
      continue;
    }
    // Each file runs in one transaction: it applies completely or not at all.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(readFileSync(join(dir, name), "utf8"));
      await client.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [name]);
      await client.query("COMMIT");
      console.log(`apply  ${name}`);
      ran++;
    } catch (error) {
      await client.query("ROLLBACK");
      console.error(`FAILED ${name}: ${error.message}`);
      process.exitCode = 1;
      break;
    } finally {
      client.release();
    }
  }
  if (!process.exitCode) console.log(ran ? `Done: ${ran} applied.` : "Nothing to apply.");
} finally {
  await pool.end();
}
