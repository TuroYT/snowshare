/**
 * Tests for the drag & drop file helpers (FileSystemEntry fakes, jsdom has no real ones)
 */
import { collectDroppedFiles, traverseFileTree } from "@/lib/client/file-drop";

const makeFile = (name: string, content = "x") => new File([content], name);

function fileEntry(file: File): FileSystemEntry {
  return {
    isFile: true,
    isDirectory: false,
    name: file.name,
    file: (cb: (f: File) => void) => cb(file),
  } as unknown as FileSystemEntry;
}

/** Directory whose reader returns `batches` one at a time, then an empty array. */
function dirEntry(name: string, batches: FileSystemEntry[][]): FileSystemEntry {
  const remaining = [...batches];
  const readEntries = jest.fn((cb: (entries: FileSystemEntry[]) => void) =>
    cb(remaining.shift() ?? [])
  );
  return {
    isFile: false,
    isDirectory: true,
    name,
    createReader: () => ({ readEntries }),
    readEntries,
  } as unknown as FileSystemEntry;
}

/** File entry whose file() fails through the error callback. */
function failingFileEntry(name: string): FileSystemEntry {
  return {
    isFile: true,
    isDirectory: false,
    name,
    file: (_ok: (f: File) => void, fail: (e: unknown) => void) => fail(new Error("unreadable")),
  } as unknown as FileSystemEntry;
}

const paths = (results: { relativePath: string }[]) => results.map((r) => r.relativePath).sort();

describe("traverseFileTree", () => {
  it("returns a single file with the given path prefix", async () => {
    const file = makeFile("a.txt");

    const result = await traverseFileTree(fileEntry(file), "");

    expect(result).toEqual([{ file, relativePath: "a.txt" }]);
    expect(result[0].file).toBe(file);
  });

  it("prefixes the file name with the path it was given", async () => {
    const result = await traverseFileTree(fileEntry(makeFile("a.txt")), "docs/");

    expect(paths(result)).toEqual(["docs/a.txt"]);
  });

  it("flattens nested directories with relative paths", async () => {
    const tree = dirEntry("root", [
      [
        fileEntry(makeFile("top.txt")),
        dirEntry("sub", [
          [fileEntry(makeFile("one.txt")), dirEntry("deep", [[fileEntry(makeFile("two.txt"))]])],
        ]),
      ],
    ]);

    const result = await traverseFileTree(tree, "");

    expect(paths(result)).toEqual(["root/sub/deep/two.txt", "root/sub/one.txt", "root/top.txt"]);
  });

  it("reads every batch returned by readEntries until it is empty", async () => {
    const tree = dirEntry("batched", [
      [fileEntry(makeFile("1.txt")), fileEntry(makeFile("2.txt"))],
      [fileEntry(makeFile("3.txt"))],
      [fileEntry(makeFile("4.txt")), fileEntry(makeFile("5.txt"))],
    ]);

    const result = await traverseFileTree(tree, "");

    expect(paths(result)).toEqual([
      "batched/1.txt",
      "batched/2.txt",
      "batched/3.txt",
      "batched/4.txt",
      "batched/5.txt",
    ]);
    // 3 non-empty batches + the terminating empty one
    expect((tree as unknown as { readEntries: jest.Mock }).readEntries).toHaveBeenCalledTimes(4);
  });

  it("returns nothing for an empty directory", async () => {
    expect(await traverseFileTree(dirEntry("empty", []), "")).toEqual([]);
  });

  it("returns nothing for an entry that is neither a file nor a directory", async () => {
    const unknown = { isFile: false, isDirectory: false, name: "weird" } as FileSystemEntry;

    expect(await traverseFileTree(unknown, "")).toEqual([]);
  });

  it("ignores unknown entries nested in a directory", async () => {
    const unknown = { isFile: false, isDirectory: false, name: "weird" } as FileSystemEntry;
    const tree = dirEntry("mixed", [[unknown, fileEntry(makeFile("ok.txt"))]]);

    expect(paths(await traverseFileTree(tree, ""))).toEqual(["mixed/ok.txt"]);
  });
});

describe("collectDroppedFiles", () => {
  const asList = (items: unknown[]) => items as unknown as DataTransferItemList;

  it("collects files and folders from file items", async () => {
    const items = asList([
      { kind: "file", webkitGetAsEntry: () => fileEntry(makeFile("a.txt")) },
      {
        kind: "file",
        webkitGetAsEntry: () => dirEntry("folder", [[fileEntry(makeFile("b.txt"))]]),
      },
    ]);

    expect(paths(await collectDroppedFiles(items))).toEqual(["a.txt", "folder/b.txt"]);
  });

  it("skips items that are not files", async () => {
    const webkitGetAsEntry = jest.fn(() => fileEntry(makeFile("nope.txt")));
    const items = asList([
      { kind: "string", webkitGetAsEntry },
      { kind: "file", webkitGetAsEntry: () => fileEntry(makeFile("yes.txt")) },
    ]);

    expect(paths(await collectDroppedFiles(items))).toEqual(["yes.txt"]);
    expect(webkitGetAsEntry).not.toHaveBeenCalled();
  });

  it("skips file items without webkitGetAsEntry", async () => {
    const items = asList([
      { kind: "file" },
      { kind: "file", webkitGetAsEntry: () => fileEntry(makeFile("yes.txt")) },
    ]);

    expect(paths(await collectDroppedFiles(items))).toEqual(["yes.txt"]);
  });

  it("skips file items whose entry is null", async () => {
    const items = asList([
      { kind: "file", webkitGetAsEntry: () => null },
      { kind: "file", webkitGetAsEntry: () => fileEntry(makeFile("yes.txt")) },
    ]);

    expect(paths(await collectDroppedFiles(items))).toEqual(["yes.txt"]);
  });

  it("returns an empty list when nothing can be collected", async () => {
    expect(await collectDroppedFiles(asList([]))).toEqual([]);
    expect(await collectDroppedFiles(asList([{ kind: "file" }]))).toEqual([]);
  });
});

describe("traverseFileTree error handling", () => {
  let consoleErrorSpy: jest.SpyInstance;
  beforeEach(() => {
    consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => consoleErrorSpy.mockRestore());

  it("rejects instead of hanging when a file cannot be read", async () => {
    await expect(traverseFileTree(failingFileEntry("a.txt"), "")).rejects.toThrow("unreadable");
    expect(consoleErrorSpy).toHaveBeenCalled();
  });

  it("wraps a non-Error failure value into an Error", async () => {
    const entry = {
      isFile: true,
      isDirectory: false,
      name: "a.txt",
      file: (_ok: unknown, fail: (e: unknown) => void) => fail("denied"),
    } as unknown as FileSystemEntry;
    await expect(traverseFileTree(entry, "")).rejects.toBeInstanceOf(Error);
  });

  it("rejects when readEntries fails", async () => {
    const dir = {
      isFile: false,
      isDirectory: true,
      name: "d",
      createReader: () => ({
        readEntries: (_ok: unknown, fail: (e: unknown) => void) => fail(new Error("no access")),
      }),
    } as unknown as FileSystemEntry;
    await expect(traverseFileTree(dir, "")).rejects.toThrow("no access");
  });

  it("rejects when one file nested in a folder cannot be read", async () => {
    const dir = dirEntry("d", [[fileEntry(makeFile("ok.txt")), failingFileEntry("bad.txt")]]);
    await expect(traverseFileTree(dir, "")).rejects.toThrow("unreadable");
  });

  it("still resolves an empty folder", async () => {
    await expect(traverseFileTree(dirEntry("empty", []), "")).resolves.toEqual([]);
  });
});
