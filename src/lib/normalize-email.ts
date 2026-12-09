/** E-mail addresses are stored lowercase and trimmed, so "Alice@x.com" and "alice@x.com" are one account. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Prisma filter that matches an address whatever its case. Rows created before addresses were
 * normalized may still hold uppercase letters, so lookups must not rely on an exact match.
 */
export function emailEquals(email: string) {
  return { equals: normalizeEmail(email), mode: "insensitive" as const };
}
