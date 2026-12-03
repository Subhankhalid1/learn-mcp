// What each data tool does in the database. Every entry goes through forTenant. The tools call
// these, and so does the data matrix test, so what is tested is what runs.
import { createOrder, type NewOrder } from "./orders";
import {
  answer,
  compareDesigns,
  describeSchema,
  listOrders,
  salesSummary,
  type ComparisonName,
  type GroupBy,
  type OrderCursor,
  type OrderFilters,
  type QuestionName,
} from "./sales";
import { makeForTenant, type TenantContext, type Transaction } from "./tenant";

export function createOperations(transaction: Transaction) {
  const forTenant = makeForTenant(transaction);
  return {
    describe_schema: (ctx: TenantContext) => forTenant(ctx, (run) => describeSchema(run)),
    answer_business_question: (ctx: TenantContext, question: QuestionName) =>
      forTenant(ctx, (run) => answer(run, ctx.companyId, question)),
    compare_designs: (ctx: TenantContext, question: ComparisonName) =>
      forTenant(ctx, (run) => compareDesigns(run, ctx.companyId, question)),
    list_orders: (ctx: TenantContext, filters: OrderFilters, limit: number, after?: OrderCursor) =>
      forTenant(ctx, (run) => listOrders(run, ctx.companyId, filters, limit, after)),
    get_sales_summary: (ctx: TenantContext, groupBy: GroupBy, range: { from?: string; to?: string }, limit: number) =>
      forTenant(ctx, (run) => salesSummary(run, ctx.companyId, groupBy, range, limit)),
    create_order: (ctx: TenantContext, input: NewOrder) => forTenant(ctx, (run) => createOrder(run, ctx.companyId, input)),
  };
}
