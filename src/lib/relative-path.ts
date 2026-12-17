import path from "node:path";

/**
 * Relative path helpers for bulk uploads. Dependency-free on purpose: server.js (tus) loads it
 * through tsx next to the Next.js routes.
 */

export function validateFilePath(filePath: string): boolean {
  if (!filePath) return false;
  if (filePath.includes("..")) return false;
  if (filePath.includes("\\")) return false;
  if (path.isAbsolute(filePath)) return false;
  return true;
}

export function normalizeRelativePath(relativePath: string): string {
  return relativePath.replaceAll("\\", "/").replace(/^\/+/, "").replaceAll(/\.\.+/g, ".");
}
