import { describe, expect, it } from "vitest";
import { ANOMALIES, COMPARISONS, QUESTIONS, QUESTION_NAMES, answer } from "../src/sales";
import { mintToken, rpc } from "./helpers";

describe("the tools the server offers", () => {
  it("lists the sales and company tools, all read-only", async () => {
    const me = await mintToken();
    const { result } = await rpc("tools/list", {}, 1, me.accessToken);
    expect(result.tools.map((t: any) => t.name).sort()).toEqual([
      "answer_business_question",
      "compare_designs",
      "describe_schema",
      "list_company_members",
      "whoami",
    ]);
    for (const tool of result.tools) expect(tool.annotations.readOnlyHint, tool.name).toBe(true);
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
      COMPARISONS.revenue_by_product.normalized,
      ...Object.values(ANOMALIES),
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
