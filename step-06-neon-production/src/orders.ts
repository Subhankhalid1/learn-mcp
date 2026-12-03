// Writing an order. Like sales.ts, this imports nothing, so it can run outside the Worker.
// Every function here must run INSIDE ONE TRANSACTION: an error thrown from it means
// "roll everything back".

export type Run = (text: string, params: unknown[]) => Promise<Record<string, unknown>[]>;

export type NewOrder = { requestId: string; customerEmail: string; items: { product: string; quantity: number }[] };

export type SavedOrder = {
  order_id: number;
  order_date: string;
  customer: string;
  lines: { product: string; quantity: number; unit_price: number }[];
  total: number;
};

// A problem the caller can fix. Its message is written for the model.
export class OrderError extends Error {}
// This request was already accepted. Thrown, not returned, so the transaction rolls back
// and the order number taken above is not used up.
export class AlreadyCreated extends Error {
  readonly order: SavedOrder;
  constructor(order: SavedOrder) {
    super("already created");
    this.order = order;
  }
}

// Takes the company's next order number. The row stays locked until the transaction ends, so
// two orders for one company are numbered one after the other, never the same.
export const NEXT_ORDER_ID_SQL = `
  INSERT INTO order_counters (org_id, last_order_id)
  SELECT $1, coalesce(max(order_id), 0) + 1 FROM orders WHERE org_id = $1
  ON CONFLICT (org_id) DO UPDATE SET last_order_id = order_counters.last_order_id + 1
  RETURNING last_order_id`;
export const FIND_REQUEST_SQL = "SELECT order_id FROM order_requests WHERE org_id = $1 AND request_id = $2";
export const FIND_CUSTOMER_SQL = "SELECT customer_id FROM customers WHERE org_id = $1 AND lower(email) = lower($2)";
export const FIND_PRODUCTS_SQL = "SELECT product_id, name FROM products WHERE org_id = $1 AND lower(name) = ANY($2::text[])";
export const INSERT_ORDER_SQL =
  "INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, $2, $3, (now() AT TIME ZONE 'UTC')::date)";
// unit_price is COPIED from the catalog here, and is never an input (see step 5, third normal form).
export const INSERT_ITEM_SQL = `
  INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
  SELECT p.org_id, $2::int, $3::int, p.product_id, $5::int, p.list_price
  FROM products p WHERE p.org_id = $1 AND p.product_id = $4::int`;
export const INSERT_REQUEST_SQL = "INSERT INTO order_requests (org_id, request_id, order_id) VALUES ($1, $2, $3)";
export const READ_ORDER_SQL = `
  SELECT o.order_id, to_char(o.order_date, 'YYYY-MM-DD') AS order_date, c.name AS customer, c.email,
    p.name AS product, oi.quantity, oi.unit_price::float8 AS unit_price,
    (sum(oi.quantity * oi.unit_price) OVER ())::float8 AS total
  FROM order_items oi
  JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
  JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
  JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
  WHERE oi.org_id = $1 AND oi.order_id = $2
  ORDER BY oi.line_no`;

async function readOrder(run: Run, orgId: string, orderId: number) {
  const rows = (await run(READ_ORDER_SQL, [orgId, orderId])) as {
    order_id: number; order_date: string; customer: string; email: string;
    product: string; quantity: number; unit_price: number; total: number;
  }[];
  const [first] = rows;
  const order: SavedOrder = {
    order_id: first.order_id,
    order_date: first.order_date,
    customer: first.customer,
    lines: rows.map(({ product, quantity, unit_price }) => ({ product, quantity, unit_price })),
    total: first.total,
  };
  return { order, email: first.email };
}

const key = (items: { product: string; quantity: number }[]) =>
  items.map((i) => `${i.product.toLowerCase()}\u0000${i.quantity}`).sort().join("\u0001");

export async function createOrder(run: Run, orgId: string, input: NewOrder): Promise<SavedOrder> {
  // Taken first: the lock makes a second copy of the same request wait here, then see the first.
  const [{ last_order_id: orderId }] = await run(NEXT_ORDER_ID_SQL, [orgId]);

  const [seen] = await run(FIND_REQUEST_SQL, [orgId, input.requestId]);
  if (seen) {
    const { order, email } = await readOrder(run, orgId, seen.order_id as number);
    if (email.toLowerCase() !== input.customerEmail.toLowerCase() || key(order.lines) !== key(input.items)) {
      throw new OrderError(
        `request_id was already used for order #${order.order_id}, which has different contents. For a new order, use a new request_id.`,
      );
    }
    throw new AlreadyCreated(order);
  }

  const [customer] = await run(FIND_CUSTOMER_SQL, [orgId, input.customerEmail]);
  const found = await run(FIND_PRODUCTS_SQL, [orgId, input.items.map((i) => i.product.toLowerCase())]);
  const productIds = new Map(found.map((p) => [String(p.name).toLowerCase(), p.product_id as number]));

  // Every problem at once, so the model can fix them all in one go.
  const problems: string[] = [];
  if (!customer) problems.push(`No customer has the email '${input.customerEmail}'.`);
  const unknown = input.items.filter((i) => !productIds.has(i.product.toLowerCase())).map((i) => `'${i.product}'`);
  if (unknown.length) problems.push(`No product is named ${unknown.join(", ")}.`);
  if (problems.length) {
    throw new OrderError(
      `${problems.join(" ")} Nothing was saved. Use get_sales_summary grouped by product to see product names, and ask the user for the customer's email.`,
    );
  }

  await run(INSERT_ORDER_SQL, [orgId, orderId, customer.customer_id]);
  for (const [index, item] of input.items.entries()) {
    await run(INSERT_ITEM_SQL, [orgId, orderId, index + 1, productIds.get(item.product.toLowerCase()), item.quantity]);
  }
  await run(INSERT_REQUEST_SQL, [orgId, input.requestId, orderId]);
  return (await readOrder(run, orgId, orderId as number)).order;
}
