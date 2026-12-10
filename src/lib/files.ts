import crypto from "node:crypto";
import path from "node:path";

const MAX_BASENAME_LENGTH = 150;
/** Longest extension kept in a storage key (the dot included) */
const MAX_EXTENSION_LENGTH = 32;
/** Common filesystem limit for a single file name, in bytes */
export const MAX_STORAGE_KEY_BYTES = 255;

/** Truncates to at most `maxBytes` UTF-8 bytes without cutting a character in half. */
export function truncateUtf8(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  let bytes = 0;
  let result = "";
  for (const char of value) {
    const charBytes = Buffer.byteLength(char);
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    result += char;
  }
  return result;
}

/**
 * Generate a safe storage key for an uploaded file.
 * Format: {shareId}_{sanitized_basename}{ext}, or {shareId}_{random}_{sanitized_basename}{ext}
 * when `unique` is set (bulk shares may contain several files with the same name).
 * The base name is sanitized (no path separators or special characters) and truncated; the
 * extension is truncated too, and the whole key never exceeds 255 bytes.
 */
export function generateSafeFilename(
  originalName: string,
  shareId: string,
  { unique = false }: { unique?: boolean } = {}
): string {
  const rawExt = path.extname(originalName);
  const prefix = unique ? `${shareId}_${crypto.randomBytes(8).toString("hex")}` : shareId;
  // Room left for "_" + base name + extension
  const budget = Math.max(0, MAX_STORAGE_KEY_BYTES - Buffer.byteLength(prefix) - 1);

  const ext = truncateUtf8(
    rawExt.replace(/[^a-zA-Z0-9.]/g, "_"),
    Math.min(MAX_EXTENSION_LENGTH, budget)
  );
  const baseName = truncateUtf8(
    path.basename(originalName, rawExt).replace(/[^a-zA-Z0-9._-]/g, "_"),
    Math.min(MAX_BASENAME_LENGTH, budget - Buffer.byteLength(ext))
  );
  return `${prefix}_${baseName}${ext}`;
}
