import type { Prisma } from "@/generated/prisma";
import { prisma } from "@/lib/prisma";
import { isValidEmail } from "@/lib/constants";

/** E-mail addresses are stored lowercase and trimmed, so "Alice@x.com" and "alice@x.com" are one account. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Ids of the users whose address equals `email` ignoring case. Plain equality on lower(), not
 * ILIKE: "%" and "_" in the input are ordinary characters, never wildcards.
 */
async function findUserIdsByLowerEmail(email: string): Promise<string[]> {
  const rows = await prisma.$queryRaw<
    { id: string }[]
  >`SELECT id FROM "User" WHERE lower(email) = ${normalizeEmail(email)}`;
  return rows.map((row) => row.id);
}

/**
 * Whether another user already holds this address in any case ("email taken" checks). Rows from
 * before addresses were normalized may still hold uppercase letters.
 */
export async function isEmailTaken(email: string, exceptUserId?: string): Promise<boolean> {
  const ids = await findUserIdsByLowerEmail(email);
  return ids.some((id) => id !== exceptUserId);
}

/**
 * Finds the user that an e-mail address designates, for lookups that authenticate or target
 * someone (login, password reset, verification, SSO).
 *
 * 1. exact match on the normalized address, then on the address as typed;
 * 2. otherwise a case-insensitive match (lower() equality), accepted only when exactly one
 *    account matches.
 *
 * Two legacy accounts that differ only by case, with no exact match, are ambiguous: the lookup
 * answers "not found" (like an unknown address) so nobody lands in the wrong account. Input that
 * is not a valid address is never looked up.
 */
export async function findUserByEmail<T extends Prisma.UserDefaultArgs = Record<string, never>>(
  email: string,
  args?: T
): Promise<Prisma.UserGetPayload<T> | null> {
  const typed = email.trim();
  const normalized = normalizeEmail(email);
  if (!isValidEmail(normalized)) return null;
  const base = (args ?? {}) as Prisma.UserDefaultArgs;

  // The address as typed first: a legacy mixed-case account (BOB@x.com) stays reachable even
  // when another account holds the lowercase form (bob@x.com)
  for (const candidate of typed === normalized ? [normalized] : [typed, normalized]) {
    const exact = await prisma.user.findUnique({ ...base, where: { email: candidate } });
    if (exact) return exact as Prisma.UserGetPayload<T>;
  }

  const ids = await findUserIdsByLowerEmail(normalized);
  if (ids.length > 1) {
    console.warn("E-mail lookup is ambiguous: several accounts differ only by case");
    return null;
  }
  if (ids.length === 0) return null;
  const user = await prisma.user.findUnique({ ...base, where: { id: ids[0] } });
  return user as Prisma.UserGetPayload<T> | null;
}
