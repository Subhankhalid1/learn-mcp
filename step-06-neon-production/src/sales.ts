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
// Orders made after the spreadsheet was loaded are not in it, so the normalized side counts
// only orders that both designs have.
const IN_BOTH = "AND EXISTS (SELECT 1 FROM staging.flat_sales f WHERE f.org_id = $1 AND f.order_id = oi.order_id)";
const flatRevenue = (column: "customer_city" | "product_category" | "product_name") => `
  SELECT ${column} AS key,
    sum(CASE WHEN ${SINGLE} THEN unit_price::numeric * quantity::numeric END)::float8 AS revenue
  FROM staging.flat_sales WHERE org_id = $1 AND position(';' in ${column}) = 0
  GROUP BY 1 ORDER BY 1`;

export const COMPARISONS = {
  revenue_by_city: {
    flat: flatRevenue("customer_city"),
    normalized: `SELECT c.city, ${REVENUE} AS revenue
      ${SALES}${CUSTOMER} WHERE oi.org_id = $1 ${IN_BOTH} GROUP BY c.city ORDER BY 1`,
    key: "city",
  },
  revenue_by_category: {
    flat: flatRevenue("product_category"),
    normalized: `SELECT cat.name AS category, ${REVENUE} AS revenue
      ${SALES}${PRODUCT}${CATEGORY} WHERE oi.org_id = $1 ${IN_BOTH} GROUP BY cat.category_id, cat.name ORDER BY 1`,
    key: "category",
  },
  // Not limited to a top 10: a comparison needs every product on both sides.
  revenue_by_product: {
    flat: flatRevenue("product_name"),
    normalized: `SELECT p.name AS product, ${REVENUE} AS revenue
      ${SALES}${PRODUCT} WHERE oi.org_id = $1 ${IN_BOTH} GROUP BY p.product_id, p.name ORDER BY 1`,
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
  const flat = await run(comparison.flat, [orgId]);
  const normalized = await run(comparison.normalized, [orgId]);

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

// --- list_orders -----------------------------------------------------------------------------
// One fixed statement for every combination of filters: a filter that is null is switched off.
// Pages are found by KEY, not by counting rows ("after this date and order number"), so a page
// stays correct when new orders arrive, and a later page costs no more than the first.

export type OrderFilters = { from?: string; to?: string; customer?: string; product?: string };
export type OrderCursor = { date: string; id: number };

// $1 company, $2 from, $3 to, $4 customer, $5 product, $6 and $7 the last order already seen,
// $8 how many to read. The total is for the whole order, also when filtering by product.
export const LIST_ORDERS_SQL = `
  SELECT o.order_id, to_char(o.order_date, 'YYYY-MM-DD') AS order_date, c.name AS customer,
    count(*)::int AS lines, ${REVENUE} AS total
  ${SALES}${CUSTOMER}
  WHERE oi.org_id = $1
    AND ($2::date IS NULL OR o.order_date >= $2::date)
    AND ($3::date IS NULL OR o.order_date <= $3::date)
    AND ($4::text IS NULL OR lower(c.name) = lower($4::text) OR lower(c.email) = lower($4::text))
    AND ($5::text IS NULL OR EXISTS (
      SELECT 1 FROM order_items i JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
      WHERE i.org_id = $1 AND i.order_id = o.order_id AND lower(p.name) = lower($5::text)))
    AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::int))
  GROUP BY o.order_id, o.order_date, c.name
  ORDER BY o.order_date DESC, o.order_id DESC
  LIMIT $8`;

// True only for a real calendar date written YYYY-MM-DD (so not 2026-02-30).
export function isDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(value);
}

// The cursor holds only a position, never a company: the company always comes from the token.
export const encodeCursor = (cursor: OrderCursor): string => btoa(`${cursor.date}|${cursor.id}`);

export function decodeCursor(text: string): OrderCursor | null {
  let plain: string;
  try {
    plain = atob(text);
  } catch {
    return null;
  }
  const match = plain.match(/^(\d{4}-\d{2}-\d{2})\|([1-9]\d{0,8})$/);
  return match && isDate(match[1]) ? { date: match[1], id: Number(match[2]) } : null;
}

export async function listOrders(run: Run, orgId: string, filters: OrderFilters, limit: number, after?: OrderCursor) {
  // One row more than asked for tells us whether there is another page.
  const rows = (await run(LIST_ORDERS_SQL, [
    orgId,
    filters.from ?? null,
    filters.to ?? null,
    filters.customer ?? null,
    filters.product ?? null,
    after?.date ?? null,
    after?.id ?? null,
    limit + 1,
  ])) as { order_id: number; order_date: string; customer: string; lines: number; total: number }[];
  const orders = rows.slice(0, limit);
  const last = orders.at(-1);
  const nextCursor = rows.length > limit && last ? encodeCursor({ date: last.order_date, id: last.order_id }) : null;
  return { orders, nextCursor };
}

// --- get_sales_summary -----------------------------------------------------------------------
// The same joins and revenue expression as the reports above, with an optional date range.

const IN_RANGE = "oi.org_id = $1 AND ($2::date IS NULL OR o.order_date >= $2::date) AND ($3::date IS NULL OR o.order_date <= $3::date)";
const MEASURES = `${REVENUE} AS revenue, sum(oi.quantity)::int AS units, count(DISTINCT o.order_id)::int AS orders`;
// How many groups there are before LIMIT cuts the list, so a short answer says it is short.
const GROUPS = "(count(*) OVER ())::int AS groups";

export const SUMMARY_SQL = {
  month: `SELECT ${MONTH} AS name, ${MEASURES}, ${GROUPS}
    ${SALES} WHERE ${IN_RANGE} GROUP BY 1 ORDER BY 1 DESC LIMIT $4`,
  product: `SELECT p.name, ${MEASURES}, ${GROUPS}
    ${SALES}${PRODUCT} WHERE ${IN_RANGE} GROUP BY p.product_id, p.name ORDER BY revenue DESC, p.name LIMIT $4`,
  customer: `SELECT c.name, ${MEASURES}, ${GROUPS}
    ${SALES}${CUSTOMER} WHERE ${IN_RANGE} GROUP BY c.customer_id, c.name ORDER BY revenue DESC, c.name LIMIT $4`,
} as const;
export const SUMMARY_TOTAL_SQL = `SELECT coalesce(${REVENUE}, 0) AS revenue, coalesce(sum(oi.quantity), 0)::int AS units,
    count(DISTINCT o.order_id)::int AS orders ${SALES} WHERE ${IN_RANGE}`;

export type GroupBy = keyof typeof SUMMARY_SQL;
export const GROUP_BY = Object.keys(SUMMARY_SQL) as [GroupBy, ...GroupBy[]];

export async function salesSummary(run: Run, orgId: string, groupBy: GroupBy, range: { from?: string; to?: string }, limit: number) {
  const dates = [orgId, range.from ?? null, range.to ?? null];
  const found = (await run(SUMMARY_SQL[groupBy], [...dates, limit])) as {
    name: string; revenue: number; units: number; orders: number; groups: number;
  }[];
  const [total] = (await run(SUMMARY_TOTAL_SQL, dates)) as { revenue: number; units: number; orders: number }[];
  // Months are fetched newest first (so the limit keeps the latest), and shown oldest first.
  const rows = (groupBy === "month" ? [...found].reverse() : found).map(({ groups: _, ...row }) => row);
  return { rows, totalGroups: found[0]?.groups ?? 0, total };
}
