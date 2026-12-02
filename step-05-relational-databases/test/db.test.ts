import { describe, expect, it } from "vitest";
import { assertDatabaseUrl } from "../src/db";

describe("assertDatabaseUrl", () => {
  it("accepts a Neon connection string", () => {
    const url = "postgresql://user:pw-0123456789@ep-example-123.us-east-2.aws.neon.tech/neondb?sslmode=require";
    expect(assertDatabaseUrl(url)).toBe(url);
  });

  it("refuses a missing value", () => {
    expect(() => assertDatabaseUrl(undefined)).toThrow(/DATABASE_URL is missing/);
    expect(() => assertDatabaseUrl("")).toThrow(/DATABASE_URL is missing/);
  });

  it("refuses something that is not a Postgres address", () => {
    expect(() => assertDatabaseUrl("https://example.com")).toThrow(/must start with postgresql/);
  });

  it("refuses a placeholder, and never repeats the string in the message", () => {
    const placeholder = "postgresql://user:[YOUR-PASSWORD]@host/db";
    try {
      assertDatabaseUrl(placeholder);
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).toMatch(/placeholder/);
      expect((error as Error).message).not.toContain("host/db");
    }
  });
});
