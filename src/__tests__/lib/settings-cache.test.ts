/**
 * @jest-environment node
 */

jest.mock("@/lib/prisma", () => ({
  prisma: {
    settings: {
      findFirst: jest.fn(),
      upsert: jest.fn(),
      updateMany: jest.fn(),
    },
  },
}));

import { prisma } from "@/lib/prisma";
import { encryptSettingSecret } from "@/lib/settings-secrets";
import { getOrCreateSettings, getSettingsCached, invalidateSettingsCache } from "@/lib/settings";

const mockFindFirst = prisma.settings.findFirst as jest.Mock;
const mockUpsert = prisma.settings.upsert as jest.Mock;
const mockUpdateMany = prisma.settings.updateMany as jest.Mock;

describe("getSettingsCached", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useRealTimers();
    mockFindFirst.mockResolvedValue({ id: 1, appName: "SnowShare" });
  });

  it("queries the database once and serves later reads from memory", async () => {
    await getSettingsCached();
    await getSettingsCached();
    await getSettingsCached();

    expect(mockFindFirst).toHaveBeenCalledTimes(1);
  });

  it("deduplicates concurrent reads", async () => {
    const results = await Promise.all([getSettingsCached(), getSettingsCached()]);

    expect(mockFindFirst).toHaveBeenCalledTimes(1);
    expect(results[0]).toBe(results[1]);
  });

  it("reloads after invalidation", async () => {
    await getSettingsCached();
    mockFindFirst.mockResolvedValue({ id: 1, appName: "Renamed" });

    invalidateSettingsCache();
    const settings = await getSettingsCached();

    expect(mockFindFirst).toHaveBeenCalledTimes(2);
    expect(settings?.appName).toBe("Renamed");
  });

  it("reloads once the TTL has elapsed", async () => {
    jest.useFakeTimers();
    await getSettingsCached();

    jest.advanceTimersByTime(31 * 1000);
    await getSettingsCached();

    expect(mockFindFirst).toHaveBeenCalledTimes(2);
  });

  it("does not cache failures", async () => {
    mockFindFirst.mockRejectedValueOnce(new Error("db down"));

    await expect(getSettingsCached()).rejects.toThrow("db down");
    await expect(getSettingsCached()).resolves.toEqual({ id: 1, appName: "SnowShare" });
  });
});

describe("getOrCreateSettings", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("creates the settings row with database defaults when missing", async () => {
    mockFindFirst.mockResolvedValue(null);
    mockUpsert.mockResolvedValue({ id: 1 });

    const settings = await getOrCreateSettings();

    expect(settings).toEqual({ id: 1 });
    expect(mockUpsert).toHaveBeenCalledWith({
      where: { id: 1 },
      update: {},
      create: { id: 1 },
    });
  });
});

describe("getSettingsCached: invalidation race", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    invalidateSettingsCache();
  });

  it("does not cache a read that started before an invalidation", async () => {
    let resolveOld!: (v: unknown) => void;
    mockFindFirst.mockReturnValueOnce(new Promise((r) => (resolveOld = r)));
    const oldRead = getSettingsCached();

    // A write happens while the old read is still in flight
    invalidateSettingsCache();
    resolveOld({ id: 1, appName: "Old" });
    await expect(oldRead).resolves.toMatchObject({ appName: "Old" });

    mockFindFirst.mockResolvedValueOnce({ id: 1, appName: "New" });
    const fresh = await getSettingsCached();

    expect(fresh?.appName).toBe("New");
    expect(mockFindFirst).toHaveBeenCalledTimes(2);
  });

  it("keeps the newer cached value when the older read finishes last", async () => {
    let resolveOld!: (v: unknown) => void;
    mockFindFirst.mockReturnValueOnce(new Promise((r) => (resolveOld = r)));
    const oldRead = getSettingsCached();

    invalidateSettingsCache();
    mockFindFirst.mockResolvedValueOnce({ id: 1, appName: "New" });
    await getSettingsCached();

    resolveOld({ id: 1, appName: "Old" });
    await oldRead;

    const settings = await getSettingsCached();
    expect(settings?.appName).toBe("New");
    expect(mockFindFirst).toHaveBeenCalledTimes(2);
  });

  it("does not wipe a newer cache entry when an older read fails", async () => {
    let rejectOld!: (e: Error) => void;
    mockFindFirst.mockReturnValueOnce(new Promise((_, rej) => (rejectOld = rej)));
    const oldRead = getSettingsCached();

    invalidateSettingsCache();
    mockFindFirst.mockResolvedValueOnce({ id: 1, appName: "New" });
    await getSettingsCached();

    rejectOld(new Error("db down"));
    await expect(oldRead).rejects.toThrow("db down");

    await getSettingsCached();
    expect(mockFindFirst).toHaveBeenCalledTimes(2);
  });
});

describe("getSettingsCached: secrets at rest", () => {
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    invalidateSettingsCache();
    mockUpdateMany.mockResolvedValue({ count: 1 });
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => errorSpy.mockRestore());

  it("hands decrypted secrets to server code", async () => {
    mockFindFirst.mockResolvedValue({
      id: 1,
      smtpPassword: encryptSettingSecret("smtp-pass"),
      webhookSecret: encryptSettingSecret("hook"),
      s3SecretAccessKey: null,
      captchaSecretKey: null,
    });

    const settings = await getSettingsCached();

    expect(settings).toMatchObject({ smtpPassword: "smtp-pass", webhookSecret: "hook" });
    expect(mockUpdateMany).not.toHaveBeenCalled();
  });

  it("uses legacy plaintext as is and encrypts it once, matching the exact old value", async () => {
    mockFindFirst.mockResolvedValue({
      id: 1,
      smtpPassword: "legacy-pass",
      s3SecretAccessKey: encryptSettingSecret("already"),
      captchaSecretKey: "",
      webhookSecret: null,
    });

    const settings = await getSettingsCached();

    expect(settings).toMatchObject({ smtpPassword: "legacy-pass", s3SecretAccessKey: "already" });
    expect(mockUpdateMany).toHaveBeenCalledTimes(1);
    const arg = mockUpdateMany.mock.calls[0][0];
    expect(arg.where).toEqual({ id: 1, smtpPassword: "legacy-pass" });
    expect(arg.data.smtpPassword).not.toContain("legacy-pass");
    expect(arg.data.smtpPassword.startsWith("v2:")).toBe(true);
  });

  it("is idempotent: an upgraded row triggers no further write", async () => {
    mockFindFirst.mockResolvedValue({ id: 1, smtpPassword: encryptSettingSecret("x") });
    await getSettingsCached();
    invalidateSettingsCache();
    await getSettingsCached();
    expect(mockUpdateMany).not.toHaveBeenCalled();
  });

  it("still serves settings when the upgrade write fails", async () => {
    mockUpdateMany.mockRejectedValue(new Error("db read-only"));
    mockFindFirst.mockResolvedValue({ id: 1, smtpPassword: "legacy-pass" });

    await expect(getSettingsCached()).resolves.toMatchObject({ smtpPassword: "legacy-pass" });
    expect(errorSpy).toHaveBeenCalled();
  });

  it("never logs the plaintext secret when the upgrade write fails", async () => {
    const prismaLikeError = Object.assign(
      new Error('Invalid invocation: where: { smtpPassword: "legacy-pass" }'),
      { code: "P2002", meta: { args: "legacy-pass" } }
    );
    mockUpdateMany.mockRejectedValue(prismaLikeError);
    mockFindFirst.mockResolvedValue({ id: 1, smtpPassword: "legacy-pass" });

    await getSettingsCached();

    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("legacy-pass");
    expect(String(errorSpy.mock.calls[0][0])).toContain("smtpPassword");
    expect(String(errorSpy.mock.calls[0][0])).toContain("P2002");
    expect(errorSpy.mock.calls[0]).toHaveLength(1);
  });

  it("treats an undecryptable secret as unset instead of throwing", async () => {
    mockFindFirst.mockResolvedValue({
      id: 1,
      appName: "App",
      smtpPassword: "v2:YWJj:YWJj:YWJj:YWJj",
    });

    await expect(getSettingsCached()).resolves.toMatchObject({
      appName: "App",
      smtpPassword: null,
    });
    expect(errorSpy).toHaveBeenCalled();
  });
});
