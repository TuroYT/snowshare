import { decrypt, encrypt } from "@/lib/crypto-link";

/** Settings columns that hold secrets: stored encrypted with NEXTAUTH_SECRET, never sent to clients. */
export const SETTINGS_SECRET_FIELDS = [
  "smtpPassword",
  "s3SecretAccessKey",
  "captchaSecretKey",
  "webhookSecret",
] as const;

export type SettingsSecretField = (typeof SETTINGS_SECRET_FIELDS)[number];

// Output of encrypt(): `v2:salt:iv:tag:ciphertext`, every part base64.
const ENCRYPTED_PATTERN =
  /^v2:[A-Za-z0-9+/]+={0,2}:[A-Za-z0-9+/]+={0,2}:[A-Za-z0-9+/]+={0,2}:[A-Za-z0-9+/]*={0,2}$/;

/** True when the value is in the encrypted format. Anything else is legacy plaintext. */
export function isEncryptedSecret(value: string): boolean {
  return ENCRYPTED_PATTERN.test(value);
}

function getSecretKey(): string {
  const key = process.env.NEXTAUTH_SECRET;
  if (!key) throw new Error("NEXTAUTH_SECRET is required to encrypt settings secrets");
  return key;
}

/** Encrypts a secret for storage. Empty values are stored as null. */
export function encryptSettingSecret(value: string | null | undefined): string | null {
  if (!value) return null;
  return encrypt(value, getSecretKey());
}

// Key derivation is slow (PBKDF2), so decrypted values are memoized per stored value.
const decryptedMemo = new Map<string, string>();
const MEMO_MAX_ENTRIES = 32;

/** Returns the clear value of a stored secret, or null when it cannot be decrypted. */
export function decryptSettingSecret(field: string, stored: string | null): string | null {
  if (!stored) return null;
  if (!isEncryptedSecret(stored)) return stored; // legacy plaintext, upgraded lazily
  const memoized = decryptedMemo.get(stored);
  if (memoized !== undefined) return memoized;
  try {
    const clear = decrypt(stored, getSecretKey());
    if (decryptedMemo.size >= MEMO_MAX_ENTRIES) decryptedMemo.clear();
    decryptedMemo.set(stored, clear);
    return clear;
  } catch (error) {
    console.error(
      `Settings: cannot decrypt ${field} (NEXTAUTH_SECRET changed or value corrupted), treating it as unset:`,
      error instanceof Error ? error.name : "unknown"
    );
    return null;
  }
}

/** Copy of a Settings row (or a partial select of it) with secret fields decrypted. Server use only. */
export function decryptSettingsSecrets<
  T extends Partial<Record<SettingsSecretField, string | null>>,
>(row: T): T {
  const result = { ...row };
  for (const field of SETTINGS_SECRET_FIELDS) {
    if (field in result) {
      (result as Record<string, unknown>)[field] = decryptSettingSecret(
        field,
        (row[field] as string | null | undefined) ?? null
      );
    }
  }
  return result;
}
