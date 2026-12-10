import { Readable } from "node:stream";

/**
 * Convert a Node.js stream to a Web ReadableStream for Next.js responses.
 *
 * Pull-based: a chunk is read from the source only when the consumer asks for one, so a slow
 * client throttles disk/S3 reads instead of making the server buffer the whole file in memory.
 */
export function nodeStreamToWebStream(nodeStream: Readable): ReadableStream {
  let finished = false;
  let failure: Error | null = null;
  let wake: (() => void) | null = null;

  const notify = () => {
    const resolve = wake;
    wake = null;
    resolve?.();
  };
  nodeStream.on("readable", notify);
  nodeStream.on("end", () => {
    finished = true;
    notify();
  });
  nodeStream.on("error", (error) => {
    failure = error;
    notify();
  });

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        if (failure) {
          controller.error(failure);
          return;
        }
        const chunk = nodeStream.read() as Buffer | string | null;
        if (chunk !== null) {
          controller.enqueue(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
          return;
        }
        if (finished) {
          controller.close();
          return;
        }
        // read() may have failed or ended the stream synchronously
        if (failure) continue;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    },
    cancel() {
      nodeStream.destroy();
    },
  });
}

const RANGE_UNIT = /^bytes=/i;

/**
 * True when the Range header must be ignored and the full file sent with 200 (RFC 9110 14.2):
 * a unit other than "bytes", or several ranges (multipart/byteranges is not supported).
 */
export function shouldIgnoreRange(rangeHeader: string): boolean {
  const value = rangeHeader.trim();
  return !RANGE_UNIT.test(value) || value.includes(",");
}

/**
 * Parses a single `bytes=` range into inclusive byte positions.
 *
 * - `start-end`: end beyond the file is clamped to the last byte
 * - `start-`: up to the last byte
 * - `-N` (suffix): the last N bytes; N larger than the file gives the whole file
 *
 * Returns null when the range cannot be satisfied (start at or past the end, `-0`, empty file)
 * or is malformed, which callers answer with 416. A multi-range header also gives null: check
 * shouldIgnoreRange() first to serve the full file instead.
 */
export function parseRangeHeader(
  rangeHeader: string,
  fileSize: number
): { start: number; end: number } | null {
  const value = rangeHeader.trim();
  if (!RANGE_UNIT.test(value) || fileSize <= 0) return null;

  const match = /^(\d*)-(\d*)$/.exec(value.slice("bytes=".length).trim());
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  const lastByte = fileSize - 1;

  if (rawStart === "") {
    if (rawEnd === "") return null;
    const suffixLength = Number(rawEnd);
    if (suffixLength === 0) return null;
    return { start: Math.max(0, fileSize - suffixLength), end: lastByte };
  }

  const start = Number(rawStart);
  const end = rawEnd === "" ? lastByte : Math.min(Number(rawEnd), lastByte);
  if (start >= fileSize || start > end) return null;

  return { start, end };
}
