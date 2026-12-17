/**
 * @jest-environment node
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { crc32, createZipStream, safeZipPath, type ZipEntry } from "@/lib/client/zip-stream";

function bytesOf(size: number, seed = 1): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 7 + seed) & 0xff;
  return bytes;
}

function entry(name: string, data: Uint8Array, announced = data.length): ZipEntry {
  return {
    name,
    size: announced,
    open: async () =>
      new ReadableStream({
        start(controller) {
          // Several chunks per entry, like a network stream
          for (let i = 0; i < data.length; i += 1000) controller.enqueue(data.slice(i, i + 1000));
          controller.close();
        },
      }),
  };
}

async function build(entries: ZipEntry[], forceZip64 = false) {
  const zip = createZipStream(entries, new Date(2026, 11, 17, 9, 30, 10), { forceZip64 });
  const bytes = new Uint8Array(await new Response(zip.stream).arrayBuffer());
  return { bytes, length: zip.length };
}

/** Lists the archive with Python's zipfile (an independent reader) and checks every CRC. */
function inspectWithPython(bytes: Uint8Array): { name: string; size: number; sha: string }[] {
  const dir = mkdtempSync(path.join(tmpdir(), "zip-test-"));
  try {
    const file = path.join(dir, "test.zip");
    writeFileSync(file, bytes);
    const script = [
      "import zipfile, sys, json, hashlib",
      "z = zipfile.ZipFile(sys.argv[1])",
      "bad = z.testzip()",
      "assert bad is None, bad",
      "print(json.dumps([{'name': i.filename, 'size': i.file_size,",
      "  'sha': hashlib.sha256(z.read(i)).hexdigest()} for i in z.infolist()]))",
    ].join("\n");
    return JSON.parse(execFileSync("python3", ["-I", "-c", script, file]).toString());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function sha256(data: Uint8Array): string {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require("node:crypto").createHash("sha256").update(data).digest("hex");
}

describe("crc32", () => {
  it("matches the reference values", () => {
    expect(crc32(new Uint8Array(0))).toBe(0);
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
  });

  it("can be computed in pieces", () => {
    const data = bytesOf(5000);
    expect(crc32(data.subarray(2000), crc32(data.subarray(0, 2000)))).toBe(crc32(data));
  });
});

describe("safeZipPath", () => {
  it("drops absolute, parent and empty segments", () => {
    expect(safeZipPath("/etc/passwd")).toBe("etc/passwd");
    expect(safeZipPath("../../a/./b//c.txt")).toBe("a/b/c.txt");
    expect(safeZipPath("dir\\win.txt")).toBe("dir/win.txt");
    expect(safeZipPath("..")).toBe("file");
    expect(safeZipPath("")).toBe("file");
  });
});

describe("createZipStream", () => {
  const files = {
    empty: new Uint8Array(0),
    one: bytesOf(1),
    medium: bytesOf(70_001, 3),
    unicode: bytesOf(10, 5),
  };

  it.each([false, true])(
    "writes an archive other tools read (forceZip64=%s)",
    async (forceZip64) => {
      const { bytes, length } = await build(
        [
          entry("empty.txt", files.empty),
          entry("one.bin", files.one),
          entry("folder/sub/medium.dat", files.medium),
          entry("été 😀.txt", files.unicode),
        ],
        forceZip64
      );
      expect(bytes.length).toBe(length);
      expect(inspectWithPython(bytes)).toEqual([
        { name: "empty.txt", size: 0, sha: sha256(files.empty) },
        { name: "one.bin", size: 1, sha: sha256(files.one) },
        { name: "folder/sub/medium.dat", size: files.medium.length, sha: sha256(files.medium) },
        { name: "été 😀.txt", size: 10, sha: sha256(files.unicode) },
      ]);
    }
  );

  it.each([false, true])(
    "marks entries as made on Unix so unzip keeps UTF-8 names (forceZip64=%s)",
    async (forceZip64) => {
      const { bytes } = await build([entry("note été.txt", files.unicode)], forceZip64);
      const dir = mkdtempSync(path.join(tmpdir(), "zip-test-"));
      try {
        const file = path.join(dir, "test.zip");
        writeFileSync(file, bytes);
        const script = [
          "import zipfile, sys, json",
          "print(json.dumps([[i.create_system, i.external_attr >> 16]",
          "  for i in zipfile.ZipFile(sys.argv[1]).infolist()]))",
        ].join("\n");
        const info = JSON.parse(execFileSync("python3", ["-I", "-c", script, file]).toString());
        expect(info).toEqual([[3, 0o100644]]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  it("writes a valid empty archive", async () => {
    const { bytes, length } = await build([]);
    expect(bytes.length).toBe(22);
    expect(length).toBe(22);
    expect(inspectWithPython(bytes)).toEqual([]);
  });

  it("gives an entry starting past 4 GiB ZIP64 sizes as well as a ZIP64 offset", () => {
    // Info-ZIP unzip reads an 8-byte data descriptor for any entry with a ZIP64 extra field,
    // so a small file after a 4 GiB one needs ZIP64 sizes too (found with a real 4.6 GB share).
    const unopened = (name: string, size: number): ZipEntry => ({
      name,
      size,
      open: () => Promise.reject(new Error("not read in this test")),
    });
    const big = 2 ** 32; // 4 GiB: needs ZIP64 sizes
    const small = 1000;
    const { length } = createZipStream([unopened("big.bin", big), unopened("small.bin", small)]);
    const bigLocal = 30 + 7 + 20 + big + 24; // header + name + ZIP64 extra + data + ZIP64 descriptor
    const smallLocal = 30 + 9 + 20 + small + 24; // same layout: its offset is past 4 GiB
    const central = 46 + 7 + (4 + 16) + (46 + 9 + (4 + 16 + 8)); // sizes, then sizes + offset
    expect(length).toBe(bigLocal + smallLocal + central + 76 + 22);
  });

  it("renames duplicate paths instead of letting one hide the other", async () => {
    const { bytes } = await build([
      entry("a/report.pdf", bytesOf(3, 1)),
      entry("a/report.pdf", bytesOf(3, 2)),
      entry("a/report.pdf", bytesOf(3, 3)),
      entry("dir.v2/README", bytesOf(2, 4)),
      entry("dir.v2/README", bytesOf(2, 5)),
    ]);
    expect(inspectWithPython(bytes).map((f) => f.name)).toEqual([
      "a/report.pdf",
      "a/report (2).pdf",
      "a/report (3).pdf",
      "dir.v2/README",
      "dir.v2/README (2)",
    ]);
  });

  it("keeps unsafe paths inside the archive", async () => {
    const { bytes } = await build([entry("../../evil.sh", bytesOf(4))]);
    expect(inspectWithPython(bytes).map((f) => f.name)).toEqual(["evil.sh"]);
  });

  it("fails when an entry is shorter or longer than announced", async () => {
    await expect(build([entry("short", bytesOf(10), 11)])).rejects.toThrow(/shorter/);
    await expect(build([entry("long", bytesOf(10), 9)])).rejects.toThrow(/larger/);
  });

  it("fails when an entry stream errors (a failed decryption)", async () => {
    const failing: ZipEntry = {
      name: "broken",
      size: 10,
      open: async () =>
        new ReadableStream({
          pull(controller) {
            controller.error(new Error("decryption failed"));
          },
        }),
    };
    await expect(build([entry("ok", bytesOf(5)), failing])).rejects.toThrow("decryption failed");
  });
});
