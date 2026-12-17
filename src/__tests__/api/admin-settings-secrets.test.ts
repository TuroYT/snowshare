/**
 * @jest-environment node
 */

jest.mock("next-auth", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth", () => ({ authOptions: {} }));
jest.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: jest.fn() },
    oAuthProvider: { count: jest.fn() },
    settings: { findFirst: jest.fn(), update: jest.fn(), create: jest.fn(), updateMany: jest.fn() },
  },
}));
jest.mock("@/lib/settings", () => ({ invalidateSettingsCache: jest.fn() }));

import { NextRequest } from "next/server";
import { getServerSession } from "next-auth";
import { GET, PATCH } from "@/app/api/admin/settings/route";
import { prisma } from "@/lib/prisma";
import { decryptSettingSecret, encryptSettingSecret } from "@/lib/settings-secrets";

const mockFindFirst = prisma.settings.findFirst as jest.Mock;
const mockUpdate = prisma.settings.update as jest.Mock;

const MASK = "••••••••";

function patch(body: object) {
  return PATCH(
    new NextRequest("http://localhost/api/admin/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  );
}

function stored(extra: object = {}) {
  return {
    id: 1,
    appName: "App",
    anoMaxUpload: 1,
    authMaxUpload: 1,
    anoIpQuota: 1,
    authIpQuota: 1,
    defaultExpirationDays: 30,
    smtpPassword: null,
    s3SecretAccessKey: null,
    captchaSecretKey: null,
    webhookSecret: null,
    ...extra,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  (getServerSession as jest.Mock).mockResolvedValue({ user: { id: "admin" } });
  (prisma.user.findUnique as jest.Mock).mockResolvedValue({ id: "admin", isAdmin: true });
  mockUpdate.mockImplementation(({ data }: { data: object }) =>
    Promise.resolve({ ...stored(), ...data })
  );
});

describe("PATCH /api/admin/settings secrets", () => {
  it("stores new secrets encrypted and masks them in the response", async () => {
    mockFindFirst.mockResolvedValue(stored());

    const res = await patch({
      smtpPassword: "smtp-clear",
      s3SecretAccessKey: "s3-clear",
      captchaSecretKey: "captcha-clear",
      webhookSecret: "hook-clear",
    });
    const body = await res.json();

    const data = mockUpdate.mock.calls[0][0].data;
    expect(decryptSettingSecret("smtpPassword", data.smtpPassword)).toBe("smtp-clear");
    expect(decryptSettingSecret("s3SecretAccessKey", data.s3SecretAccessKey)).toBe("s3-clear");
    expect(decryptSettingSecret("captchaSecretKey", data.captchaSecretKey)).toBe("captcha-clear");
    expect(decryptSettingSecret("webhookSecret", data.webhookSecret)).toBe("hook-clear");
    for (const key of ["smtpPassword", "s3SecretAccessKey", "captchaSecretKey", "webhookSecret"]) {
      expect(data[key]).not.toContain("-clear");
      expect(body.settings[key]).toBe(MASK);
    }
    expect(JSON.stringify(body)).not.toContain("-clear");
  });

  it("keeps the stored (encrypted) value when the mask or nothing is sent", async () => {
    const sealed = encryptSettingSecret("keep-me");
    mockFindFirst.mockResolvedValue(stored({ smtpPassword: sealed, webhookSecret: sealed }));

    await patch({ smtpPassword: MASK });

    const data = mockUpdate.mock.calls[0][0].data;
    expect(data.smtpPassword).toBe(sealed);
    expect(data.webhookSecret).toBe(sealed);
  });

  it("clears a secret when an empty string is sent", async () => {
    mockFindFirst.mockResolvedValue(stored({ smtpPassword: encryptSettingSecret("old") }));

    const res = await patch({ smtpPassword: "" });

    expect(mockUpdate.mock.calls[0][0].data.smtpPassword).toBeNull();
    expect((await res.json()).settings.smtpPassword).toBeNull();
  });

  it("ignores non-string secret values instead of crashing", async () => {
    const sealed = encryptSettingSecret("keep-me");
    mockFindFirst.mockResolvedValue(stored({ smtpPassword: sealed }));

    const res = await patch({ smtpPassword: 12345 });

    expect(res.status).toBe(200);
    expect(mockUpdate.mock.calls[0][0].data.smtpPassword).toBe(sealed);
  });
});

describe("GET /api/admin/settings secrets", () => {
  it("never returns stored secrets, encrypted or not", async () => {
    mockFindFirst.mockResolvedValue(
      stored({ smtpPassword: encryptSettingSecret("a"), webhookSecret: "legacy-plain" })
    );
    (prisma.oAuthProvider.count as jest.Mock).mockResolvedValue(0);

    const res = await GET(new NextRequest("http://localhost/api/admin/settings"));
    const text = JSON.stringify(await res.json());

    expect(text).not.toContain("v2:");
    expect(text).not.toContain("legacy-plain");
    expect(text).toContain(MASK);
  });
});
