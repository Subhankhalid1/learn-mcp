import { describe, expect, it } from "vitest";
import { ANOMALIES, COMPARISONS, LIST_ORDERS_SQL, QUESTIONS, QUESTION_NAMES, SUMMARY_SQL, SUMMARY_TOTAL_SQL, answer, decodeCursor, encodeCursor, isDate } from "../src/sales";
import { callTool, mintToken, rpc } from "./helpers";

describe("the tools the server offers", () => {
  it("lists the sales and company tools, all read-only except create_order", async () => {
    const me = await mintToken();
    const { result } = await rpc("tools/list", {}, 1, me.accessToken);
    expect(result.tools.map((t: any) => t.name).sort()).toEqual([
      "answer_business_question",
      "compare_designs",
      "create_order",
      "describe_schema",
      "get_sales_summary",
      "list_company_members",
      "list_orders",
      "whoami",
    ]);
    for (const tool of result.tools) expect(tool.annotations.readOnlyHint, tool.name).toBe(tool.name !== "create_order");
    const write = result.tools.find((tool: any) => tool.name === "create_order");
    expect(write.annotations).toMatchObject({ destructiveHint: false, idempotentHint: true, openWorldHint: false });
  });
});

describe("the sales queries", () => {
  it("offers ten named questions", () => {
    expect(QUESTION_NAMES).toHaveLength(10);
  });

  it("filters every query by the company parameter", () => {
    const all = [
      ...Object.values(QUESTIONS).map((q) => q.sql),
      ...Object.values(COMPARISONS).map((c) => c.flat),
      ...Object.values(COMPARISONS).map((c) => c.normalized),
      ...Object.values(ANOMALIES),
      LIST_ORDERS_SQL,
      ...Object.values(SUMMARY_SQL),
      SUMMARY_TOTAL_SQL,
    ];
    for (const sql of all) expect(sql).toMatch(/org_id = \$1/);
  });

  it("passes the company as a parameter, never inside the SQL text", async () => {
    const calls: [string, unknown[]][] = [];
    await answer(async (text, params) => (calls.push([text, params]), []), "company-x'; --", "top_products");
    expect(calls[0][1]).toEqual(["company-x'; --"]);
    expect(calls[0][0]).not.toContain("company-x");
  });
});

describe("list_orders and get_sales_summary inputs", () => {
  it("accepts only real dates", () => {
    expect(isDate("2026-02-28")).toBe(true);
    for (const bad of ["2026-02-30", "2026-13-01", "26-01-01", "2026-01-01'; --"]) expect(isDate(bad), bad).toBe(false);
  });

  it("reads back its own cursor and refuses anything else", () => {
    const cursor = { date: "2026-03-05", id: 1042 };
    expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
    for (const bad of ["", "!!!", btoa("2026-03-05|0"), btoa("2026-02-30|1"), btoa("org|2026-03-05|1")]) {
      expect(decodeCursor(bad), bad).toBeNull();
    }
  });

  it("explains a bad request before touching the database", async () => {
    const me = await mintToken();
    for (const [tool, args, says] of [
      ["list_orders", { cursor: "nonsense" }, "cursor is not valid"],
      ["list_orders", { from: "2026-05-01", to: "2026-01-01" }, "after"],
      ["list_orders", { limit: 500 }, "limit"],
      ["get_sales_summary", { group_by: "city" }, "month, product, customer"],
    ] as const) {
      const reply = await callTool(tool, args, 1, me.accessToken);
      expect(reply.result.isError, tool).toBe(true);
      expect(reply.result.content[0].text).toContain(says);
    }
  });
});
