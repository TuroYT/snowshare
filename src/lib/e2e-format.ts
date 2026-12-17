/**
 * Wire format of end-to-end encrypted shares, shared by the server (validation) and the
 * browser (encryption). The server never sees the key: it only checks that what it stores
 * looks like ciphertext, so a client cannot opt into E2E and still send plaintext by mistake.
 *
 * Text values (paste content, file names, notes) are stored as
 * `e2e1.<base64url IV (12 bytes)>.<base64url AES-256-GCM ciphertext + tag>`.
 *
 * This module is also loaded by server.js through tsx: keep it free of `@/` imports.
 */

export const E2E_TEXT_PREFIX = "e2e1.";

/** Upper bound for encrypted metadata (file name, relative path, note). */
export const E2E_META_MAX_LENGTH = 8192;

/**
 * Budget for the encrypted metadata of one upload request (e2eMeta + e2eFileMeta). tus sends
 * them base64-encoded in the Upload-Metadata header, and Node refuses requests whose headers
 * (cookies included) exceed 16 KiB: the browser checks this before uploading.
 */
export const E2E_UPLOAD_META_BUDGET = E2E_META_MAX_LENGTH;

/** Length of the encrypted text of a plaintext of `bytes` UTF-8 bytes. */
export function e2eTextLength(bytes: number): number {
  return E2E_TEXT_PREFIX.length + IV_LENGTH + 1 + Math.ceil(((bytes + TAG_BYTES) * 4) / 3);
}

// 12-byte IV = 16 base64url characters; the AES-GCM tag alone is 16 bytes = 22 characters
const IV_LENGTH = 16;
const TAG_BYTES = 16;
const MIN_CIPHERTEXT_LENGTH = 22;
// No quantifier over the whole ciphertext: a regex like /^…{22,}$/ overflows the stack on
// strings of several million characters (large pastes)
const NOT_BASE64URL = /[^A-Za-z0-9_-]/;

/** Whether a value has the shape of an encrypted text, within the given length. */
export function isE2eText(value: unknown, maxLength: number): value is string {
  if (typeof value !== "string" || value.length > maxLength) return false;
  if (!value.startsWith(E2E_TEXT_PREFIX)) return false;
  const ivEnd = E2E_TEXT_PREFIX.length + IV_LENGTH;
  if (value[ivEnd] !== ".") return false;
  const iv = value.slice(E2E_TEXT_PREFIX.length, ivEnd);
  const ciphertext = value.slice(ivEnd + 1);
  return (
    !NOT_BASE64URL.test(iv) &&
    ciphertext.length >= MIN_CIPHERTEXT_LENGTH &&
    !NOT_BASE64URL.test(ciphertext)
  );
}

/**
 * Longest encrypted paste accepted. The server cannot see the plaintext, so it bounds the
 * ciphertext: the plaintext limit counts UTF-16 code units, a code unit takes at most 3 bytes
 * in UTF-8, base64 adds a third, plus the JSON wrapper, IV and tag. The browser checks the
 * plaintext limit itself, and refuses the rare texts whose JSON escaping (control characters,
 * up to 6 bytes each) would go past this bound.
 */
export function maxE2ePasteLength(maxPasteSize: number): number {
  return Math.ceil(((maxPasteSize * 3 + 1024) * 4) / 3) + 64;
}

/** Truthy flag as sent in tus metadata or JSON bodies ("1", "true" or true). */
export function parseE2eFlag(value: unknown): boolean {
  return value === true || value === "1" || value === "true";
}
