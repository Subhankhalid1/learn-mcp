import { env, SELF } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";

// Sends one JSON-RPC tools/call request to the Worker, exactly as a client would.
async function callTool(name: string, args: Record<string, unknown>, id = 1) {
  const response = await SELF.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      // The handler checks the Host header (DNS rebinding protection), and the
      // test runner doesn't send one, so we set it like a real client would.
      host: "localhost",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  if (response.status !== 200) {
    throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  }

  // The reply is plain JSON or a one-event stream ("data: {...}"). Handle both.
  const text = await response.text();
  const json = text.trimStart().startsWith("{")
    ? text
    : text
        .split("\n")
        .find((line) => line.startsWith("data:"))!
        .slice("data:".length);
  return JSON.parse(json);
}

// Sends any other JSON-RPC request, such as tools/list.
async function rpc(method: string, params: Record<string, unknown> = {}) {
  const response = await SELF.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      host: "localhost",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await response.text();
  const json = text.trimStart().startsWith("{")
    ? text
    : text.split("\n").find((line) => line.startsWith("data:"))!.slice("data:".length);
  return JSON.parse(json);
}

// The text the model would read from a tool result.
const textOf = (reply: any): string => reply.result.content[0].text;

// Creates a note and returns its new ID, read from the confirmation text.
async function createNote(title: string, body: string, category?: string) {
  const reply = await callTool("create_note", { title, body, ...(category && { category }) });
  expect(reply.result.isError).toBeFalsy();
  return textOf(reply).match(/note_[a-f0-9]{12}/)![0];
}

describe("notes tools", () => {
  it("creates, reads, lists and deletes a note", async () => {
    const id = await createNote("Karachi Foods wants a price list", "Ali asked for it by Friday.", "call");

    const gotReply = await callTool("get_note", { id });
    expect(gotReply.result.structuredContent.note).toMatchObject({
      id,
      title: "Karachi Foods wants a price list",
      body: "Ali asked for it by Friday.",
      category: "call",
    });
    // The text summary carries the same note, for hosts that only read text.
    expect(textOf(gotReply)).toContain("Ali asked for it by Friday.");

    const listed = textOf(await callTool("list_notes", {}));
    expect(listed).toContain(id);
    // list_notes shows summaries only, never the body.
    expect(listed).not.toContain("Ali asked for it by Friday.");

    expect(textOf(await callTool("delete_note", { id }))).toContain(`Deleted note ${id}`);

    const afterDelete = await callTool("get_note", { id });
    expect(afterDelete.result.isError).toBe(true);
  });

  it("filters list_notes by category and respects limit", async () => {
    await createNote("A pricing note", "Price agreed.", "pricing");
    await createNote("Call one", "Called.", "call");
    await createNote("Call two", "Called again.", "call");

    const pricing = textOf(await callTool("list_notes", { category: "pricing" }));
    expect(pricing).toContain("A pricing note");
    expect(pricing).not.toContain("Call one");

    const limited = textOf(await callTool("list_notes", { limit: 1 }));
    expect(limited).toContain("Showing 1 of 3 notes");
  });

  it("keeps 20 concurrent notes separate, because they live in KV and not in memory", async () => {
    const ids = await Promise.all(
      Array.from({ length: 20 }, (_, i) => createNote(`Concurrent ${i}`, `Body number ${i}`)),
    );
    expect(new Set(ids).size).toBe(20);

    const bodies = await Promise.all(
      ids.map(async (id) => (await callTool("get_note", { id })).result.structuredContent.note.body),
    );
    bodies.forEach((body, i) => expect(body).toBe(`Body number ${i}`));
  });

  it("returns a recoverable error for a note that does not exist", async () => {
    const reply = await callTool("get_note", { id: "note_000000000000" });
    expect(reply.result.isError).toBe(true);
    expect(textOf(reply)).toContain("Use list_notes");

    const del = await callTool("delete_note", { id: "note_000000000000" });
    expect(del.result.isError).toBe(true);
    expect(textOf(del)).toContain("nothing was deleted");
  });

  it("rejects invalid input before touching storage", async () => {
    const badId = await callTool("get_note", { id: "../etc/passwd" });
    expect(badId.error ?? badId.result?.isError).toBeTruthy();

    const emptyTitle = await callTool("create_note", { title: "", body: "x" });
    expect(emptyTitle.error ?? emptyTitle.result?.isError).toBeTruthy();

    const badCategory = await callTool("create_note", { title: "t", body: "b", category: "gossip" });
    expect(badCategory.error ?? badCategory.result?.isError).toBeTruthy();

    const tooLong = await callTool("create_note", { title: "x".repeat(121), body: "b" });
    expect(tooLong.error ?? tooLong.result?.isError).toBeTruthy();
  });

  it("returns structured content next to a short text summary", async () => {
    const created = await callTool("create_note", { title: "Typed", body: "Typed body", category: "pricing" });
    expect(textOf(created)).toMatch(/^Created note note_[a-f0-9]{12}/);
    expect(created.result.structuredContent.note).toMatchObject({ title: "Typed", category: "pricing" });

    const listed = await callTool("list_notes", { category: "pricing" });
    // Other tests in this file leave notes behind, so check for ours, not an exact count.
    const structured = listed.result.structuredContent;
    expect(structured.searchedAll).toBe(true);
    expect(structured.returned).toBe(structured.notes.length);
    expect(structured.notes.map((n: any) => n.id)).toContain(created.result.structuredContent.note.id);

    const deleted = await callTool("delete_note", { id: created.result.structuredContent.note.id });
    expect(deleted.result.structuredContent).toMatchObject({ deleted: true, title: "Typed" });
  });

  it("declares annotations and a title on every tool", async () => {
    const { result } = await rpc("tools/list");
    const byName = Object.fromEntries(result.tools.map((t: any) => [t.name, t]));
    expect(Object.keys(byName).sort()).toEqual(["create_note", "delete_note", "get_note", "list_notes"]);

    for (const tool of result.tools) {
      expect(tool.title).toBeTruthy();
      expect(tool.outputSchema).toBeTruthy();
      expect(tool.annotations.destructiveHint).toBeDefined();
    }
    expect(byName.list_notes.annotations.readOnlyHint).toBe(true);
    expect(byName.get_note.annotations.readOnlyHint).toBe(true);
    expect(byName.create_note.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(byName.delete_note.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });

  it("explains what to fix when input is invalid, as a tool error and not a crash", async () => {
    const cases: Array<[string, Record<string, unknown>, string[]]> = [
      ["get_note", { id: "../etc/passwd" }, ["id:", "note_", "list_notes"]],
      ["get_note", {}, ["id:", "Required", "list_notes"]],
      ["create_note", { title: "", body: "x" }, ["title:", "Cannot be empty", "1 to 120"]],
      ["create_note", { title: "x".repeat(121), body: "b" }, ["title:", "Too long", "120"]],
      ["create_note", { title: "t" }, ["body:", "Required", "1 to 5000"]],
      ["create_note", { title: "t", body: "b", category: "gossip" }, ["category:", "call, meeting, follow_up, pricing, other"]],
      ["list_notes", { limit: 0 }, ["limit:", "1 to 50"]],
      ["list_notes", { limit: 2.5 }, ["limit:", "whole number"]],
    ];
    for (const [tool, args, expected] of cases) {
      const reply = await callTool(tool, args);
      // A tool error the model can read, not a transport-level failure.
      expect(reply.error).toBeUndefined();
      expect(reply.result.isError).toBe(true);
      for (const fragment of expected) {
        expect(textOf(reply), `${tool} ${JSON.stringify(args)}`).toContain(fragment);
      }
    }
  });

  it("returns a plain tool error, and hides the details, when storage fails", async () => {
    const spy = vi.spyOn(env.NOTES, "get").mockRejectedValue(new Error("KV is down: secret-internal-detail"));
    try {
      const reply = await callTool("get_note", { id: "note_000000000000" });
      expect(reply.result.isError).toBe(true);
      expect(textOf(reply)).toContain("Try again in a moment");
      expect(textOf(reply)).not.toContain("secret-internal-detail");

      const del = await callTool("delete_note", { id: "note_000000000000" });
      expect(del.result.isError).toBe(true);
      expect(textOf(del)).toContain("Nothing was changed");
    } finally {
      spy.mockRestore();
    }
  });
});
