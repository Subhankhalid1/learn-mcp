import { describe, expect, it } from "vitest";
import { orderInput } from "../src/order-tools";
import { callTool, mintToken } from "./helpers";

const good = { request_id: "req-0000001", customer_email: "orders@karachifoods.example", items: [{ product: "Ghee 2.5kg", quantity: 2 }] };

describe("create_order validation", () => {
  it("accepts a well-formed order", () => {
    expect(orderInput.safeParse(good).success).toBe(true);
  });

  it("refuses bad input, and fields it does not take such as a price or a company", () => {
    const one = good.items[0];
    for (const [name, bad] of Object.entries({
      "short request id": { ...good, request_id: "abc" },
      "not an email": { ...good, customer_email: "Karachi Foods" },
      "no items": { ...good, items: [] },
      "too many items": { ...good, items: Array.from({ length: 21 }, (_, i) => ({ product: `p${i}`, quantity: 1 })) },
      "zero": { ...good, items: [{ ...one, quantity: 0 }] },
      "fraction": { ...good, items: [{ ...one, quantity: 1.5 }] },
      "huge": { ...good, items: [{ ...one, quantity: 1001 }] },
      "text quantity": { ...good, items: [{ ...one, quantity: "2" }] },
      "same product twice": { ...good, items: [one, { product: "ghee 2.5kg", quantity: 1 }] },
      "a price": { ...good, items: [{ ...one, unit_price: 1 }] },
      "a company": { ...good, org_id: "someone-else" },
    })) {
      expect(orderInput.safeParse(bad).success, name).toBe(false);
    }
  });

  it("tells the model what to fix, before touching the database", async () => {
    const me = await mintToken();
    const reply = await callTool("create_order", { ...good, items: [{ product: "Ghee 2.5kg", quantity: 0 }] }, 1, me.accessToken);
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toContain("at least 1");
  });
});
