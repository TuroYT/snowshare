/**
 * @jest-environment node
 */

/** Tests for two-factor setup/enable re-authentication (POST /api/user/totp) */

jest.mock("next-auth", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth", () => ({ authOptions: {} }));
jest.mock("@/lib/prisma", () => ({
  prisma: { user: { findUnique: jest.fn(), update: jest.fn() } },
}));
jest.mock("@/lib/settings", () => ({ getSettingsCached: jest.fn(() => Promise.resolve({})) }));
jest.mock("@/lib/security", () => ({
  verifyPassword: jest.fn((p: string, h: string) => Promise.resolve(h === `hashed:${p}`)),
}));
jest.mock("@/lib/i18n-server", () => ({
  detectLocale: jest.fn(() => "en"),
  translate: jest.fn((_l: string, key: string) => key),
}));

import { NextRequest } from "next/server";
import { getServerSession } from "next-auth";
import { POST } from "@/app/api/user/totp/route";
import { prisma } from "@/lib/prisma";
import { __resetAllRateLimits, RATE_LIMITS } from "@/lib/rate-limit";
import { generateTotpSecret, sealTotpSecret, totpCode, totpCounter } from "@/lib/totp";

const mockSession = getServerSession as jest.Mock;
const mockFind = prisma.user.findUnique as jest.Mock;
const mockUpdate = prisma.user.update as jest.Mock;

const SECRET = generateTotpSecret();

const post = (body: object) =>
  POST(
    new NextRequest("http://localhost/api/user/totp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  );

function user(extra: object = {}) {
  return {
    id: "u1",
    email: "a@b.c",
    password: "hashed:secret123",
    totpEnabled: false,
    totpSecret: null,
    totpLastCounter: null,
    ...extra,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  __resetAllRateLimits();
  process.env.NEXTAUTH_SECRET = "test-secret";
  mockSession.mockResolvedValue({ user: { id: "u1" } });
  mockFind.mockResolvedValue(user());
  mockUpdate.mockResolvedValue({});
});

describe("POST /api/user/totp — setup", () => {
  it("refuses without a password", async () => {
    const res = await post({ action: "setup" });
    expect(res.status).toBe(400);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("refuses an empty password", async () => {
    const res = await post({ action: "setup", password: "" });
    expect(res.status).toBe(400);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("refuses a wrong password", async () => {
    const res = await post({ action: "setup", password: "nope" });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBeTruthy();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("returns a secret with the right password", async () => {
    const res = await post({ action: "setup", password: "secret123" });
    expect(res.status).toBe(200);
    expect((await res.json()).secret).toBeTruthy();
    expect(mockUpdate).toHaveBeenCalledTimes(1);
  });

  it("rate limits wrong passwords, even when the next one is right", async () => {
    for (let i = 0; i < RATE_LIMITS.totpVerify.limit; i++) {
      expect((await post({ action: "setup", password: "bad" })).status).toBe(400);
    }
    const res = await post({ action: "setup", password: "secret123" });
    expect(res.status).toBe(429);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("counts concurrent wrong attempts before verifying: at most the limit reach bcrypt", async () => {
    const { verifyPassword } = jest.requireMock("@/lib/security");
    verifyPassword.mockClear();
    verifyPassword.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve(false), 20))
    );
    const results = await Promise.all(
      Array.from({ length: 20 }, () => post({ action: "setup", password: "bad" }))
    );
    expect(verifyPassword).toHaveBeenCalledTimes(RATE_LIMITS.totpVerify.limit);
    expect(results.filter((r) => r.status === 429)).toHaveLength(20 - RATE_LIMITS.totpVerify.limit);
    verifyPassword.mockImplementation((p: string, h: string) =>
      Promise.resolve(h === `hashed:${p}`)
    );
  });

  it("a correct password resets the counter", async () => {
    for (let i = 0; i < RATE_LIMITS.totpVerify.limit - 1; i++) {
      await post({ action: "setup", password: "bad" });
    }
    expect((await post({ action: "setup", password: "secret123" })).status).toBe(200);
    for (let i = 0; i < RATE_LIMITS.totpVerify.limit; i++) {
      expect((await post({ action: "setup", password: "bad" })).status).toBe(400);
    }
  });

  it("still allows the attempt just below the limit", async () => {
    for (let i = 0; i < RATE_LIMITS.totpVerify.limit - 1; i++) {
      await post({ action: "setup", password: "bad" });
    }
    expect((await post({ action: "setup", password: "secret123" })).status).toBe(200);
  });

  it("keeps refusing SSO-only accounts (no password)", async () => {
    mockFind.mockResolvedValue(user({ password: null }));
    expect((await post({ action: "setup", password: "x" })).status).toBe(400);
    expect(mockUpdate).not.toHaveBeenCalled();
  });
});

describe("POST /api/user/totp — enable", () => {
  const pending = () => user({ totpSecret: sealTotpSecret(SECRET), totpEnabled: false });
  const validCode = () => totpCode(SECRET, totpCounter());

  it("refuses a valid code without the password", async () => {
    mockFind.mockResolvedValue(pending());
    const res = await post({ action: "enable", code: validCode() });
    expect(res.status).toBe(400);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("refuses a valid code with a wrong password", async () => {
    mockFind.mockResolvedValue(pending());
    const res = await post({ action: "enable", code: validCode(), password: "nope" });
    expect(res.status).toBe(400);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("enables with the right password and code", async () => {
    mockFind.mockResolvedValue(pending());
    const res = await post({ action: "enable", code: validCode(), password: "secret123" });
    expect(res.status).toBe(200);
    expect(mockUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ totpEnabled: true }) })
    );
  });

  it("does not ask the password to turn it off (code only)", async () => {
    mockFind.mockResolvedValue(user({ totpSecret: sealTotpSecret(SECRET), totpEnabled: true }));
    const res = await post({ action: "disable", code: validCode() });
    expect(res.status).toBe(200);
  });
});
