import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { operations } from "./db";
import type { Identity } from "./identity";
import { AlreadyCreated, OrderError, type SavedOrder } from "./orders";

const fail = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] });

// strictObject refuses unknown fields: a caller who sends a price or a company is told no,
// instead of having it silently ignored.
const item = z.strictObject({
  product: z.string().trim().min(1).max(120).describe("The product's exact name, for example 'Basmati Rice 25kg'."),
  quantity: z
    .number()
    .int({ error: "Must be a whole number from 1 to 1000." })
    .min(1, { error: "Must be at least 1." })
    .max(1000, { error: "Must be at most 1000. Check the number with the user." })
    .describe("How many units, 1 to 1000."),
});

export const orderInput = z.strictObject({
  request_id: z
    .string()
    .regex(/^[A-Za-z0-9_-]{8,64}$/, { error: "Must be 8 to 64 letters, digits, '-' or '_'." })
    .describe(
      "A new ID you make up for this order, 8 to 64 characters. If you must retry the same order, send the SAME request_id, so it is not saved twice.",
    ),
  customer_email: z
    .email({ error: "Must be the customer's email address." })
    .max(200)
    .describe("The email address of an existing customer."),
  items: z
    .array(item)
    .min(1, { error: "An order needs at least one item." })
    .max(20, { error: "At most 20 items in one order." })
    .refine((items) => new Set(items.map((i) => i.product.toLowerCase())).size === items.length, {
      error: "Each product may appear once. Combine its quantities into one item.",
    })
    .describe("The order lines."),
});

// The company is identity.companyId, from the verified token. Admins and members may both order.
export function registerOrderTools(server: McpServer, identity: Identity) {
  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Record one new sales order for an existing customer of your company, dated today (UTC). Use it only when the user clearly asks to create an order, after confirming the customer, products and quantities with them. Prices come from the product catalog and cannot be set. It cannot change or cancel an order.",
      inputSchema: orderInput,
      outputSchema: z.object({
        alreadyExisted: z.boolean().describe("True if this request_id had already created the order"),
        order: z.object({
          order_id: z.number(),
          order_date: z.string(),
          customer: z.string(),
          lines: z.array(z.object({ product: z.string(), quantity: z.number(), unit_price: z.number() })),
          total: z.number(),
        }),
      }),
      // Adds data and never overwrites it. Idempotent because a repeated request_id adds nothing.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ request_id, customer_email, items }) => {
      const reply = (order: SavedOrder, alreadyExisted: boolean) => ({
        content: [
          {
            type: "text" as const,
            text: [
              alreadyExisted
                ? `Order #${order.order_id} was already created by this request, so nothing new was saved.`
                : `Created order #${order.order_id}.`,
              `${order.customer}, ${order.order_date}, total ${order.total}.`,
              ...order.lines.map((l) => `- ${l.quantity} x ${l.product} at ${l.unit_price}`),
            ].join("\n"),
          },
        ],
        structuredContent: { alreadyExisted, order },
      });

      try {
        const order = await operations.create_order(identity, { requestId: request_id, customerEmail: customer_email, items });
        return reply(order, false);
      } catch (error) {
        if (error instanceof AlreadyCreated) return reply(error.order, true);
        if (error instanceof OrderError) return fail(error.message);
        // Only the error code: a database error's text can quote row values.
        console.error("create_order failed", (error as { code?: string }).code ?? "unknown");
        return fail(
          "Could not confirm that the order was saved, because the business database had a problem. Try again with the SAME request_id: that cannot create a second order.",
        );
      }
    },
  );
}
