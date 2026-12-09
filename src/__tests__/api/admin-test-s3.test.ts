/**
 * @jest-environment node
 */

jest.mock("next-auth", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth", () => ({ authOptions: {} }));
jest.mock("@/lib/i18n-server", () => ({
  detectLocale: jest.fn(() => "en"),
  translate: jest.fn((_l: string, key: string) => key),
}));
jest.mock("@/lib/prisma", () => ({
  prisma: { user: { findUnique: jest.fn() }, settings: { findFirst: jest.fn() } },
}));

const send = jest.fn();
jest.mock("@aws-sdk/client-s3", () => {
  const actual = jest.requireActual("@aws-sdk/client-s3");
  return { ...actual, S3Client: jest.fn().mockImplementation(() => ({ send })) };
});

import { S3Client, S3ServiceException } from "@aws-sdk/client-s3";
import { POST } from "@/app/api/admin/settings/test-s3/route";
import { getServerSession } from "next-auth";
import { prisma } from "@/lib/prisma";
import { NextRequest } from "next/server";

function s3Error(name: string, status: number, message = name) {
  return new S3ServiceException({
    name,
    $fault: "client",
    $metadata: { httpStatusCode: status },
    message,
  });
}

function run() {
  return POST(
    new NextRequest("http://localhost/api/admin/settings/test-s3", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        s3Bucket: "my-bucket",
        s3AccessKeyId: "AK",
        s3SecretAccessKey: "sk",
        s3Region: "eu-west-1",
      }),
    })
  );
}

describe("POST /api/admin/settings/test-s3", () => {
  beforeEach(() => {
    jest.resetAllMocks();
    (S3Client as unknown as jest.Mock).mockImplementation(() => ({ send }));
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: "a" } });
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({ isAdmin: true });
  });

  it("succeeds when HeadBucket succeeds", async () => {
    send.mockResolvedValueOnce({});
    expect(await (await run()).json()).toEqual({ success: true });
  });

  it("fails on a missing bucket (404)", async () => {
    send.mockRejectedValueOnce(s3Error("NotFound", 404));
    const body = await (await run()).json();
    expect(body.success).toBe(false);
    expect(body.error).toContain("my-bucket");
  });

  it("fails on a wrong secret (403 then SignatureDoesNotMatch)", async () => {
    send
      .mockRejectedValueOnce(s3Error("Forbidden", 403))
      .mockRejectedValueOnce(s3Error("SignatureDoesNotMatch", 403, "bad signature"));
    const body = await (await run()).json();
    expect(body.success).toBe(false);
    expect(body.error).toContain("SignatureDoesNotMatch");
  });

  it("fails on an unknown access key (InvalidAccessKeyId)", async () => {
    send
      .mockRejectedValueOnce(s3Error("Forbidden", 403))
      .mockRejectedValueOnce(s3Error("InvalidAccessKeyId", 403));
    expect((await (await run()).json()).success).toBe(false);
  });

  it("fails when the follow-up reports NoSuchBucket", async () => {
    send
      .mockRejectedValueOnce(s3Error("Forbidden", 403))
      .mockRejectedValueOnce(s3Error("NoSuchBucket", 404));
    expect((await (await run()).json()).success).toBe(false);
  });

  it("succeeds on AccessDenied: the credentials were accepted", async () => {
    send
      .mockRejectedValueOnce(s3Error("Forbidden", 403))
      .mockRejectedValueOnce(s3Error("AccessDenied", 403));
    expect(await (await run()).json()).toEqual({ success: true });
  });

  it("succeeds when HEAD is forbidden but listing works", async () => {
    send.mockRejectedValueOnce(s3Error("Forbidden", 403)).mockResolvedValueOnce({});
    expect(await (await run()).json()).toEqual({ success: true });
  });

  it("fails on a bad request (400) without a second call", async () => {
    send.mockRejectedValueOnce(s3Error("BadRequest", 400, "bad request"));
    expect((await (await run()).json()).success).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("fails on a region redirect (301) with a region hint", async () => {
    send.mockRejectedValueOnce(s3Error("PermanentRedirect", 301));
    const body = await (await run()).json();
    expect(body.success).toBe(false);
    expect(body.error).toMatch(/region/i);
  });

  it("reports network errors as failures", async () => {
    jest.spyOn(console, "error").mockImplementation(() => {});
    send.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    const body = await (await run()).json();
    expect(body).toEqual({ success: false, error: "ECONNREFUSED" });
  });
});
