import { buildShareXConfig, downloadShareXConfig } from "@/lib/sharex";

describe("buildShareXConfig", () => {
  it("builds a multipart file uploader pointing at /api/v1/upload", () => {
    const c = buildShareXConfig("https://share.example.com/", "sk_abc", "files");
    expect(c.RequestURL).toBe("https://share.example.com/api/v1/upload");
    expect(c.Body).toBe("MultipartFormData");
    expect(c.FileFormName).toBe("file");
    expect(c.Headers).toEqual({ Authorization: "Bearer sk_abc" });
    expect(c.URL).toBe("https://share.example.com/f/{json:share.slug}");
  });

  it("builds a URL shortener posting a URL share to /api/v1/shares", () => {
    const c = buildShareXConfig("https://share.example.com", "sk_abc", "links");
    expect(c.RequestURL).toBe("https://share.example.com/api/v1/shares");
    expect(c.DestinationType).toBe("URLShortener");
    expect(JSON.parse(c.Data as string)).toEqual({ type: "URL", urlOriginal: "{input}" });
    expect(c.URL).toBe("https://share.example.com/l/{json:share.slug}");
  });
});

describe("downloadShareXConfig", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it("revokes the object URL only after the download had time to start", () => {
    jest.useFakeTimers();
    const create = jest.fn(() => "blob:fake");
    const revoke = jest.fn();
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke });
    const click = jest.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    downloadShareXConfig("https://share.example.com", "sk_abc", "files");

    expect(click).toHaveBeenCalledTimes(1);
    expect(revoke).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1000);
    expect(revoke).toHaveBeenCalledWith("blob:fake");
    click.mockRestore();
  });
});
