// Copies the demo company's rows to another company. Takes any client with query(text, params).
// The order matters: a row is copied after the rows its foreign keys point to.
const TABLES = {
  customers: "customer_id, name, email, city",
  categories: "category_id, name",
  products: "product_id, category_id, name, list_price",
  orders: "order_id, customer_id, order_date",
  order_items: "order_id, line_no, product_id, quantity, unit_price",
  "staging.flat_sales":
    "order_id, line_no, order_date, customer_name, customer_email, customer_city, product_name, product_category, unit_price, quantity",
};

const setCompany = (client, orgId) => client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

// Must run inside one transaction. Row-level security shows one company at a time, so the demo
// rows are first read into temporary tables as 'demo', then written as the target company.
export async function copyDemoCompany(client, orgId) {
  if (!orgId || orgId === "demo") throw new Error("Give the ID of your own company (the whoami tool shows it).");
  await setCompany(client, orgId);
  const existing = await client.query("SELECT 1 FROM customers WHERE org_id = $1 LIMIT 1", [orgId]);
  if (existing.rows.length) throw new Error("That company already has data, so nothing was copied.");

  // Table and column names come from the list above. Only the company ID is a parameter.
  await setCompany(client, "demo");
  const tables = Object.entries(TABLES);
  for (const [index, [table, columns]] of tables.entries()) {
    await client.query(`CREATE TEMP TABLE demo_copy_${index} ON COMMIT DROP AS SELECT ${columns} FROM ${table} WHERE org_id = 'demo'`);
  }

  await setCompany(client, orgId);
  const counts = {};
  for (const [index, [table, columns]] of tables.entries()) {
    const result = await client.query(
      `INSERT INTO ${table} (org_id, ${columns}) SELECT $1, ${columns} FROM demo_copy_${index} RETURNING 1`,
      [orgId],
    );
    counts[table] = result.rows.length;
  }
  if (!counts.customers) throw new Error("The demo company is empty. Run npm run db:migrate first.");
  return counts;
}
