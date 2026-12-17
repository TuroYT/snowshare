/**
 * @jest-environment node
 */

jest.mock("@/lib/prisma", () => ({ prisma: {} }));
jest.mock("@/lib/storage", () => ({}));
jest.mock("@/lib/settings", () => ({ getSettingsCached: jest.fn() }));
jest.mock("@/lib/ip-geolocation", () => ({ lookupIpGeolocation: jest.fn() }));
jest.mock("@/lib/quota-shared", () => ({ getUploadLimits: jest.fn() }));

import { getUploadLimits } from "@/lib/quota-shared";
import { ErrorCode } from "@/lib/api-errors";
import { UploadError, withIpQuota } from "@/lib/upload-share";

const mockLimits = getUploadLimits as jest.Mock;

/** Quota ledger: usage grows only when an upload is recorded, like a created share. */
function useLedger(quota: number) {
  const ledger = { used: 0, quota, checks: 0 };
  mockLimits.mockImplementation(async () => {
    ledger.checks++;
    return { remainingQuotaBytes: Math.max(0, quota - ledger.used), ipQuotaMB: 1 };
  });
  return ledger;
}

const record = (ledger: { used: number }, bytes: number) => async () => {
  await new Promise((resolve) => setTimeout(resolve, 5));
  ledger.used += bytes;
  return "created";
};

describe("withIpQuota", () => {
  beforeEach(() => jest.clearAllMocks());

  it("runs the callback when the bytes fit exactly", async () => {
    useLedger(10);
    await expect(withIpQuota("1.1.1.1", false, 10, async () => "ok")).resolves.toBe("ok");
  });

  it("rejects with a 429 when the bytes exceed the remaining quota by one", async () => {
    useLedger(10);
    const create = jest.fn();
    const error = await withIpQuota("1.1.1.1", false, 11, create).catch((e) => e);
    expect(error).toBeInstanceOf(UploadError);
    expect(error).toMatchObject({ status: 429, code: ErrorCode.IP_QUOTA_EXCEEDED });
    expect(create).not.toHaveBeenCalled();
  });

  it("accepts an empty upload even when the quota is exhausted", async () => {
    useLedger(0);
    await expect(withIpQuota("1.1.1.1", false, 0, async () => "ok")).resolves.toBe("ok");
  });

  it("accepts one of two parallel uploads that do not fit together", async () => {
    const ledger = useLedger(15);
    const results = await Promise.allSettled([
      withIpQuota("1.1.1.1", false, 10, record(ledger, 10)),
      withIpQuota("1.1.1.1", false, 10, record(ledger, 10)),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(ledger.used).toBe(10);
  });

  it("accepts parallel uploads that fit together, and many of them in order", async () => {
    const ledger = useLedger(50);
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () => withIpQuota("1.1.1.1", false, 10, record(ledger, 10)))
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(5);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(3);
    expect(ledger.used).toBe(50);
  });

  it("does not serialize uploads from different IPs", async () => {
    const ledger = useLedger(15);
    const order: string[] = [];
    let releaseFirst: () => void = () => undefined;
    const first = withIpQuota("1.1.1.1", false, 1, async () => {
      order.push("first-start");
      await new Promise<void>((resolve) => (releaseFirst = resolve));
      order.push("first-end");
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await withIpQuota("2.2.2.2", false, 1, async () => order.push("other"));
    releaseFirst();
    await first;
    expect(order).toEqual(["first-start", "other", "first-end"]);
    expect(ledger.checks).toBe(2);
  });

  it("releases the lock when the callback throws", async () => {
    useLedger(100);
    await expect(
      withIpQuota("1.1.1.1", false, 1, async () => {
        throw new Error("boom");
      })
    ).rejects.toThrow("boom");
    await expect(withIpQuota("1.1.1.1", false, 1, async () => "ok")).resolves.toBe("ok");
  });

  it("releases the lock when the quota cannot be computed", async () => {
    mockLimits.mockRejectedValueOnce(new Error("db down"));
    await expect(withIpQuota("1.1.1.1", false, 1, async () => "no")).rejects.toThrow("db down");
    useLedger(100);
    await expect(withIpQuota("1.1.1.1", false, 1, async () => "ok")).resolves.toBe("ok");
  });

  it("checks with the authentication state it was given", async () => {
    useLedger(100);
    await withIpQuota("1.1.1.1", true, 1, async () => "ok");
    expect(mockLimits).toHaveBeenCalledWith("1.1.1.1", true);
  });
});
