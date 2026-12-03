import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { addMember, callTool, mintToken, rpc, signUpAndIn } from "./helpers";

const text = (reply: any): string => reply.result.content[0].text;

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
