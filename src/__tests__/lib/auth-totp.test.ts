/**
 * @jest-environment node
 */

const mockPrisma = {
  settings: { findFirst: jest.fn() },
  user: { findUnique: jest.fn(), updateMany: jest.fn() },
  $queryRaw: jest.fn(),
  oAuthProvider: { findMany: jest.fn() },
};
jest.mock("@/lib/prisma", () => ({ prisma: mockPrisma }));
jest.mock("@/lib/providers", () => ({ providerMap: {} }));
jest.mock("next/headers", () => ({ cookies: jest.fn(async () => ({ get: jest.fn() })) }));
jest.mock("@/lib/settings", () => ({ getSettingsCached: jest.fn(async () => ({})) }));

import bcrypt from "bcryptjs";
import { getAuthOptions } from "@/lib/auth";
import { getRemainingEvents, resetRateLimit } from "@/lib/rate-limit";
import { sealTotpSecret, totpCode, totpCounter } from "@/lib/totp";

type Authorize = (c: Record<string, string>, req: unknown) => Promise<unknown>;

async function getAuthorize(): Promise<Authorize> {
  const options = await getAuthOptions();
  const provider = options.providers.find((p) => p.id === "credentials") as unknown as {
    options: { authorize: Authorize };
  };
  return provider.options.authorize;
}

const SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
// Header set by server.js: the resolved IP does not depend on TRUSTED_PROXY_COUNT
const req = { headers: { "x-snowshare-client-ip": "10.0.0.1" } };

describe("credentials authorize with TOTP", () => {
  let authorize: Authorize;

  beforeAll(async () => {
    process.env.NEXTAUTH_SECRET = "test-secret";
    mockPrisma.settings.findFirst.mockResolvedValue({ allowSignin: true });
    mockPrisma.oAuthProvider.findMany.mockResolvedValue([]);
    authorize = await getAuthorize();
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    mockPrisma.user.updateMany.mockResolvedValue({ count: 1 });
    resetRateLimit("login", "10.0.0.1:a@b.c");
    mockPrisma.$queryRaw.mockResolvedValue([]);
    mockPrisma.user.findUnique.mockResolvedValue({
      id: "u1",
      email: "a@b.c",
      name: null,
      password: await bcrypt.hash("pw", 4),
      emailVerified: null,
      totpEnabled: true,
      totpSecret: sealTotpSecret(SECRET),
      totpLastCounter: null,
    });
  });

  it("asks for a code after a correct password", async () => {
    await expect(authorize({ email: "a@b.c", password: "pw" }, req)).rejects.toThrow(
      "TotpRequired"
    );
  });

  it("refuses a wrong code", async () => {
    await expect(
      authorize({ email: "a@b.c", password: "pw", totp: "000000" }, req)
    ).rejects.toThrow("TotpInvalid");
  });

  it("signs in with a valid code and records its time step", async () => {
    const code = totpCode(SECRET, totpCounter());
    await expect(authorize({ email: "a@b.c", password: "pw", totp: code }, req)).resolves.toEqual({
      id: "u1",
      email: "a@b.c",
      name: null,
      authenticatedAt: expect.any(Number),
    });
    expect(mockPrisma.user.updateMany).toHaveBeenCalledWith({
      where: {
        id: "u1",
        OR: [{ totpLastCounter: null }, { totpLastCounter: { lt: expect.any(Number) } }],
      },
      data: { totpLastCounter: expect.any(Number) },
    });
  });

  it("refuses a code whose time step was claimed by a concurrent sign-in", async () => {
    mockPrisma.user.updateMany.mockResolvedValueOnce({ count: 0 });
    const code = totpCode(SECRET, totpCounter());
    await expect(authorize({ email: "a@b.c", password: "pw", totp: code }, req)).rejects.toThrow(
      "TotpInvalid"
    );
  });

  it("does not reveal TOTP state on a wrong password", async () => {
    await expect(authorize({ email: "a@b.c", password: "nope" }, req)).resolves.toBeNull();
  });

  it("throttles failed logins per IP resolved by the custom server, not forwarded headers", async () => {
    const serverReq = {
      headers: { "x-snowshare-client-ip": "203.0.113.7", "x-forwarded-for": "10.9.9.9" },
    };
    resetRateLimit("login", "203.0.113.7:a@b.c");

    await expect(authorize({ email: "a@b.c", password: "nope" }, serverReq)).resolves.toBeNull();

    expect(getRemainingEvents("login", "203.0.113.7:a@b.c")).toBe(9);
    expect(getRemainingEvents("login", "10.9.9.9:a@b.c")).toBe(10);
  });

  it("finds the account whatever the case typed, and throttles all cases under one key", async () => {
    resetRateLimit("login", "10.0.0.1:a@b.c");
    await expect(authorize({ email: "  A@B.C ", password: "nope" }, req)).resolves.toBeNull();

    expect(mockPrisma.user.findUnique.mock.calls[0][0].where).toEqual({ email: "A@B.C" });
    expect(getRemainingEvents("login", "10.0.0.1:a@b.c")).toBe(9);
  });
});
