/** True for a Prisma unique constraint violation (P2002), e.g. a slug taken concurrently. */
export function isUniqueConstraintError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "P2002";
}
