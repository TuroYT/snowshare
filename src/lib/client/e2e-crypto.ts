/**
 * End-to-end encryption in the browser (Web Crypto, AES-256-GCM).
 *
 * The key is generated here and only ever travels in the URL fragment (`/p/<slug>#<key>`),
 * which browsers never send to the server.
 *
 * Text values use `e2e1.<iv>.<ciphertext>` (see `@/lib/e2e-format`).
 *
 * Files use a segmented format so they can be encrypted while uploading and decrypted while
 * downloading, without holding the whole file in memory:
 *
 *   header (16 bytes): "SSE2" | version (1) | nonce prefix (7 random bytes) | 4 zero bytes
 *   then one AES-GCM segment per SEGMENT_SIZE bytes of plaintext (the last one may be shorter,
 *   an empty file has one empty segment), each followed by its 16-byte tag.
 *
 * The IV of segment i is `prefix (7) | i as uint32 big-endian (4) | 1 if last else 0 (1)`, and
 * the header is the additional data of every segment: segments cannot be reordered, dropped,
 * truncated or moved to another file without failing authentication. Encryption is
 * deterministic for a given header, so any byte range can be re-encrypted on demand (tus
 * resumes and retries read the same bytes again).
 */
import { E2E_TEXT_PREFIX } from "@/lib/e2e-format";

export const SEGMENT_SIZE = 1024 * 1024;
export const TAG_SIZE = 16;
export const HEADER_SIZE = 16;
const MAGIC = [0x53, 0x53, 0x45, 0x32]; // "SSE2"
const FORMAT_VERSION = 1;
const PREFIX_SIZE = 7;
const KEY_BYTES = 32;
const TEXT_IV_BYTES = 12;

/** Thrown when a key, an encrypted text or an encrypted file cannot be decrypted. */
export class E2eDecryptError extends Error {
  constructor(message = "E2E decryption failed") {
    super(message);
    this.name = "E2eDecryptError";
  }
}

function subtle(): SubtleCrypto {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new Error("Web Crypto is not available (a secure HTTPS context is required)");
  return s;
}

/** Whether this browser can create and read end-to-end encrypted shares. */
export function isE2eSupported(): boolean {
  return (
    typeof globalThis !== "undefined" &&
    globalThis.isSecureContext !== false &&
    !!globalThis.crypto?.subtle &&
    typeof globalThis.crypto.getRandomValues === "function"
  );
}

// --- base64url -----------------------------------------------------------------------------

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function fromBase64Url(value: string): Uint8Array {
  // A negated class, not /^[…]*$/: that one overflows the regex stack on multi-MB strings
  if (/[^A-Za-z0-9_-]/.test(value)) throw new E2eDecryptError("Invalid base64url");
  const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new E2eDecryptError("Invalid base64url");
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// --- keys ----------------------------------------------------------------------------------

export interface E2eKey {
  key: CryptoKey;
  /** base64url form, as placed in the URL fragment */
  encoded: string;
}

async function importRawKey(raw: Uint8Array): Promise<CryptoKey> {
  return subtle().importKey("raw", raw as BufferSource, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

export async function generateE2eKey(): Promise<E2eKey> {
  const raw = crypto.getRandomValues(new Uint8Array(KEY_BYTES));
  return { key: await importRawKey(raw), encoded: toBase64Url(raw) };
}

/** Imports a key from its URL-fragment form. Throws E2eDecryptError when it is malformed. */
export async function importE2eKey(encoded: string): Promise<CryptoKey> {
  const raw = fromBase64Url(encoded.trim());
  if (raw.length !== KEY_BYTES) throw new E2eDecryptError("Invalid key length");
  return importRawKey(raw);
}

/** The key in the current URL fragment (`#<key>`), or null when there is none. */
export function readKeyFromLocation(hash: string = globalThis.location?.hash ?? ""): string | null {
  const value = hash.startsWith("#") ? hash.slice(1) : hash;
  return /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
}

/** Share URL carrying the key in its fragment. */
export function withKeyFragment(url: string, encodedKey: string): string {
  return `${url.split("#")[0]}#${encodedKey}`;
}

// --- text ----------------------------------------------------------------------------------

export async function encryptText(key: CryptoKey, text: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(TEXT_IV_BYTES));
  const data = new TextEncoder().encode(text);
  const ciphertext = await subtle().encrypt({ name: "AES-GCM", iv }, key, data);
  return `${E2E_TEXT_PREFIX}${toBase64Url(iv)}.${toBase64Url(new Uint8Array(ciphertext))}`;
}

export async function decryptText(key: CryptoKey, value: string): Promise<string> {
  const parts = value.split(".");
  if (parts.length !== 3 || `${parts[0]}.` !== E2E_TEXT_PREFIX) {
    throw new E2eDecryptError("Not an encrypted text");
  }
  const iv = fromBase64Url(parts[1]);
  if (iv.length !== TEXT_IV_BYTES) throw new E2eDecryptError("Invalid IV");
  try {
    const plain = await subtle().decrypt(
      { name: "AES-GCM", iv: iv as BufferSource },
      key,
      fromBase64Url(parts[2]) as BufferSource
    );
    return new TextDecoder().decode(plain);
  } catch {
    throw new E2eDecryptError();
  }
}

export async function encryptJson(key: CryptoKey, value: unknown): Promise<string> {
  return encryptText(key, JSON.stringify(value));
}

export async function decryptJson<T>(key: CryptoKey, value: string): Promise<T> {
  const text = await decryptText(key, value);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new E2eDecryptError("Invalid encrypted JSON");
  }
}

// --- segmented files -----------------------------------------------------------------------

export function segmentCount(plainSize: number): number {
  return Math.max(1, Math.ceil(plainSize / SEGMENT_SIZE));
}

/** Size of the encrypted file for a plaintext of `plainSize` bytes. */
export function encryptedSize(plainSize: number): number {
  return HEADER_SIZE + plainSize + segmentCount(plainSize) * TAG_SIZE;
}

/** Size of the plaintext for an encrypted file of `size` bytes, or null if no plaintext fits. */
export function plainSizeOf(size: number): number | null {
  const body = size - HEADER_SIZE;
  if (body < TAG_SIZE) return null;
  const segments = Math.ceil(body / (SEGMENT_SIZE + TAG_SIZE));
  const plain = body - segments * TAG_SIZE;
  return plain >= 0 && encryptedSize(plain) === size ? plain : null;
}

export function createFileHeader(): Uint8Array {
  const header = new Uint8Array(HEADER_SIZE);
  header.set(MAGIC, 0);
  header[4] = FORMAT_VERSION;
  header.set(crypto.getRandomValues(new Uint8Array(PREFIX_SIZE)), 5);
  return header;
}

function checkHeader(header: Uint8Array): void {
  if (header.length !== HEADER_SIZE || MAGIC.some((b, i) => header[i] !== b)) {
    throw new E2eDecryptError("Not an encrypted file");
  }
  if (header[4] !== FORMAT_VERSION) throw new E2eDecryptError("Unsupported file format version");
}

function segmentIv(header: Uint8Array, index: number, last: boolean): Uint8Array {
  const iv = new Uint8Array(12);
  iv.set(header.subarray(5, 5 + PREFIX_SIZE), 0);
  new DataView(iv.buffer).setUint32(PREFIX_SIZE, index, false);
  iv[11] = last ? 1 : 0;
  return iv;
}

export async function encryptSegment(
  key: CryptoKey,
  header: Uint8Array,
  index: number,
  last: boolean,
  plain: Uint8Array
): Promise<Uint8Array> {
  const ciphertext = await subtle().encrypt(
    {
      name: "AES-GCM",
      iv: segmentIv(header, index, last) as BufferSource,
      additionalData: header as BufferSource,
    },
    key,
    plain as BufferSource
  );
  return new Uint8Array(ciphertext);
}

async function decryptSegment(
  key: CryptoKey,
  header: Uint8Array,
  index: number,
  last: boolean,
  ciphertext: Uint8Array
): Promise<Uint8Array> {
  try {
    const plain = await subtle().decrypt(
      {
        name: "AES-GCM",
        iv: segmentIv(header, index, last) as BufferSource,
        additionalData: header as BufferSource,
      },
      key,
      ciphertext as BufferSource
    );
    return new Uint8Array(plain);
  } catch {
    throw new E2eDecryptError();
  }
}

/** Something that can hand out byte ranges of the plaintext (a File or Blob in the browser). */
export interface PlainSource {
  size: number;
  slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> };
}

/**
 * Encrypted view of a plaintext file: any byte range of the ciphertext is computed on demand.
 * The last segment computed is cached, since consecutive ranges often share one.
 */
export class EncryptedFile {
  readonly size: number;
  private readonly segments: number;
  private cache: { index: number; bytes: Uint8Array } | null = null;

  constructor(
    private readonly source: PlainSource,
    private readonly key: CryptoKey,
    private readonly header: Uint8Array = createFileHeader()
  ) {
    this.size = encryptedSize(source.size);
    this.segments = segmentCount(source.size);
  }

  /** The ciphertext header (base64url), unique to this file: see decryptStream's expectedHeader. */
  get headerId(): string {
    return toBase64Url(this.header);
  }

  private async segment(index: number): Promise<Uint8Array> {
    if (this.cache?.index === index) return this.cache.bytes;
    const start = index * SEGMENT_SIZE;
    const end = Math.min(start + SEGMENT_SIZE, this.source.size);
    const plain = new Uint8Array(await this.source.slice(start, end).arrayBuffer());
    const bytes = await encryptSegment(
      this.key,
      this.header,
      index,
      index === this.segments - 1,
      plain
    );
    this.cache = { index, bytes };
    return bytes;
  }

  /** Ciphertext bytes [start, end). */
  async read(start: number, end: number): Promise<Uint8Array> {
    const from = Math.max(0, start);
    const to = Math.min(end, this.size);
    const out = new Uint8Array(Math.max(0, to - from));
    let pos = from;
    while (pos < to) {
      if (pos < HEADER_SIZE) {
        const n = Math.min(HEADER_SIZE, to) - pos;
        out.set(this.header.subarray(pos, pos + n), pos - from);
        pos += n;
        continue;
      }
      const index = Math.floor((pos - HEADER_SIZE) / (SEGMENT_SIZE + TAG_SIZE));
      const segStart = HEADER_SIZE + index * (SEGMENT_SIZE + TAG_SIZE);
      const bytes = await this.segment(index);
      const offset = pos - segStart;
      const n = Math.min(bytes.length - offset, to - pos);
      out.set(bytes.subarray(offset, offset + n), pos - from);
      pos += n;
    }
    return out;
  }
}

/**
 * tus-js-client `fileReader` that uploads the ciphertext of the given EncryptedFile, whatever
 * input the Upload was created with.
 */
export function createEncryptingFileReader(file: EncryptedFile) {
  return {
    async openFile() {
      return {
        size: file.size,
        async slice(start: number, end: number) {
          const bytes = await file.read(start, end);
          return {
            value: new Blob([bytes as BlobPart]),
            done: Math.min(end, file.size) >= file.size,
          };
        },
        close() {},
      };
    },
  };
}

/**
 * Decrypts an encrypted file stream. Emits plaintext segment by segment and errors with
 * E2eDecryptError if the stream is tampered with, truncated, longer than announced, or (with
 * expectedHeader, the EncryptedFile.headerId recorded in the file's metadata) another file.
 * Errors of the source stream itself (network) are passed through unchanged.
 */
export function decryptStream(
  encrypted: ReadableStream<Uint8Array>,
  key: CryptoKey,
  encryptedLength: number,
  expectedHeader?: string
): ReadableStream<Uint8Array> {
  const plainSize = plainSizeOf(encryptedLength);
  const reader = encrypted.getReader();
  let header: Uint8Array | null = null;
  // Received bytes not decrypted yet, kept as a list to avoid copying them on every chunk
  let chunks: Uint8Array[] = [];
  let bufferedLength = 0;
  let index = 0;
  let received = 0;
  const segments = plainSize === null ? 0 : segmentCount(plainSize);

  const append = (chunk: Uint8Array) => {
    if (chunk.length === 0) return;
    chunks.push(chunk);
    bufferedLength += chunk.length;
  };

  const take = (n: number): Uint8Array => {
    const out = new Uint8Array(n);
    let filled = 0;
    const rest: Uint8Array[] = [];
    for (const chunk of chunks) {
      if (filled < n) {
        const used = Math.min(chunk.length, n - filled);
        out.set(chunk.subarray(0, used), filled);
        filled += used;
        if (used < chunk.length) rest.push(chunk.subarray(used));
      } else {
        rest.push(chunk);
      }
    }
    chunks = rest;
    bufferedLength -= n;
    return out;
  };

  /** Size of the next encrypted segment, or 0 when every segment was decrypted. */
  const nextSegmentSize = (): number => {
    if (plainSize === null || index >= segments) return 0;
    const plainInSegment = Math.min(SEGMENT_SIZE, plainSize - index * SEGMENT_SIZE);
    return plainInSegment + TAG_SIZE;
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (plainSize === null) {
        await reader
          .cancel()
          .catch((error) => console.error("decryptStream: cancel failed:", error));
        controller.error(new E2eDecryptError("Invalid encrypted size"));
        return;
      }
      try {
        for (;;) {
          const needed = header ? nextSegmentSize() : HEADER_SIZE;
          if (header && needed === 0) {
            // Everything announced was decrypted: anything more is an error
            const { done, value } = await reader.read();
            if (!done && value && value.length > 0) throw new E2eDecryptError("Trailing data");
            if (bufferedLength > 0) throw new E2eDecryptError("Trailing data");
            controller.close();
            return;
          }
          if (bufferedLength >= needed) {
            const bytes = take(needed);
            if (!header) {
              checkHeader(bytes);
              if (expectedHeader !== undefined && toBase64Url(bytes) !== expectedHeader) {
                throw new E2eDecryptError("File does not match its metadata");
              }
              header = bytes;
              continue;
            }
            const plain = await decryptSegment(key, header, index, index === segments - 1, bytes);
            index++;
            controller.enqueue(plain);
            return;
          }
          const { done, value } = await reader.read();
          if (done) throw new E2eDecryptError("Truncated file");
          received += value.length;
          if (received > encryptedLength) throw new E2eDecryptError("Trailing data");
          append(value);
        }
      } catch (error) {
        await reader
          .cancel()
          .catch((error) => console.error("decryptStream: cancel failed:", error));
        // A network failure is not tampering: keep it so the page can say what happened
        controller.error(error);
      }
    },
    async cancel(reason) {
      await reader
        .cancel(reason)
        .catch((error) => console.error("decryptStream: cancel failed:", error));
    },
  });
}
