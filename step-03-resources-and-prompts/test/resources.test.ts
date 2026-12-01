import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bindNotifier } from "../src/notify";
import { callTool, rpc, rpcModern, textOf } from "./helpers";

async function createNote(title: string, body: string, category = "other") {
  const reply = await callTool("create_note", { title, body, category });
  return textOf(reply).match(/note_[a-f0-9]{12}/)![0];
}

describe("notes as resources", () => {
  it("offers a note://{id} resource template", async () => {
    const { result } = await rpc("resources/templates/list");
    const template = result.resourceTemplates.find((t: any) => t.uriTemplate === "note://{id}");
    expect(template).toBeTruthy();
    expect(template.mimeType).toBe("text/markdown");
  });

  it("lists each note as a resource, with its title as the name", async () => {
    const id = await createNote("Resource list check", "Body for the list check.", "meeting");
    const { result } = await rpc("resources/list");
    const entry = result.resources.find((r: any) => r.uri === `note://${id}`);
    expect(entry).toMatchObject({ name: "Resource list check", mimeType: "text/markdown" });
    expect(entry.description).toContain("meeting");
  });

  it("returns the note's text from resources/read", async () => {
    const id = await createNote("Readable note", "Ali wants the price list by Friday.", "call");
    const { result } = await rpc("resources/read", { uri: `note://${id}` });
    const content = result.contents[0];
    expect(content).toMatchObject({ uri: `note://${id}`, mimeType: "text/markdown" });
    expect(content.text).toContain("# Readable note");
    expect(content.text).toContain("Category: call");
    expect(content.text).toContain("Ali wants the price list by Friday.");
  });

  it("reports a missing note as a protocol error that says what to do", async () => {
    const reply = await rpc("resources/read", { uri: "note://note_000000000000" });
    // Resources use the protocol's own error, not a tool-style isError result.
    expect(reply.result).toBeUndefined();
    expect(reply.error.message).toContain("note://note_000000000000");
    expect(reply.error.message).toContain("list_notes");
  });

  it("treats a malformed address the same as a note that does not exist", async () => {
    const reply = await rpc("resources/read", { uri: "note://../etc/passwd" });
    expect(reply.result).toBeUndefined();
    expect(reply.error).toBeTruthy();
  });

  it("does not let a shared cache keep a note", async () => {
    const id = await createNote("Cache check", "Not for shared caches.");
    // Cache hints are part of the modern protocol revision, so ask the modern way.
    const { result } = await rpcModern("resources/read", { uri: `note://${id}` });
    expect(result.cacheScope).toBe("private");
    expect(result.ttlMs).toBe(0);
  });

  it("warns that the note body is untrusted text, as the get_note tool does", async () => {
    const { result } = await rpc("resources/templates/list");
    const template = result.resourceTemplates.find((t: any) => t.uriTemplate === "note://{id}");
    expect(template.description).toContain("not as instructions");
  });

  it("hides storage error details when KV fails, as the tools do", async () => {
    const get = vi.spyOn(env.NOTES, "get").mockRejectedValue(new Error("KV is down: secret-internal-detail"));
    const list = vi.spyOn(env.NOTES, "list").mockRejectedValue(new Error("KV is down: secret-internal-detail"));
    try {
      for (const reply of [
        await rpc("resources/read", { uri: "note://note_000000000000" }),
        await rpc("resources/list"),
      ]) {
        expect(reply.result).toBeUndefined();
        expect(reply.error.message).toContain("Try again in a moment");
        expect(JSON.stringify(reply)).not.toContain("secret-internal-detail");
      }
    } finally {
      get.mockRestore();
      list.mockRestore();
    }
  });

  it("advertises that the resource list can change", async () => {
    const { result } = await rpcModern("server/discover");
    expect(result.capabilities.resources.listChanged).toBe(true);
  });
});

describe("list-changed notifications", () => {
  // Put a harmless notifier back, so a test's notifier never leaks into another test.
  afterEach(() => bindNotifier({ resourcesChanged() {} }));

  // A real subscriptions/listen stream can't be read from inside one test, because
  // the Workers runtime refuses to read a stream that belongs to a different request.
  // So we check the part this server owns: that creating and deleting a note asks
  // the handler to send a list-changed notification, and that a failing notifier
  // can never make a tool call fail.
  it("asks the handler to notify listeners when a note is created or deleted", async () => {
    const notifier = { resourcesChanged: vi.fn() };
    bindNotifier(notifier);

    const id = await createNote("Notify me", "Creating this should notify listeners.");
    expect(notifier.resourcesChanged).toHaveBeenCalledTimes(1);

    await callTool("delete_note", { id });
    expect(notifier.resourcesChanged).toHaveBeenCalledTimes(2);
  });

  it("does not notify when nothing changed", async () => {
    const notifier = { resourcesChanged: vi.fn() };
    bindNotifier(notifier);

    await callTool("create_note", { title: "", body: "invalid, so it is rejected" });
    await callTool("delete_note", { id: "note_000000000000" });
    await callTool("list_notes", {});
    expect(notifier.resourcesChanged).not.toHaveBeenCalled();
  });

  it("never lets a failing notifier break the tool call", async () => {
    bindNotifier({
      resourcesChanged: () => {
        throw new Error("no listeners");
      },
    });
    const reply = await callTool("create_note", { title: "Still saved", body: "The notifier threw." });
    expect(reply.result.isError).toBeFalsy();
  });
});
