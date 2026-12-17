/**
 * @jest-environment node
 */

/**
 * Tests for the email verification API endpoint (GET /api/auth/verify-email)
 */

jest.mock("@/lib/prisma", () => ({
  prisma: {
    verificationToken: {
      findUnique: jest.fn(),
      delete: jest.fn(),
    },
    user: {
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    $queryRaw: jest.fn(),
  },
}));

jest.mock("@/lib/i18n-server", () => ({
  detectLocale: jest.fn(() => "en"),
  translate: jest.fn((_locale: string, key: string) => key),
}));

import { GET } from "@/app/api/auth/verify-email/route";
import { prisma } from "@/lib/prisma";
import { NextRequest } from "next/server";

const mockTokenFindFirst = prisma.verificationToken.findUnique as jest.Mock;
const mockTokenDelete = prisma.verificationToken.delete as jest.Mock;
const mockUserFindUnique = prisma.user.findUnique as jest.Mock;
const mockQueryRaw = prisma.$queryRaw as jest.Mock;
const mockUserUpdate = prisma.user.update as jest.Mock;

function makeRequest(params: Record<string, string>): NextRequest {
  const url = new URL("http://localhost/api/auth/verify-email");
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  return {
    url: url.toString(),
    headers: { get: jest.fn().mockReturnValue(null) },
  } as unknown as NextRequest;
}

const FUTURE = new Date(Date.now() + 60 * 60 * 1000); // 1 hour from now
const PAST = new Date(Date.now() - 60 * 60 * 1000); // 1 hour ago

describe("GET /api/auth/verify-email", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockTokenDelete.mockResolvedValue({});
    mockUserUpdate.mockResolvedValue({});
    mockQueryRaw.mockResolvedValue([]);
  });

  describe("parameter validation", () => {
    it("should return 400 when token is missing", async () => {
      const req = makeRequest({ email: "user@example.com" });
      const response = await GET(req);

      expect(response.status).toBe(400);
    });

    it("should return 400 when email is missing", async () => {
      const req = makeRequest({ token: "some-token" });
      const response = await GET(req);

      expect(response.status).toBe(400);
    });

    it("should return 400 when both token and email are missing", async () => {
      const req = makeRequest({});
      const response = await GET(req);

      expect(response.status).toBe(400);
    });
  });

  describe("token validation", () => {
    it("should return 400 when token is not found in the database", async () => {
      mockTokenFindFirst.mockResolvedValue(null);

      const req = makeRequest({ token: "nonexistent-token", email: "user@example.com" });
      const response = await GET(req);

      expect(response.status).toBe(400);
      expect(mockUserUpdate).not.toHaveBeenCalled();
    });

    it("should return 400 and delete the token when token is expired", async () => {
      mockTokenFindFirst.mockResolvedValue({
        identifier: "email-verify:user@example.com",
        token: "expired-token",
        expires: PAST,
      });

      const req = makeRequest({ token: "expired-token", email: "user@example.com" });
      const response = await GET(req);

      expect(response.status).toBe(400);
      expect(mockTokenDelete).toHaveBeenCalled();
      expect(mockUserUpdate).not.toHaveBeenCalled();
    });
  });

  describe("successful verification", () => {
    beforeEach(() => {
      mockTokenFindFirst.mockResolvedValue({
        identifier: "email-verify:user@example.com",
        token: "valid-token",
        expires: FUTURE,
      });
      mockUserFindUnique.mockResolvedValue({ id: "user-1", email: "user@example.com" });
    });

    it("should return 200 and mark the user as verified", async () => {
      const req = makeRequest({ token: "valid-token", email: "user@example.com" });
      const response = await GET(req);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.success).toBe(true);
      expect(mockUserUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "user-1" },
          data: expect.objectContaining({ emailVerified: expect.any(Date) }),
        })
      );
    });

    it("should delete the token after successful verification (one-time use)", async () => {
      const req = makeRequest({ token: "valid-token", email: "user@example.com" });
      await GET(req);

      expect(mockTokenDelete).toHaveBeenCalledWith({
        where: {
          identifier_token: {
            identifier: "email-verify:user@example.com",
            token: "valid-token",
          },
        },
      });
    });

    it("should look up the token using the correct identifier prefix", async () => {
      const req = makeRequest({ token: "valid-token", email: "user@example.com" });
      await GET(req);

      expect(mockTokenFindFirst).toHaveBeenCalledWith({
        where: {
          identifier_token: {
            identifier: "email-verify:user@example.com",
            token: "valid-token",
          },
        },
      });
    });

    it("should return 404 when user is not found for a valid token", async () => {
      mockUserFindUnique.mockResolvedValue(null);

      const req = makeRequest({ token: "valid-token", email: "user@example.com" });
      const response = await GET(req);

      expect(response.status).toBe(404);
      expect(mockUserUpdate).not.toHaveBeenCalled();
    });
  });

  describe("error handling", () => {
    it("should return 500 on unexpected database error", async () => {
      mockTokenFindFirst.mockRejectedValue(new Error("DB failure"));

      const req = makeRequest({ token: "valid-token", email: "user@example.com" });
      const response = await GET(req);

      expect(response.status).toBe(500);
    });
  });
});

describe("GET /api/auth/verify-email: e-mail case", () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockTokenDelete.mockResolvedValue({});
    mockUserUpdate.mockResolvedValue({});
    mockQueryRaw.mockResolvedValue([]);
  });

  it("looks the token and the account up by the exact address of the link, then updates by id", async () => {
    mockTokenFindFirst.mockResolvedValueOnce({ expires: FUTURE });
    mockUserFindUnique.mockResolvedValueOnce({ id: "user-1", email: "User@Example.com" });
    const response = await GET(makeRequest({ token: "t", email: "User@Example.com" }));

    expect(response.status).toBe(200);
    expect(mockTokenFindFirst.mock.calls[0][0].where.identifier_token.identifier).toBe(
      "email-verify:User@Example.com"
    );
    expect(mockUserFindUnique.mock.calls[0][0].where).toEqual({ email: "User@Example.com" });
    expect(mockUserUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "user-1" } })
    );
  });

  it("verifies a legacy account found by a single lower() match", async () => {
    mockTokenFindFirst.mockResolvedValueOnce({ expires: FUTURE });
    mockUserFindUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "user-1", email: "uSER@Example.com" });
    mockQueryRaw.mockResolvedValueOnce([{ id: "user-1" }]);
    const response = await GET(makeRequest({ token: "t", email: "User@Example.com" }));

    expect(response.status).toBe(200);
    expect(mockUserUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "user-1" } })
    );
  });

  it("does not verify an account whose address differs from the token's", async () => {
    mockTokenFindFirst.mockResolvedValueOnce({ expires: FUTURE });
    mockUserFindUnique.mockResolvedValueOnce({ id: "user-2", email: "other@example.com" });
    const response = await GET(makeRequest({ token: "t", email: "user@example.com" }));

    expect(response.status).toBe(404);
    expect(mockUserUpdate).not.toHaveBeenCalled();
  });

  it("does not fall back to the lowercase form of the address for the token", async () => {
    mockTokenFindFirst.mockResolvedValueOnce(null);
    const response = await GET(makeRequest({ token: "t", email: "User@Example.com" }));

    expect(response.status).toBe(400);
    expect(mockTokenFindFirst).toHaveBeenCalledTimes(1);
    expect(mockUserUpdate).not.toHaveBeenCalled();
  });

  it("does not look twice when the address is already lowercase", async () => {
    mockTokenFindFirst.mockResolvedValueOnce(null);
    const response = await GET(makeRequest({ token: "t", email: "user@example.com" }));

    expect(response.status).toBe(400);
    expect(mockTokenFindFirst).toHaveBeenCalledTimes(1);
  });

  describe("BOB@x.com and bob@x.com are two accounts", () => {
    beforeEach(() => {
      const tokens: Record<string, true> = {
        "email-verify:BOB@x.com|tokenU2": true,
        "email-verify:bob@x.com|tokenU3": true,
      };
      const users: Record<string, { id: string; email: string }> = {
        "BOB@x.com": { id: "u2", email: "BOB@x.com" },
        "bob@x.com": { id: "u3", email: "bob@x.com" },
      };
      mockTokenFindFirst.mockImplementation(
        async ({
          where,
        }: {
          where: { identifier_token: { identifier: string; token: string } };
        }) =>
          tokens[`${where.identifier_token.identifier}|${where.identifier_token.token}`]
            ? { expires: FUTURE }
            : null
      );
      mockUserFindUnique.mockImplementation(
        async ({ where }: { where: { email?: string } }) => users[where.email ?? ""] ?? null
      );
    });

    it("a token verifies only its own account", async () => {
      expect((await GET(makeRequest({ token: "tokenU2", email: "BOB@x.com" }))).status).toBe(200);
      expect(mockUserUpdate.mock.calls.map((c) => c[0].where)).toEqual([{ id: "u2" }]);

      mockUserUpdate.mockClear();
      expect((await GET(makeRequest({ token: "tokenU3", email: "bob@x.com" }))).status).toBe(200);
      expect(mockUserUpdate.mock.calls.map((c) => c[0].where)).toEqual([{ id: "u3" }]);
    });

    it("a token does not work with the other account's address", async () => {
      expect((await GET(makeRequest({ token: "tokenU2", email: "bob@x.com" }))).status).toBe(400);
      expect((await GET(makeRequest({ token: "tokenU3", email: "BOB@x.com" }))).status).toBe(400);
      expect(mockUserUpdate).not.toHaveBeenCalled();
    });
  });
});
