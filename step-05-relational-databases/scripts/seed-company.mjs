// Copies the demo sales data into your own company, so your signed-in account sees it.
//
//   npm run db:seed -- <company id>                  (the whoami tool shows the ID)
//   npm run db:seed -- <company id> --url-env X      uses the variable X, e.g. another branch
import { neonConfig, Pool } from "@neondatabase/serverless";
import { copyDemoCompany } from "./copy-company.mjs";
import { databaseUrl } from "./db-url.mjs";

neonConfig.webSocketConstructor = WebSocket;

const url = databaseUrl();
const orgId = process.argv[2]?.startsWith("--") ? undefined : process.argv[2];

console.log(`Database host: ${new URL(url).hostname}`);
const pool = new Pool({ connectionString: url });
const client = await pool.connect();
try {
  // One transaction: the company gets all the data or none of it.
  await client.query("BEGIN");
  const counts = await copyDemoCompany(client, orgId);
  await client.query("COMMIT");
  console.log("Copied:", counts);
} catch (error) {
  await client.query("ROLLBACK");
  console.error(error.message);
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}
