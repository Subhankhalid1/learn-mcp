import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

// ⚠️ A DELIBERATELY BAD TOOL, for comparison only.
//
// This is the same job as `delete_note` in ../server.ts, written the way tools
// often get written in a hurry. NOTHING IMPORTS THIS FILE, so it is never
// registered and never reaches the deployed server. Do not copy it.
// See tool-comparison.md in the step folder for what is wrong with it.
export function registerBadDeleteNote(server: McpServer) {
  server.registerTool(
    // Vague name: "handle" what? Deleting is not even hinted at.
    "handle",
    {
      // No description at all, so the model has nothing to decide with.
      // Loose schema: one free-text field, no length limit, no pattern.
      inputSchema: z.object({ input: z.string() }),
      // No title, and no annotations: a host must assume the worst, or (worse)
      // nothing, and cannot tell this tool removes data.
    },
    async ({ input }) => {
      const listed = await env.NOTES.list({ prefix: "note:" });

      // Guesses what "input" means: an ID, or part of a title.
      const match = listed.keys.find(
        (key) => key.name === `note:${input}` || key.name === input || JSON.stringify(key.metadata).includes(input),
      );

      // Deletes the first loose match, even when the text matched several notes,
      // and never asks which one was meant.
      if (match) await env.NOTES.delete(match.name);

      // The same "ok" whether it deleted a note or found nothing, so the model
      // cannot tell what happened and may report success that never occurred.
      return { content: [{ type: "text" as const, text: "ok" }] };
    },
  );
}
