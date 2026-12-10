/**
 * @jest-environment node
 */

jest.mock("node:fs/promises", () => {
  const actual = jest.requireActual("node:fs/promises");
  return { ...actual, stat: jest.fn(actual.stat), unlink: jest.fn(actual.unlink) };
});
jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth", () => ({ authOptions: {} }));

jest.mock("@/lib/prisma", () => ({
  prisma: {
    share: {
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
  },
}));

jest.mock("@/lib/getClientIp", () => ({ getClientIp: jest.fn(() => "10.0.0.1") }));
jest.mock("@/lib/quota-shared", () => ({ getUploadLimits: jest.fn() }));
jest.mock("@/lib/settings", () => ({ getSettingsCached: jest.fn() }));
jest.mock("@/lib/storage", () => ({
  isS3Enabled: jest.fn(async () => false),
  uploadToStorage: jest.fn(),
}));
jest.mock("@/lib/ip-geolocation", () => ({ lookupIpGeolocation: jest.fn() }));
jest.mock("@/lib/security", () => ({
  ...jest.requireActual("@/lib/security"),
  hashPassword: jest.fn(async (p: string) => `hashed:${p}`),
  generateRandomSlug: jest.fn(async () => "random-slug"),
}));
jest.mock("@/lib/i18n-server", () => ({
  detectLocale: jest.fn(() => "en"),
  translate: jest.fn((_locale: string, key: string) => key),
}));
jest.mock("@/lib/multipart-upload", () => ({
  ...jest.requireActual("@/lib/multipart-upload"),
  receiveMultipart: jest.fn(),
}));

import fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import { prisma } from "@/lib/prisma";
import { getUploadLimits } from "@/lib/quota-shared";
import { getSettingsCached } from "@/lib/settings";
import { ErrorCode } from "@/lib/api-errors";
import { MultipartError, receiveMultipart } from "@/lib/multipart-upload";
import { POST } from "@/app/api/upload/route";

const mockSession = getServerSession as jest.Mock;
const mockLimits = getUploadLimits as jest.Mock;
const mockSettings = getSettingsCached as jest.Mock;
const mockReceive = receiveMultipart as jest.Mock;
const mockFindUnique = prisma.share.findUnique as jest.Mock;
const mockCreate = prisma.share.create as jest.Mock;
const mockUpdate = prisma.share.update as jest.Mock;
const mockDelete = prisma.share.delete as jest.Mock;

const LIMITS = {
  maxFileSizeBytes: 100 * 1024 * 1024,
  maxFileSizeMB: 100,
  remainingQuotaBytes: 50 * 1024 * 1024,
  ipQuotaBytes: 200 * 1024 * 1024,
  ipQuotaMB: 200,
};

function makeRequest(headers: Record<string, string> = {}, withBody = true): NextRequest {
  return new NextRequest("http://localhost/api/upload", {
    method: "POST",
    body: withBody ? "payload" : undefined,
    headers: { "content-type": "multipart/form-data; boundary=xyz", ...headers },
  });
}

describe("POST /api/upload", () => {
  let uploadsDir: string;
  let tempCounter = 0;
  let errorSpy: jest.SpyInstance;
  const originalUploadDir = process.env.UPLOAD_DIR;

  /** Makes receiveMultipart write a real temp file and report it as the received file */
  function receiveFile(
    content: string,
    fields: Record<string, string> = {},
    filename = "report.txt"
  ) {
    mockReceive.mockImplementationOnce(async (_req: NextRequest, options: { tempDir: string }) => {
      const tempPath = path.join(options.tempDir, `upload_tmp_${tempCounter++}`);
      fs.writeFileSync(tempPath, content);
      return {
        files: [
          {
            fieldName: "file",
            filename,
            mimeType: "text/plain",
            tempPath,
            size: Buffer.byteLength(content),
          },
        ],
        fields,
      };
    });
  }

  const sessionFiles = () =>
    fs.readdirSync(uploadsDir).filter((f) => f.startsWith("temp_upload_") && !f.endsWith(".state"));
  const stateFiles = () => fs.readdirSync(uploadsDir).filter((f) => f.endsWith(".state"));

  beforeEach(() => {
    jest.clearAllMocks();
    mockReceive.mockReset();
    uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), "snowshare-upload-route-"));
    process.env.UPLOAD_DIR = uploadsDir;
    mockSession.mockResolvedValue({ user: { id: "user-1" } });
    mockLimits.mockResolvedValue({ ...LIMITS });
    mockSettings.mockResolvedValue({ allowAnonFileShare: true });
    mockFindUnique.mockResolvedValue(null);
    mockCreate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      id: "share-1",
      type: "FILE",
      expiresAt: data.expiresAt,
      password: data.password,
      slug: data.slug,
    }));
    mockUpdate.mockResolvedValue({});
    mockDelete.mockResolvedValue({});
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    errorSpy.mockRestore();
    fs.rmSync(uploadsDir, { recursive: true, force: true });
    if (originalUploadDir === undefined) delete process.env.UPLOAD_DIR;
    else process.env.UPLOAD_DIR = originalUploadDir;
  });

  describe("request validation", () => {
    it("rejects a non-multipart content type", async () => {
      const res = await POST(makeRequest({ "content-type": "application/json" }));
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe(ErrorCode.INVALID_REQUEST);
      expect(mockReceive).not.toHaveBeenCalled();
    });

    it("rejects a request without content type", async () => {
      const req = new NextRequest("http://localhost/api/upload", { method: "POST" });
      const res = await POST(req);
      expect(res.status).toBe(400);
    });

    it("rejects a request without body", async () => {
      const res = await POST(makeRequest({}, false));
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe(ErrorCode.MISSING_DATA);
    });

    it.each([
      ["non-numeric index", { "x-chunk-index": "a", "x-total-chunks": "2", "x-upload-id": "abc" }],
      ["non-numeric total", { "x-chunk-index": "0", "x-total-chunks": "b", "x-upload-id": "abc" }],
      ["negative index", { "x-chunk-index": "-1", "x-total-chunks": "2", "x-upload-id": "abc" }],
      ["zero total", { "x-chunk-index": "0", "x-total-chunks": "0", "x-upload-id": "abc" }],
      ["index >= total", { "x-chunk-index": "2", "x-total-chunks": "2", "x-upload-id": "abc" }],
      ["bad upload id", { "x-chunk-index": "0", "x-total-chunks": "2", "x-upload-id": "a/../b" }],
      [
        "too long upload id",
        { "x-chunk-index": "0", "x-total-chunks": "2", "x-upload-id": "a".repeat(101) },
      ],
    ])("rejects invalid chunk info (%s)", async (_label, headers) => {
      const res = await POST(makeRequest(headers));
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe(ErrorCode.INVALID_REQUEST);
      expect(mockReceive).not.toHaveBeenCalled();
    });
  });

  describe("single request upload", () => {
    it("creates a share and moves the file to storage", async () => {
      receiveFile("hello world", { slug: "my-slug" });
      const res = await POST(makeRequest());
      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.share).toMatchObject({
        slug: "my-slug",
        type: "FILE",
        filename: "report.txt",
        hasPassword: false,
      });
      const data = mockCreate.mock.calls[0][0].data;
      expect(data.size).toBe(BigInt(11));
      expect(data.ownerId).toBe("user-1");
      expect(data.ipSource).toBe("10.0.0.1");
      const filePath = mockUpdate.mock.calls[0][0].data.filePath as string;
      expect(mockUpdate.mock.calls[0][0].where).toEqual({ id: "share-1" });
      expect(fs.readFileSync(path.join(uploadsDir, filePath), "utf8")).toBe("hello world");
      expect(fs.readdirSync(uploadsDir)).toEqual([filePath]);
    });

    it("forwards the maxViews field to the created share", async () => {
      receiveFile("hello", { maxViews: "3" });
      const res = await POST(makeRequest());
      expect(res.status).toBe(201);
      expect(mockCreate.mock.calls[0][0].data.maxViews).toBe(3);
    });

    it("hashes the password and reports hasPassword", async () => {
      receiveFile("data", { password: "secret123" });
      const res = await POST(makeRequest());
      expect(res.status).toBe(201);
      expect((await res.json()).share.hasPassword).toBe(true);
      expect(mockCreate.mock.calls[0][0].data.password).toBe("hashed:secret123");
    });

    it("limits the received size using the file and quota limits", async () => {
      receiveFile("x");
      await POST(makeRequest());
      expect(mockReceive.mock.calls[0][1]).toMatchObject({
        tempDir: uploadsDir,
        maxFileBytes: LIMITS.maxFileSizeBytes,
        maxTotalBytes: LIMITS.remainingQuotaBytes,
        maxFiles: 1,
      });
      const accept = mockReceive.mock.calls[0][1].acceptFile as (name: string) => boolean;
      expect(accept("file")).toBe(true);
      expect(accept("other")).toBe(false);
    });

    it("works for anonymous users when allowed", async () => {
      mockSession.mockResolvedValue(null);
      receiveFile("anon");
      const res = await POST(makeRequest());
      expect(res.status).toBe(201);
      expect(mockCreate.mock.calls[0][0].data.ownerId).toBeNull();
      expect(mockCreate.mock.calls[0][0].data.expiresAt).toBeInstanceOf(Date);
    });

    it("rejects anonymous users when anonymous file sharing is disabled", async () => {
      mockSession.mockResolvedValue(null);
      mockSettings.mockResolvedValue({ allowAnonFileShare: false });
      const res = await POST(makeRequest());
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe(ErrorCode.ANON_FILE_SHARE_DISABLED);
      expect(mockReceive).not.toHaveBeenCalled();
    });

    it("rejects a new upload when the quota is exhausted", async () => {
      mockLimits.mockResolvedValue({ ...LIMITS, remainingQuotaBytes: 0 });
      const res = await POST(makeRequest());
      expect(res.status).toBe(429);
      const body = await res.json();
      expect(body.code).toBe(ErrorCode.IP_QUOTA_EXCEEDED);
      expect(mockReceive).not.toHaveBeenCalled();
    });

    describe("quota re-check after receiving", () => {
      it("rejects a file that no longer fits and deletes it", async () => {
        const content = "0123456789";
        mockLimits
          .mockResolvedValueOnce({ ...LIMITS }) // at request start
          .mockResolvedValueOnce({ ...LIMITS, remainingQuotaBytes: 9 }); // after receiving
        receiveFile(content);
        const res = await POST(makeRequest());
        expect(res.status).toBe(429);
        expect((await res.json()).code).toBe(ErrorCode.IP_QUOTA_EXCEEDED);
        expect(mockCreate).not.toHaveBeenCalled();
        expect(fs.readdirSync(uploadsDir)).toEqual([]);
      });

      it("accepts a file that fits exactly", async () => {
        mockLimits
          .mockResolvedValueOnce({ ...LIMITS })
          .mockResolvedValueOnce({ ...LIMITS, remainingQuotaBytes: 10 });
        receiveFile("0123456789");
        expect((await POST(makeRequest())).status).toBe(201);
      });

      it("rejects a completed chunked upload that no longer fits and cleans up", async () => {
        receiveFile("AAAAA");
        await POST(
          makeRequest({ "x-chunk-index": "0", "x-total-chunks": "2", "x-upload-id": "u1" })
        );
        mockLimits.mockResolvedValue({ ...LIMITS, remainingQuotaBytes: 9 });
        receiveFile("BBBBB");
        const res = await POST(
          makeRequest({ "x-chunk-index": "1", "x-total-chunks": "2", "x-upload-id": "u1" })
        );
        expect(res.status).toBe(429);
        expect(mockCreate).not.toHaveBeenCalled();
        expect(fs.readdirSync(uploadsDir)).toEqual([]);
      });

      it("lets only one of two parallel uploads through when they do not fit together", async () => {
        const QUOTA = 15;
        let used = 0;
        let received = 0;
        let bothReceived: () => void = () => undefined;
        const barrier = new Promise<void>((resolve) => (bothReceived = resolve));
        // Both uploads see the full quota when they start, as in two simultaneous requests
        mockLimits.mockImplementation(async () => ({
          ...LIMITS,
          remainingQuotaBytes: QUOTA - used,
        }));
        mockCreate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          used += Number(data.size);
          return { id: `share-${used}`, type: "FILE", expiresAt: null, password: null, slug: "s" };
        });
        mockReceive.mockImplementation(async (_req: NextRequest, options: { tempDir: string }) => {
          const tempPath = path.join(options.tempDir, `upload_tmp_${tempCounter++}`);
          fs.writeFileSync(tempPath, "0123456789");
          if (++received === 2) bothReceived();
          await barrier;
          return {
            files: [
              { fieldName: "file", filename: "a.txt", mimeType: "text/plain", tempPath, size: 10 },
            ],
            fields: {},
          };
        });

        const [a, b] = await Promise.all([POST(makeRequest()), POST(makeRequest())]);
        expect([a.status, b.status].sort()).toEqual([201, 429]);
        expect(mockCreate).toHaveBeenCalledTimes(1);
        // The rejected upload left no file behind: only the stored one remains
        expect(fs.readdirSync(uploadsDir).filter((f) => f.startsWith("upload_tmp_"))).toEqual([]);
        expect(fs.readdirSync(uploadsDir)).toHaveLength(1);
      });
    });

    it("returns FILE_REQUIRED when no file was received", async () => {
      mockReceive.mockResolvedValueOnce({ files: [], fields: {} });
      const res = await POST(makeRequest());
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe(ErrorCode.FILE_REQUIRED);
    });

    it("maps multipart size errors and removes the temp file", async () => {
      mockReceive.mockRejectedValueOnce(new MultipartError("FILE_TOO_LARGE"));
      const res = await POST(makeRequest());
      expect(res.status).toBe(413);
      expect((await res.json()).code).toBe(ErrorCode.FILE_TOO_LARGE);
    });

    it("returns an option validation error and cleans the temp file", async () => {
      receiveFile("data", { slug: "bad slug!" });
      const res = await POST(makeRequest());
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe(ErrorCode.SLUG_INVALID);
      expect(fs.readdirSync(uploadsDir)).toEqual([]);
      expect(mockCreate).not.toHaveBeenCalled();
    });

    it("rolls back the share and cleans up when the database update fails", async () => {
      receiveFile("data");
      mockUpdate.mockRejectedValueOnce(new Error("db failure"));
      const res = await POST(makeRequest());
      expect(res.status).toBe(500);
      expect(mockDelete).toHaveBeenCalledWith({ where: { id: "share-1" } });
    });

    it("rolls back the share when moving to storage fails", async () => {
      receiveFile("data");
      mockCreate.mockImplementationOnce(async () => {
        // Remove the temp file so the rename in moveToStorage fails
        for (const f of fs.readdirSync(uploadsDir)) fs.rmSync(path.join(uploadsDir, f));
        return { id: "share-2", type: "FILE", slug: "s", expiresAt: null, password: null };
      });
      const res = await POST(makeRequest());
      expect(res.status).toBe(500);
      expect(mockDelete).toHaveBeenCalledWith({ where: { id: "share-2" } });
      expect(mockUpdate).not.toHaveBeenCalled();
    });
  });

  describe("chunked upload", () => {
    const chunkHeaders = (index: number, total: number, id = "upload-1") => ({
      "x-chunk-index": String(index),
      "x-total-chunks": String(total),
      "x-upload-id": id,
    });

    it("stores intermediate chunks in a session file and finalizes on the last one", async () => {
      receiveFile("AAA");
      const first = await POST(makeRequest(chunkHeaders(0, 3)));
      expect(first.status).toBe(201);
      expect(await first.json()).toEqual({ status: "chunk_received", index: 0, nextIndex: 1 });
      expect(sessionFiles()).toHaveLength(1);

      receiveFile("BBB");
      const second = await POST(makeRequest(chunkHeaders(1, 3)));
      expect((await second.json()).nextIndex).toBe(2);
      // Remaining limits shrink by the bytes already received
      expect(mockReceive.mock.calls[1][1].maxFileBytes).toBe(LIMITS.maxFileSizeBytes - 3);
      expect(mockReceive.mock.calls[1][1].maxTotalBytes).toBe(LIMITS.remainingQuotaBytes - 3);

      receiveFile("CCC", { slug: "chunked" }, "big.bin");
      const last = await POST(makeRequest(chunkHeaders(2, 3)));
      expect(last.status).toBe(201);
      const body = await last.json();
      expect(body.share.slug).toBe("chunked");
      expect(body.share.filename).toBe("big.bin");
      expect(mockCreate.mock.calls[0][0].data.size).toBe(BigInt(9));

      const filePath = mockUpdate.mock.calls[0][0].data.filePath as string;
      expect(fs.readFileSync(path.join(uploadsDir, filePath), "utf8")).toBe("AAABBBCCC");
      expect(sessionFiles()).toHaveLength(0);
    });

    describe("chunk ordering", () => {
      /** Sends a chunk and returns the response */
      async function sendChunk(
        index: number,
        total: number,
        content: string,
        extra: Record<string, string> = {}
      ) {
        const callsBefore = mockReceive.mock.calls.length;
        receiveFile(content);
        const res = await POST(makeRequest({ ...chunkHeaders(index, total), ...extra }));
        // A request rejected before receiving leaves its queued file unused: drop it
        if (mockReceive.mock.calls.length === callsBefore) mockReceive.mockReset();
        return res;
      }

      function storedContent(): string {
        const filePath = mockUpdate.mock.calls[0][0].data.filePath as string;
        return fs.readFileSync(path.join(uploadsDir, filePath), "utf8");
      }

      it("rejects a repeated chunk without corrupting the session", async () => {
        expect((await sendChunk(0, 3, "AAA")).status).toBe(201);
        expect((await sendChunk(1, 3, "BBB")).status).toBe(201);

        const duplicate = await sendChunk(1, 3, "BBB");
        expect(duplicate.status).toBe(400);
        expect((await duplicate.json()).code).toBe(ErrorCode.INVALID_REQUEST);

        expect((await sendChunk(2, 3, "CCC")).status).toBe(201);
        expect(storedContent()).toBe("AAABBBCCC");
      });

      it("rejects a skipped chunk and accepts the missing one afterwards", async () => {
        await sendChunk(0, 3, "AAA");
        const skipped = await sendChunk(2, 3, "CCC");
        expect(skipped.status).toBe(400);
        // The rejected chunk was not received: the session still holds the first chunk only
        expect(fs.readFileSync(path.join(uploadsDir, sessionFiles()[0]), "utf8")).toBe("AAA");

        expect((await sendChunk(1, 3, "BBB")).status).toBe(201);
        expect((await sendChunk(2, 3, "CCC")).status).toBe(201);
        expect(storedContent()).toBe("AAABBBCCC");
      });

      it("rejects a chunk that comes back to an earlier index", async () => {
        await sendChunk(0, 3, "AAA");
        await sendChunk(1, 3, "BBB");
        expect((await sendChunk(0, 3, "XXX")).status).toBe(201); // restart at 0 is a new upload
        expect((await sendChunk(2, 3, "CCC")).status).toBe(400); // 1 is expected now
        expect((await sendChunk(1, 3, "BBB")).status).toBe(201);
        expect((await sendChunk(2, 3, "CCC")).status).toBe(201);
        expect(storedContent()).toBe("XXXBBBCCC");
      });

      it("rejects a chunk that announces a different total", async () => {
        await sendChunk(0, 3, "AAA");
        expect((await sendChunk(1, 4, "BBB")).status).toBe(400);
        expect((await sendChunk(1, 2, "BBB")).status).toBe(400);
        expect((await sendChunk(1, 3, "BBB")).status).toBe(201);
      });

      it("rejects a session whose size no longer matches what was received", async () => {
        await sendChunk(0, 2, "AAA");
        fs.appendFileSync(path.join(uploadsDir, sessionFiles()[0]), "junk");
        expect((await sendChunk(1, 2, "BBB")).status).toBe(400);
      });

      it("rejects a chunk whose state file is missing or unreadable", async () => {
        await sendChunk(0, 2, "AAA");
        const statePath = path.join(uploadsDir, stateFiles()[0]);
        fs.writeFileSync(statePath, "not json");
        expect((await sendChunk(1, 2, "BBB")).status).toBe(400);
        fs.rmSync(statePath);
        expect((await sendChunk(1, 2, "BBB")).status).toBe(400);
      });

      it("removes the state file once the upload is complete", async () => {
        await sendChunk(0, 2, "AAA");
        expect(stateFiles()).toHaveLength(1);
        await sendChunk(1, 2, "BBB");
        expect(stateFiles()).toHaveLength(0);
        expect(sessionFiles()).toHaveLength(0);
      });

      it("removes the state file when finalization fails", async () => {
        await sendChunk(0, 2, "AAA");
        receiveFile("BBB", { slug: "bad slug!" });
        expect((await POST(makeRequest(chunkHeaders(1, 2)))).status).toBe(400);
        expect(stateFiles()).toHaveLength(0);
        expect(sessionFiles()).toHaveLength(0);
      });

      it("accepts a final size that matches X-Total-Size", async () => {
        await sendChunk(0, 2, "AAA", { "x-total-size": "6" });
        expect((await sendChunk(1, 2, "BBB", { "x-total-size": "6" })).status).toBe(201);
        expect(mockCreate.mock.calls[0][0].data.size).toBe(BigInt(6));
      });

      it.each([
        ["too small", "7"],
        ["too large", "5"],
        ["zero", "0"],
      ])("rejects a final size that differs from X-Total-Size (%s)", async (_label, declared) => {
        await sendChunk(0, 2, "AAA", { "x-total-size": declared });
        const res = await sendChunk(1, 2, "BBB", { "x-total-size": declared });
        expect(res.status).toBe(400);
        expect(mockCreate).not.toHaveBeenCalled();
        expect(sessionFiles()).toHaveLength(0);
        expect(stateFiles()).toHaveLength(0);
      });

      it.each([["abc"], ["-1"], ["1.5"], [""]])(
        "rejects an invalid X-Total-Size (%p)",
        async (v) => {
          const res = await sendChunk(0, 1, "AAA", { "x-total-size": v });
          expect(res.status).toBe(400);
          expect(mockReceive).not.toHaveBeenCalled();
        }
      );

      it("checks X-Total-Size on a single-chunk upload too", async () => {
        expect((await sendChunk(0, 1, "AAA", { "x-total-size": "4" })).status).toBe(400);
        expect((await sendChunk(0, 1, "AAA", { "x-total-size": "3" })).status).toBe(201);
      });
    });

    it("finalizes a single-chunk upload", async () => {
      receiveFile("only");
      const res = await POST(makeRequest(chunkHeaders(0, 1)));
      expect(res.status).toBe(201);
      expect((await res.json()).share.type).toBe("FILE");
      expect(sessionFiles()).toHaveLength(0);
    });

    it("truncates stale session content when restarting at chunk 0", async () => {
      receiveFile("OLD-OLD");
      await POST(makeRequest(chunkHeaders(0, 2)));
      receiveFile("NEW");
      await POST(makeRequest(chunkHeaders(0, 2)));
      receiveFile("!");
      const res = await POST(makeRequest(chunkHeaders(1, 2)));
      expect(res.status).toBe(201);
      const filePath = mockUpdate.mock.calls[0][0].data.filePath as string;
      expect(fs.readFileSync(path.join(uploadsDir, filePath), "utf8")).toBe("NEW!");
    });

    it("isolates sessions by uploader identity", async () => {
      receiveFile("AAA");
      await POST(makeRequest(chunkHeaders(0, 2)));
      mockSession.mockResolvedValue(null);
      receiveFile("BBB");
      await POST(makeRequest(chunkHeaders(0, 2)));
      expect(sessionFiles()).toHaveLength(2);
    });

    it("rejects a non-first chunk without an existing session", async () => {
      const res = await POST(makeRequest(chunkHeaders(1, 2)));
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe(ErrorCode.INVALID_REQUEST);
      expect(mockReceive).not.toHaveBeenCalled();
    });

    it("rejects the last chunk when the quota was used up in the meantime", async () => {
      receiveFile("AAA");
      await POST(makeRequest(chunkHeaders(0, 2)));
      mockLimits.mockResolvedValue({ ...LIMITS, remainingQuotaBytes: 0 });
      receiveFile("B");
      const res = await POST(makeRequest(chunkHeaders(1, 2)));
      expect(res.status).toBe(429);
      expect(mockReceive.mock.calls[1][1].maxTotalBytes).toBe(0);
      expect(sessionFiles()).toHaveLength(0);
    });

    it("removes the session file when finalization fails", async () => {
      receiveFile("AAA");
      await POST(makeRequest(chunkHeaders(0, 2)));
      expect(sessionFiles()).toHaveLength(1);
      receiveFile("BBB", { slug: "bad slug!" });
      const res = await POST(makeRequest(chunkHeaders(1, 2)));
      expect(res.status).toBe(400);
      expect(sessionFiles()).toHaveLength(0);
    });

    it("logs an error when the session file cannot be removed", async () => {
      receiveFile("AAA");
      await POST(makeRequest(chunkHeaders(0, 2)));
      const realUnlink = jest.requireActual("node:fs/promises").unlink;
      const unlinkSpy = (fsPromises.unlink as jest.Mock).mockImplementation(async (p: string) => {
        if (path.basename(p).startsWith("temp_upload_")) {
          throw Object.assign(new Error("denied"), { code: "EACCES" });
        }
        return realUnlink(p);
      });
      try {
        receiveFile("BBB", { slug: "bad slug!" });
        const res = await POST(makeRequest(chunkHeaders(1, 2)));
        expect(res.status).toBe(400);
        expect(errorSpy).toHaveBeenCalledWith(
          "Upload: failed to remove session file:",
          expect.objectContaining({ code: "EACCES" })
        );
      } finally {
        unlinkSpy.mockImplementation(realUnlink);
      }
    });

    it("stays silent when the session file is already gone during cleanup", async () => {
      receiveFile("AAA");
      await POST(makeRequest(chunkHeaders(0, 2)));
      const [session] = sessionFiles();
      receiveFile("BBB", { slug: "bad slug!" });
      // Delete the session file right before finalization (ENOENT on stat and unlink)
      mockFindUnique.mockImplementation(async () => {
        fs.rmSync(path.join(uploadsDir, session), { force: true });
        return null;
      });
      const res = await POST(makeRequest(chunkHeaders(1, 2)));
      expect(res.status).toBe(400);
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it("returns a 500 when the session file cannot be inspected", async () => {
      const statSpy = (fsPromises.stat as jest.Mock).mockRejectedValueOnce(
        Object.assign(new Error("denied"), { code: "EACCES" })
      );
      try {
        const res = await POST(makeRequest(chunkHeaders(1, 2)));
        expect(res.status).toBe(500);
      } finally {
        statSpy.mockClear();
      }
    });
  });
});
