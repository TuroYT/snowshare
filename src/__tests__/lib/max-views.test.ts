import { MAX_VIEWS_LIMIT, parseMaxViews } from "@/lib/max-views";

describe("parseMaxViews", () => {
  it.each([undefined, null, "", "   "])("treats %p as no limit", (raw) => {
    expect(parseMaxViews(raw)).toEqual({ valid: true, value: null });
  });

  it.each([
    [1, 1],
    [5, 5],
    ["5", 5],
    [" 7 ", 7],
    ["007", 7],
    [MAX_VIEWS_LIMIT, MAX_VIEWS_LIMIT],
    [String(MAX_VIEWS_LIMIT), MAX_VIEWS_LIMIT],
  ])("accepts %p", (raw, value) => {
    expect(parseMaxViews(raw)).toEqual({ valid: true, value });
  });

  it("uses the PostgreSQL INT4 maximum as the upper bound", () => {
    expect(MAX_VIEWS_LIMIT).toBe(2147483647);
  });

  it.each([
    0,
    -1,
    1.5,
    NaN,
    Infinity,
    MAX_VIEWS_LIMIT + 1,
    "0",
    "-3",
    "1.5",
    "abc",
    "5abc",
    "1e3",
    "0x10",
    String(MAX_VIEWS_LIMIT + 1),
    "99999999999999999999",
    true,
    {},
    [],
    [5],
    () => 5,
  ])("rejects %p", (raw) => {
    expect(parseMaxViews(raw)).toEqual({ valid: false });
  });
});
