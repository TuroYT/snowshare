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

import { NextRequest } from "next/server";
import {
  createFileShare,
  createLinkShare,
  createPasteShare,
  getContextFromRequest,
} from "@/lib/shares";
import { prisma } from "@/lib/prisma";
import { getSettingsCached } from "@/lib/settings";
import { generateRandomSlug } from "@/lib/security";
import { MAX_PASTE_SIZE } from "@/lib/constants";
import { maxE2ePasteLength } from "@/lib/e2e-format";
import { ErrorCode } from "@/lib/api-errors";

const mockCreate = prisma.share.create as jest.Mock;
const mockFindUnique = prisma.share.findUnique as jest.Mock;
const mockSettings = getSettingsCached as jest.Mock;

const anon = { userId: null, isAuthenticated: false, ip: "1.2.3.4" };
const authed = { userId: "u1", isAuthenticated: true, ip: "1.2.3.4" };
const inDays = (d: number) => new Date(Date.now() + d * 86400000);

describe("shares service (extra branches)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFindUnique.mockResolvedValue(null);
    mockCreate.mockImplementation(({ data }) => Promise.resolve({ id: "s1", ...data }));
    mockSettings.mockResolvedValue({
      allowAnonLinkShare: true,
      allowAnonPasteShare: true,
      allowAnonFileShare: true,
    });
  });

  describe("getContextFromRequest", () => {
    it("builds an anonymous context", () => {
      const request = new NextRequest("http://localhost/x", {
        headers: { "x-snowshare-client-ip": "9.9.9.9" },
      });
      const ctx = getContextFromRequest(request);
      expect(ctx.userId).toBeNull();
      expect(ctx.isAuthenticated).toBe(false);
      expect(ctx.ip).toBe("9.9.9.9");
    });

    it("builds an authenticated context from a user id", () => {
      const ctx = getContextFromRequest(new NextRequest("http://localhost/x"), "u1");
      expect(ctx.userId).toBe("u1");
      expect(ctx.isAuthenticated).toBe(true);
    });
  });

  describe("shared validation", () => {
    it("rejects an invalid Date as expiration", async () => {
      const r = await createLinkShare({
        urlOriginal: "https://example.com",
        context: authed,
        expiresAt: new Date("invalid"),
      });
      expect(r.errorCode).toBe(ErrorCode.INVALID_REQUEST);
    });

    it("rejects a duplicate slug and an invalid slug", async () => {
      mockFindUnique.mockResolvedValue({ id: "x" });
      const taken = await createFileShare({
        filename: "a",
        filePath: "p",
        context: authed,
        slug: "taken-slug",
      });
      expect(taken.errorCode).toBe(ErrorCode.SLUG_ALREADY_TAKEN);
      const invalid = await createFileShare({
        filename: "a",
        filePath: "p",
        context: authed,
        slug: "!!",
      });
      expect(invalid.errorCode).toBe(ErrorCode.SLUG_INVALID);
    });

    it("treats missing settings as anonymous shares allowed", async () => {
      mockSettings.mockResolvedValue(null);
      const r = await createLinkShare({
        urlOriginal: "https://example.com",
        context: anon,
        expiresAt: inDays(1),
      });
      expect(r.share).toBeDefined();
    });

    it("rejects anonymous expiration that is too far", async () => {
      const r = await createPasteShare({
        paste: "x",
        pastelanguage: "PLAINTEXT",
        context: anon,
        expiresAt: inDays(30),
      });
      expect(r.errorCode).toBe(ErrorCode.EXPIRATION_TOO_FAR);
    });
  });

  describe("createPasteShare", () => {
    it("rejects oversized pastes", async () => {
      const r = await createPasteShare({
        paste: "x".repeat(MAX_PASTE_SIZE + 1),
        pastelanguage: "PLAINTEXT",
        context: authed,
      });
      expect(r.errorCode).toBe(ErrorCode.FILE_TOO_LARGE);
      expect(r.params).toBeDefined();
    });

    it("rejects empty pastes", async () => {
      const r = await createPasteShare({ paste: "", pastelanguage: "PLAINTEXT", context: authed });
      expect(r.errorCode).toBe(ErrorCode.PASTE_CONTENT_EMPTY);
    });

    it("rejects an invalid language", async () => {
      const r = await createPasteShare({ paste: "x", pastelanguage: "", context: authed });
      expect(r.errorCode).toBe(ErrorCode.PASTE_LANGUAGE_INVALID);
    });

    it("blocks anonymous pastes when disabled or without expiration", async () => {
      mockSettings.mockResolvedValue({ allowAnonPasteShare: false });
      const disabled = await createPasteShare({
        paste: "x",
        pastelanguage: "PLAINTEXT",
        context: anon,
        expiresAt: inDays(1),
      });
      expect(disabled.errorCode).toBe(ErrorCode.ANON_PASTE_SHARE_DISABLED);
      mockSettings.mockResolvedValue({ allowAnonPasteShare: true });
      const noExpiry = await createPasteShare({
        paste: "x",
        pastelanguage: "PLAINTEXT",
        context: anon,
      });
      expect(noExpiry.errorCode).toBe(ErrorCode.EXPIRATION_REQUIRED);
    });

    it("creates a password protected paste with a generated slug", async () => {
      const r = await createPasteShare({
        paste: "x",
        pastelanguage: "PLAINTEXT",
        context: authed,
        password: "password123",
        maxViews: 3,
      });
      expect(r.share).toBeDefined();
      expect(generateRandomSlug).toHaveBeenCalled();
      expect(mockCreate.mock.calls[0][0].data).toMatchObject({
        slug: "random-slug",
        password: "hashed_password123",
        maxViews: 3,
        type: "PASTE",
      });
    });
    describe("end-to-end encrypted pastes", () => {
      const e2eText = (bodyLength: number) =>
        "e2e1." + "A".repeat(16) + "." + "B".repeat(bodyLength);
      const e2eParams = { pastelanguage: "PLAINTEXT", context: authed, e2e: true };

      it("stores a valid e2e paste as is with the e2e flag", async () => {
        const paste = e2eText(40);
        const r = await createPasteShare({ ...e2eParams, paste });
        expect(r.share).toBeDefined();
        expect(mockCreate.mock.calls[0][0].data).toMatchObject({
          paste,
          e2e: true,
          pasteEncrypted: false,
          type: "PASTE",
        });
      });

      it.each([
        ["plaintext", "hello world"],
        ["a wrong prefix", "e2e2." + "A".repeat(16) + "." + "B".repeat(40)],
        ["a short IV", "e2e1." + "A".repeat(15) + "." + "B".repeat(40)],
        ["a long IV", "e2e1." + "A".repeat(17) + "." + "B".repeat(40)],
        ["a ciphertext shorter than the GCM tag", e2eText(21)],
        ["non base64url characters", "e2e1." + "A".repeat(16) + "." + "+".repeat(40)],
      ])("rejects %s", async (_label, paste) => {
        const r = await createPasteShare({ ...e2eParams, paste });
        expect(r.errorCode).toBe(ErrorCode.E2E_INVALID_PAYLOAD);
        expect(mockCreate).not.toHaveBeenCalled();
      });

      it("accepts the shortest valid ciphertext (22 characters)", async () => {
        const r = await createPasteShare({ ...e2eParams, paste: e2eText(22) });
        expect(r.share).toBeDefined();
      });

      it("rejects an e2e paste longer than the e2e limit without scanning it", async () => {
        const limit = maxE2ePasteLength(MAX_PASTE_SIZE);
        const r = await createPasteShare({
          ...e2eParams,
          paste: e2eText(limit - "e2e1.".length - 16 - 1 + 1),
        });
        expect(r.errorCode).toBe(ErrorCode.E2E_INVALID_PAYLOAD);
        expect(mockCreate).not.toHaveBeenCalled();
      });

      it("does not return the plaintext size error for an e2e paste", async () => {
        // 2 MB of ciphertext is below the e2e limit: the plaintext check must not apply to it
        const r = await createPasteShare({ ...e2eParams, paste: e2eText(2_000_000) });
        expect(r.share).toBeDefined();
      });

      it("rejects an empty e2e paste as empty content", async () => {
        const r = await createPasteShare({ ...e2eParams, paste: "" });
        expect(r.errorCode).toBe(ErrorCode.PASTE_CONTENT_EMPTY);
      });

      it("keeps the e2e paste as is when a password is set", async () => {
        const paste = e2eText(40);
        const r = await createPasteShare({ ...e2eParams, paste, password: "password123" });
        expect(r.share).toBeDefined();
        const data = mockCreate.mock.calls[0][0].data;
        expect(data.paste).toBe(paste);
        expect(data.pasteEncrypted).toBe(false);
        expect(data.e2e).toBe(true);
        expect(data.password).toBe("hashed_password123");
      });

      it("leaves non e2e behavior unchanged", async () => {
        await createPasteShare({
          paste: "hi",
          pastelanguage: "PLAINTEXT",
          context: authed,
          password: "password123",
        });
        expect(mockCreate.mock.calls[0][0].data).toMatchObject({
          paste: "enc_hi_password123",
          pasteEncrypted: true,
          e2e: false,
        });
        const r = await createPasteShare({
          paste: e2eText(40),
          pastelanguage: "PLAINTEXT",
          context: authed,
        });
        expect(r.share).toBeDefined();
        expect(mockCreate.mock.calls[1][0].data.e2e).toBe(false);
      });
    });
  });

  describe("createFileShare", () => {
    it("creates a file share with a size and generated slug", async () => {
      const r = await createFileShare({
        filename: "a.txt",
        filePath: "id_a.txt",
        size: 123,
        context: authed,
        password: "password123",
        maxViews: 2,
      });
      expect(r.share).toBeDefined();
      expect(mockCreate.mock.calls[0][0].data).toMatchObject({
        filePath: "id_a.txt",
        size: BigInt(123),
        slug: "random-slug",
        type: "FILE",
        password: "hashed_password123",
        maxViews: 2,
        ownerId: "u1",
      });
    });

    it("stores null size and max views when not provided", async () => {
      await createFileShare({
        filename: "a",
        filePath: "p",
        context: authed,
        slug: "my-slug",
      });
      expect(mockCreate.mock.calls[0][0].data).toMatchObject({
        size: null,
        maxViews: null,
        password: null,
        slug: "my-slug",
      });
    });

    it("rejects invalid expiration and password length", async () => {
      const past = await createFileShare({
        filename: "a",
        filePath: "p",
        context: authed,
        expiresAt: new Date(Date.now() - 1000),
      });
      expect(past.errorCode).toBe(ErrorCode.EXPIRATION_IN_PAST);
      const pw = await createFileShare({
        filename: "a",
        filePath: "p",
        context: authed,
        password: "a",
      });
      expect(pw.errorCode).toBe(ErrorCode.PASSWORD_INVALID_LENGTH);
    });

    it("blocks anonymous file shares when disabled", async () => {
      mockSettings.mockResolvedValue({ allowAnonFileShare: false });
      const r = await createFileShare({ filename: "a", filePath: "p", context: anon });
      expect(r.errorCode).toBe(ErrorCode.ANON_FILE_SHARE_DISABLED);
    });

    it("rejects anonymous expiration beyond the maximum", async () => {
      const r = await createFileShare({
        filename: "a",
        filePath: "p",
        context: anon,
        expiresAt: inDays(30),
      });
      expect(r.errorCode).toBe(ErrorCode.EXPIRATION_TOO_FAR);
    });

    it("defaults anonymous shares to the maximum expiry", async () => {
      const r = await createFileShare({ filename: "a", filePath: "p", context: anon });
      expect(r.share).toBeDefined();
      expect(mockCreate.mock.calls[0][0].data.expiresAt).toBeInstanceOf(Date);
    });

    it("accepts anonymous shares with a valid expiration", async () => {
      const expiresAt = inDays(2);
      await createFileShare({ filename: "a", filePath: "p", context: anon, expiresAt });
      expect(mockCreate.mock.calls[0][0].data.expiresAt).toBe(expiresAt);
    });
  });
});
