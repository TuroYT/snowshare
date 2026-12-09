const mockPrisma = {
  user: { findUnique: jest.fn() },
  $queryRaw: jest.fn(),
};
jest.mock("@/lib/prisma", () => ({ prisma: mockPrisma }));

import { normalizeEmail, findUserByEmail, isEmailTaken } from "@/lib/normalize-email";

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

describe("findUserByEmail", () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    jest.resetAllMocks();
    warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    mockPrisma.user.findUnique.mockResolvedValue(null);
    mockPrisma.$queryRaw.mockResolvedValue([]);
  });

  afterEach(() => warn.mockRestore());

  it("returns the exact match on the trimmed address as typed without any other query", async () => {
    mockPrisma.user.findUnique.mockResolvedValueOnce({ id: "exact" });
    await expect(findUserByEmail("  Alice@X.com ")).resolves.toEqual({ id: "exact" });
    expect(mockPrisma.user.findUnique).toHaveBeenCalledTimes(1);
    expect(mockPrisma.user.findUnique.mock.calls[0][0].where).toEqual({ email: "Alice@X.com" });
    expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
  });

  it("prefers the exact row over another case variant", async () => {
    // lowercase row exists next to "ALICE@x.com": the typed lowercase address wins
    mockPrisma.user.findUnique.mockResolvedValueOnce({ id: "lower" });
    mockPrisma.$queryRaw.mockResolvedValue([{ id: "lower" }, { id: "upper" }]);
    await expect(findUserByEmail("alice@x.com")).resolves.toEqual({ id: "lower" });
    expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
  });

  it("falls back to the normalized address when the typed one is not stored", async () => {
    mockPrisma.user.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "lower" });
    await expect(findUserByEmail("ALICE@x.com")).resolves.toEqual({ id: "lower" });
    expect(mockPrisma.user.findUnique.mock.calls.map((c) => c[0].where)).toEqual([
      { email: "ALICE@x.com" },
      { email: "alice@x.com" },
    ]);
    expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
  });

  it("returns each of two case-variant accounts for its own address", async () => {
    const rows: Record<string, { id: string }> = {
      "BOB@x.com": { id: "u2" },
      "bob@x.com": { id: "u3" },
    };
    mockPrisma.user.findUnique.mockImplementation(
      async ({ where }: { where: { email?: string } }) => rows[where.email ?? ""] ?? null
    );
    await expect(findUserByEmail("BOB@x.com")).resolves.toEqual({ id: "u2" });
    await expect(findUserByEmail("bob@x.com")).resolves.toEqual({ id: "u3" });
    // Neither variant typed: the lowercase row wins; no ambiguity query is needed
    await expect(findUserByEmail("Bob@x.com")).resolves.toEqual({ id: "u3" });
    expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
  });

  it("finds a single case-insensitive candidate by id", async () => {
    mockPrisma.$queryRaw.mockResolvedValueOnce([{ id: "legacy" }]);
    mockPrisma.user.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "legacy" });
    await expect(findUserByEmail("aLiCe@x.com", { select: { id: true } })).resolves.toEqual({
      id: "legacy",
    });
    expect(mockPrisma.user.findUnique.mock.calls[2][0]).toEqual({
      select: { id: true },
      where: { id: "legacy" },
    });
  });

  it("answers not found and warns, without the address, for two candidates and no exact match", async () => {
    mockPrisma.$queryRaw.mockResolvedValueOnce([{ id: "a" }, { id: "b" }]);
    await expect(findUserByEmail("Alice@x.com")).resolves.toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0])).not.toMatch(/alice/i);
  });

  it("uses equality on lower(), never ILIKE or an insensitive filter", async () => {
    mockPrisma.$queryRaw.mockResolvedValueOnce([]);
    await findUserByEmail("john_doe@x.com");
    const [strings, ...values] = mockPrisma.$queryRaw.mock.calls[0];
    const sql = (strings as string[]).join("?");
    expect(sql).toContain("lower(email) = ?");
    expect(sql).not.toMatch(/like/i);
    expect(values).toEqual(["john_doe@x.com"]);
    for (const call of mockPrisma.user.findUnique.mock.calls) {
      expect(JSON.stringify(call[0])).not.toContain("insensitive");
    }
  });

  it.each(["%@corp.com", "%", "john%@corp.com", "", "   ", "not-an-address"])(
    "does not query anything for invalid input %j",
    async (input) => {
      await expect(findUserByEmail(input)).resolves.toBeNull();
      expect(mockPrisma.user.findUnique).not.toHaveBeenCalled();
      expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
    }
  );

  it("passes an underscore address as a bound value, never as a pattern", async () => {
    await findUserByEmail("_@corp.com");
    expect(mockPrisma.user.findUnique.mock.calls[0][0].where).toEqual({ email: "_@corp.com" });
    expect(mockPrisma.$queryRaw.mock.calls[0].slice(1)).toEqual(["_@corp.com"]);
  });

  it("an underscore address only matches itself: the row of another address is not returned", async () => {
    // The DB answers by equality, so "john_doe" does not return "johnXdoe"
    mockPrisma.user.findUnique.mockImplementation(async ({ where }) =>
      where.email === "john_doe@x.com" ? { id: "underscore" } : null
    );
    await expect(findUserByEmail("john_doe@x.com")).resolves.toEqual({ id: "underscore" });
    await expect(findUserByEmail("johnXdoe@x.com")).resolves.toBeNull();
  });
});

describe("isEmailTaken", () => {
  beforeEach(() => jest.resetAllMocks());

  it("is taken when any account holds the address in any case", async () => {
    mockPrisma.$queryRaw.mockResolvedValueOnce([{ id: "legacy" }]);
    await expect(isEmailTaken("Alice@X.com")).resolves.toBe(true);
    const [strings, ...values] = mockPrisma.$queryRaw.mock.calls[0];
    expect((strings as string[]).join("?")).toContain("lower(email) = ?");
    expect(values).toEqual(["alice@x.com"]);
  });

  it("is free when nothing matches", async () => {
    mockPrisma.$queryRaw.mockResolvedValueOnce([]);
    await expect(isEmailTaken("alice@x.com")).resolves.toBe(false);
  });

  it("ignores the user's own row", async () => {
    mockPrisma.$queryRaw.mockResolvedValueOnce([{ id: "me" }]);
    await expect(isEmailTaken("alice@x.com", "me")).resolves.toBe(false);
    mockPrisma.$queryRaw.mockResolvedValueOnce([{ id: "me" }, { id: "other" }]);
    await expect(isEmailTaken("alice@x.com", "me")).resolves.toBe(true);
  });

  it("treats wildcard characters as plain text", async () => {
    mockPrisma.$queryRaw.mockResolvedValueOnce([]);
    await isEmailTaken("%@corp.com");
    const [, ...values] = mockPrisma.$queryRaw.mock.calls[0];
    expect(values).toEqual(["%@corp.com"]);
  });
});
