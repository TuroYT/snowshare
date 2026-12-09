/**
 * @jest-environment node
 */

import { Readable } from "node:stream";

jest.mock("@/lib/storage", () => ({
  getStorageReadStream: jest.fn(),
  getStorageFileSize: jest.fn(),
}));

import { NextRequest } from "next/server";
import { streamStoredFile } from "@/lib/file-response";
import { getStorageReadStream } from "@/lib/storage";

const mockReadStream = getStorageReadStream as jest.Mock;

const req = (range?: string, accept?: string) =>
  new NextRequest("http://localhost/f/x/download", {
    headers: {
      ...(range ? { range } : {}),
      ...(accept ? { accept } : {}),
    },
  });

describe("streamStoredFile range handling", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockReadStream.mockImplementation(() => Readable.from([Buffer.from("data")]));
  });

  const options = { key: "id_pic.png", filename: "pic.png", size: 1000 };

  it("clamps an end beyond the file size and answers 206", async () => {
    const res = await streamStoredFile(req("bytes=900-5000"), options);
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe("bytes 900-999/1000");
    expect(res.headers.get("Content-Length")).toBe("100");
    expect(mockReadStream).toHaveBeenCalledWith("id_pic.png", { start: 900, end: 999 });
  });

  it("serves the last bytes for a suffix range", async () => {
    const res = await streamStoredFile(req("bytes=-500"), options);
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe("bytes 500-999/1000");
  });

  it("answers 416 with the size when the start is past the end", async () => {
    const res = await streamStoredFile(req("bytes=1000-"), options);
    expect(res.status).toBe(416);
    expect(res.headers.get("Content-Range")).toBe("bytes */1000");
    expect(mockReadStream).not.toHaveBeenCalled();
  });

  it("answers 416 for bytes=-0 and for any range on an empty file", async () => {
    expect((await streamStoredFile(req("bytes=-0"), options)).status).toBe(416);
    const empty = await streamStoredFile(req("bytes=0-"), { ...options, size: 0 });
    expect(empty.status).toBe(416);
    expect(empty.headers.get("Content-Range")).toBe("bytes */0");
  });

  it("ignores a multi-range request and sends the whole file with 200", async () => {
    const res = await streamStoredFile(req("bytes=0-1,5-6"), options);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Length")).toBe("1000");
    expect(res.headers.get("Content-Range")).toBeNull();
    expect(mockReadStream).toHaveBeenCalledWith("id_pic.png");
  });

  it("uses the same Content-Disposition for ranged and full responses", async () => {
    for (const disposition of ["attachment", "inline-when-safe", "inline-when-browsing"] as const) {
      for (const accept of [undefined, "text/html"]) {
        const full = await streamStoredFile(req(undefined, accept), { ...options, disposition });
        const ranged = await streamStoredFile(req("bytes=0-9", accept), {
          ...options,
          disposition,
        });
        expect(ranged.headers.get("Content-Disposition")).toBe(
          full.headers.get("Content-Disposition")
        );
      }
    }
  });

  it("serves a safe type inline on a range request when the full response is inline", async () => {
    const res = await streamStoredFile(req("bytes=0-9"), {
      ...options,
      disposition: "inline-when-safe",
    });
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Disposition")).toMatch(/^inline;/);
  });

  it("keeps attachment for an unsafe type on a range request", async () => {
    const res = await streamStoredFile(req("bytes=0-9"), {
      key: "id_page.html",
      filename: "page.html",
      size: 1000,
      disposition: "inline-when-safe",
    });
    expect(res.headers.get("Content-Disposition")).toMatch(/^attachment;/);
  });
});
