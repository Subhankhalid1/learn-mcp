// Applies the numbered SQL files in db/migrations/ to a Neon database, in order, and
// remembers which ones ran so each runs once. Used from your computer, never in the Worker.
//
//   npm run db:migrate                  uses DATABASE_URL_OWNER (from the environment, or .env.owner)
//   npm run db:migrate -- --url-env X   uses the variable X instead, e.g. a fresh branch
//
// The connection string holds the database password, so this script never prints it.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { databaseUrl, root } from "./db-url.mjs";

const dir = join(root, "db", "migrations");

const url = databaseUrl();

const files = readdirSync(dir).filter((name) => /^\d{4}_.+\.sql$/.test(name)).sort();
// Says which database is about to change. The host holds no password.
console.log(`Database host: ${new URL(url).hostname}`);
const pool = new pg.Pool({ connectionString: url });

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
      // Row-level security applies here too. A migration that changes rows works on the sample
      // company 'demo'; one that must touch every company has to set each in turn.
      await client.query("SELECT set_config('app.tenant_id', 'demo', true)");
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
