/**
 * @jest-environment node
 */

import {
  SETTINGS_SECRET_FIELDS,
  decryptSettingSecret,
  decryptSettingsSecrets,
  encryptSettingSecret,
  isEncryptedSecret,
} from "@/lib/settings-secrets";
import { encrypt } from "@/lib/crypto-link";

describe("settings secrets", () => {
  const originalSecret = process.env.NEXTAUTH_SECRET;
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    process.env.NEXTAUTH_SECRET = "test-nextauth-secret";
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    process.env.NEXTAUTH_SECRET = originalSecret;
    errorSpy.mockRestore();
  });

  it("covers every secret column of the Settings model", () => {
    expect([...SETTINGS_SECRET_FIELDS].sort()).toEqual(
      ["captchaSecretKey", "s3SecretAccessKey", "smtpPassword", "webhookSecret"].sort()
    );
  });

  it("round-trips a secret and never stores it in clear", () => {
    const sealed = encryptSettingSecret("hunter2")!;
    expect(sealed).not.toContain("hunter2");
    expect(isEncryptedSecret(sealed)).toBe(true);
    expect(decryptSettingSecret("smtpPassword", sealed)).toBe("hunter2");
  });

  it("stores empty values as null", () => {
    expect(encryptSettingSecret("")).toBeNull();
    expect(encryptSettingSecret(null)).toBeNull();
    expect(encryptSettingSecret(undefined)).toBeNull();
  });

  it("uses a fresh salt and IV each time", () => {
    expect(encryptSettingSecret("same")).not.toBe(encryptSettingSecret("same"));
  });

  it("refuses to encrypt without NEXTAUTH_SECRET", () => {
    delete process.env.NEXTAUTH_SECRET;
    expect(() => encryptSettingSecret("x")).toThrow("NEXTAUTH_SECRET");
  });

  it("uses legacy plaintext as is", () => {
    expect(decryptSettingSecret("smtpPassword", "plain-password")).toBe("plain-password");
    expect(decryptSettingSecret("smtpPassword", "v2:looks:almost:encrypted")).toBe(
      "v2:looks:almost:encrypted"
    );
    expect(isEncryptedSecret("v2:a:b:c")).toBe(false);
    expect(isEncryptedSecret("")).toBe(false);
  });

  it("returns null for empty values", () => {
    expect(decryptSettingSecret("smtpPassword", null)).toBeNull();
    expect(decryptSettingSecret("smtpPassword", "")).toBeNull();
  });

  it("treats the secret as unset and logs when NEXTAUTH_SECRET changed", () => {
    const sealed = encrypt("old-value", "another-secret");
    expect(decryptSettingSecret("webhookSecret", sealed)).toBeNull();
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0][0]).toContain("webhookSecret");
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("old-value");
  });

  it("treats a corrupted ciphertext as unset", () => {
    const sealed = encryptSettingSecret("value")!;
    const parts = sealed.split(":");
    parts[4] = Buffer.from("garbage-bytes").toString("base64");
    expect(decryptSettingSecret("smtpPassword", parts.join(":"))).toBeNull();
    expect(errorSpy).toHaveBeenCalled();
  });

  it("decrypts a full row and leaves other fields alone", () => {
    const row = {
      appName: "App",
      smtpPassword: encryptSettingSecret("a"),
      s3SecretAccessKey: "legacy",
      captchaSecretKey: null,
      webhookSecret: encrypt("w", "other-key"),
    };
    expect(decryptSettingsSecrets(row)).toEqual({
      appName: "App",
      smtpPassword: "a",
      s3SecretAccessKey: "legacy",
      captchaSecretKey: null,
      webhookSecret: null,
    });
  });

  it("decrypts a partial select without adding fields", () => {
    const row = { smtpHost: "h", smtpPassword: encryptSettingSecret("p") };
    const result = decryptSettingsSecrets(row);
    expect(result).toEqual({ smtpHost: "h", smtpPassword: "p" });
    expect(result).not.toHaveProperty("webhookSecret");
  });
});
