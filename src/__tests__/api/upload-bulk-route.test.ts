/**
 * @jest-environment node
 */

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth", () => ({ authOptions: {} }));
jest.mock("@/lib/prisma", () => ({ prisma: {} }));
jest.mock("archiver", () => ({ ZipArchive: jest.fn() }));
jest.mock("@/lib/getClientIp", () => ({ getClientIp: jest.fn(() => "10.0.0.3") }));
jest.mock("@/lib/quota-shared", () => ({ getUploadLimits: jest.fn() }));
jest.mock("@/lib/i18n-server", () => ({
  detectLocale: jest.fn(() => "en"),
  translate: jest.fn((_locale: string, key: string) => key),
}));
jest.mock("@/lib/multipart-upload", () => ({
  ...jest.requireActual("@/lib/multipart-upload"),
  receiveMultipart: jest.fn(),
  removeTempFiles: jest.fn(),
}));
jest.mock("@/lib/upload-share", () => ({
  ...jest.requireActual("@/lib/upload-share"),
  assertFileUploadAllowed: jest.fn(),
  resolveUploadOptions: jest.fn(async () => ({ maxViews: 3 })),
  createFileShareRecord: jest.fn(),
  storeBulkFiles: jest.fn(),
}));

import { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import { getUploadLimits } from "@/lib/quota-shared";
import { receiveMultipart, removeTempFiles } from "@/lib/multipart-upload";
import { createFileShareRecord, resolveUploadOptions, storeBulkFiles } from "@/lib/upload-share";
import { ErrorCode } from "@/lib/api-errors";
import { POST } from "@/app/api/upload/bulk/route";

const mockLimits = getUploadLimits as jest.Mock;
const receive = receiveMultipart as jest.Mock;
const createShare = createFileShareRecord as jest.Mock;
const store = storeBulkFiles as jest.Mock;

const LIMITS = { maxFileSizeBytes: 1000, remainingQuotaBytes: 100, ipQuotaMB: 1 };
const files = [
  { fieldName: "f0", filename: "a.txt", tempPath: "/tmp/a", size: 30, mimeType: "text/plain" },
  { fieldName: "f1", filename: "b.txt", tempPath: "/tmp/b", size: 30, mimeType: "text/plain" },
];

function makeRequest() {
  return new NextRequest("http://localhost/api/upload/bulk", {
    method: "POST",
    body: "payload",
    headers: { "content-type": "multipart/form-data; boundary=x" },
  });
}

describe("POST /api/upload/bulk quota re-check", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: "u1" } });
    receive.mockResolvedValue({ files, fields: {} });
    createShare.mockResolvedValue({ id: "s1", slug: "abc", type: "FILE", expiresAt: null });
  });

  it("rejects a bulk upload whose total no longer fits and keeps no share", async () => {
    mockLimits
      .mockResolvedValueOnce({ ...LIMITS })
      .mockResolvedValueOnce({ ...LIMITS, remainingQuotaBytes: 59 });
    const res = await POST(makeRequest());
    expect(res.status).toBe(429);
    expect((await res.json()).code).toBe(ErrorCode.IP_QUOTA_EXCEEDED);
    expect(createShare).not.toHaveBeenCalled();
    expect(store).not.toHaveBeenCalled();
    expect(removeTempFiles).toHaveBeenCalledWith(files);
  });

  it("forwards the maxViews field to the option validation", async () => {
    mockLimits.mockResolvedValue({ ...LIMITS });
    receive.mockResolvedValue({ files, fields: { maxViews: "3" } });
    await POST(makeRequest());
    expect(resolveUploadOptions).toHaveBeenCalledWith(
      expect.objectContaining({ maxViews: "3" }),
      expect.anything()
    );
  });

  it("accepts a bulk upload that fits the re-checked quota exactly", async () => {
    mockLimits
      .mockResolvedValueOnce({ ...LIMITS })
      .mockResolvedValueOnce({ ...LIMITS, remainingQuotaBytes: 60 });
    const res = await POST(makeRequest());
    expect(res.status).toBe(201);
    expect((await res.json()).share.totalSize).toBe(60);
    expect(store).toHaveBeenCalledTimes(1);
  });
});
