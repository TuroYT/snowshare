import { NextRequest, NextResponse } from "next/server";
import { apiError, ErrorCode, type ApiErrorResponse } from "@/lib/api-errors";

/**
 * In-memory fixed-window rate limiter.
 *
 * State lives in the Node.js process (single-instance deployments). The store is kept on
 * globalThis so every bundle/module instance in the process shares the same counters, and is
 * bounded so a flood of distinct keys (e.g. spoofed IPs) cannot grow memory without limit.
 */

export interface RateLimitRule {
  /** Maximum number of counted events per window */
  limit: number;
  /** Window length in milliseconds */
  windowMs: number;
}

export const RATE_LIMITS = {
  /** Wrong passwords on a single password-protected share, per IP */
  sharePassword: { limit: 10, windowMs: 5 * 60 * 1000 },
  /** Failed credential logins, per IP + email */
  login: { limit: 10, windowMs: 15 * 60 * 1000 },
  /** Account registrations, per IP */
  register: { limit: 10, windowMs: 60 * 60 * 1000 },
  /** Share notification emails sent, per user */
  sendEmail: { limit: 30, windowMs: 60 * 60 * 1000 },
  /** Invalid API keys presented, per IP */
  apiKey: { limit: 30, windowMs: 60 * 1000 },
  /** Submissions to upload requests, per IP */
  reverseShareUpload: { limit: 30, windowMs: 60 * 60 * 1000 },
  /** Access notification e-mails, per share owner (the per-share hourly throttle is in the DB) */
  accessNotification: { limit: 20, windowMs: 60 * 60 * 1000 },
  /** Password reset requests and reset-page checks, per IP */
  passwordReset: { limit: 10, windowMs: 60 * 60 * 1000 },
  /** Password reset e-mails, per address: one a minute (silent past it, earlier links stay valid) */
  passwordResetEmail: { limit: 1, windowMs: 60 * 1000 },
  /** ...and at most 5 an hour, so the mailbox cannot be flooded (silent as well) */
  passwordResetEmailHourly: { limit: 5, windowMs: 60 * 60 * 1000 },
  /** Wrong two-factor codes when enabling/disabling it, per user */
  totpVerify: { limit: 10, windowMs: 15 * 60 * 1000 },
} satisfies Record<string, RateLimitRule>;

export type RateLimitScope = keyof typeof RATE_LIMITS;

interface Bucket {
  count: number;
  resetAt: number;
}

let maxEntries = 50_000;

const globalForRateLimit = globalThis as unknown as { __snowshareRateLimit?: Map<string, Bucket> };
const store = (globalForRateLimit.__snowshareRateLimit ??= new Map<string, Bucket>());

function getBucket(scope: RateLimitScope, key: string, now: number): Bucket | undefined {
  const id = `${scope}:${key}`;
  const bucket = store.get(id);
  if (bucket && bucket.resetAt <= now) {
    store.delete(id);
    return undefined;
  }
  return bucket;
}

function isBlocked(id: string, bucket: Bucket): boolean {
  const scope = id.slice(0, id.indexOf(":")) as RateLimitScope;
  const rule = RATE_LIMITS[scope];
  return !!rule && bucket.count >= rule.limit;
}

/**
 * Makes room for one more entry. Expired buckets go first, then buckets that are not blocked
 * (oldest first). A blocked bucket is only dropped when nothing else is left, so a flood of
 * new keys cannot push a blocked client out of the store. Room is freed in small batches so a
 * flood does not trigger a full scan on every insert.
 */
function evictIfFull(now: number) {
  if (store.size < maxEntries) return;
  for (const [id, bucket] of store) {
    if (bucket.resetAt <= now) store.delete(id);
  }
  if (store.size < maxEntries) return;

  let excess = store.size - maxEntries + Math.max(1, Math.ceil(maxEntries * 0.01));
  for (const [id, bucket] of store) {
    if (excess <= 0) return;
    if (isBlocked(id, bucket)) continue;
    store.delete(id);
    excess--;
  }
  // Only blocked buckets remain: the memory bound still has to hold
  for (const id of store.keys()) {
    if (excess <= 0) return;
    store.delete(id);
    excess--;
  }
}

/** Seconds until the key may try again, or 0 when not limited. Does not count an event. */
export function getRetryAfter(scope: RateLimitScope, key: string): number {
  const now = Date.now();
  const bucket = getBucket(scope, key, now);
  if (!bucket || bucket.count < RATE_LIMITS[scope].limit) return 0;
  return Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
}

export function getRemainingEvents(scope: RateLimitScope, key: string): number {
  const bucket = getBucket(scope, key, Date.now());
  return Math.max(0, RATE_LIMITS[scope].limit - (bucket?.count ?? 0));
}

export function recordRateLimitHit(scope: RateLimitScope, key: string): void {
  const now = Date.now();
  const bucket = getBucket(scope, key, now);
  if (bucket) {
    bucket.count += 1;
    return;
  }
  evictIfFull(now);
  store.set(`${scope}:${key}`, { count: 1, resetAt: now + RATE_LIMITS[scope].windowMs });
}

/**
 * Gives back one event counted by recordRateLimitHit, for an action that turned out not to
 * have happened (e.g. an e-mail that was never sent).
 */
export function refundRateLimitHit(scope: RateLimitScope, key: string): void {
  const bucket = getBucket(scope, key, Date.now());
  if (!bucket) return;
  if (bucket.count <= 1) store.delete(`${scope}:${key}`);
  else bucket.count -= 1;
}

/**
 * Counts one event and returns the retry delay in seconds when the limit is now exceeded,
 * or 0 when the event is allowed. Use for actions that are limited regardless of outcome.
 */
export function consumeRateLimit(scope: RateLimitScope, key: string): number {
  const retryAfter = getRetryAfter(scope, key);
  if (retryAfter > 0) return retryAfter;
  recordRateLimitHit(scope, key);
  return 0;
}

export function resetRateLimit(scope: RateLimitScope, key: string): void {
  store.delete(`${scope}:${key}`);
}

export function rateLimitResponse(
  request: NextRequest,
  retryAfterSeconds: number
): NextResponse<ApiErrorResponse> {
  const response = apiError(request, ErrorCode.TOO_MANY_REQUESTS, {
    seconds: retryAfterSeconds,
  });
  response.headers.set("Retry-After", String(retryAfterSeconds));
  return response;
}

/** Test helper: overrides the store size bound (pass undefined to restore the default). */
export function __setMaxEntries(max?: number): void {
  maxEntries = max ?? 50_000;
}

/** Test helper: clears every counter. */
export function __resetAllRateLimits(): void {
  store.clear();
}
