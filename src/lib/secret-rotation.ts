import { decrypt, encrypt } from "@/lib/crypto-link";

/** Settings columns that hold secrets encrypted with NEXTAUTH_SECRET (once they are encrypted at all). */
export const SETTINGS_SECRET_FIELDS = [
  "smtpPassword",
  "s3SecretAccessKey",
  "captchaSecretKey",
  "webhookSecret",
] as const;

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * True when the value has the shape of one produced by crypto-link: `v2:salt:iv:tag:ciphertext`
 * or the legacy `salt:iv:ciphertext` (16-byte salt and IV, base64). Anything else is plaintext.
 */
export function looksEncrypted(value: string): boolean {
  const parts = value.split(":");
  if (parts[0] === "v2" && parts.length === 5) {
    return parts.slice(1, 4).every((part) => BASE64.test(part)) && BASE64.test(parts[4] || "A");
  }
  if (parts.length === 3) {
    const [salt, iv, data] = parts;
    return (
      BASE64.test(salt) &&
      BASE64.test(iv) &&
      BASE64.test(data) &&
      Buffer.from(salt, "base64").length === 16 &&
      Buffer.from(iv, "base64").length === 16
    );
  }
  return false;
}

export type RotateValueResult =
  | { status: "rotated"; value: string }
  | { status: "empty" }
  | { status: "plaintext" }
  | { status: "undecryptable" };

/** Re-encrypts one stored value from the old secret to the new one. Never throws. */
export function rotateValue(
  value: string | null | undefined,
  oldSecret: string,
  newSecret: string
): RotateValueResult {
  if (value === null || value === undefined || value === "") return { status: "empty" };
  if (!looksEncrypted(value)) return { status: "plaintext" };
  try {
    return { status: "rotated", value: encrypt(decrypt(value, oldSecret), newSecret) };
  } catch {
    return { status: "undecryptable" };
  }
}

export interface RotationItem {
  /** "User" | "OAuthProvider" | "Settings" */
  table: string;
  id: string | number;
  field: string;
  value: string | null | undefined;
}

export interface RotationUpdate {
  table: string;
  id: string | number;
  field: string;
  value: string;
}

export interface RotationTableCounts {
  rotated: number;
  plaintext: number;
  empty: number;
  undecryptable: number;
}

export interface RotationPlan {
  /** Writes to apply. Empty when the plan is aborted. */
  updates: RotationUpdate[];
  /** Counts per "Table.field" (no values). */
  counts: Record<string, RotationTableCounts>;
  /** True when a value that looks encrypted failed to decrypt and skipUndecryptable is off. */
  aborted: boolean;
}

/**
 * Decides what to do with every stored secret. Pure: it reads nothing and writes nothing, so a
 * dry run is just a plan that is not applied.
 */
export function planRotation(
  items: RotationItem[],
  oldSecret: string,
  newSecret: string,
  { skipUndecryptable = false }: { skipUndecryptable?: boolean } = {}
): RotationPlan {
  const counts: Record<string, RotationTableCounts> = {};
  const updates: RotationUpdate[] = [];
  let failures = 0;

  for (const item of items) {
    const key = `${item.table}.${item.field}`;
    counts[key] ??= { rotated: 0, plaintext: 0, empty: 0, undecryptable: 0 };
    const result = rotateValue(item.value, oldSecret, newSecret);
    counts[key][result.status]++;
    if (result.status === "rotated") {
      updates.push({ table: item.table, id: item.id, field: item.field, value: result.value });
    } else if (result.status === "undecryptable") {
      failures++;
    }
  }

  const aborted = failures > 0 && !skipUndecryptable;
  return { updates: aborted ? [] : updates, counts, aborted };
}
