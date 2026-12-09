import { parseRangeHeader, shouldIgnoreRange } from "@/lib/stream-utils";

describe("parseRangeHeader (RFC 9110)", () => {
  const SIZE = 1000;

  it.each([
    ["bytes=0-499", 0, 499],
    ["bytes=0-999", 0, 999],
    ["bytes=999-999", 999, 999],
    ["bytes=500-", 500, 999],
    ["bytes=999-", 999, 999],
    // last-byte-pos beyond the end is clamped, not refused
    ["bytes=0-1000", 0, 999],
    ["bytes=0-1999", 0, 999],
    ["bytes=500-99999999999999999999", 500, 999],
    // suffix ranges
    ["bytes=-500", 500, 999],
    ["bytes=-1", 999, 999],
    ["bytes=-1000", 0, 999],
    ["bytes=-1001", 0, 999],
    ["bytes=-99999999999999999999", 0, 999],
    ["bytes= 0-4 ", 0, 4],
    ["BYTES=0-4", 0, 4],
  ])("%s -> %i-%i", (header, start, end) => {
    expect(parseRangeHeader(header, SIZE)).toEqual({ start, end });
  });

  it.each([
    "bytes=1000-",
    "bytes=1000-1500",
    "bytes=5000-",
    "bytes=-0",
    "bytes=",
    "bytes=-",
    "bytes=abc",
    "bytes=a-b",
    "bytes=5-2",
    "bytes=1-2-3",
    "bytes=--5",
    "bytes=+1-5",
    "bytes=1.5-3",
    "",
  ])("%p is unsatisfiable", (header) => {
    expect(parseRangeHeader(header, SIZE)).toBeNull();
  });

  it("makes every range unsatisfiable on an empty file", () => {
    for (const header of ["bytes=0-", "bytes=0-0", "bytes=-1", "bytes=-500", "bytes=0-10"]) {
      expect(parseRangeHeader(header, 0)).toBeNull();
    }
  });

  it("handles a one-byte file", () => {
    expect(parseRangeHeader("bytes=0-", 1)).toEqual({ start: 0, end: 0 });
    expect(parseRangeHeader("bytes=-1", 1)).toEqual({ start: 0, end: 0 });
    expect(parseRangeHeader("bytes=0-50", 1)).toEqual({ start: 0, end: 0 });
    expect(parseRangeHeader("bytes=1-", 1)).toBeNull();
  });

  it("treats a multi-range header as not parseable as a single range", () => {
    expect(parseRangeHeader("bytes=0-1,5-6", SIZE)).toBeNull();
  });
});

describe("shouldIgnoreRange", () => {
  it.each(["bytes=0-1,5-6", "bytes=0-1, 5-6", "bytes=-5,0-1", "items=0-4", "foo"])(
    "ignores %p",
    (header) => expect(shouldIgnoreRange(header)).toBe(true)
  );

  it.each(["bytes=0-1", "bytes=-5", "bytes=5-", "BYTES=0-1", "bytes=abc", "bytes=1000-"])(
    "keeps %p",
    (header) => expect(shouldIgnoreRange(header)).toBe(false)
  );
});
