/**
 * Streaming ZIP writer (STORE, no compression) for the browser.
 *
 * Used to download several end-to-end encrypted files as one archive: the server cannot build
 * the ZIP because it cannot read the files. Entry sizes are known in advance, so the total
 * length is computed up front (the download shows real progress), and the CRC-32 of each entry
 * is written after its data in a data descriptor. ZIP64 records are added only when a size or
 * an offset needs them.
 */

export interface ZipEntry {
  /** Path inside the archive ("dir/file.txt") */
  name: string;
  /** Exact size in bytes of the data the stream will produce */
  size: number;
  open: () => Promise<ReadableStream<Uint8Array>>;
}

const MAX_32 = 0xffffffff;
const MAX_16 = 0xffff;
const FLAGS = 0x0008 | 0x0800; // data descriptor follows, UTF-8 names
const MADE_BY_UNIX = 3;
const UNIX_FILE_MODE = 0o100644;

let crcTable: Uint32Array | null = null;

function getCrcTable(): Uint32Array {
  if (crcTable) return crcTable;
  crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  return crcTable;
}

/** Continues a CRC-32 (start with 0). */
export function crc32(data: Uint8Array, crc = 0): number {
  const table = getCrcTable();
  let c = (crc ^ MAX_32) >>> 0;
  for (let i = 0; i < data.length; i++) c = table[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ MAX_32) >>> 0;
}

/** Normalizes a relative path: forward slashes, no empty, "." or ".." segments. */
export function safeZipPath(name: string): string {
  const parts = name
    .replaceAll("\\", "/")
    .split("/")
    .filter((p) => p && p !== "." && p !== "..");
  return parts.join("/") || "file";
}

class Writer {
  private readonly bytes: Uint8Array;
  private readonly view: DataView;
  private pos = 0;

  constructor(size: number) {
    this.bytes = new Uint8Array(size);
    this.view = new DataView(this.bytes.buffer);
  }

  u16(v: number) {
    this.view.setUint16(this.pos, v, true);
    this.pos += 2;
  }

  u32(v: number) {
    this.view.setUint32(this.pos, v >>> 0, true);
    this.pos += 4;
  }

  u64(v: number) {
    this.view.setUint32(this.pos, v % 0x100000000, true);
    this.view.setUint32(this.pos + 4, Math.floor(v / 0x100000000), true);
    this.pos += 8;
  }

  raw(data: Uint8Array) {
    this.bytes.set(data, this.pos);
    this.pos += data.length;
  }

  done(): Uint8Array {
    return this.bytes;
  }
}

function dosDateTime(date: Date): { time: number; date: number } {
  const year = Math.max(1980, date.getFullYear());
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

interface PlannedEntry {
  entry: ZipEntry;
  name: Uint8Array;
  offset: number;
  zip64Size: boolean;
  zip64Offset: boolean;
}

function localHeader(p: PlannedEntry, stamp: { time: number; date: number }): Uint8Array {
  const w = new Writer(30 + p.name.length + (p.zip64Size ? 20 : 0));
  w.u32(0x04034b50);
  w.u16(p.zip64Size ? 45 : 20);
  w.u16(FLAGS);
  w.u16(0); // stored
  w.u16(stamp.time);
  w.u16(stamp.date);
  w.u32(0); // CRC in the data descriptor
  w.u32(p.zip64Size ? MAX_32 : 0);
  w.u32(p.zip64Size ? MAX_32 : 0);
  w.u16(p.name.length);
  w.u16(p.zip64Size ? 20 : 0);
  w.raw(p.name);
  if (p.zip64Size) {
    w.u16(0x0001);
    w.u16(16);
    w.u64(0);
    w.u64(0);
  }
  return w.done();
}

function dataDescriptor(p: PlannedEntry, crc: number): Uint8Array {
  const w = new Writer(p.zip64Size ? 24 : 16);
  w.u32(0x08074b50);
  w.u32(crc);
  if (p.zip64Size) {
    w.u64(p.entry.size);
    w.u64(p.entry.size);
  } else {
    w.u32(p.entry.size);
    w.u32(p.entry.size);
  }
  return w.done();
}

function centralExtraLength(p: PlannedEntry): number {
  const fields = (p.zip64Size ? 16 : 0) + (p.zip64Offset ? 8 : 0);
  return fields ? 4 + fields : 0;
}

function centralHeader(p: PlannedEntry, crc: number, stamp: { time: number; date: number }) {
  const extra = centralExtraLength(p);
  const w = new Writer(46 + p.name.length + extra);
  const needs64 = p.zip64Size || p.zip64Offset;
  w.u32(0x02014b50);
  // Made by Unix: with MS-DOS here, Info-ZIP unzip decodes UTF-8 names as CP437
  w.u16((MADE_BY_UNIX << 8) | (needs64 ? 45 : 20)); // version made by
  w.u16(needs64 ? 45 : 20); // version needed
  w.u16(FLAGS);
  w.u16(0);
  w.u16(stamp.time);
  w.u16(stamp.date);
  w.u32(crc);
  w.u32(p.zip64Size ? MAX_32 : p.entry.size);
  w.u32(p.zip64Size ? MAX_32 : p.entry.size);
  w.u16(p.name.length);
  w.u16(extra);
  w.u16(0); // comment
  w.u16(0); // disk
  w.u16(0); // internal attributes
  w.u32(UNIX_FILE_MODE * 0x10000); // external attributes: regular file, rw-r--r--
  w.u32(p.zip64Offset ? MAX_32 : p.offset);
  w.raw(p.name);
  if (extra) {
    w.u16(0x0001);
    w.u16(extra - 4);
    if (p.zip64Size) {
      w.u64(p.entry.size);
      w.u64(p.entry.size);
    }
    if (p.zip64Offset) w.u64(p.offset);
  }
  return w.done();
}

function endRecords(count: number, cdOffset: number, cdSize: number, zip64: boolean) {
  const w = new Writer((zip64 ? 56 + 20 : 0) + 22);
  if (zip64) {
    const zip64EndOffset = cdOffset + cdSize;
    w.u32(0x06064b50);
    w.u64(44);
    w.u16(45);
    w.u16(45);
    w.u32(0);
    w.u32(0);
    w.u64(count);
    w.u64(count);
    w.u64(cdSize);
    w.u64(cdOffset);
    w.u32(0x07064b50);
    w.u32(0);
    w.u64(zip64EndOffset);
    w.u32(1);
  }
  w.u32(0x06054b50);
  w.u16(0);
  w.u16(0);
  w.u16(zip64 ? MAX_16 : count);
  w.u16(zip64 ? MAX_16 : count);
  w.u32(zip64 ? MAX_32 : cdSize);
  w.u32(zip64 ? MAX_32 : cdOffset);
  w.u16(0);
  return w.done();
}

/**
 * Builds the archive as a stream, with its exact length. `forceZip64` writes ZIP64 records for
 * every entry and the end of the archive (only useful to test them without 4 GiB of data).
 */
export function createZipStream(
  entries: ZipEntry[],
  now: Date = new Date(),
  { forceZip64 = false }: { forceZip64?: boolean } = {}
): { stream: ReadableStream<Uint8Array>; length: number } {
  const stamp = dosDateTime(now);
  const encoder = new TextEncoder();
  const planned: PlannedEntry[] = [];
  const usedNames = new Set<string>();
  let offset = 0;
  for (const entry of entries) {
    const base = safeZipPath(entry.name);
    const lastDot = base.lastIndexOf(".");
    // Extension dot of the file name itself (not of a folder, not a leading dot)
    const dot = lastDot > base.lastIndexOf("/") + 1 ? lastDot : -1;
    let name = base;
    // Two files with the same path would hide one another when extracted
    for (let n = 2; usedNames.has(name); n++) {
      name = dot > 0 ? `${base.slice(0, dot)} (${n})${base.slice(dot)}` : `${base} (${n})`;
    }
    usedNames.add(name);
    const p: PlannedEntry = {
      entry,
      name: encoder.encode(name),
      offset,
      // An entry past 4 GiB gets a ZIP64 extra field for its offset. Readers such as Info-ZIP
      // unzip then expect 8-byte sizes in its data descriptor too, so its sizes go ZIP64 as well.
      zip64Size: forceZip64 || entry.size >= MAX_32 || offset >= MAX_32,
      zip64Offset: forceZip64 || offset >= MAX_32,
    };
    planned.push(p);
    offset += 30 + p.name.length + (p.zip64Size ? 20 : 0) + entry.size + (p.zip64Size ? 24 : 16);
  }
  const cdOffset = offset;
  const cdSize = planned.reduce((sum, p) => sum + 46 + p.name.length + centralExtraLength(p), 0);
  const zip64End = forceZip64 || planned.length >= MAX_16 || cdOffset >= MAX_32 || cdSize >= MAX_32;
  const length = cdOffset + cdSize + (zip64End ? 76 : 0) + 22;

  const crcs: number[] = [];
  let current = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let crc = 0;
  let written = 0;
  let finished = false;

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (finished) return;
        if (current >= planned.length) {
          const parts = planned.map((p, i) => centralHeader(p, crcs[i], stamp));
          parts.push(endRecords(planned.length, cdOffset, cdSize, zip64End));
          for (const part of parts) controller.enqueue(part);
          finished = true;
          controller.close();
          return;
        }
        const p = planned[current];
        if (!reader) {
          reader = (await p.entry.open()).getReader();
          crc = 0;
          written = 0;
          controller.enqueue(localHeader(p, stamp));
          return;
        }
        const { done, value } = await reader.read();
        if (!done) {
          written += value.length;
          if (written > p.entry.size)
            throw new Error(`ZIP entry larger than announced: ${p.entry.name}`);
          crc = crc32(value, crc);
          controller.enqueue(value);
          return;
        }
        if (written !== p.entry.size)
          throw new Error(`ZIP entry shorter than announced: ${p.entry.name}`);
        crcs.push(crc);
        controller.enqueue(dataDescriptor(p, crc));
        reader = null;
        current++;
      } catch (error) {
        await reader?.cancel().catch((error) => console.error("zip-stream: cancel failed:", error));
        controller.error(error);
      }
    },
    async cancel(reason) {
      await reader
        ?.cancel(reason)
        .catch((error) => console.error("zip-stream: cancel failed:", error));
    },
  });

  return { stream, length };
}
