// Every SQL statement the sales tools can run. All of it is written here: no tool takes SQL, or
// any piece of SQL, as input. The only value passed in is the signed-in user's company ($1).
// This file imports nothing, so the queries can also be run outside the Worker.

export type Value = string | number | null;
export type ResultRow = Record<string, Value>;
// Runs one parameterized query (see db.ts).
export type Run = (text: string, params: unknown[]) => Promise<Record<string, unknown>[]>;

export const BUSINESS_TABLES = ["customers", "categories", "products", "orders", "order_items"] as const;

// The joins every revenue question starts from. Each join includes org_id.
const SALES = `
  FROM order_items oi
  JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id`;
const CUSTOMER = ` JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id`;
const PRODUCT = ` JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id`;
const CATEGORY = ` JOIN categories cat ON cat.org_id = p.org_id AND cat.category_id = p.category_id`;
const REVENUE = "sum(oi.quantity * oi.unit_price)::float8";
const MONTH = "to_char(o.order_date, 'YYYY-MM')";

export const QUESTIONS = {
  monthly_revenue: {
    asks: "Revenue and number of orders for each of the latest 24 months with sales",
    sql: `SELECT * FROM (
      SELECT ${MONTH} AS month, ${REVENUE} AS revenue, count(DISTINCT o.order_id)::int AS orders
      ${SALES} WHERE oi.org_id = $1 GROUP BY 1 ORDER BY 1 DESC LIMIT 24
    ) AS latest ORDER BY month`,
  },
  top_products: {
    asks: "The 10 products with the most revenue",
    sql: `SELECT p.name AS product, ${REVENUE} AS revenue, sum(oi.quantity)::int AS units
      ${SALES}${PRODUCT} WHERE oi.org_id = $1 GROUP BY p.product_id, p.name ORDER BY revenue DESC, product LIMIT 10`,
  },
  top_products_by_units: {
    asks: "The 10 products with the most units sold",
    sql: `SELECT p.name AS product, sum(oi.quantity)::int AS units, ${REVENUE} AS revenue
      ${SALES}${PRODUCT} WHERE oi.org_id = $1 GROUP BY p.product_id, p.name ORDER BY units DESC, product LIMIT 10`,
  },
  best_customers: {
    asks: "The 10 customers who spent the most, over all time",
    sql: `SELECT c.name AS customer, c.city, ${REVENUE} AS revenue, count(DISTINCT o.order_id)::int AS orders
      ${SALES}${CUSTOMER} WHERE oi.org_id = $1 GROUP BY c.customer_id, c.name, c.city ORDER BY revenue DESC, customer LIMIT 10`,
  },
  best_customers_last_month: {
    asks: "The 10 customers who spent the most in the latest calendar month that has sales",
    sql: `SELECT ${MONTH} AS month, c.name AS customer, ${REVENUE} AS revenue, count(DISTINCT o.order_id)::int AS orders
      ${SALES}${CUSTOMER} WHERE oi.org_id = $1
        AND date_trunc('month', o.order_date) = (SELECT date_trunc('month', max(order_date)) FROM orders WHERE org_id = $1)
      GROUP BY 1, c.customer_id, c.name ORDER BY revenue DESC, customer LIMIT 10`,
  },
  quiet_customers: {
    asks: "The 10 customers whose latest order is the oldest (who has gone quiet)",
    sql: `SELECT c.name AS customer, c.city, to_char(max(o.order_date), 'YYYY-MM-DD') AS last_order
      FROM customers c LEFT JOIN orders o ON o.org_id = c.org_id AND o.customer_id = c.customer_id
      WHERE c.org_id = $1 GROUP BY c.customer_id, c.name, c.city ORDER BY max(o.order_date) NULLS FIRST, customer LIMIT 10`,
  },
  revenue_by_category: {
    asks: "Revenue for each product category",
    sql: `SELECT cat.name AS category, ${REVENUE} AS revenue
      ${SALES}${PRODUCT}${CATEGORY} WHERE oi.org_id = $1 GROUP BY cat.category_id, cat.name ORDER BY revenue DESC, category LIMIT 50`,
  },
  revenue_by_city: {
    asks: "Revenue by the city each customer is in now",
    sql: `SELECT c.city, ${REVENUE} AS revenue, count(DISTINCT c.customer_id)::int AS customers
      ${SALES}${CUSTOMER} WHERE oi.org_id = $1 GROUP BY c.city ORDER BY revenue DESC, c.city LIMIT 50`,
  },
  average_order_value: {
    asks: "The number of orders, total revenue and average value of an order",
    sql: `SELECT count(*)::int AS orders, sum(total)::float8 AS revenue, round(avg(total), 2)::float8 AS average_order_value
      FROM (SELECT sum(quantity * unit_price) AS total FROM order_items WHERE org_id = $1 GROUP BY order_id) AS t
      HAVING count(*) > 0`,
  },
  largest_orders: {
    asks: "The 10 orders with the highest value",
    sql: `SELECT o.order_id, to_char(o.order_date, 'YYYY-MM-DD') AS order_date, c.name AS customer, ${REVENUE} AS total
      ${SALES}${CUSTOMER} WHERE oi.org_id = $1 GROUP BY o.order_id, o.order_date, c.name ORDER BY total DESC, o.order_id LIMIT 10`,
  },
} as const;

export type QuestionName = keyof typeof QUESTIONS;
export const QUESTION_NAMES = Object.keys(QUESTIONS) as [QuestionName, ...QuestionName[]];

export async function answer(run: Run, orgId: string, question: QuestionName): Promise<ResultRow[]> {
  return (await run(QUESTIONS[question].sql, [orgId])) as ResultRow[];
}

// --- describe_schema -------------------------------------------------------------------------
// Reads the database's own catalog, so the answer matches what the migrations really made.
// $1 is the fixed list of business tables. The catalog holds no company's rows.

const COLUMNS_SQL = `SELECT c.relname AS "table", a.attname AS "column",
    format_type(a.atttypid, a.atttypmod) AS type, CASE WHEN a.attnotnull THEN 'no' ELSE 'yes' END AS nullable
  FROM pg_attribute a
  JOIN pg_class c ON c.oid = a.attrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = ANY($1) AND a.attnum > 0 AND NOT a.attisdropped
  ORDER BY c.relname, a.attnum`;

const CONSTRAINTS_SQL = `SELECT c.relname AS "table", pg_get_constraintdef(k.oid) AS definition, k.contype::text AS kind
  FROM pg_constraint k
  JOIN pg_class c ON c.oid = k.conrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = ANY($1) AND k.contype IN ('p', 'f', 'u', 'c')
  ORDER BY c.relname, k.conname`;

export async function describeSchema(run: Run) {
  const names = [...BUSINESS_TABLES];
  const columns = await run(COLUMNS_SQL, [names]);
  const constraints = await run(CONSTRAINTS_SQL, [names]);
  const of = (rows: Record<string, unknown>[], table: string, kind?: string) =>
    rows.filter((row) => row.table === table && (!kind || row.kind === kind));
  return BUSINESS_TABLES.filter((table) => of(columns, table).length).map((table) => ({
    name: table as string,
    columns: of(columns, table).map((c) => ({ name: String(c.column), type: String(c.type), nullable: c.nullable === "yes" })),
    primaryKey: of(constraints, table, "p").map((k) => String(k.definition)),
    foreignKeys: of(constraints, table, "f").map((k) => String(k.definition)),
    uniqueKeys: of(constraints, table, "u").map((k) => String(k.definition)),
    checks: of(constraints, table, "c").map((k) => String(k.definition)),
  }));
}

// --- compare_designs -------------------------------------------------------------------------

// A flat row can be totalled only if its price and quantity cells hold one number each.
const SINGLE = "unit_price ~ '^[0-9]+([.][0-9]+)?$' AND quantity ~ '^[0-9]+$'";
const flatRevenue = (column: "customer_city" | "product_category" | "product_name") => `
  SELECT ${column} AS key,
    sum(CASE WHEN ${SINGLE} THEN unit_price::numeric * quantity::numeric END)::float8 AS revenue
  FROM staging.flat_sales WHERE org_id = $1 AND position(';' in ${column}) = 0
  GROUP BY 1 ORDER BY 1`;

export const COMPARISONS = {
  revenue_by_city: { flat: flatRevenue("customer_city"), normalized: "revenue_by_city", key: "city" },
  revenue_by_category: { flat: flatRevenue("product_category"), normalized: "revenue_by_category", key: "category" },
  // Not limited to a top 10: a comparison needs every product on both sides.
  revenue_by_product: {
    flat: flatRevenue("product_name"),
    normalized: `SELECT p.name AS product, ${REVENUE} AS revenue
      ${SALES}${PRODUCT} WHERE oi.org_id = $1 GROUP BY p.product_id, p.name ORDER BY 1`,
    key: "product",
  },
} as const;

export type ComparisonName = keyof typeof COMPARISONS;
export const COMPARISON_NAMES = Object.keys(COMPARISONS) as [ComparisonName, ...ComparisonName[]];

export const ANOMALIES = {
  // One customer, several cities: the same fact is stored on many rows (update anomaly).
  conflictingCustomerCities: `SELECT customer_name AS customer, customer_city AS city, count(*)::int AS rows,
      to_char(min(order_date), 'YYYY-MM-DD') AS first_order, to_char(max(order_date), 'YYYY-MM-DD') AS last_order
    FROM staging.flat_sales
    WHERE org_id = $1 AND customer_email IN (
      SELECT customer_email FROM staging.flat_sales WHERE org_id = $1
      GROUP BY customer_email HAVING count(DISTINCT customer_city) > 1)
    GROUP BY customer_name, customer_city ORDER BY customer_name, first_order LIMIT 20`,
  // Several values in one cell (breaks first normal form).
  multiValueCells: `SELECT order_id, product_name, unit_price, quantity FROM staging.flat_sales
    WHERE org_id = $1 AND (position(';' in product_name) > 0 OR position(';' in quantity) > 0)
    ORDER BY order_id LIMIT 20`,
  // Known from one row only: deleting that row loses the product (delete anomaly).
  productsOnOneRow: `SELECT product_name AS product, min(order_id)::int AS order_id FROM staging.flat_sales
    WHERE org_id = $1 AND position(';' in product_name) = 0
    GROUP BY product_name HAVING count(*) = 1 ORDER BY 1 LIMIT 20`,
} as const;

export async function compareDesigns(run: Run, orgId: string, question: ComparisonName) {
  const comparison = COMPARISONS[question];
  const normalizedSql =
    comparison.normalized in QUESTIONS ? QUESTIONS[comparison.normalized as QuestionName].sql : comparison.normalized;
  const flat = await run(comparison.flat, [orgId]);
  const normalized = await run(normalizedSql, [orgId]);

  const flatBy = new Map(flat.map((row) => [String(row.key), row.revenue as number | null]));
  const normalizedBy = new Map(normalized.map((row) => [String(row[comparison.key]), row.revenue as number]));
  const keys = [...new Set([...flatBy.keys(), ...normalizedBy.keys()])].sort();
  // null means that design has no total for this name.
  const rows = keys.map((name) => {
    const a = flatBy.get(name) ?? null;
    const b = normalizedBy.get(name) ?? null;
    return { name, flat: a, normalized: b, difference: Math.round(((b ?? 0) - (a ?? 0)) * 100) / 100 };
  });

  return {
    rows,
    anomalies: {
      conflictingCustomerCities: (await run(ANOMALIES.conflictingCustomerCities, [orgId])) as ResultRow[],
      multiValueCells: (await run(ANOMALIES.multiValueCells, [orgId])) as ResultRow[],
      productsOnOneRow: (await run(ANOMALIES.productsOnOneRow, [orgId])) as ResultRow[],
    },
  };
}
