import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// The factory the handler calls on EVERY request. It builds a brand-new
// McpServer each time, so nothing about one request can leak into another.
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "0.1.0",
  });

  // Tool names, descriptions and schemas are read by the model, so they say
  // exactly what the tool does and what each input means.
  server.registerTool(
    "greet",
    {
      description:
        "Return a friendly greeting for one person. Use this when the user asks to greet, welcome or say hello to someone by name.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .describe("The name of the person to greet, for example 'Rana Subhan Khan'."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ name }) => ({
      content: [{ type: "text", text: `Hello, ${name}! Welcome to Stockroom.` }],
    }),
  );

  server.registerTool(
    "get_time",
    {
      description:
        "Return the current date and time. Optionally give an IANA timezone such as 'Asia/Karachi' or 'America/New_York'. Without one, the time is in UTC.",
      inputSchema: z.object({
        timezone: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe(
            "IANA timezone name, for example 'Asia/Karachi'. Defaults to 'UTC' when left out.",
          ),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ timezone }) => {
      const zone = timezone ?? "UTC";
      let formatted: string;
      try {
        // Intl throws a RangeError for a name that is not a real IANA timezone.
        formatted = new Intl.DateTimeFormat("en-GB", {
          timeZone: zone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(new Date());
      } catch {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `'${zone}' is not a valid IANA timezone. Try a name like 'Asia/Karachi', 'Europe/London' or 'UTC'.`,
            },
          ],
        };
      }
      return {
        content: [{ type: "text", text: `${formatted} (${zone})` }],
      };
    },
  );

  return server;
}
