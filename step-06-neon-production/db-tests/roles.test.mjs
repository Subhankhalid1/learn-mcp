// Checks a real database, so it is separate from `npm test`. It reads only.
//
//   npm run test:db                                   the branch in DATABASE_URL_OWNER
//   npm run test:db -- --url-env DATABASE_URL_OWNER_DEV
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import pg from "pg";
import { databaseUrl } from "../scripts/db-url.mjs";

// Run as a plain script (not `node --test`), which would drop --url-env and check the wrong branch.
const url = databaseUrl();
console.log(`Database host: ${new URL(url).hostname}`);
const client = new pg.Client({ connectionString: url });
before(() => client.connect());
after(() => client.end());

const one = async (sql) => (await client.query(sql)).rows[0];

test("the connector role cannot bypass row-level security", async () => {
  const role = await one("SELECT rolbypassrls, rolsuper, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = 'stockroom_connector'");
  assert.ok(role, "stockroom_connector does not exist");
  assert.equal(role.rolbypassrls, false);
  assert.equal(role.rolsuper, false);
  assert.equal(role.rolcreaterole, false);
  assert.equal(role.rolcreatedb, false);
});

test("the connector role is not a member of any other role", async () => {
  const { n } = await one("SELECT count(*)::int AS n FROM pg_auth_members WHERE member = 'stockroom_connector'::regrole");
  assert.equal(n, 0);
});

test("the connector role cannot change the schema or remove rows", async () => {
  for (const schema of ["public", "staging"]) {
    const { ok } = await one(`SELECT has_schema_privilege('stockroom_connector', '${schema}', 'CREATE') AS ok`);
    assert.equal(ok, false, `CREATE on ${schema}`);
  }
  for (const table of ["customers", "categories", "products", "orders", "order_items", "order_counters", "order_requests", "staging.flat_sales"]) {
    const { ok } = await one(`SELECT has_table_privilege('stockroom_connector', '${table}', 'DELETE, TRUNCATE') AS ok`);
    assert.equal(ok, false, `DELETE or TRUNCATE on ${table}`);
    const owned = await one(`SELECT relowner = 'stockroom_connector'::regrole AS owns FROM pg_class WHERE oid = '${table}'::regclass`);
    assert.equal(owned.owns, false, `owns ${table}`);
  }
});

const none = async (sql) => assert.deepEqual((await client.query(sql)).rows, []);

test("row-level security is enabled and forced on every table with an org_id", () =>
  none(`SELECT n.nspname, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped
    WHERE c.relkind = 'r' AND n.nspname IN ('public', 'staging') AND NOT (c.relrowsecurity AND c.relforcerowsecurity)`));

test("neither the owner nor the connector may TRUNCATE", () =>
  none(`SELECT r.role, t.schemaname, t.tablename FROM pg_tables t, (VALUES (current_user::text), ('stockroom_connector')) AS r(role)
    WHERE t.schemaname IN ('public', 'staging') AND has_table_privilege(r.role, format('%I.%I', t.schemaname, t.tablename), 'TRUNCATE')`));

const REACHABLE = "n.nspname NOT IN ('pg_catalog', 'information_schema') AND has_schema_privilege('stockroom_connector', n.oid, 'USAGE')";

test("the connector reaches no SECURITY DEFINER function", () =>
  none(`SELECT n.nspname, p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE p.prosecdef AND ${REACHABLE} AND has_function_privilege('stockroom_connector', p.oid, 'EXECUTE')`));

test("the connector reaches no materialized view, and no view without security_invoker", () =>
  none(`SELECT n.nspname, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE ${REACHABLE} AND has_table_privilege('stockroom_connector', c.oid, 'SELECT')
      AND (c.relkind = 'm' OR (c.relkind = 'v' AND NOT coalesce('security_invoker=true' = ANY (c.reloptions), false)))`));
