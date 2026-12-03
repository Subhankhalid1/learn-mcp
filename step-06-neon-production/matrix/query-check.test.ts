// THE QUERY CHECK: run every tool twice, once as the Worker and once as a role that no policy
// restrains. A query that filters by org_id answers the same both times. One that forgot the
// filter picks up other companies' rows the second time. Row-level security would hide this
// mistake from the data matrix.
import { describe, expect, it } from "vitest";
import { createOperations } from "../src/operations";
import { TOOL_CALLS } from "./calls";
import { B, createDatabase } from "./database";

const run = async (tool: keyof typeof TOOL_CALLS, role: "connector" | "bypass") => {
  // A fresh database each time, so create_order starts from the same state.
  const database = await createDatabase();
  const results = await Promise.all(TOOL_CALLS[tool](createOperations(database.transactionAs(role)), B));
  await database.db.close();
  return results;
};

describe("every tool query filters by company itself", () => {
  for (const tool of Object.keys(TOOL_CALLS) as (keyof typeof TOOL_CALLS)[]) {
    it(tool, async () => {
      expect(await run(tool, "bypass")).toEqual(await run(tool, "connector"));
    });
  }
});
