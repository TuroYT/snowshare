/** Largest value of a PostgreSQL INTEGER (INT4) column, the type of Share.maxViews */
export const MAX_VIEWS_LIMIT = 2147483647;

export type ParsedMaxViews = { valid: true; value: number | null } | { valid: false };

/**
 * One parser for every way a view limit enters the app (JSON API, multipart fields, tus metadata).
 *
 * - null, undefined, "" (or only spaces): no limit
 * - a positive integer, or a string of digits, up to the INT4 maximum: that limit
 * - anything else (0, negatives, decimals, "abc", "5abc", "1e3", too large, objects): invalid,
 *   so callers can answer 400 instead of silently creating an unlimited share
 */
export function parseMaxViews(raw: unknown): ParsedMaxViews {
  if (raw === undefined || raw === null) return { valid: true, value: null };

  let value: number;
  if (typeof raw === "number") {
    value = raw;
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") return { valid: true, value: null };
    if (!/^\d+$/.test(trimmed)) return { valid: false };
    value = Number(trimmed);
  } else {
    return { valid: false };
  }

  if (!Number.isInteger(value) || value < 1 || value > MAX_VIEWS_LIMIT) return { valid: false };
  return { valid: true, value };
}
