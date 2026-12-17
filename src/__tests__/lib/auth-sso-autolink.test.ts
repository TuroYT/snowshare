/**
 * @jest-environment node
 */

type MockPrisma = {
  settings: { findFirst: jest.Mock };
  user: { findUnique: jest.Mock; update: jest.Mock; updateMany: jest.Mock };
  account: { create: jest.Mock; findFirst: jest.Mock };
  verificationToken: { findFirst: jest.Mock; delete: jest.Mock };
  oAuthProvider: { findMany: jest.Mock; findUnique: jest.Mock };
  $transaction: jest.Mock;
  $queryRaw: jest.Mock;
};

const mockPrisma: MockPrisma = {
  settings: { findFirst: jest.fn() },
  user: { findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  account: { create: jest.fn(), findFirst: jest.fn() },
  verificationToken: { findFirst: jest.fn(), delete: jest.fn() },
  oAuthProvider: { findMany: jest.fn(), findUnique: jest.fn() },
  $queryRaw: jest.fn().mockResolvedValue([]),
  $transaction: jest.fn((fn: (tx: MockPrisma) => Promise<unknown>) => fn(mockPrisma)),
};

jest.mock("@/lib/prisma", () => ({
  prisma: mockPrisma,
}));

jest.mock("@/lib/providers", () => ({
  providerMap: {},
}));

const mockCookieStore = { get: jest.fn() };
jest.mock("next/headers", () => ({
  cookies: jest.fn(async () => mockCookieStore),
}));

import { prisma } from "@/lib/prisma";
import { getAuthOptions } from "@/lib/auth";

const mockUser = { email: "user@example.com", id: "u1", name: "Test" };
const mockAccount = {
  provider: "azure-ad",
  type: "oauth" as const,
  providerAccountId: "aad-123",
  refresh_token: undefined,
  access_token: "tok",
  expires_at: undefined,
  token_type: "Bearer",
  scope: "openid",
  id_token: undefined,
  session_state: undefined,
};

describe("SSO e-mail case", () => {
  const signInWith = async (email: string) => {
    const options = await getAuthOptions();
    return options.callbacks!.signIn!({
      user: { ...mockUser, email },
      account: mockAccount,
      profile: undefined,
      email: undefined,
      credentials: undefined,
    });
  };
  const linked = {
    id: "u1",
    email: "user@example.com",
    accounts: [{ provider: "azure-ad", providerAccountId: "aad-123" }],
  };

  beforeEach(() => {
    jest.clearAllMocks();
    (prisma.settings.findFirst as jest.Mock).mockResolvedValue({ allowSignin: true });
    (prisma.oAuthProvider.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.oAuthProvider.findUnique as jest.Mock).mockResolvedValue({ tenantId: "common" });
    (prisma.user.findUnique as jest.Mock).mockReset().mockResolvedValue(null);
    (prisma.$queryRaw as jest.Mock).mockReset().mockResolvedValue([]);
  });

  it("tries the address as typed first, then the normalized one", async () => {
    (prisma.user.findUnique as jest.Mock).mockResolvedValueOnce(null).mockResolvedValueOnce(linked);
    expect(await signInWith("User@Example.COM")).toBe(true);
    expect((prisma.user.findUnique as jest.Mock).mock.calls.map((c) => c[0].where)).toEqual([
      { email: "User@Example.COM" },
      { email: "user@example.com" },
    ]);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it("falls back to a single lower() match for a legacy mixed-case row", async () => {
    (prisma.$queryRaw as jest.Mock).mockResolvedValueOnce([{ id: "u1" }]);
    (prisma.user.findUnique as jest.Mock)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...linked, email: "User@Example.com" });
    expect(await signInWith("USER@example.com")).toBe(true);
    expect((prisma.user.findUnique as jest.Mock).mock.calls[2][0].where).toEqual({ id: "u1" });
  });

  it("never matches an address with wildcard characters", async () => {
    await signInWith("%@example.com");
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
    expect(prisma.$queryRaw).not.toHaveBeenCalled();

    // "_" is a legal address character: bound as a value, matched by equality only
    await signInWith("_ser@example.com");
    expect((prisma.user.findUnique as jest.Mock).mock.calls[0][0].where).toEqual({
      email: "_ser@example.com",
    });
    expect((prisma.$queryRaw as jest.Mock).mock.calls[0].slice(1)).toEqual(["_ser@example.com"]);
  });

  it("creates new SSO users with a lowercase address", async () => {
    (prisma as unknown as { user: { create: jest.Mock } }).user.create = jest
      .fn()
      .mockResolvedValue({ id: "n1", email: "new@example.com", emailVerified: null });
    const options = await getAuthOptions();
    await options.adapter!.createUser!({
      email: "New@Example.COM",
      emailVerified: null,
      name: "New",
    } as never);

    const data = (prisma.user as unknown as { create: jest.Mock }).create.mock.calls[0][0].data;
    expect(data.email).toBe("new@example.com");
  });

  it("finds an existing user through the adapter, trying the typed address first", async () => {
    (prisma.user.findUnique as jest.Mock).mockResolvedValueOnce(null).mockResolvedValueOnce({
      id: "u1",
      email: "legacy@x.com",
    });
    const options = await getAuthOptions();
    const found = await options.adapter!.getUserByEmail!("Legacy@X.com");

    expect(found).toMatchObject({ id: "u1" });
    expect((prisma.user.findUnique as jest.Mock).mock.calls.map((c) => c[0].where)).toEqual([
      { email: "Legacy@X.com" },
      { email: "legacy@x.com" },
    ]);
  });

  it("returns each of two case-variant accounts for its own address", async () => {
    const rows: Record<string, { id: string; email: string }> = {
      "BOB@x.com": { id: "u2", email: "BOB@x.com" },
      "bob@x.com": { id: "u3", email: "bob@x.com" },
    };
    (prisma.user.findUnique as jest.Mock).mockImplementation(
      async ({ where }: { where: { email?: string } }) => rows[where.email ?? ""] ?? null
    );
    const options = await getAuthOptions();
    expect(await options.adapter!.getUserByEmail!("BOB@x.com")).toMatchObject({ id: "u2" });
    expect(await options.adapter!.getUserByEmail!("bob@x.com")).toMatchObject({ id: "u3" });
  });
});

describe("signIn callback - SSO auto-link", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (prisma.settings.findFirst as jest.Mock).mockResolvedValue({
      allowSignin: true,
    });
    (prisma.user.findUnique as jest.Mock).mockResolvedValue(null);
    (prisma.account.create as jest.Mock).mockResolvedValue({});
    (prisma.account.findFirst as jest.Mock).mockResolvedValue(null);
    (prisma.user.update as jest.Mock).mockResolvedValue({});
    (prisma.verificationToken.findFirst as jest.Mock).mockResolvedValue(null);
    (prisma.oAuthProvider.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.oAuthProvider.findUnique as jest.Mock).mockResolvedValue({ tenantId: "common" });
  });

  it("auto-links account and resets flag when ssoAutoLink is true", async () => {
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({
      id: "u1",
      email: "user@example.com",
      ssoAutoLink: true,
      accounts: [],
    });

    const options = await getAuthOptions();
    const signIn = options.callbacks!.signIn!;
    const result = await signIn({
      user: mockUser,
      account: mockAccount,
      profile: undefined,
      email: undefined,
      credentials: undefined,
    });

    expect(result).toBe(true);
    expect(prisma.$transaction).toHaveBeenCalled();
    expect(prisma.account.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ userId: "u1", provider: "azure-ad" }),
      })
    );
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: "u1" },
      data: { ssoAutoLink: false },
    });
  });

  it("links ssoAutoLink user even when sign-up (allowSignin) is disabled", async () => {
    (prisma.settings.findFirst as jest.Mock).mockResolvedValue({
      allowSignin: false,
    });
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({
      id: "u1",
      email: "user@example.com",
      ssoAutoLink: true,
      accounts: [],
    });

    const options = await getAuthOptions();
    const signIn = options.callbacks!.signIn!;
    const result = await signIn({
      user: mockUser,
      account: mockAccount,
      profile: undefined,
      email: undefined,
      credentials: undefined,
    });

    expect(result).toBe(true);
    expect(prisma.account.create).toHaveBeenCalled();
  });

  it("blocks SSO login when user exists, no ssoAutoLink, and no link token", async () => {
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({
      id: "u1",
      email: "user@example.com",
      ssoAutoLink: false,
      accounts: [],
    });
    (prisma.verificationToken.findFirst as jest.Mock).mockResolvedValue(null);

    const options = await getAuthOptions();
    const signIn = options.callbacks!.signIn!;
    const result = await signIn({
      user: mockUser,
      account: mockAccount,
      profile: undefined,
      email: undefined,
      credentials: undefined,
    });

    expect(result).toBe("/auth/signin?error=OAuthAccountNotLinked");
  });

  it("allows SSO login when account already linked regardless of ssoAutoLink", async () => {
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({
      id: "u1",
      email: "user@example.com",
      ssoAutoLink: false,
      accounts: [{ provider: "azure-ad", providerAccountId: "aad-123" }],
    });

    const options = await getAuthOptions();
    const signIn = options.callbacks!.signIn!;
    const result = await signIn({
      user: mockUser,
      account: mockAccount,
      profile: undefined,
      email: undefined,
      credentials: undefined,
    });

    expect(result).toBe(true);
    expect(prisma.account.create).not.toHaveBeenCalled();
  });

  it("handles race condition: P2002 unique constraint, account already linked — allows sign-in and resets flag", async () => {
    (prisma.user.findUnique as jest.Mock)
      .mockResolvedValueOnce({
        // Initial lookup: user has ssoAutoLink=true, no linked account yet
        id: "u1",
        email: "user@example.com",
        ssoAutoLink: true,
        accounts: [],
      })
      .mockResolvedValueOnce({
        // Re-check after P2002: flag still set (concurrent request hasn't reset it)
        ssoAutoLink: true,
      });
    // Concurrent request already created the account link
    (prisma.account.findFirst as jest.Mock).mockResolvedValue({
      provider: "azure-ad",
      providerAccountId: "aad-123",
    });

    const p2002Error = Object.assign(new Error("Unique constraint failed"), {
      code: "P2002",
    });
    (prisma.$transaction as jest.Mock).mockRejectedValue(p2002Error);

    const options = await getAuthOptions();
    const signIn = options.callbacks!.signIn!;
    const result = await signIn({
      user: mockUser,
      account: mockAccount,
      profile: undefined,
      email: undefined,
      credentials: undefined,
    });

    expect(result).toBe(true);
    // Flag should be reset since concurrent request left it true
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: "u1" },
      data: { ssoAutoLink: false },
    });
  });

  it("handles race condition: P2002 unique constraint, account not linked — returns false", async () => {
    (prisma.user.findUnique as jest.Mock).mockResolvedValueOnce({
      id: "u1",
      email: "user@example.com",
      ssoAutoLink: true,
      accounts: [],
    });
    // No matching linked account found after P2002
    (prisma.account.findFirst as jest.Mock).mockResolvedValue(null);

    const p2002Error = Object.assign(new Error("Unique constraint failed"), {
      code: "P2002",
    });
    (prisma.$transaction as jest.Mock).mockRejectedValue(p2002Error);

    const options = await getAuthOptions();
    const signIn = options.callbacks!.signIn!;
    const result = await signIn({
      user: mockUser,
      account: mockAccount,
      profile: undefined,
      email: undefined,
      credentials: undefined,
    });

    expect(result).toBe(false);
  });

  it("refuses to create a new SSO user when sign-up is disabled", async () => {
    (prisma.settings.findFirst as jest.Mock).mockResolvedValue({ allowSignin: false });

    const options = await getAuthOptions();
    const result = await options.callbacks!.signIn!({
      user: mockUser,
      account: mockAccount,
      profile: undefined,
      email: undefined,
      credentials: undefined,
    });

    expect(result).toBe("/auth/signin?error=OAuthSigninDisabled");
  });

  describe("verified provider email", () => {
    const idToken = (claims: Record<string, unknown>) =>
      `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;

    beforeEach(() => {
      // Passwordless account whose email was proven (verification link or a vouching provider)
      (prisma.user.findUnique as jest.Mock).mockResolvedValue({
        id: "u1",
        email: "user@example.com",
        password: null,
        emailVerified: new Date("2026-01-01"),
        ssoAutoLink: false,
        accounts: [],
      });
      (prisma.$transaction as jest.Mock).mockImplementation(
        (fn: (tx: MockPrisma) => Promise<unknown>) => fn(mockPrisma)
      );
      mockCookieStore.get.mockReturnValue(undefined);
    });

    async function runSignIn(
      account: typeof mockAccount | Record<string, unknown>,
      profile?: object
    ) {
      const options = await getAuthOptions();
      return options.callbacks!.signIn!({
        user: mockUser,
        account: account as typeof mockAccount,
        profile: profile as never,
        email: undefined,
        credentials: undefined,
      });
    }

    it("auto-links a Google account whose email is verified", async () => {
      const result = await runSignIn(
        { ...mockAccount, provider: "google", providerAccountId: "g-1" },
        { email: "user@example.com", email_verified: true }
      );

      expect(result).toBe(true);
      expect(prisma.account.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ userId: "u1", provider: "google" }),
        })
      );
    });

    it("does not auto-link to an account that has a password (pre-account takeover)", async () => {
      (prisma.user.findUnique as jest.Mock).mockResolvedValue({
        id: "u1",
        email: "user@example.com",
        password: "$2a$12$hash",
        emailVerified: new Date("2026-01-01"),
        ssoAutoLink: false,
        accounts: [],
      });

      const result = await runSignIn(
        { ...mockAccount, provider: "google", providerAccountId: "g-1" },
        { email: "user@example.com", email_verified: true }
      );

      expect(result).toBe("/auth/signin?error=OAuthAccountNotLinked");
      expect(prisma.account.create).not.toHaveBeenCalled();
    });

    it("does not auto-link to a passwordless account whose email was never proven", async () => {
      (prisma.user.findUnique as jest.Mock).mockResolvedValue({
        id: "u1",
        email: "user@example.com",
        password: null,
        emailVerified: null,
        ssoAutoLink: false,
        accounts: [],
      });

      const result = await runSignIn(
        { ...mockAccount, provider: "google", providerAccountId: "g-1" },
        { email: "user@example.com", email_verified: true }
      );

      expect(result).toBe("/auth/signin?error=OAuthAccountNotLinked");
      expect(prisma.account.create).not.toHaveBeenCalled();
    });

    it("does not auto-link a verified email when sign-up (allowSignin) is disabled", async () => {
      (prisma.settings.findFirst as jest.Mock).mockResolvedValue({ allowSignin: false });

      const result = await runSignIn(
        { ...mockAccount, provider: "google", providerAccountId: "g-1" },
        { email: "user@example.com", email_verified: true }
      );

      expect(result).toBe("/auth/signin?error=OAuthAccountNotLinked");
      expect(prisma.account.create).not.toHaveBeenCalled();
    });

    it("does not auto-link a Google account whose email is not verified", async () => {
      const result = await runSignIn(
        { ...mockAccount, provider: "google", providerAccountId: "g-1" },
        { email: "user@example.com", email_verified: false }
      );

      expect(result).toBe("/auth/signin?error=OAuthAccountNotLinked");
      expect(prisma.account.create).not.toHaveBeenCalled();
    });

    it("auto-links an Entra ID account on a single-tenant configuration", async () => {
      (prisma.oAuthProvider.findUnique as jest.Mock).mockResolvedValue({
        tenantId: "11111111-2222-3333-4444-555555555555",
      });

      const result = await runSignIn({
        ...mockAccount,
        id_token: idToken({ email: "User@Example.com" }),
      });

      expect(result).toBe(true);
      expect(prisma.account.create).toHaveBeenCalled();
    });

    it("does not auto-link a multi-tenant Entra ID account without xms_edov", async () => {
      const result = await runSignIn({
        ...mockAccount,
        id_token: idToken({ email: "user@example.com" }),
      });

      expect(result).toBe("/auth/signin?error=OAuthAccountNotLinked");
      expect(prisma.account.create).not.toHaveBeenCalled();
    });

    it("auto-links a multi-tenant Entra ID account with xms_edov", async () => {
      const result = await runSignIn({
        ...mockAccount,
        id_token: idToken({ email: "user@example.com", xms_edov: true }),
      });

      expect(result).toBe(true);
    });
  });

  describe("explicit account link token", () => {
    const linkToken = { identifier: "account-link:user@example.com:azure-ad", token: "tok-1" };

    beforeEach(() => {
      (prisma.user.findUnique as jest.Mock).mockResolvedValue({
        id: "u1",
        email: "user@example.com",
        ssoAutoLink: false,
        accounts: [],
      });
      // Earlier tests override the transaction mock; run callbacks against the mock client
      (prisma.$transaction as jest.Mock).mockImplementation(
        (fn: (tx: MockPrisma) => Promise<unknown>) => fn(mockPrisma)
      );
    });

    async function runSignIn() {
      const options = await getAuthOptions();
      return options.callbacks!.signIn!({
        user: mockUser,
        account: mockAccount,
        profile: undefined,
        email: undefined,
        credentials: undefined,
      });
    }

    it("refuses to link when the browser has no link cookie", async () => {
      mockCookieStore.get.mockReturnValue(undefined);
      (prisma.verificationToken.findFirst as jest.Mock).mockResolvedValue(linkToken);

      expect(await runSignIn()).toBe("/auth/signin?error=OAuthAccountNotLinked");
      expect(prisma.account.create).not.toHaveBeenCalled();
    });

    it("links the account even when sign-up (allowSignin) is disabled", async () => {
      (prisma.settings.findFirst as jest.Mock).mockResolvedValue({ allowSignin: false });
      mockCookieStore.get.mockReturnValue({ value: "tok-1" });
      (prisma.verificationToken.findFirst as jest.Mock).mockResolvedValue(linkToken);

      expect(await runSignIn()).toBe(true);
      expect(prisma.account.create).toHaveBeenCalled();
    });

    it("looks the token up by the cookie value and links the account", async () => {
      mockCookieStore.get.mockReturnValue({ value: "tok-1" });
      (prisma.verificationToken.findFirst as jest.Mock).mockResolvedValue(linkToken);

      expect(await runSignIn()).toBe(true);
      expect((prisma.verificationToken.findFirst as jest.Mock).mock.calls[0][0].where.token).toBe(
        "tok-1"
      );
      expect(prisma.account.create).toHaveBeenCalled();
      expect(prisma.verificationToken.delete).toHaveBeenCalled();
    });
  });
});

describe("signIn event - provider-verified email", () => {
  const googleAccount = { ...mockAccount, provider: "google", providerAccountId: "g-1" };

  beforeEach(() => {
    jest.clearAllMocks();
    (prisma.settings.findFirst as jest.Mock).mockResolvedValue({ allowSignin: true });
    (prisma.oAuthProvider.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.user.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
  });

  async function runEvent(user: object, account: object | null, profile?: object) {
    const options = await getAuthOptions();
    await options.events!.signIn!({
      user: user as never,
      account: account as never,
      profile: profile as never,
      isNewUser: true,
    });
  }

  it("records the email as verified when the provider vouches for it", async () => {
    await runEvent({ id: "u1", email: "user@example.com", emailVerified: null }, googleAccount, {
      email: "user@example.com",
      email_verified: true,
    });

    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: "u1", email: "user@example.com", emailVerified: null },
      data: { emailVerified: expect.any(Date) },
    });
  });

  it("leaves the email unverified when the provider does not vouch for it", async () => {
    await runEvent({ id: "u1", email: "user@example.com", emailVerified: null }, googleAccount, {
      email: "user@example.com",
      email_verified: false,
    });

    expect(prisma.user.updateMany).not.toHaveBeenCalled();
  });

  it("ignores credentials sign-ins", async () => {
    await runEvent(
      { id: "u1", email: "user@example.com", emailVerified: null },
      { provider: "credentials", type: "credentials", providerAccountId: "u1" }
    );

    expect(prisma.user.updateMany).not.toHaveBeenCalled();
  });
});
