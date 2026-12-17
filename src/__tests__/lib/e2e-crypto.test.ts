/**
 * @jest-environment node
 */

import {
  createFileHeader,
  decryptJson,
  decryptStream,
  decryptText,
  E2eDecryptError,
  EncryptedFile,
  encryptedSize,
  encryptJson,
  encryptText,
  fromBase64Url,
  generateE2eKey,
  HEADER_SIZE,
  importE2eKey,
  plainSizeOf,
  readKeyFromLocation,
  SEGMENT_SIZE,
  TAG_SIZE,
  toBase64Url,
  withKeyFragment,
} from "@/lib/client/e2e-crypto";
import { E2E_META_MAX_LENGTH, e2eTextLength, isE2eText, maxE2ePasteLength } from "@/lib/e2e-format";

/** Deterministic bytes (the value depends on the position, so misplaced bytes are caught). */
function pattern(size: number, seed = 7): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 31 + seed + (i >> 8)) & 0xff;
  return bytes;
}

function blobOf(bytes: Uint8Array): Blob {
  return new Blob([bytes as BlobPart]);
}

/** Stream that emits `bytes` cut at the given offsets. */
function streamOf(bytes: Uint8Array, cuts: number[] = []): ReadableStream<Uint8Array> {
  const points = [
    ...new Set([0, ...cuts.filter((c) => c > 0 && c < bytes.length), bytes.length]),
  ].sort((a, b) => a - b);
  let i = 0;
  return new ReadableStream({
    pull(controller) {
      if (i >= points.length - 1) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.slice(points[i], points[i + 1]));
      i++;
    },
  });
}

/** Byte comparison (toEqual walks typed arrays element by element: far too slow for MiBs). */
function expectSameBytes(actual: Uint8Array, expected: Uint8Array) {
  expect(actual.length).toBe(expected.length);
  expect(Buffer.compare(Buffer.from(actual), Buffer.from(expected))).toBe(0);
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function encryptWhole(plain: Uint8Array, key: CryptoKey): Promise<Uint8Array> {
  const file = new EncryptedFile(blobOf(plain), key);
  return file.read(0, file.size);
}

describe("base64url and keys", () => {
  it("round-trips bytes, including empty and lengths that need padding", () => {
    for (const size of [0, 1, 2, 3, 31, 32, 33, 70000]) {
      const bytes = pattern(size);
      const encoded = toBase64Url(bytes);
      expect(encoded).toMatch(/^[A-Za-z0-9_-]*$/);
      expect(fromBase64Url(encoded)).toEqual(bytes);
    }
  });

  it("rejects characters outside base64url", () => {
    expect(() => fromBase64Url("ab+c")).toThrow(E2eDecryptError);
    expect(() => fromBase64Url("ab/c")).toThrow(E2eDecryptError);
  });

  it("generates 43-character keys that import back", async () => {
    const { encoded } = await generateE2eKey();
    expect(encoded).toHaveLength(43);
    await expect(importE2eKey(encoded)).resolves.toBeDefined();
  });

  it("refuses keys of the wrong length", async () => {
    await expect(importE2eKey(toBase64Url(pattern(31)))).rejects.toThrow(E2eDecryptError);
    await expect(importE2eKey(toBase64Url(pattern(33)))).rejects.toThrow(E2eDecryptError);
  });

  it("reads the key from the fragment only when it has the exact form", () => {
    const key = "A".repeat(43);
    expect(readKeyFromLocation(`#${key}`)).toBe(key);
    expect(readKeyFromLocation(key)).toBe(key);
    expect(readKeyFromLocation("")).toBeNull();
    expect(readKeyFromLocation("#")).toBeNull();
    expect(readKeyFromLocation(`#${key.slice(1)}`)).toBeNull();
    expect(readKeyFromLocation(`#${key}A`)).toBeNull();
    expect(readKeyFromLocation(`#${key.slice(1)}+`)).toBeNull();
  });

  it("puts the key in the fragment, replacing any existing one", () => {
    expect(withKeyFragment("https://x.test/p/abc", "KEY")).toBe("https://x.test/p/abc#KEY");
    expect(withKeyFragment("https://x.test/p/abc#old", "KEY")).toBe("https://x.test/p/abc#KEY");
  });
});

describe("encrypted text", () => {
  it("round-trips text, empty and non-ASCII included", async () => {
    const { key } = await generateE2eKey();
    for (const text of ["", "hello", "é😀\u0000\n".repeat(1000)]) {
      const encrypted = await encryptText(key, text);
      expect(isE2eText(encrypted, Number.MAX_SAFE_INTEGER)).toBe(true);
      await expect(decryptText(key, encrypted)).resolves.toBe(text);
    }
  });

  it("uses a new IV each time", async () => {
    const { key } = await generateE2eKey();
    expect(await encryptText(key, "same")).not.toBe(await encryptText(key, "same"));
  });

  it("fails with another key or a modified ciphertext", async () => {
    const { key } = await generateE2eKey();
    const other = await generateE2eKey();
    const encrypted = await encryptText(key, "secret");
    await expect(decryptText(other.key, encrypted)).rejects.toThrow(E2eDecryptError);

    const [prefix, iv, data] = encrypted.split(".");
    const flipped = data.slice(0, -2) + (data.at(-2) === "A" ? "B" : "A") + data.at(-1);
    await expect(decryptText(key, `${prefix}.${iv}.${flipped}`)).rejects.toThrow(E2eDecryptError);
    await expect(decryptText(key, `${prefix}.${iv}`)).rejects.toThrow(E2eDecryptError);
    await expect(decryptText(key, `e2e2.${iv}.${data}`)).rejects.toThrow(E2eDecryptError);
  });

  it("round-trips JSON and rejects non-JSON plaintext", async () => {
    const { key } = await generateE2eKey();
    const value = { t: "code", l: "javascript" };
    await expect(decryptJson(key, await encryptJson(key, value))).resolves.toEqual(value);
    await expect(decryptJson(key, await encryptText(key, "{not json"))).rejects.toThrow(
      E2eDecryptError
    );
  });

  it("stays within the server limits", async () => {
    const { key } = await generateE2eKey();
    const limit = 20000;
    // Worst case of ordinary text: 3 bytes per code unit in UTF-8
    const paste = await encryptJson(key, { t: "€".repeat(limit), l: "plaintext" });
    expect(isE2eText(paste, maxE2ePasteLength(limit))).toBe(true);
    // Characters escaped as \uXXXX in JSON can go past it: the browser refuses those itself
    const escaped = await encryptJson(key, { t: "\u0001".repeat(limit), l: "plaintext" });
    expect(isE2eText(escaped, maxE2ePasteLength(limit))).toBe(false);
    // A long note and long names fit the metadata limit
    const meta = await encryptJson(key, {
      note: "n".repeat(2000),
      file: { n: "f".repeat(255), m: "x/y", s: 1, h: "h".repeat(22) },
    });
    expect(isE2eText(meta, E2E_META_MAX_LENGTH)).toBe(true);
  });

  it("predicts the length of an encrypted text", async () => {
    const { key } = await generateE2eKey();
    // Around every base64 boundary, and multi-byte characters
    for (const text of [
      "",
      "a",
      "ab",
      "abc",
      "abcd",
      "é",
      "😀",
      "x".repeat(1000),
      "€".repeat(77),
    ]) {
      const encrypted = await encryptText(key, text);
      expect(encrypted.length).toBe(e2eTextLength(new TextEncoder().encode(text).length));
    }
  });
});

describe("isE2eText", () => {
  const iv = "A".repeat(16);

  it("accepts the expected shape only", () => {
    expect(isE2eText(`e2e1.${iv}.${"B".repeat(22)}`, 100)).toBe(true);
    expect(isE2eText(`e2e1.${iv}.${"B".repeat(21)}`, 100)).toBe(false);
    expect(isE2eText(`e2e1.${iv.slice(1)}.${"B".repeat(40)}`, 100)).toBe(false);
    expect(isE2eText(`e2e1.${iv}A.${"B".repeat(40)}`, 100)).toBe(false);
    expect(isE2eText(`e2e2.${iv}.${"B".repeat(40)}`, 100)).toBe(false);
    expect(isE2eText(`e2e1.${iv}.${"B".repeat(39)}=`, 100)).toBe(false);
    expect(isE2eText(`e2e1.${iv}.${"B".repeat(20)}.${"B".repeat(20)}`, 100)).toBe(false);
    expect(isE2eText(`e2e1.${iv}.${"B".repeat(40)}`, 60)).toBe(false);
    expect(isE2eText(42, 100)).toBe(false);
  });

  it("handles ciphertexts of tens of millions of characters", () => {
    const huge = `e2e1.${iv}.${"B".repeat(30_000_000)}`;
    expect(isE2eText(huge, huge.length)).toBe(true);
    expect(fromBase64Url("QUJD".repeat(2_000_000)).length).toBe(6_000_000);
  });
});

describe("encrypted file sizes", () => {
  const sizes = [
    0,
    1,
    SEGMENT_SIZE - 1,
    SEGMENT_SIZE,
    SEGMENT_SIZE + 1,
    2 * SEGMENT_SIZE,
    5 * SEGMENT_SIZE + 3,
  ];

  it.each(sizes)("maps %i plaintext bytes to an encrypted size and back", (size) => {
    const encrypted = encryptedSize(size);
    expect(encrypted).toBe(
      HEADER_SIZE + size + Math.max(1, Math.ceil(size / SEGMENT_SIZE)) * TAG_SIZE
    );
    expect(plainSizeOf(encrypted)).toBe(size);
  });

  it("rejects sizes no plaintext produces", () => {
    expect(plainSizeOf(0)).toBeNull();
    expect(plainSizeOf(HEADER_SIZE + TAG_SIZE - 1)).toBeNull();
    // One byte past a full segment would need a second tag
    expect(plainSizeOf(HEADER_SIZE + SEGMENT_SIZE + TAG_SIZE + 1)).toBeNull();
  });
});

describe("EncryptedFile and decryptStream", () => {
  let key: CryptoKey;
  beforeAll(async () => {
    key = (await generateE2eKey()).key;
  });

  it.each([0, 1, 100, SEGMENT_SIZE - 1, SEGMENT_SIZE, SEGMENT_SIZE + 1, 2 * SEGMENT_SIZE + 17])(
    "round-trips %i bytes",
    async (size) => {
      const plain = pattern(size);
      const encrypted = await encryptWhole(plain, key);
      expect(encrypted.length).toBe(encryptedSize(size));
      const out = await readAll(decryptStream(streamOf(encrypted), key, encrypted.length));
      expectSameBytes(out, plain);
    }
  );

  it("reads any byte range identically to a whole read (tus slices and retries)", async () => {
    const plain = pattern(2 * SEGMENT_SIZE + 500);
    const header = createFileHeader();
    const whole = await new EncryptedFile(blobOf(plain), key, header).read(
      0,
      encryptedSize(plain.length)
    );
    const file = new EncryptedFile(blobOf(plain), key, header);
    const segEnd = HEADER_SIZE + SEGMENT_SIZE + TAG_SIZE;
    const ranges: [number, number][] = [
      [0, 1],
      [0, HEADER_SIZE],
      [HEADER_SIZE - 1, HEADER_SIZE + 1],
      [segEnd - 1, segEnd + 1], // across a segment boundary
      [segEnd - TAG_SIZE + 3, segEnd + 5], // starts inside a tag
      [5, whole.length], // almost everything
      [whole.length - 1, whole.length],
      [whole.length - 10, whole.length + 100], // end clamped to the size
      [3, 3],
    ];
    for (const [start, end] of ranges) {
      expectSameBytes(await file.read(start, end), whole.slice(start, Math.min(end, whole.length)));
    }
    // Same range twice (a retried chunk) gives the same bytes
    expectSameBytes(await file.read(segEnd - 1, segEnd + 1), whole.slice(segEnd - 1, segEnd + 1));
  });

  it("decrypts whatever the network chunking, including cuts on every boundary", async () => {
    const plain = pattern(2 * SEGMENT_SIZE + 9);
    const encrypted = await encryptWhole(plain, key);
    const seg = SEGMENT_SIZE + TAG_SIZE;
    const cutSets = [
      [HEADER_SIZE],
      [1, HEADER_SIZE - 1, HEADER_SIZE + 1],
      [HEADER_SIZE + seg, HEADER_SIZE + 2 * seg],
      [HEADER_SIZE + seg - 1, HEADER_SIZE + seg + 1],
      [HEADER_SIZE + seg - TAG_SIZE, encrypted.length - 1],
      Array.from({ length: 200 }, (_, i) => i * 16381), // many small odd chunks
    ];
    for (const cuts of cutSets) {
      const out = await readAll(decryptStream(streamOf(encrypted, cuts), key, encrypted.length));
      expectSameBytes(out, plain);
    }
  });

  it("fails on a truncated file, even when cut exactly between segments", async () => {
    const plain = pattern(2 * SEGMENT_SIZE + 9);
    const encrypted = await encryptWhole(plain, key);
    const firstSegmentEnd = HEADER_SIZE + SEGMENT_SIZE + TAG_SIZE;
    for (const length of [HEADER_SIZE - 1, HEADER_SIZE, firstSegmentEnd, encrypted.length - 1]) {
      const cut = encrypted.slice(0, length);
      // Announced as complete: the stream ends early
      await expect(readAll(decryptStream(streamOf(cut), key, encrypted.length))).rejects.toThrow(
        E2eDecryptError
      );
    }
  });

  it("refuses a file shortened to a valid-looking size (the last-segment flag)", async () => {
    const plain = pattern(2 * SEGMENT_SIZE);
    const encrypted = await encryptWhole(plain, key);
    // Drop the last segment: the remaining one was not encrypted as the last
    const shortened = encrypted.slice(0, HEADER_SIZE + SEGMENT_SIZE + TAG_SIZE);
    expect(plainSizeOf(shortened.length)).toBe(SEGMENT_SIZE);
    await expect(
      readAll(decryptStream(streamOf(shortened), key, shortened.length))
    ).rejects.toThrow(E2eDecryptError);
  });

  it("fails on trailing data", async () => {
    const encrypted = await encryptWhole(pattern(1000), key);
    const longer = new Uint8Array(encrypted.length + 1);
    longer.set(encrypted);
    await expect(readAll(decryptStream(streamOf(longer), key, encrypted.length))).rejects.toThrow(
      E2eDecryptError
    );
  });

  it("fails when segments are swapped, bytes flipped, the header changed or the key wrong", async () => {
    const plain = pattern(2 * SEGMENT_SIZE);
    const encrypted = await encryptWhole(plain, key);
    const seg = SEGMENT_SIZE + TAG_SIZE;

    const swapped = encrypted.slice();
    swapped.set(encrypted.slice(HEADER_SIZE + seg, HEADER_SIZE + 2 * seg), HEADER_SIZE);
    swapped.set(encrypted.slice(HEADER_SIZE, HEADER_SIZE + seg), HEADER_SIZE + seg);

    const flipped = encrypted.slice();
    flipped[HEADER_SIZE + 10] ^= 1;

    const otherPrefix = encrypted.slice();
    otherPrefix[6] ^= 1;

    const badMagic = encrypted.slice();
    badMagic[0] = 0;

    for (const bytes of [swapped, flipped, otherPrefix, badMagic]) {
      await expect(readAll(decryptStream(streamOf(bytes), key, bytes.length))).rejects.toThrow(
        E2eDecryptError
      );
    }
    const other = (await generateE2eKey()).key;
    await expect(
      readAll(decryptStream(streamOf(encrypted), other, encrypted.length))
    ).rejects.toThrow(E2eDecryptError);
  });

  it("fails on an impossible announced size without reading", async () => {
    await expect(readAll(decryptStream(streamOf(pattern(10)), key, 5))).rejects.toThrow(
      E2eDecryptError
    );
  });

  it("checks the header recorded in the metadata (two files of a share swapped)", async () => {
    // Same key, same size: only the header tells the files apart
    const a = new EncryptedFile(blobOf(pattern(1000, 1)), key);
    const b = new EncryptedFile(blobOf(pattern(1000, 2)), key);
    expect(a.headerId).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(a.headerId).not.toBe(b.headerId);
    const bytesA = await a.read(0, a.size);
    const bytesB = await b.read(0, b.size);

    expectSameBytes(
      await readAll(decryptStream(streamOf(bytesA), key, bytesA.length, a.headerId)),
      pattern(1000, 1)
    );
    // Without the check, B's bytes would decrypt fine under A's name
    await expect(
      readAll(decryptStream(streamOf(bytesB), key, bytesB.length, a.headerId))
    ).rejects.toThrow("File does not match its metadata");
  });

  it("passes network errors through instead of reporting tampering", async () => {
    const encrypted = await encryptWhole(pattern(3 * SEGMENT_SIZE), key);
    const networkError = new TypeError("network error");
    let sent = false;
    const failing = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) {
          controller.error(networkError);
          return;
        }
        sent = true;
        controller.enqueue(encrypted.slice(0, SEGMENT_SIZE + 100));
      },
    });
    const error = await readAll(decryptStream(failing, key, encrypted.length)).catch((e) => e);
    expect(error).toBe(networkError);
    expect(error).not.toBeInstanceOf(E2eDecryptError);
  });
});
