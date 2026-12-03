// Finds the OWNER connection string for the scripts run from your computer: the environment
// first, then .env.owner, which the Worker never reads. It holds the database password, so nothing here ever prints it.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// Reads KEY=value lines from .env.owner.
function fromFile(name) {
  const file = join(root, ".env.owner");
  if (!existsSync(file)) return undefined;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (match && match[1] === name) return match[2].replace(/^["']|["']$/g, "");
  }
  return undefined;
}

// Returns the connection string named by --url-env (default DATABASE_URL_OWNER), or exits.
export function databaseUrl() {
  const flag = process.argv.indexOf("--url-env");
  const variable = flag > -1 ? process.argv[flag + 1] : "DATABASE_URL_OWNER";
  const url = process.env[variable] ?? fromFile(variable);
  if (!url || !/^postgres(ql)?:\/\//.test(url) || /\[YOUR-PASSWORD\]|replace-with|PASTE-YOUR/i.test(url)) {
    console.error(`${variable} is missing or is not a real Postgres connection string. Set it in .env.owner or the environment.`);
    process.exit(1);
  }
  return url;
}
