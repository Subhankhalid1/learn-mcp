// A throwaway Postgres with the real migrations, run by an owner role that is NOT a superuser,
// and two companies with data that cannot be mistaken for each other.
import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
// @ts-expect-error a plain JavaScript module used by the seed script
import { copyDemoCompany } from "../scripts/copy-company.mjs";
import { createOperations } from "../src/operations";
import type { Run, Transaction } from "../src/tenant";

export const A = "company-a";
export const B = "company-b";

export async function createDatabase() {
  const db = new PGlite();
  await db.exec(`CREATE ROLE db_owner LOGIN CREATEROLE NOBYPASSRLS;
    GRANT CREATE ON DATABASE postgres TO db_owner; ALTER SCHEMA public OWNER TO db_owner; SET ROLE db_owner;`);

  const as = <T>(work: (run: Run) => Promise<T>) =>
    db.transaction(async (t) => work(async (text, params = []) => (await t.query<Record<string, unknown>>(text, params)).rows));

  const dir = join(import.meta.dirname, "../db/migrations");
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".sql")).sort()) {
    await db.transaction(async (t) => {
      await t.query("SELECT set_config('app.tenant_id', 'demo', true)");
      await t.exec(readFileSync(join(dir, file), "utf8"));
    });
  }

  // Company A gets the sample data, through the real seed code, as the owner.
  await db.transaction((t) => copyDemoCompany(t, A));
  // Company B gets its own small data. Every name starts with BETA.
  await db.transaction(async (t) => {
    await t.query("SELECT set_config('app.tenant_id', $1, true)", [B]);
    await t.exec(`
      INSERT INTO customers VALUES ('${B}', 1, 'BETA Shop', 'beta@beta.example', 'BETA City');
      INSERT INTO categories VALUES ('${B}', 1, 'BETA Category');
      INSERT INTO products VALUES ('${B}', 1, 1, 'BETA Widget', 7);
      INSERT INTO orders VALUES ('${B}', 1, 1, '2026-01-15');
      INSERT INTO order_items VALUES ('${B}', 1, 1, 1, 3, 7);
      INSERT INTO staging.flat_sales (org_id, order_id, line_no, order_date, customer_name, customer_email, customer_city,
        product_name, product_category, unit_price, quantity)
      VALUES ('${B}', 1, 1, '2026-01-15', 'BETA Shop', 'beta@beta.example', 'BETA City', 'BETA Widget', 'BETA Category', '7', '3');`);
  });

  // "connector" is what the Worker is. "bypass" is a superuser, which no policy restrains.
  const transactionAs =
    (role: "connector" | "bypass"): Transaction =>
    (work) =>
      db.transaction(async (t) => {
        await t.exec(role === "connector" ? "SET LOCAL ROLE stockroom_connector" : "SET LOCAL ROLE NONE");
        return work(async (text, params = []) => (await t.query<Record<string, unknown>>(text, params)).rows);
      });

  // One order each, so order_counters and order_requests have rows for both companies.
  const ops = createOperations(transactionAs("connector"));
  await ops.create_order({ companyId: A }, { requestId: "seed-order-a", customerEmail: "orders@karachifoods.example", items: [{ product: "Ghee 2.5kg", quantity: 1 }] });
  await ops.create_order({ companyId: B }, { requestId: "seed-order-b", customerEmail: "beta@beta.example", items: [{ product: "BETA Widget", quantity: 1 }] });

  return { db, transactionAs, asOwner: as };
}
