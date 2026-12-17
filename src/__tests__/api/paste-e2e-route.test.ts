/**
 * @jest-environment node
 */

jest.mock("@/lib/prisma", () => ({ prisma: { share: { findUnique: jest.fn() } } }));
jest.mock("@/lib/access-log", () => ({ logShareAccess: jest.fn() }));
jest.mock("@/lib/share-access", () => ({
  accessDeniedResponse: jest.fn(
    (_request: unknown, reason: string) => new Response(JSON.stringify({ reason }), { status: 403 })
  ),
  checkShareAvailability: jest.fn(() => null),
  consumeView: jest.fn(() => Promise.resolve(true)),
  verifySharePassword: jest.fn(() => Promise.resolve(null)),
}));
jest.mock("@/lib/i18n-server", () => ({
  detectLocale: jest.fn(() => "en"),
  translate: jest.fn((_locale: string, key: string) => key),
}));

import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { consumeView, verifySharePassword } from "@/lib/share-access";
import { GET, POST } from "@/app/(shares)/p/[slug]/api/route";

const findUnique = prisma.share.findUnique as jest.Mock;
const mockConsumeView = consumeView as jest.Mock;
const mockVerifyPassword = verifySharePassword as jest.Mock;

const CIPHERTEXT = "e2e1." + "A".repeat(16) + "." + "B".repeat(40);
const params = { params: Promise.resolve({ slug: "abc" }) };

function share(overrides: Record<string, unknown> = {}) {
  return {
    id: "s1",
    type: "PASTE",
    paste: CIPHERTEXT,
    pasteEncrypted: false,
    e2e: true,
    pastelanguage: "PLAINTEXT",
    password: null,
    createdAt: new Date("2026-01-01"),
    expiresAt: null,
    slug: "abc",
    ownerId: "u1",
    maxViews: null,
    viewCount: 0,
    ...overrides,
  };
}

const get = (query = "") => GET(new NextRequest(`http://localhost/p/abc/api${query}`), params);
const post = (body: unknown) =>
  POST(
    new NextRequest("http://localhost/p/abc/api", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    params
  );

describe("paste API for end-to-end encrypted pastes", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockConsumeView.mockResolvedValue(true);
    mockVerifyPassword.mockResolvedValue(null);
    findUnique.mockResolvedValue(share());
  });

  describe("GET", () => {
    it("refuses without hasKey and does not count a view", async () => {
      const res = await get();
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: "api.errors.e2e_key_required",
        requiresKey: true,
        e2e: true,
      });
      expect(mockConsumeView).not.toHaveBeenCalled();
    });

    it.each(["?hasKey=0", "?hasKey=true", "?hasKey="])(
      "only accepts hasKey=1 (%s is refused)",
      async (query) => {
        const res = await get(query);
        expect(res.status).toBe(400);
        expect(mockConsumeView).not.toHaveBeenCalled();
      }
    );

    it("serves the stored ciphertext and counts a view with hasKey=1", async () => {
      const res = await get("?hasKey=1");
      expect(res.status).toBe(200);
      const { data } = await res.json();
      expect(data).toMatchObject({
        paste: CIPHERTEXT,
        e2e: true,
        language: "PLAINTEXT",
        slug: "abc",
      });
      expect(mockConsumeView).toHaveBeenCalledWith("s1");
    });

    it("asks for the password before the key for a protected e2e paste", async () => {
      findUnique.mockResolvedValue(share({ password: "hash" }));
      const res = await get();
      expect(res.status).toBe(403);
      expect((await res.json()).requiresPassword).toBe(true);
      expect(mockConsumeView).not.toHaveBeenCalled();
    });

    it("does not require a key for a regular paste", async () => {
      findUnique.mockResolvedValue(share({ e2e: false, paste: "hello" }));
      const res = await get();
      expect(res.status).toBe(200);
      const { data } = await res.json();
      expect(data).toMatchObject({ paste: "hello", e2e: false });
      expect(mockConsumeView).toHaveBeenCalledTimes(1);
    });
  });

  describe("POST (password)", () => {
    beforeEach(() => findUnique.mockResolvedValue(share({ password: "hash" })));

    it("refuses without hasKey after a valid password and does not count a view", async () => {
      const res = await post({ password: "secret" });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ requiresKey: true, e2e: true });
      expect(mockVerifyPassword).toHaveBeenCalledTimes(1);
      expect(mockConsumeView).not.toHaveBeenCalled();
    });

    it.each(["1", "true", 1])(
      "only accepts the boolean hasKey: true (%p is refused)",
      async (v) => {
        const res = await post({ password: "secret", hasKey: v });
        expect(res.status).toBe(400);
        expect(mockConsumeView).not.toHaveBeenCalled();
      }
    );

    it("serves the ciphertext as is (no server decryption) with hasKey: true", async () => {
      const res = await post({ password: "secret", hasKey: true });
      expect(res.status).toBe(200);
      const { data } = await res.json();
      expect(data).toMatchObject({ paste: CIPHERTEXT, e2e: true });
      expect(mockConsumeView).toHaveBeenCalledWith("s1");
    });

    it("checks the password before the key", async () => {
      mockVerifyPassword.mockResolvedValue("wrong_password");
      const res = await post({ password: "bad" });
      expect(res.status).toBe(403);
      expect((await res.json()).requiresKey).toBeUndefined();
      expect(mockConsumeView).not.toHaveBeenCalled();
    });

    it("does not require a key for a regular protected paste", async () => {
      findUnique.mockResolvedValue(share({ password: "hash", e2e: false, paste: "plain" }));
      const res = await post({ password: "secret" });
      expect(res.status).toBe(200);
      expect((await res.json()).data.paste).toBe("plain");
    });
  });
});
