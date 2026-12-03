import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import type { Identity } from "./identity";
import { registerOrderTools } from "./order-tools";
import { registerSalesTools } from "./sales-tools";

// Every successful result carries two things: `content` (a short text summary,
// for hosts and people that read text) and `structuredContent` (typed data).
function ok<T extends Record<string, unknown>>(text: string, structuredContent: T) {
  return { content: [{ type: "text" as const, text }], structuredContent };
}

// An error the model can act on: it says what went wrong and what to try next.
// Errors carry text only, with no structured content.
const fail = (text: string) => ({
  isError: true,
  content: [{ type: "text" as const, text }],
});

// Wraps the database calls of a tool, so a failure gives the model a plain message.
// The real error goes to the logs, not to the model.
async function guard<T>(action: string, run: () => Promise<T>) {
  try {
    return await run();
  } catch (error) {
    console.error(`auth database failed while trying to ${action}`, error instanceof Error ? error.name : "unknown");
    return fail(`Could not ${action} because the database had a problem. Try again in a moment, and if it keeps failing, tell the user.`);
  }
}

// The factory the handler calls on EVERY request. It builds a brand-new McpServer each
// time, so nothing about one request can leak into another.
//
// `identity` says who is calling: their user ID and company (from the verified token) and
// their role right now (from the database). The tools read it from here, never from a
// tool argument, so a caller cannot claim to be someone else or to act for another company.
export function createServer(identity: Identity): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-06", version: "0.5.0" });

  // Tells the model which account and company it is working in. It takes no input at all,
  // so there is nothing a caller could pass to change the answer.
  server.registerTool(
    "whoami",
    {
      title: "Who am I",
      description:
        "Say which account is signed in: your user ID, the company this connection is for, and your role in it (admin or member). Use it to check which account and company you are working in.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        userId: z.string(),
        companyId: z.string(),
        role: z.enum(["admin", "member"]),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async () =>
      ok(`You are signed in as user ${identity.userId}, for company ${identity.companyId}, as ${identity.role}.`, {
        userId: identity.userId,
        companyId: identity.companyId,
        role: identity.role,
      }),
  );

  // Admin-only. Every member of this company can SEE the tool, but only an admin gets an
  // answer: the role comes from the database on this request (see identity.ts), and a member
  // gets a clear "403 Forbidden" error to act on. It takes no company argument: it lists the
  // company the caller's connection was made for, and no other.
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in your company, with their names, emails and roles (admin or member). Company admins only: a member gets a 403 Forbidden error. Use it to see who belongs to the company this connection is for.",
      inputSchema: z.object({
        limit: z
          .number({ error: "Must be a whole number from 1 to 100." })
          .int({ error: "Must be a whole number from 1 to 100." })
          .min(1, { error: "Must be at least 1. Use a whole number from 1 to 100." })
          .max(100, { error: "Must be at most 100. Use a whole number from 1 to 100." })
          .default(50)
          .describe("Maximum people to return, 1 to 100. Defaults to 50."),
      }),
      outputSchema: z.object({
        total: z.number().int().describe("How many people are in the company"),
        returned: z.number().int().describe("How many are in `members`"),
        members: z.array(
          z.object({
            userId: z.string(),
            name: z.string(),
            email: z.string(),
            role: z.string().describe("admin or member"),
          }),
        ),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ limit }) => {
      if (identity.role !== "admin") {
        return fail(
          "403 Forbidden: listing the people in a company needs the admin role, and you are a member of this company. Ask a company admin to do this, or to change your role.",
        );
      }
      const found = await guard("list the company's members", async () => {
        const rows = await env.DB.prepare(
          'select u."id" as userId, u."name" as name, u."email" as email, m."role" as role ' +
            'from "member" m join "user" u on u."id" = m."userId" ' +
            'where m."organizationId" = ? order by m."createdAt", u."id" limit ?',
        )
          .bind(identity.companyId, limit)
          .all<{ userId: string; name: string; email: string; role: string }>();
        const count = await env.DB.prepare('select count(*) as n from "member" where "organizationId" = ?')
          .bind(identity.companyId)
          .first<{ n: number }>();
        return { members: rows.results, total: count?.n ?? rows.results.length };
      });
      if ("isError" in found) return found;
      const lines = found.members.map((m) => `- ${m.name} <${m.email}> | ${m.role} | ${m.userId}`);
      return ok(`Showing ${found.members.length} of ${found.total} people in your company.\n${lines.join("\n")}`, {
        total: found.total,
        returned: found.members.length,
        members: found.members,
      });
    },
  );

  // The read-only sales tools (see sales-tools.ts).
  registerSalesTools(server, identity);
  // The one tool that writes (see order-tools.ts).
  registerOrderTools(server, identity);

  return server;
}
