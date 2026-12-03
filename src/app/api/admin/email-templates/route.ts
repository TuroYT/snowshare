import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { invalidateSettingsCache } from "@/lib/settings";
import { NextRequest, NextResponse } from "next/server";
import { apiError, internalError, ErrorCode } from "@/lib/api-errors";
import { getDefaultTemplates } from "@/lib/email-templates";
import { isSupportedLocale } from "@/lib/i18n-server";

async function requireAdminUser(request: NextRequest) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return { error: apiError(request, ErrorCode.UNAUTHORIZED) };
  }
  const user = await prisma.user.findUnique({ where: { id: session.user.id } });
  if (!user?.isAdmin) {
    return { error: apiError(request, ErrorCode.ADMIN_ONLY) };
  }
  return { user };
}

export async function GET(request: NextRequest) {
  const { error } = await requireAdminUser(request);
  if (error) return error;

  try {
    const settings = await prisma.settings.findFirst({
      select: {
        shareEmailSubject: true,
        shareEmailHtml: true,
        shareEmailText: true,
        verifyEmailSubject: true,
        verifyEmailHtml: true,
        verifyEmailText: true,
        resetEmailSubject: true,
        resetEmailHtml: true,
        resetEmailText: true,
        emailTemplatesLocale: true,
      },
    });
    const emailTemplatesLocale = storedLocale(settings?.emailTemplatesLocale);

    return NextResponse.json({
      templates: {
        shareEmailSubject: settings?.shareEmailSubject ?? null,
        shareEmailHtml: settings?.shareEmailHtml ?? null,
        shareEmailText: settings?.shareEmailText ?? null,
        verifyEmailSubject: settings?.verifyEmailSubject ?? null,
        verifyEmailHtml: settings?.verifyEmailHtml ?? null,
        verifyEmailText: settings?.verifyEmailText ?? null,
        resetEmailSubject: settings?.resetEmailSubject ?? null,
        resetEmailHtml: settings?.resetEmailHtml ?? null,
        resetEmailText: settings?.resetEmailText ?? null,
      },
      emailTemplatesLocale,
      defaults: defaultsFor(emailTemplatesLocale),
    });
  } catch (error) {
    console.error("Error fetching email templates:", error);
    return internalError(request);
  }
}

/** A stored locale that is no longer supported behaves as unset. */
function storedLocale(value: string | null | undefined): string | null {
  return isSupportedLocale(value) ? value : null;
}

/** Default templates of the chosen language, keyed like the template columns. */
function defaultsFor(locale: string | null) {
  const d = getDefaultTemplates(locale);
  return {
    shareEmailSubject: d.share.subject,
    shareEmailHtml: d.share.html,
    shareEmailText: d.share.text,
    verifyEmailSubject: d.verify.subject,
    verifyEmailHtml: d.verify.html,
    verifyEmailText: d.verify.text,
    resetEmailSubject: d.reset.subject,
    resetEmailHtml: d.reset.html,
    resetEmailText: d.reset.text,
  };
}

const TEMPLATE_FIELDS = [
  "shareEmailSubject",
  "shareEmailHtml",
  "shareEmailText",
  "verifyEmailSubject",
  "verifyEmailHtml",
  "verifyEmailText",
  "resetEmailSubject",
  "resetEmailHtml",
  "resetEmailText",
] as const;

type TemplateField = (typeof TEMPLATE_FIELDS)[number];
type TemplateData = Partial<Record<TemplateField, string | null>> & {
  emailTemplatesLocale?: string | null;
};

function pickProvided(data: TemplateData) {
  const out: Record<string, string | null> = {};
  for (const key of TEMPLATE_FIELDS) {
    if (data[key] !== undefined) out[key] = data[key] as string | null;
  }
  if (data.emailTemplatesLocale !== undefined) out.emailTemplatesLocale = data.emailTemplatesLocale;
  return out;
}

function buildCreateData(data: TemplateData) {
  return {
    shareEmailSubject: data.shareEmailSubject ?? null,
    shareEmailHtml: data.shareEmailHtml ?? null,
    shareEmailText: data.shareEmailText ?? null,
    verifyEmailSubject: data.verifyEmailSubject ?? null,
    verifyEmailHtml: data.verifyEmailHtml ?? null,
    verifyEmailText: data.verifyEmailText ?? null,
    resetEmailSubject: data.resetEmailSubject ?? null,
    resetEmailHtml: data.resetEmailHtml ?? null,
    resetEmailText: data.resetEmailText ?? null,
    emailTemplatesLocale: data.emailTemplatesLocale ?? null,
  };
}

function pickTemplates(settings: Partial<Record<TemplateField, string | null>>) {
  return {
    shareEmailSubject: settings.shareEmailSubject,
    shareEmailHtml: settings.shareEmailHtml,
    shareEmailText: settings.shareEmailText,
    verifyEmailSubject: settings.verifyEmailSubject,
    verifyEmailHtml: settings.verifyEmailHtml,
    verifyEmailText: settings.verifyEmailText,
    resetEmailSubject: settings.resetEmailSubject,
    resetEmailHtml: settings.resetEmailHtml,
    resetEmailText: settings.resetEmailText,
  };
}

export async function PATCH(request: NextRequest) {
  const { error } = await requireAdminUser(request);
  if (error) return error;

  const MAX_TEMPLATE_SIZE = 50_000; // 50 KB per field

  try {
    const data = (await request.json()) as TemplateData;

    for (const key of TEMPLATE_FIELDS) {
      const val = data[key];
      if (val !== undefined && val !== null && typeof val !== "string") {
        return apiError(request, ErrorCode.INVALID_REQUEST);
      }
      if (typeof val === "string" && val.length > MAX_TEMPLATE_SIZE) {
        return apiError(request, ErrorCode.INVALID_REQUEST);
      }
    }

    const locale = data.emailTemplatesLocale;
    if (locale !== undefined && locale !== null && !isSupportedLocale(locale)) {
      return apiError(request, ErrorCode.INVALID_REQUEST);
    }

    const existing = await prisma.settings.findFirst();

    const settings = existing
      ? await prisma.settings.update({
          where: { id: existing.id },
          data: pickProvided(data),
        })
      : await prisma.settings.create({ data: buildCreateData(data) });
    invalidateSettingsCache();

    const emailTemplatesLocale = storedLocale(settings.emailTemplatesLocale);
    return NextResponse.json({
      templates: pickTemplates(settings),
      emailTemplatesLocale,
      defaults: defaultsFor(emailTemplatesLocale),
    });
  } catch (error) {
    console.error("Error updating email templates:", error);
    return internalError(request);
  }
}
