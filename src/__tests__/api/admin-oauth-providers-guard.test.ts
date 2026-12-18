/**
 * @jest-environment node
 */

jest.mock("next-auth", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth", () => ({
  getAuthOptions: jest.fn().mockResolvedValue({}),
  invalidateProvidersCache: jest.fn(),
}));
jest.mock("@/lib/crypto-link", () => ({ encrypt: jest.fn((v: string) => `enc:${v}`) }));
jest.mock("@/lib/i18n-server", () => ({
  detectLocale: jest.fn(() => "en"),
  translate: jest.fn((_l: string, key: string) => key),
}));

const tx = {
  oAuthProvider: { findUnique: jest.fn(), count: jest.fn(), upsert: jest.fn() },
  settings: { findFirst: jest.fn() },
};
jest.mock("@/lib/prisma", () => ({
  prisma: { user: { findUnique: jest.fn() }, $transaction: jest.fn() },
}));

import { POST } from "@/app/api/admin/oauth-providers/route";
import { getServerSession } from "next-auth";
import { invalidateProvidersCache } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { NextRequest } from "next/server";

function post(body: object) {
  return new NextRequest("http://localhost/api/admin/oauth-providers", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "github", displayName: "GitHub", clientId: "id", ...body }),
  });
}

describe("POST /api/admin/oauth-providers last-login-method guard", () => {
  beforeEach(() => {
    jest.resetAllMocks();
    process.env.NEXTAUTH_SECRET = "secret";
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: "a" } });
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({ isAdmin: true });
    (prisma.$transaction as jest.Mock).mockImplementation((fn) => fn(tx));
    tx.oAuthProvider.findUnique.mockResolvedValue({ enabled: true });
    tx.oAuthProvider.count.mockResolvedValue(0);
    tx.settings.findFirst.mockResolvedValue({ disableCredentialsLogin: true });
    tx.oAuthProvider.upsert.mockImplementation(async ({ create }) => ({ id: "p", ...create }));
  });

  it("refuses to disable the last enabled provider when password login is off", async () => {
    const res = await POST(post({ enabled: false }));
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("LAST_LOGIN_METHOD");
    expect(tx.oAuthProvider.upsert).not.toHaveBeenCalled();
    expect(invalidateProvidersCache).not.toHaveBeenCalled();
    expect(tx.oAuthProvider.count).toHaveBeenCalledWith({
      where: { enabled: true, name: { not: "github" } },
    });
  });

  it("allows it when another provider stays enabled (exact limit)", async () => {
    tx.oAuthProvider.count.mockResolvedValue(1);
    const res = await POST(post({ enabled: false }));
    expect(res.status).toBe(200);
    expect(invalidateProvidersCache).toHaveBeenCalledTimes(1);
  });

  it("allows it while password login is still enabled", async () => {
    tx.settings.findFirst.mockResolvedValue({ disableCredentialsLogin: false });
    const res = await POST(post({ enabled: false }));
    expect(res.status).toBe(200);
  });

  it("allows it when no settings row exists yet", async () => {
    tx.settings.findFirst.mockResolvedValue(null);
    const res = await POST(post({ enabled: false }));
    expect(res.status).toBe(200);
  });

  it("does not block saving a provider that is already disabled", async () => {
    tx.oAuthProvider.findUnique.mockResolvedValue({ enabled: false });
    const res = await POST(post({ enabled: false }));
    expect(res.status).toBe(200);
  });

  it("does not block creating a new disabled provider", async () => {
    tx.oAuthProvider.findUnique.mockResolvedValue(null);
    const res = await POST(post({ enabled: false }));
    expect(res.status).toBe(200);
  });

  it("does not block edits that keep the provider enabled, and drops the cache", async () => {
    const res = await POST(post({ enabled: true }));
    expect(res.status).toBe(200);
    expect(tx.oAuthProvider.findUnique).not.toHaveBeenCalled();
    expect(invalidateProvidersCache).toHaveBeenCalledTimes(1);
  });

  it("uses a serializable transaction", async () => {
    await POST(post({ enabled: true }));
    expect((prisma.$transaction as jest.Mock).mock.calls[0][1]).toMatchObject({
      isolationLevel: "Serializable",
    });
  });
});
