import { env } from "cloudflare:workers";
import { Client } from "pg";
import { createOperations } from "./operations";
import type { Transaction } from "./tenant";

// The only file in the Worker that imports the driver. It exports no way to run a query
// without a company: only `operations`, which all go through forTenant.
//
// The connection goes to Hyperdrive, which keeps a pool of real connections to Neon and keeps
// one for us from BEGIN to COMMIT.
const transaction: Transaction = async (work) => {
  // A new client per call is cheap: it connects to Hyperdrive, not all the way to Neon.
  const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
  await client.connect();
  try {
    await client.query("BEGIN");
    const result = await work(async (text, params = []) => (await client.query(text, params)).rows);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
};

export const operations = createOperations(transaction);
