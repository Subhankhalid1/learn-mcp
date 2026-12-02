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

export async function copyDemoCompany(client, orgId) {
  if (!orgId || orgId === "demo") throw new Error("Give the ID of your own company (the whoami tool shows it).");
  const existing = await client.query("SELECT 1 FROM customers WHERE org_id = $1 LIMIT 1", [orgId]);
  if (existing.rows.length) throw new Error("That company already has data, so nothing was copied.");

  const counts = {};
  // Table and column names come from the list above. Only the company ID is a parameter.
  for (const [table, columns] of Object.entries(TABLES)) {
    const result = await client.query(
      `INSERT INTO ${table} (org_id, ${columns}) SELECT $1, ${columns} FROM ${table} WHERE org_id = 'demo' RETURNING 1`,
      [orgId],
    );
    counts[table] = result.rows.length;
  }
  if (!counts.customers) throw new Error("The demo company is empty. Run npm run db:migrate first.");
  return counts;
}
