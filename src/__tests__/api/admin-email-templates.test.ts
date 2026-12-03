/**
 * @jest-environment node
 */

/**
 * Tests for the admin e-mail templates routes: language of the default templates
 * (GET/PATCH /api/admin/email-templates and /preview)
 */

jest.mock("next-auth", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth", () => ({ authOptions: {} }));

jest.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: jest.fn() },
    settings: { findFirst: jest.fn(), update: jest.fn(), create: jest.fn() },
  },
}));

jest.mock("@/lib/settings", () => ({ invalidateSettingsCache: jest.fn() }));

import { NextRequest } from "next/server";
import { getServerSession } from "next-auth";
import { GET, PATCH } from "@/app/api/admin/email-templates/route";
import { POST as PREVIEW } from "@/app/api/admin/email-templates/preview/route";
import { prisma } from "@/lib/prisma";

const mockSession = getServerSession as jest.Mock;
const mockUserFind = prisma.user.findUnique as jest.Mock;
const mockFindFirst = prisma.settings.findFirst as jest.Mock;
const mockUpdate = prisma.settings.update as jest.Mock;
const mockCreate = prisma.settings.create as jest.Mock;

const row = (extra: object = {}) => ({
  id: "s1",
  shareEmailSubject: null,
  shareEmailHtml: null,
  shareEmailText: null,
  verifyEmailSubject: null,
  verifyEmailHtml: null,
  verifyEmailText: null,
  resetEmailSubject: null,
  resetEmailHtml: null,
  resetEmailText: null,
  emailTemplatesLocale: null,
  appName: "App",
  ...extra,
});

function patch(body: object) {
  return PATCH(
    new NextRequest("http://localhost/api/admin/email-templates", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  );
}

const get = () => GET(new NextRequest("http://localhost/api/admin/email-templates"));

beforeEach(() => {
  jest.clearAllMocks();
  mockSession.mockResolvedValue({ user: { id: "admin" } });
  mockUserFind.mockResolvedValue({ id: "admin", isAdmin: true });
  mockFindFirst.mockResolvedValue(row());
  mockUpdate.mockImplementation(({ data }: { data: object }) => Promise.resolve(row(data)));
  mockCreate.mockImplementation(({ data }: { data: object }) => Promise.resolve(row(data)));
});

describe("GET /api/admin/email-templates", () => {
  it("returns English defaults and no language when none is stored", async () => {
    const body = await (await get()).json();
    expect(body.emailTemplatesLocale).toBeNull();
    expect(body.defaults.verifyEmailSubject).toBe("Verify your email – {{appName}}");
  });

  it("returns the defaults of the stored language", async () => {
    mockFindFirst.mockResolvedValue(row({ emailTemplatesLocale: "fr" }));
    const body = await (await get()).json();
    expect(body.emailTemplatesLocale).toBe("fr");
    expect(body.defaults.verifyEmailSubject).toBe("Vérifiez votre adresse e-mail – {{appName}}");
    expect(body.templates.verifyEmailSubject).toBeNull();
  });

  it("treats a stored language that is no longer supported as unset", async () => {
    mockFindFirst.mockResolvedValue(row({ emailTemplatesLocale: "xx" }));
    const body = await (await get()).json();
    expect(body.emailTemplatesLocale).toBeNull();
    expect(body.defaults.verifyEmailSubject).toBe("Verify your email – {{appName}}");
  });

  it("does not leak customised templates into the defaults", async () => {
    mockFindFirst.mockResolvedValue(row({ emailTemplatesLocale: "it", shareEmailSubject: "Mine" }));
    const body = await (await get()).json();
    expect(body.templates.shareEmailSubject).toBe("Mine");
    expect(body.defaults.shareEmailSubject).not.toBe("Mine");
  });

  it("rejects non-admins", async () => {
    mockUserFind.mockResolvedValue({ id: "u", isAdmin: false });
    expect((await get()).status).toBe(403);
  });
});

describe("PATCH /api/admin/email-templates", () => {
  it("saves a supported language and returns its defaults", async () => {
    const res = await patch({ emailTemplatesLocale: "it" });
    expect(res.status).toBe(200);
    expect(mockUpdate).toHaveBeenCalledWith({
      where: { id: "s1" },
      data: { emailTemplatesLocale: "it" },
    });
    const body = await res.json();
    expect(body.emailTemplatesLocale).toBe("it");
    expect(body.defaults.resetEmailSubject).toBe("Reimposta la tua password – {{appName}}");
  });

  it("clears the language with null", async () => {
    mockFindFirst.mockResolvedValue(row({ emailTemplatesLocale: "it" }));
    const res = await patch({ emailTemplatesLocale: null });
    expect(res.status).toBe(200);
    expect(mockUpdate).toHaveBeenCalledWith({
      where: { id: "s1" },
      data: { emailTemplatesLocale: null },
    });
    const body = await res.json();
    expect(body.emailTemplatesLocale).toBeNull();
    expect(body.defaults.resetEmailSubject).toBe("Reset your password – {{appName}}");
  });

  it.each(["xx", "", "FR", "fr-FR", 5, true, {}])(
    "rejects an invalid language (%p) and saves nothing",
    async (value) => {
      const res = await patch({ emailTemplatesLocale: value, shareEmailSubject: "x" });
      expect(res.status).toBe(400);
      expect(mockUpdate).not.toHaveBeenCalled();
      expect(mockCreate).not.toHaveBeenCalled();
    }
  );

  it("leaves the language alone when it is not in the payload", async () => {
    await patch({ shareEmailSubject: "Hello" });
    expect(mockUpdate).toHaveBeenCalledWith({
      where: { id: "s1" },
      data: { shareEmailSubject: "Hello" },
    });
  });

  it("creates the settings row with the language when none exists", async () => {
    mockFindFirst.mockResolvedValue(null);
    const res = await patch({ emailTemplatesLocale: "de" });
    expect(res.status).toBe(200);
    expect(mockCreate.mock.calls[0][0].data.emailTemplatesLocale).toBe("de");
  });

  it("resetting a template column to null leaves the language untouched", async () => {
    await patch({ shareEmailSubject: null, shareEmailHtml: null, shareEmailText: null });
    const data = mockUpdate.mock.calls[0][0].data;
    expect(data).not.toHaveProperty("emailTemplatesLocale");
  });
});

describe("POST /api/admin/email-templates/preview", () => {
  const preview = (body: object) =>
    PREVIEW(
      new NextRequest("http://localhost/api/admin/email-templates/preview", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      })
    );

  it("renders the default template in the saved language", async () => {
    mockFindFirst.mockResolvedValue(row({ emailTemplatesLocale: "es" }));
    const body = await (await preview({ type: "verify" })).json();
    expect(body.preview.subject).toBe("Verifica tu correo electrónico – App");
  });

  it("renders English when no language is saved", async () => {
    const body = await (await preview({ type: "reset" })).json();
    expect(body.preview.subject).toBe("Reset your password – App");
  });

  it("renders the custom text the editor sends instead of the default", async () => {
    mockFindFirst.mockResolvedValue(row({ emailTemplatesLocale: "es" }));
    const body = await (await preview({ type: "share", subject: "Custom {{shareTitle}}" })).json();
    expect(body.preview.subject).toBe("Custom example-file.pdf");
  });
});
