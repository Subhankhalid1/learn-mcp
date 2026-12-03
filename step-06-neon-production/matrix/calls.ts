// One list of tool calls for a company, used by both checks.
import { COMPARISON_NAMES, GROUP_BY, QUESTION_NAMES } from "../src/sales";
import type { createOperations } from "../src/operations";

type Operations = ReturnType<typeof createOperations>;

export const TOOL_CALLS: Record<keyof Operations, (ops: Operations, companyId: string) => Promise<unknown>[]> = {
  describe_schema: (ops, companyId) => [ops.describe_schema({ companyId })],
  answer_business_question: (ops, companyId) => QUESTION_NAMES.map((q) => ops.answer_business_question({ companyId }, q)),
  compare_designs: (ops, companyId) => COMPARISON_NAMES.map((q) => ops.compare_designs({ companyId }, q)),
  list_orders: (ops, companyId) => [
    ops.list_orders({ companyId }, {}, 50),
    ops.list_orders({ companyId }, { from: "2026-01-01", to: "2026-12-31" }, 50, { date: "2026-06-01", id: 1 }),
  ],
  get_sales_summary: (ops, companyId) => GROUP_BY.map((g) => ops.get_sales_summary({ companyId }, g, {}, 36)),
  create_order: (ops, companyId) => [
    ops.create_order(
      { companyId },
      companyId === "company-b"
        ? { requestId: "matrix-order-b", customerEmail: "beta@beta.example", items: [{ product: "BETA Widget", quantity: 2 }] }
        : { requestId: "matrix-order-a", customerEmail: "orders@karachifoods.example", items: [{ product: "Ghee 2.5kg", quantity: 2 }] },
    ),
  ],
};
