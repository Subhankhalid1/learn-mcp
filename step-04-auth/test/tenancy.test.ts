import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { noteKey, notePrefix } from "../src/notes";
import { addMember, callTool, mintToken, rpc, signUpAndIn, type Minted } from "./helpers";

const text = (reply: any): string => reply.result.content[0].text;
const noteIdFrom = (reply: any): string => text(reply).match(/note_[a-f0-9]{12}/)![0];

// Saves a note as the person who owns `who`, and returns its ID.
async function saveNote(who: Minted, title: string, body = "A private note body.") {
  const reply = await callTool("create_note", { title, body }, 1, who.accessToken);
  expect(reply.result.isError, text(reply)).toBeFalsy();
  return noteIdFrom(reply);
}

// Everything a person can do with a note ID, tried as `who`. Each answer must say "not there".
async function expectInvisibleTo(who: Minted, noteId: string, title: string) {
  const got = await callTool("get_note", { id: noteId }, 1, who.accessToken);
  expect(got.result.isError, "get_note").toBe(true);
  expect(text(got)).toContain("was not found");

  const list = await callTool("list_notes", {}, 1, who.accessToken);
  expect(JSON.stringify(list.result), "list_notes").not.toContain(noteId);
  expect(JSON.stringify(list.result), "list_notes").not.toContain(title);

  const read = await rpc("resources/read", { uri: `note://${noteId}` }, 1, who.accessToken);
  expect(read.result, "resources/read").toBeUndefined();
  expect(read.error.message).toContain(`note://${noteId}`);

  const resources = await rpc("resources/list", {}, 1, who.accessToken);
  expect(JSON.stringify(resources.result), "resources/list").not.toContain(noteId);

  // Deleting someone else's note does nothing, and says so in the same words.
  const del = await callTool("delete_note", { id: noteId }, 1, who.accessToken);
  expect(del.result.isError, "delete_note").toBe(true);
  expect(text(del)).toContain("nothing was deleted");
}

describe("one person cannot reach another person's notes", () => {
  it("keeps notes apart between two companies, through every tool and resource", async () => {
    const alice = await mintToken();
    const bob = await mintToken();
    expect(alice.companyId).not.toBe(bob.companyId);

    const id = await saveNote(alice, "Alice's price list");
    await expectInvisibleTo(bob, id, "Alice's price list");

    // The owner still has it, and Bob's attempt to delete it changed nothing.
    const mine = await callTool("get_note", { id }, 1, alice.accessToken);
    expect(mine.result.structuredContent.note.title).toBe("Alice's price list");
    const resource = await rpc("resources/read", { uri: `note://${id}` }, 1, alice.accessToken);
    expect(resource.result.contents[0].text).toContain("Alice's price list");
  });

  it("keeps notes apart even inside one company: notes belong to a person, not to a company", async () => {
    const alice = await mintToken(); // admin of her own company
    const bobAccount = await signUpAndIn("Bob");
    await addMember(bobAccount.userId, alice.companyId, "member");
    const bob = await mintToken({ existing: bobAccount, companyId: alice.companyId });
    expect(bob.companyId).toBe(alice.companyId); // same company, different person

    const aliceNote = await saveNote(alice, "Alice only");
    const bobNote = await saveNote(bob, "Bob only");

    await expectInvisibleTo(bob, aliceNote, "Alice only");
    // Not even the company's admin can read a member's notes.
    await expectInvisibleTo(alice, bobNote, "Bob only");
  });

  it("lists only the caller's own notes, and counts only those", async () => {
    const alice = await mintToken();
    const bob = await mintToken();
    for (const title of ["A1", "A2", "A3"]) await saveNote(alice, title);
    await saveNote(bob, "B1");

    const aliceList = await callTool("list_notes", {}, 1, alice.accessToken);
    const bobList = await callTool("list_notes", {}, 1, bob.accessToken);
    expect(aliceList.result.structuredContent.total).toBe(3);
    expect(bobList.result.structuredContent.total).toBe(1);
    expect(bobList.result.structuredContent.notes[0].title).toBe("B1");
  });

  it("works with the same note id in two accounts, because each key starts with its owner", async () => {
    const a = await mintToken();
    const b = await mintToken();
    const idForBoth = "note_aaaaaaaaaaaa";
    const make = (who: Minted, title: string) =>
      env.NOTES.put(noteKey({ userId: who.userId, companyId: who.companyId, role: "admin" }, idForBoth), JSON.stringify({ id: idForBoth, title, body: "x", category: "other", createdAt: new Date().toISOString() }), {
        metadata: { title, category: "other", createdAt: new Date().toISOString() },
      });
    await make(a, "Belongs to A");
    await make(b, "Belongs to B");
    expect((await callTool("get_note", { id: idForBoth }, 1, a.accessToken)).result.structuredContent.note.title).toBe("Belongs to A");
    expect((await callTool("get_note", { id: idForBoth }, 1, b.accessToken)).result.structuredContent.note.title).toBe("Belongs to B");
  });
});

describe("how the notes are stored", () => {
  it("puts every note under org:<company>:user:<user>:note:<id>", async () => {
    const me = await mintToken();
    const id = await saveNote(me, "Stored under my own key");
    const expectedKey = `org:${me.companyId}:user:${me.userId}:note:${id}`;

    expect(await env.NOTES.get(expectedKey)).toContain("Stored under my own key");
    const listed = await env.NOTES.list({ prefix: `org:${me.companyId}:user:${me.userId}:note:` });
    expect(listed.keys.map((k) => k.name)).toContain(expectedKey);
    // The old, shared key shape is no longer written.
    expect(await env.NOTES.get(`note:${id}`)).toBeNull();
  });

  it("cannot see notes left over from before accounts existed (the old note:<id> keys)", async () => {
    const me = await mintToken();
    await env.NOTES.put("note:note_000000000001", JSON.stringify({ id: "note_000000000001", title: "Old shared note", body: "x", category: "other", createdAt: "2026-01-01T00:00:00Z" }), {
      metadata: { title: "Old shared note", category: "other", createdAt: "2026-01-01T00:00:00Z" },
    });
    const list = await callTool("list_notes", {}, 1, me.accessToken);
    expect(JSON.stringify(list.result)).not.toContain("Old shared note");
    expect((await callTool("get_note", { id: "note_000000000001" }, 1, me.accessToken)).result.isError).toBe(true);
  });

  it("builds the prefix from the identity, and refuses an ID that could pass for another one", () => {
    expect(notePrefix({ userId: "u1", companyId: "c1", role: "member" })).toBe("org:c1:user:u1:note:");
    expect(noteKey({ userId: "u1", companyId: "c1", role: "member" }, "note_abc")).toBe("org:c1:user:u1:note:note_abc");
    for (const bad of [
      { userId: "u1", companyId: "c1:user:victim" },
      { userId: "victim:note:x", companyId: "c1" },
      { userId: "", companyId: "c1" },
      { userId: "u1", companyId: "" },
    ]) {
      expect(() => notePrefix({ ...bad, role: "admin" }), JSON.stringify(bad)).toThrow(/unsafe/);
    }
  });

  it("does not let a caller steer the key with the tool arguments", async () => {
    const alice = await mintToken();
    const bob = await mintToken();
    const id = await saveNote(alice, "Alice's secret");
    // Extra arguments that try to name another account are ignored, and an id that tries to
    // climb out of the caller's prefix is rejected before any storage is touched.
    const sneaky = await callTool("get_note", { id, userId: alice.userId, companyId: alice.companyId }, 1, bob.accessToken);
    expect(sneaky.result.isError).toBe(true);
    for (const bad of [`../org:${alice.companyId}:user:${alice.userId}:note:${id}`, `org:${alice.companyId}:user:${alice.userId}:note:${id}`, "*", ""]) {
      const reply = await callTool("get_note", { id: bad }, 1, bob.accessToken);
      expect(reply.result.isError, bad).toBe(true);
      expect(JSON.stringify(reply)).not.toContain("Alice's secret");
    }
  });
});

describe("list_company_members is for admins only", () => {
  it("shows an admin the people in their own company", async () => {
    const admin = await mintToken();
    const memberAccount = await signUpAndIn("Member Mia");
    await addMember(memberAccount.userId, admin.companyId, "member");

    const reply = await callTool("list_company_members", {}, 1, admin.accessToken);
    expect(reply.result.isError).toBeFalsy();
    const { total, returned, members } = reply.result.structuredContent;
    expect(total).toBe(2);
    expect(returned).toBe(2);
    expect(members.map((m: any) => [m.userId, m.role]).sort()).toEqual(
      [[admin.userId, "admin"], [memberAccount.userId, "member"]].sort(),
    );
    expect(members.find((m: any) => m.userId === memberAccount.userId).email).toBe(memberAccount.email);
  });

  it("gives a member a clear 403-style error, and none of the details", async () => {
    const admin = await mintToken();
    const memberAccount = await signUpAndIn("Member Max");
    await addMember(memberAccount.userId, admin.companyId, "member");
    const member = await mintToken({ existing: memberAccount, companyId: admin.companyId });

    const reply = await callTool("list_company_members", {}, 1, member.accessToken);
    expect(reply.result.isError).toBe(true);
    expect(text(reply)).toMatch(/^403 Forbidden/);
    expect(text(reply)).toContain("admin role");
    expect(reply.result.structuredContent).toBeUndefined();
    expect(JSON.stringify(reply)).not.toContain(admin.email);
    expect(JSON.stringify(reply)).not.toContain(admin.userId);
  });

  it("shows each admin only their own company, even if they ask for another", async () => {
    const one = await mintToken();
    const two = await mintToken();
    // A caller cannot name another company: the argument is ignored.
    const reply = await callTool("list_company_members", { companyId: two.companyId, organizationId: two.companyId }, 1, one.accessToken);
    const ids = reply.result.structuredContent.members.map((m: any) => m.userId);
    expect(ids).toEqual([one.userId]);
    expect(JSON.stringify(reply)).not.toContain(two.email);
  });

  it("follows the role in the database on every call, with the same token", async () => {
    const admin = await mintToken();
    const call = async () => (await callTool("list_company_members", {}, 1, admin.accessToken)).result;
    expect((await call()).isError).toBeFalsy();

    await env.DB.prepare('update "member" set "role" = ? where "userId" = ? and "organizationId" = ?').bind("member", admin.userId, admin.companyId).run();
    const demoted = await call();
    expect(demoted.isError).toBe(true);
    expect(demoted.content[0].text).toMatch(/^403 Forbidden/);

    await env.DB.prepare('update "member" set "role" = ? where "userId" = ? and "organizationId" = ?').bind("admin", admin.userId, admin.companyId).run();
    expect((await call()).isError).toBeFalsy();
  });

  it("respects the limit, and says how many people there are in all", async () => {
    const admin = await mintToken();
    for (let i = 0; i < 3; i++) await addMember((await signUpAndIn(`Extra ${i}`)).userId, admin.companyId, "member");
    const reply = await callTool("list_company_members", { limit: 2 }, 1, admin.accessToken);
    expect(reply.result.structuredContent).toMatchObject({ total: 4, returned: 2 });
    expect(text(reply)).toContain("Showing 2 of 4");

    const bad = await callTool("list_company_members", { limit: 0 }, 1, admin.accessToken);
    expect(bad.result.isError).toBe(true);
    expect(text(bad)).toContain("1 to 100");
  });

  it("is listed for members too, so they find it and get the explanation", async () => {
    const { result } = await rpc("tools/list");
    const tool = result.tools.find((t: any) => t.name === "list_company_members");
    expect(tool.description).toContain("Company admins only");
    expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  });
});
