/**
 * @jest-environment node
 */

import {
  consumeRateLimit,
  getRemainingEvents,
  getRetryAfter,
  recordRateLimitHit,
  refundRateLimitHit,
  resetRateLimit,
  RATE_LIMITS,
  __resetAllRateLimits,
  __setMaxEntries,
} from "@/lib/rate-limit";

describe("rate limiter", () => {
  beforeEach(() => {
    jest.useRealTimers();
  });

  it("allows events until the limit, then reports a retry delay", () => {
    const { limit } = RATE_LIMITS.sharePassword;
    for (let i = 0; i < limit; i++) {
      expect(getRetryAfter("sharePassword", "ip:share")).toBe(0);
      recordRateLimitHit("sharePassword", "ip:share");
    }
    expect(getRetryAfter("sharePassword", "ip:share")).toBeGreaterThan(0);
  });

  it("keeps keys and scopes independent", () => {
    for (let i = 0; i < RATE_LIMITS.login.limit; i++) recordRateLimitHit("login", "a");

    expect(getRetryAfter("login", "a")).toBeGreaterThan(0);
    expect(getRetryAfter("login", "b")).toBe(0);
    expect(getRetryAfter("register", "a")).toBe(0);
  });

  it("resets a key", () => {
    for (let i = 0; i < RATE_LIMITS.login.limit; i++) recordRateLimitHit("login", "k");
    resetRateLimit("login", "k");

    expect(getRetryAfter("login", "k")).toBe(0);
  });

  it("frees the key once the window has elapsed", () => {
    jest.useFakeTimers();
    for (let i = 0; i < RATE_LIMITS.apiKey.limit; i++) recordRateLimitHit("apiKey", "ip");
    expect(getRetryAfter("apiKey", "ip")).toBeGreaterThan(0);

    jest.advanceTimersByTime(RATE_LIMITS.apiKey.windowMs + 1);

    expect(getRetryAfter("apiKey", "ip")).toBe(0);
  });

  it("consumeRateLimit counts the event and refuses past the limit", () => {
    const { limit } = RATE_LIMITS.register;
    for (let i = 0; i < limit; i++) expect(consumeRateLimit("register", "ip")).toBe(0);
    expect(consumeRateLimit("register", "ip")).toBeGreaterThan(0);
  });
});

describe("refundRateLimitHit", () => {
  beforeEach(() => resetRateLimit("login", "refund"));

  it("gives back one counted event", () => {
    for (let i = 0; i < RATE_LIMITS.login.limit; i++) recordRateLimitHit("login", "refund");
    expect(getRetryAfter("login", "refund")).toBeGreaterThan(0);
    refundRateLimitHit("login", "refund");
    expect(getRetryAfter("login", "refund")).toBe(0);
  });

  it("does nothing for an unknown key and never goes below zero", () => {
    refundRateLimitHit("login", "refund");
    recordRateLimitHit("login", "refund");
    refundRateLimitHit("login", "refund");
    refundRateLimitHit("login", "refund");
    expect(getRemainingEvents("login", "refund")).toBe(RATE_LIMITS.login.limit);
  });
});

describe("rate limiter eviction when the store is full", () => {
  beforeEach(() => {
    jest.useRealTimers();
    __resetAllRateLimits();
    __setMaxEntries(5);
  });
  afterEach(() => {
    __setMaxEntries();
    __resetAllRateLimits();
  });

  const block = (key: string) => {
    for (let i = 0; i < RATE_LIMITS.apiKey.limit; i++) recordRateLimitHit("apiKey", key);
  };

  it("keeps a blocked key when a flood of new keys arrives", () => {
    block("attacker"); // oldest insertion
    for (let i = 0; i < 100; i++) recordRateLimitHit("apiKey", `flood-${i}`);

    expect(getRetryAfter("apiKey", "attacker")).toBeGreaterThan(0);
  });

  it("evicts a non-blocked key when exactly full and a new key arrives", () => {
    block("attacker");
    for (let i = 0; i < 4; i++) recordRateLimitHit("apiKey", `k${i}`); // now at the bound (5)
    recordRateLimitHit("apiKey", "new");

    expect(getRetryAfter("apiKey", "attacker")).toBeGreaterThan(0);
    expect(getRemainingEvents("apiKey", "new")).toBe(RATE_LIMITS.apiKey.limit - 1);
    expect(getRemainingEvents("apiKey", "k0")).toBe(RATE_LIMITS.apiKey.limit); // evicted
  });

  it("does not evict anything one below the bound", () => {
    block("attacker");
    for (let i = 0; i < 3; i++) recordRateLimitHit("apiKey", `k${i}`); // 4 entries
    recordRateLimitHit("apiKey", "new"); // reaches 5

    expect(getRemainingEvents("apiKey", "k0")).toBe(RATE_LIMITS.apiKey.limit - 1);
  });

  it("still bounds memory when every entry is blocked", () => {
    for (let i = 0; i < 8; i++) block(`b${i}`);
    recordRateLimitHit("apiKey", "new");

    expect(getRemainingEvents("apiKey", "new")).toBe(RATE_LIMITS.apiKey.limit - 1);
    let blocked = 0;
    for (let i = 0; i < 8; i++) if (getRetryAfter("apiKey", `b${i}`) > 0) blocked++;
    expect(blocked).toBeLessThanOrEqual(4);
  });

  it("drops expired entries before touching blocked ones", () => {
    jest.useFakeTimers();
    for (let i = 0; i < 4; i++) recordRateLimitHit("apiKey", `old${i}`);
    jest.advanceTimersByTime(RATE_LIMITS.apiKey.windowMs - 1000);
    block("attacker");
    jest.advanceTimersByTime(2000); // the old ones expired, the blocked one did not
    recordRateLimitHit("apiKey", "new");

    expect(getRetryAfter("apiKey", "attacker")).toBeGreaterThan(0);
  });
});
