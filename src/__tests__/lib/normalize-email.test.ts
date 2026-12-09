import { normalizeEmail, emailEquals } from "@/lib/normalize-email";

describe("normalizeEmail", () => {
  it("lowercases the address", () => {
    expect(normalizeEmail("Alice@Example.COM")).toBe("alice@example.com");
  });

  it("trims surrounding whitespace", () => {
    expect(normalizeEmail("  alice@example.com\t\n")).toBe("alice@example.com");
  });

  it("leaves an already normalized address and an empty string unchanged", () => {
    expect(normalizeEmail("alice@example.com")).toBe("alice@example.com");
    expect(normalizeEmail("")).toBe("");
    expect(normalizeEmail("   ")).toBe("");
  });

  it("is idempotent", () => {
    const once = normalizeEmail(" A@B.Co ");
    expect(normalizeEmail(once)).toBe(once);
  });
});

describe("emailEquals", () => {
  it("builds a case-insensitive filter on the normalized address", () => {
    expect(emailEquals("  Alice@X.com ")).toEqual({ equals: "alice@x.com", mode: "insensitive" });
  });
});
