// Gives the connector role a new random password on one branch, and saves that role's
// connection string in a git-ignored file. Nothing secret is printed.
//
//   node scripts/set-connector-password.mjs <file> <KEY> [--url-env DATABASE_URL_OWNER_DEV]
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { databaseUrl, root } from "./db-url.mjs";

const [file, key] = process.argv.slice(2);
if (!file?.startsWith(".env") || !/^[A-Z_0-9]+$/.test(key ?? "")) {
  console.error("Usage: set-connector-password.mjs <.env file> <KEY> [--url-env NAME]");
  process.exit(1);
}

const owner = databaseUrl();
// base64url has no quotes, so it is safe inside the SQL below (ALTER ROLE takes no parameters).
const password = randomBytes(32).toString("base64url");
console.log(`Database host: ${new URL(owner).hostname}`);
const client = new pg.Client({ connectionString: owner });
await client.connect();
try {
  await client.query(`ALTER ROLE stockroom_connector WITH PASSWORD '${password}'`);
} finally {
  await client.end();
}

const url = new URL(owner);
url.username = "stockroom_connector";
url.password = password;
const path = join(root, file);
const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n").filter((l) => l && !l.startsWith(`${key}=`)) : [];
writeFileSync(path, [...lines, `${key}=${url.href}`].join("\n") + "\n", { mode: 0o600 });
console.log(`Password set. ${key} saved in ${file}.`);
