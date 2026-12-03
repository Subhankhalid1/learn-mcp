// The one way to reach business data: inside a transaction that has the company set.
// Imports nothing, so the data matrix test can run it against a test database.

export type Run = (text: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
// Runs `work` in one transaction: all of it is saved, or, if it throws, none of it.
export type Transaction = <T>(work: (run: Run) => Promise<T>) => Promise<T>;
// Who the work is for. companyId comes from the verified token, never from a tool argument.
export type TenantContext = { companyId: string };

export const SET_TENANT_SQL = "SELECT set_config('app.tenant_id', $1, true)";

export const makeForTenant =
  (transaction: Transaction) =>
  async <T>(ctx: TenantContext, fn: (run: Run) => Promise<T>): Promise<T> => {
    if (!ctx.companyId) throw new Error("No company for this request.");
    return transaction(async (run) => {
      // `true` makes the setting last only until this transaction ends, so a pooled
      // connection can never carry one company's setting into another's request.
      await run(SET_TENANT_SQL, [ctx.companyId]);
      return fn(run);
    });
  };
