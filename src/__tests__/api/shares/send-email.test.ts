/**
 * @jest-environment node
 */

jest.mock("next-auth/next", () => ({
  getServerSession: jest.fn(),
}));

jest.mock("@/lib/prisma", () => ({
  prisma: {
    share: {
      findFirst: jest.fn(),
    },
  },
}));

jest.mock("@/lib/auth", () => ({
  authOptions: {},
}));

jest.mock("@/lib/email", () => ({
  sendShareEmail: jest.fn(),
  isEmailEnabled: jest.fn(),
}));

import { POST } from "@/app/api/shares/send-email/route";
import { getServerSession } from "next-auth/next";
import { prisma } from "@/lib/prisma";
import { sendShareEmail, isEmailEnabled } from "@/lib/email";
import { NextRequest } from "next/server";
import { __resetAllRateLimits, getRemainingEvents } from "@/lib/rate-limit";

const mockGetServerSession = getServerSession as jest.Mock;
const mockFindFirst = prisma.share.findFirst as jest.Mock;
const mockSendShareEmail = sendShareEmail as jest.Mock;
const mockIsEmailEnabled = isEmailEnabled as jest.Mock;

function makeRequest(body: unknown): NextRequest {
  return new NextRequest("http://localhost/api/shares/send-email", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const authenticatedSession = { user: { id: "user-1", name: "Alice" } };
const existingShare = { id: "share-1", slug: "abc123", shareType: "FILE" };

describe("POST /api/shares/send-email", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsEmailEnabled.mockResolvedValue(true);
    mockSendShareEmail.mockResolvedValue(true);
    mockGetServerSession.mockResolvedValue(authenticatedSession);
    mockFindFirst.mockResolvedValue(existingShare);
  });

  it("should return 401 when user is not authenticated", async () => {
    mockGetServerSession.mockResolvedValue(null);

    const res = await POST(makeRequest({ slug: "abc123", recipients: ["alice@example.com"] }));

    expect(res.status).toBe(401);
  });

  it("should return 503 when SMTP is not enabled", async () => {
    mockIsEmailEnabled.mockResolvedValue(false);

    const res = await POST(makeRequest({ slug: "abc123", recipients: ["alice@example.com"] }));

    expect(res.status).toBe(503);
  });

  it("should return 400 when slug is missing", async () => {
    const res = await POST(makeRequest({ recipients: ["alice@example.com"] }));

    expect(res.status).toBe(400);
  });

  it("should return 400 when recipients is empty", async () => {
    const res = await POST(makeRequest({ slug: "abc123", recipients: [] }));

    expect(res.status).toBe(400);
  });

  it("should return 400 when recipients is not an array", async () => {
    const res = await POST(makeRequest({ slug: "abc123", recipients: "alice@example.com" }));

    expect(res.status).toBe(400);
  });

  it("should return 400 when a recipient email is invalid", async () => {
    const res = await POST(makeRequest({ slug: "abc123", recipients: ["not-an-email"] }));

    expect(res.status).toBe(400);
  });

  it("should return 404 when the share does not exist", async () => {
    mockFindFirst.mockResolvedValue(null);

    const res = await POST(makeRequest({ slug: "abc123", recipients: ["alice@example.com"] }));

    expect(res.status).toBe(404);
  });

  it("should call sendShareEmail with the correct arguments on success", async () => {
    const res = await POST(
      makeRequest({ slug: "abc123", recipients: ["alice@example.com", "bob@example.com"] })
    );

    expect(res.status).toBe(200);
    expect(mockSendShareEmail).toHaveBeenCalledWith(
      expect.stringContaining("abc123"),
      expect.any(String),
      ["alice@example.com", "bob@example.com"]
    );
  });

  it("should return 200 with a message property on success", async () => {
    const res = await POST(makeRequest({ slug: "abc123", recipients: ["alice@example.com"] }));
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data).toHaveProperty("message");
  });

  describe("hourly quota under concurrency", () => {
    const recipients = (n: number, tag: string) =>
      Array.from({ length: n }, (_, i) => `${tag}${i}@example.com`);

    beforeEach(() => {
      __resetAllRateLimits();
      // a slow database lookup is what lets parallel requests interleave
      mockFindFirst.mockImplementation(
        () => new Promise((resolve) => setTimeout(() => resolve(existingShare), 20))
      );
    });

    it("lets only one of two parallel 20-recipient requests through a 30/h quota", async () => {
      const [a, b] = await Promise.all([
        POST(makeRequest({ slug: "abc123", recipients: recipients(20, "a") })),
        POST(makeRequest({ slug: "abc123", recipients: recipients(20, "b") })),
      ]);
      expect([a.status, b.status].sort()).toEqual([200, 429]);
      expect(mockSendShareEmail).toHaveBeenCalledTimes(1);
    });

    it("never sends more than 30 e-mails across many parallel requests", async () => {
      const responses = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          POST(makeRequest({ slug: "abc123", recipients: recipients(5, `r${i}-`) }))
        )
      );
      expect(responses.filter((r) => r.status === 200)).toHaveLength(6);
      expect(responses.filter((r) => r.status === 429)).toHaveLength(4);
    });

    it("allows exactly the limit and refuses one more", async () => {
      expect(
        (await POST(makeRequest({ slug: "abc123", recipients: recipients(20, "a") }))).status
      ).toBe(200);
      expect(
        (await POST(makeRequest({ slug: "abc123", recipients: recipients(11, "b") }))).status
      ).toBe(429);
      expect(
        (await POST(makeRequest({ slug: "abc123", recipients: recipients(10, "c") }))).status
      ).toBe(200);
      expect(
        (await POST(makeRequest({ slug: "abc123", recipients: recipients(1, "d") }))).status
      ).toBe(429);
    });

    it("gives the reserved hits back when the share does not exist", async () => {
      mockFindFirst.mockResolvedValue(null);
      const res = await POST(makeRequest({ slug: "nope", recipients: recipients(20, "a") }));
      expect(res.status).toBe(404);
      expect(getRemainingEvents("sendEmail", "user-1")).toBe(30);
    });

    it("refuses an end-to-end encrypted share and gives the reserved hits back", async () => {
      mockFindFirst.mockResolvedValue({ ...existingShare, e2e: true });
      const res = await POST(makeRequest({ slug: "abc123", recipients: recipients(5, "a") }));
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe("E2E_EMAIL_UNAVAILABLE");
      expect(mockSendShareEmail).not.toHaveBeenCalled();
      expect(getRemainingEvents("sendEmail", "user-1")).toBe(30);
    });

    it("still sends for a share with e2e explicitly false", async () => {
      mockFindFirst.mockResolvedValue({ ...existingShare, e2e: false });
      const res = await POST(makeRequest({ slug: "abc123", recipients: recipients(2, "a") }));
      expect(res.status).toBe(200);
      expect(getRemainingEvents("sendEmail", "user-1")).toBe(28);
    });

    it("does not consume quota for invalid addresses", async () => {
      const res = await POST(
        makeRequest({ slug: "abc123", recipients: ["ok@example.com", "bad"] })
      );
      expect(res.status).toBe(400);
      expect(getRemainingEvents("sendEmail", "user-1")).toBe(30);
    });

    it("answers 503 and gives the quota back when SMTP is not configured", async () => {
      mockSendShareEmail.mockResolvedValue(false);
      const res = await POST(makeRequest({ slug: "abc123", recipients: recipients(3, "a") }));
      expect(res.status).toBe(503);
      expect((await res.json()).code).toBe("EMAIL_NOT_CONFIGURED");
      expect(getRemainingEvents("sendEmail", "user-1")).toBe(30);
    });

    it("keeps the hits when sending fails, since some mails may already have left", async () => {
      mockSendShareEmail.mockRejectedValue(new Error("smtp down"));
      const res = await POST(makeRequest({ slug: "abc123", recipients: recipients(3, "a") }));
      expect(res.status).toBe(502);
      expect(getRemainingEvents("sendEmail", "user-1")).toBe(27);
    });
  });
});
