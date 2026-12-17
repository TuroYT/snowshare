import { generateSafeFilename, MAX_STORAGE_KEY_BYTES, truncateUtf8 } from "@/lib/files";

const SHARE_ID = "clx0000000000000000000000"; // 25 chars, like a cuid
const bytes = (value: string) => Buffer.byteLength(value);

describe("truncateUtf8", () => {
  it("returns the input when it fits", () => {
    expect(truncateUtf8("abc", 3)).toBe("abc");
    expect(truncateUtf8("", 5)).toBe("");
  });

  it("returns an empty string for a zero or negative budget", () => {
    expect(truncateUtf8("abc", 0)).toBe("");
    expect(truncateUtf8("abc", -4)).toBe("");
  });

  it("never cuts a multi-byte character in half", () => {
    // "é" is 2 bytes, "€" 3 bytes, "😀" 4 bytes
    expect(truncateUtf8("éé", 3)).toBe("é");
    expect(truncateUtf8("éé", 4)).toBe("éé");
    expect(truncateUtf8("€€", 5)).toBe("€");
    expect(truncateUtf8("😀😀", 7)).toBe("😀");
    expect(truncateUtf8("😀", 3)).toBe("");
    for (let max = 0; max < 12; max++) {
      const out = truncateUtf8("a€é😀b", max);
      expect(bytes(out)).toBeLessThanOrEqual(max);
      expect(out).not.toContain("\u{FFFD}");
    }
  });
});

describe("generateSafeFilename", () => {
  it("keeps a normal name", () => {
    expect(generateSafeFilename("report.pdf", "abc")).toBe("abc_report.pdf");
  });

  it("sanitizes the base name", () => {
    expect(generateSafeFilename("my file (1).txt", "abc")).toBe("abc_my_file__1_.txt");
  });

  it("adds a random part when unique", () => {
    const key = generateSafeFilename("a.txt", "abc", { unique: true });
    expect(key).toMatch(/^abc_[0-9a-f]{16}_a\.txt$/);
  });

  it("truncates a long base name to 150 characters", () => {
    const key = generateSafeFilename(`${"a".repeat(400)}.txt`, SHARE_ID);
    expect(key).toBe(`${SHARE_ID}_${"a".repeat(150)}.txt`);
  });

  it("bounds the key when the extension is 240 characters long", () => {
    const key = generateSafeFilename(`file.${"x".repeat(240)}`, SHARE_ID);
    expect(bytes(key)).toBeLessThanOrEqual(MAX_STORAGE_KEY_BYTES);
    expect(key.startsWith(`${SHARE_ID}_file.`)).toBe(true);
  });

  it("bounds the key for a long base name and a long extension, unique or not", () => {
    for (const unique of [false, true]) {
      const key = generateSafeFilename(`${"b".repeat(500)}.${"y".repeat(500)}`, SHARE_ID, {
        unique,
      });
      expect(bytes(key)).toBeLessThanOrEqual(MAX_STORAGE_KEY_BYTES);
    }
  });

  it("bounds the key when the prefix is long", () => {
    const key = generateSafeFilename(`a.${"z".repeat(300)}`, "s".repeat(150), { unique: true });
    expect(bytes(key)).toBeLessThanOrEqual(MAX_STORAGE_KEY_BYTES);
  });

  it("keeps the key under the limit with multi-byte file names", () => {
    for (const name of [`${"é".repeat(300)}.txt`, `${"😀".repeat(200)}.${"€".repeat(200)}`]) {
      const key = generateSafeFilename(name, SHARE_ID, { unique: true });
      expect(bytes(key)).toBeLessThanOrEqual(MAX_STORAGE_KEY_BYTES);
      expect(key).toMatch(/^[a-zA-Z0-9._-]+$/);
    }
  });

  it("handles names without a base name or without an extension", () => {
    expect(generateSafeFilename(".bashrc", "abc")).toBe("abc_.bashrc");
    expect(generateSafeFilename("noext", "abc")).toBe("abc_noext");
  });
});
