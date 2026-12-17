/**
 * @jest-environment node
 */

jest.mock("@/lib/prisma", () => ({
  prisma: { share: { create: jest.fn(), findUnique: jest.fn() } },
}));
jest.mock("@/lib/settings", () => ({ getSettingsCached: jest.fn() }));
jest.mock("@/lib/crypto-link", () => ({
  encrypt: jest.fn((text: string, pw: string) => `enc_${text}_${pw}`),
}));
jest.mock("@/lib/ip-geolocation", () => ({ lookupIpGeolocation: jest.fn() }));
jest.mock("@/lib/security", () => ({
  hashPassword: jest.fn((p: string) => Promise.resolve(`hashed_${p}`)),
  isValidSlug: jest.requireActual("@/lib/security").isValidSlug,
  resolveAnonExpiry: jest.requireActual("@/lib/security").resolveAnonExpiry,
  generateRandomSlug: jest.fn(() => Promise.resolve("random-slug")),
  MAX_ANON_EXPIRY_DAYS: 7,
}));

import { createFileShare, createLinkShare, createPasteShare } from "@/lib/shares";
import { prisma } from "@/lib/prisma";
import { getSettingsCached } from "@/lib/settings";
import { ErrorCode } from "@/lib/api-errors";

const mockCreate = prisma.share.create as jest.Mock;
const mockFindUnique = prisma.share.findUnique as jest.Mock;
const authed = { userId: "u1", isAuthenticated: true, ip: "1.2.3.4" };

const link = (extra: Record<string, unknown> = {}) =>
  createLinkShare({ urlOriginal: "https://example.com", context: authed, ...extra } as never);
const paste = (extra: Record<string, unknown> = {}) =>
  createPasteShare({
    paste: "hello",
    pastelanguage: "PLAINTEXT",
    context: authed,
    ...extra,
  } as never);
const file = (extra: Record<string, unknown> = {}) =>
  createFileShare({ filename: "a.txt", filePath: "a.txt", context: authed, ...extra } as never);

describe("share creation validation", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFindUnique.mockResolvedValue(null);
    mockCreate.mockImplementation(({ data }) => Promise.resolve({ id: "s1", ...data }));
    (getSettingsCached as jest.Mock).mockResolvedValue({
      allowAnonLinkShare: true,
      allowAnonPasteShare: true,
      allowAnonFileShare: true,
    });
  });

  describe.each([
    ["link", link],
    ["paste", paste],
    ["file", file],
  ])("maxViews on a %s share", (_name, create) => {
    it.each([
      [undefined, null],
      [null, null],
      ["", null],
      [1, 1],
      ["5", 5],
      [2147483647, 2147483647],
    ])("stores %p as %p", async (raw, stored) => {
      const result = await create({ maxViews: raw });
      expect(result.errorCode).toBeUndefined();
      expect(mockCreate.mock.calls[0][0].data.maxViews).toBe(stored);
    });

    it.each([0, -1, 1.5, "abc", 2147483648, {}, [3], true])(
      "rejects %p instead of silently creating an unlimited share",
      async (raw) => {
        const result = await create({ maxViews: raw });
        expect(result.errorCode).toBe(ErrorCode.INVALID_MAX_VIEWS);
        expect(mockCreate).not.toHaveBeenCalled();
      }
    );
  });

  describe("non-string fields", () => {
    it("rejects a non-string url", async () => {
      expect((await link({ urlOriginal: { a: 1 } })).errorCode).toBe(ErrorCode.INVALID_URL);
      expect(mockCreate).not.toHaveBeenCalled();
    });

    it.each([123, {}, ["abc"], true])("rejects non-string slug %p", async (slug) => {
      expect((await link({ slug })).errorCode).toBe(ErrorCode.SLUG_INVALID);
      expect((await paste({ slug })).errorCode).toBe(ErrorCode.SLUG_INVALID);
      expect(mockCreate).not.toHaveBeenCalled();
    });

    it.each([123456789, {}, ["secret1"], true])("rejects non-string password %p", async (pw) => {
      expect((await link({ password: pw })).errorCode).toBe(ErrorCode.INVALID_REQUEST);
      expect((await paste({ password: pw })).errorCode).toBe(ErrorCode.INVALID_REQUEST);
      expect(mockCreate).not.toHaveBeenCalled();
    });

    it("rejects a non-string paste and language", async () => {
      expect((await paste({ paste: 42 })).errorCode).toBe(ErrorCode.PASTE_CONTENT_EMPTY);
      expect((await paste({ pastelanguage: 42 })).errorCode).toBe(ErrorCode.PASTE_LANGUAGE_INVALID);
    });
  });

  describe("slug taken concurrently", () => {
    const p2002 = Object.assign(new Error("Unique constraint failed"), { code: "P2002" });

    it.each([
      ["link", link],
      ["paste", paste],
      ["file", file],
    ])("maps a P2002 on %s creation to SLUG_ALREADY_TAKEN", async (_name, create) => {
      mockCreate.mockRejectedValueOnce(p2002);
      const result = await create({ slug: "my-slug" });
      expect(result.errorCode).toBe(ErrorCode.SLUG_ALREADY_TAKEN);
    });

    it("rethrows other database errors", async () => {
      mockCreate.mockRejectedValueOnce(new Error("connection lost"));
      await expect(link()).rejects.toThrow("connection lost");
    });
  });
});
