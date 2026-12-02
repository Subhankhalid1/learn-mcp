import { neon } from "@neondatabase/serverless";

// The only file that talks to Neon. Every tool asks this file for rows, so when step 6
// moves the connection behind Hyperdrive, only this file changes.
//
// The driver sends each query to Neon over HTTPS, one request per query. That suits a
// Worker (it has no long-lived connection to keep) and is enough for read-only tools.

// Refuses to start without a usable connection string. The message never contains the
// string itself, because it holds the database password.
export function assertDatabaseUrl(value: string | undefined): string {
  if (!value) {
    throw new Error("DATABASE_URL is missing. Set it with: npx wrangler secret put DATABASE_URL (and in .dev.vars for local runs)");
  }
  if (!/^postgres(ql)?:\/\//.test(value)) {
    throw new Error("DATABASE_URL must start with postgresql://. Copy the connection string from the Neon console.");
  }
  if (/\[YOUR-PASSWORD\]|replace-with|PASTE-YOUR|<password>/i.test(value)) {
    throw new Error("DATABASE_URL still contains a placeholder. Paste the real connection string from the Neon console.");
  }
  return value;
}

// A row as the driver returns it: column names to values.
export type Row = Record<string, unknown>;

// Runs one parameterized query. `text` uses $1, $2 ... and `params` holds the values, so a
// value is never glued into the SQL text. Values from a person or a model always go in
// `params`. The SQL text itself is written in this project, never taken from input.
export async function query(env: { DATABASE_URL: string }, text: string, params: unknown[] = []): Promise<Row[]> {
  const sql = neon(assertDatabaseUrl(env.DATABASE_URL));
  return (await sql.query(text, params)) as Row[];
}
