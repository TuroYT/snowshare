/**
 * @jest-environment node
 */

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth", () => ({ authOptions: {} }));
jest.mock("@/lib/api-auth", () => ({ authenticateApiRequest: jest.fn() }));
jest.mock("@/lib/shares", () => ({
  createLinkShare: jest.fn(),
  createPasteShare: jest.fn(),
  toPublicShare: jest.requireActual("@/lib/shares").toPublicShare,
}));
jest.mock("@/lib/prisma", () => ({ prisma: { share: { findMany: jest.fn() } } }));
jest.mock("@/lib/getClientIp", () => ({ getClientIp: jest.fn(() => "127.0.0.1") }));
jest.mock("@/lib/i18n-server", () => ({
  detectLocale: jest.fn(() => "en"),
  translate: jest.fn((_locale: string, key: string) => key),
}));

import { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import { POST as createInternal } from "@/app/api/shares/route";
import { POST as createV1 } from "@/app/api/v1/shares/route";
import { authenticateApiRequest } from "@/lib/api-auth";
import { createLinkShare, createPasteShare } from "@/lib/shares";
import { ErrorCode } from "@/lib/api-errors";

const mockLink = createLinkShare as jest.Mock;
const mockPaste = createPasteShare as jest.Mock;

function req(body: string, url = "http://localhost/api/shares") {
  return new NextRequest(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
}

const p2002 = Object.assign(new Error("Unique constraint failed"), { code: "P2002" });

describe.each([
  ["POST /api/shares", createInternal, "http://localhost/api/shares"],
  ["POST /api/v1/shares", createV1, "http://localhost/api/v1/shares"],
])("%s error handling", (_name, POST, url) => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: "u1" } });
    (authenticateApiRequest as jest.Mock).mockResolvedValue({ user: { id: "u1" } });
    mockLink.mockResolvedValue({ share: { id: "s1", slug: "abc" } });
    mockPaste.mockResolvedValue({ share: { id: "s1", slug: "abc" } });
  });
  afterEach(() => jest.restoreAllMocks());

  const link = (extra: object = {}) =>
    req(JSON.stringify({ type: "URL", urlOriginal: "https://example.com", ...extra }), url);

  it("returns INVALID_JSON only for a body that is not JSON", async () => {
    const res = await POST(req("{not json", url));
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe(ErrorCode.INVALID_JSON);
  });

  it.each(["null", "42", '"text"', "[]"])("returns 400 (not 500) for JSON body %s", async (raw) => {
    const res = await POST(req(raw, url));
    expect(res.status).toBe(400);
    expect((await res.json()).code).not.toBe(ErrorCode.INVALID_JSON);
  });

  it("maps a thrown Prisma P2002 to SLUG_ALREADY_TAKEN with status 409", async () => {
    mockLink.mockRejectedValueOnce(p2002);
    const res = await POST(link({ slug: "taken" }));
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe(ErrorCode.SLUG_ALREADY_TAKEN);
  });

  it("returns 409 when the service reports SLUG_ALREADY_TAKEN", async () => {
    mockLink.mockResolvedValueOnce({ errorCode: ErrorCode.SLUG_ALREADY_TAKEN });
    const res = await POST(link({ slug: "taken" }));
    expect(res.status).toBe(409);
  });

  it("maps a P2002 on a paste share too", async () => {
    mockPaste.mockRejectedValueOnce(p2002);
    const res = await POST(
      req(JSON.stringify({ type: "PASTE", paste: "x", pastelanguage: "PLAINTEXT", slug: "t" }), url)
    );
    expect(res.status).toBe(409);
  });

  it("returns a 500 internal error for unexpected failures, not INVALID_JSON", async () => {
    mockLink.mockRejectedValueOnce(new Error("database down"));
    const res = await POST(link());
    expect(res.status).toBe(500);
    expect((await res.json()).code).toBe(ErrorCode.INTERNAL_SERVER_ERROR);
  });

  it("returns 400 for an unparsable expiresAt", async () => {
    const res = await POST(link({ expiresAt: "not-a-date" }));
    expect(res.status).toBe(400);
    expect(mockLink).not.toHaveBeenCalled();
  });

  it.each([
    ["password", 12345678],
    ["slug", 42],
    ["urlOriginal", { a: 1 }],
  ])("never lets a non-string %s crash into a 500", async (field, value) => {
    mockLink.mockImplementationOnce(async (params: Record<string, unknown>) => {
      // the real service rejects these; the route must hand the raw value over untouched
      expect(params[field]).toEqual(value);
      return { errorCode: ErrorCode.INVALID_REQUEST };
    });
    const res = await POST(link({ [field]: value }));
    expect(res.status).toBe(400);
  });

  it("passes maxViews through unparsed so the service can reject bad values", async () => {
    mockLink.mockResolvedValueOnce({ errorCode: ErrorCode.INVALID_MAX_VIEWS });
    const res = await POST(link({ maxViews: "abc" }));
    expect(mockLink.mock.calls[0][0].maxViews).toBe("abc");
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe(ErrorCode.INVALID_MAX_VIEWS);
  });
});

describe("POST /api/shares end-to-end encryption flag", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: "u1" } });
    mockPaste.mockResolvedValue({ share: { id: "s1", slug: "abc" } });
  });

  const paste = (e2e?: unknown) =>
    req(
      JSON.stringify({
        type: "PASTE",
        paste: "e2e1." + "A".repeat(16) + "." + "B".repeat(40),
        pastelanguage: "PLAINTEXT",
        ...(e2e === undefined ? {} : { e2e }),
      })
    );

  it.each([
    [true, true],
    ["1", true],
    ["true", true],
    [false, false],
    [1, false],
    ["yes", false],
    [undefined, false],
  ])("passes e2e=%p to createPasteShare as %p", async (value, expected) => {
    await createInternal(paste(value));
    expect(mockPaste.mock.calls[0][0].e2e).toBe(expected);
  });

  it("returns the service error for an invalid e2e payload", async () => {
    mockPaste.mockResolvedValueOnce({ errorCode: ErrorCode.E2E_INVALID_PAYLOAD });
    const res = await createInternal(paste(true));
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe(ErrorCode.E2E_INVALID_PAYLOAD);
  });
});
