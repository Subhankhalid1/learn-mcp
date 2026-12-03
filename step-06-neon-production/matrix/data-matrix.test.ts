// THE DATA MATRIX (book lesson 19.12): act as one company against every table and every tool,
// with the rights the Worker really has, and show that nothing of the other company appears.
import { beforeAll, describe, expect, it } from "vitest";
import { createOperations } from "../src/operations";
import { makeForTenant } from "../src/tenant";
import { TOOL_CALLS } from "./calls";
import { A, B, createDatabase } from "./database";

type Database = Awaited<ReturnType<typeof createDatabase>>;
let database: Database;
beforeAll(async () => {
  database = await createDatabase();
});

const TABLES = ["customers", "categories", "products", "orders", "order_items", "order_counters", "order_requests", "staging.flat_sales"];

// A copy of one of A's rows with a new key, so that ONLY row-level security can refuse it.
const FORGED: Record<string, string> = {
  customers: `INSERT INTO customers VALUES ('${A}', 900, 'x', 'x@x.example', 'x')`,
  categories: `INSERT INTO categories VALUES ('${A}', 900, 'x')`,
  products: `INSERT INTO products VALUES ('${A}', 900, 1, 'x', 1)`,
  orders: `INSERT INTO orders VALUES ('${A}', 9000, 1, '2026-01-01')`,
  order_items: `INSERT INTO order_items VALUES ('${A}', 1001, 900, 1, 1, 1)`,
  order_counters: `INSERT INTO order_counters VALUES ('company-c', 1)`,
  order_requests: `INSERT INTO order_requests VALUES ('${A}', 'forged-request', 1001)`,
  "staging.flat_sales": `INSERT INTO staging.flat_sales (org_id, order_id, line_no, order_date, customer_name, customer_email,
    customer_city, product_name, product_category, unit_price, quantity) VALUES ('${A}', 9000, 1, '2026-01-01', 'x', 'x', 'x', 'x', 'x', '1', '1')`,
};

const code = (promise: Promise<unknown>) => promise.then(() => "ALLOWED", (error: { code?: string }) => error.code);
const REFUSED = "42501"; // insufficient_privilege: a policy or a missing grant

describe("every table", () => {
  const asB = <T>(fn: Parameters<ReturnType<typeof makeForTenant>>[1]) =>
    makeForTenant(database.transactionAs("connector"))({ companyId: B }, fn) as Promise<T>;

  for (const table of TABLES) {
    it(`${table}: B sees only B, and cannot write into A`, async () => {
      const seen = await asB<Record<string, unknown>[]>((run) => run(`SELECT DISTINCT org_id FROM ${table}`));
      expect(seen.map((row) => row.org_id)).toEqual([B]);

      const unset = await database.transactionAs("connector")((run) => run(`SELECT count(*)::int AS n FROM ${table}`));
      expect(unset[0].n, "with no company set").toBe(0);

      expect(await code(asB((run) => run(FORGED[table]))), "insert as another company").toBe(REFUSED);
      expect(await code(asB((run) => run(`UPDATE ${table} SET org_id = '${A}'`))), "hand own rows to A").toBe(REFUSED);

      // Changing A's rows touches nothing (or the role may not update this table at all).
      const changed = await asB<unknown[]>((run) => run(`UPDATE ${table} SET org_id = org_id WHERE org_id = '${A}' RETURNING 1`)).catch(
        (error: { code?: string }) => (error.code === REFUSED ? [] : Promise.reject(error)),
      );
      expect(changed).toEqual([]);
    });
  }

  it("covers every table that has an org_id, with RLS enabled and forced", async () => {
    const rows = await database.transactionAs("bypass")((run) =>
      run(`SELECT CASE n.nspname WHEN 'public' THEN '' ELSE n.nspname || '.' END || c.relname AS name,
             c.relrowsecurity AND c.relforcerowsecurity AS forced
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped
           WHERE c.relkind = 'r' AND n.nspname IN ('public', 'staging')`),
    );
    expect(rows.map((r) => r.name).sort()).toEqual([...TABLES].sort());
    expect(rows.filter((r) => !r.forced)).toEqual([]);
  });
});

describe("every tool", () => {
  for (const [tool, calls] of Object.entries(TOOL_CALLS)) {
    it(`${tool}: B gets its own data and nothing of A's`, async () => {
      const results = await Promise.all(calls(createOperations(database.transactionAs("connector")), B));
      const text = JSON.stringify(results);
      expect(text).not.toMatch(/Karachi|Ghee|Basmati|Indus|company-a/);
      // Seeing nothing at all is also a failure: it is what a query outside forTenant does.
      if (tool === "describe_schema") expect(text).toContain("customers");
      else expect(text).toContain("BETA");
    });
  }

  it("answers 'not found' the same way for another company's row and for a missing one", async () => {
    const ops = createOperations(database.transactionAs("connector"));
    const order = (customerEmail: string, product: string) =>
      ops.create_order({ companyId: B }, { requestId: "not-found-check", customerEmail, items: [{ product, quantity: 1 }] }).then(
        () => "created",
        (error: Error) => error.message.replace(customerEmail, "<email>").replace(product, "<product>"),
      );
    expect(await order("orders@karachifoods.example", "Ghee 2.5kg")).toBe(await order("nobody@nowhere.example", "No Such Thing"));

    const theirs = await ops.list_orders({ companyId: B }, { customer: "Karachi Foods" }, 20);
    const missing = await ops.list_orders({ companyId: B }, { customer: "Nobody At All" }, 20);
    expect(theirs).toEqual(missing);
  });
});

describe("the gaps row-level security does not cover", () => {
  const ask = (sql: string) => database.transactionAs("bypass")((run) => run(sql));

  it("neither role may TRUNCATE", async () => {
    expect(
      await ask(`SELECT r.role, t.schemaname, t.tablename FROM pg_tables t, (VALUES ('stockroom_connector'), ('db_owner')) AS r(role)
        WHERE t.schemaname IN ('public', 'staging') AND has_table_privilege(r.role, format('%I.%I', t.schemaname, t.tablename), 'TRUNCATE')`),
    ).toEqual([]);
  });

  it("the connector reaches no SECURITY DEFINER function, unsafe view or materialized view", async () => {
    const mine = "n.nspname NOT IN ('pg_catalog', 'information_schema') AND has_schema_privilege('stockroom_connector', n.oid, 'USAGE')";
    expect(
      await ask(`SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE p.prosecdef AND ${mine} AND has_function_privilege('stockroom_connector', p.oid, 'EXECUTE')`),
    ).toEqual([]);
    expect(
      await ask(`SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE ${mine} AND has_table_privilege('stockroom_connector', c.oid, 'SELECT')
          AND (c.relkind = 'm' OR (c.relkind = 'v' AND NOT coalesce('security_invoker=true' = ANY (c.reloptions), false)))`),
    ).toEqual([]);
  });
});
