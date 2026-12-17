import { isHttpUrl } from "@/lib/client/url";

describe("isHttpUrl", () => {
  it.each(["http://a.co", "https://a.co/path?q=1", "HTTPS://A.CO"])("accepts %s", (u) => {
    expect(isHttpUrl(u)).toBe(true);
  });

  it.each([
    "",
    "   ",
    "javascript:alert(1)",
    "JavaScript:alert(1)",
    "data:text/html,x",
    "ftp://a.co",
    "file:///etc/passwd",
    "a.co",
    "//a.co",
  ])("rejects %j", (u) => {
    expect(isHttpUrl(u)).toBe(false);
  });
});
