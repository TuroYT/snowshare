// Link and Paste shares only: files go through /api/upload (streamed to disk).

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth/next";
import { authOptions } from "@/lib/auth";
import { createLinkShare, createPasteShare, toPublicShare } from "@/lib/shares";
import { getClientIp } from "@/lib/getClientIp";
import { isUniqueConstraintError } from "@/lib/prisma-errors";
import { parseE2eFlag } from "@/lib/e2e-format";
import { apiError, internalError, ErrorCode } from "@/lib/api-errors";

type CreateBody = Record<string, unknown>;

/** Parses an optional expiration; `invalid` is set when the value is not a usable date. */
function parseExpiresAt(raw: unknown): { date?: Date; invalid?: true } {
  if (!raw) return {};
  if (typeof raw !== "string" && typeof raw !== "number") return { invalid: true };
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? { invalid: true } : { date };
}

async function POST(req: NextRequest) {
  const contentType = req.headers.get("content-type") || "";

  if (contentType.includes("multipart/form-data")) {
    return apiError(req, ErrorCode.INVALID_REQUEST);
  }

  let data: unknown;
  try {
    data = await req.json();
  } catch (err) {
    console.error("POST /api/shares: invalid JSON body:", err);
    return apiError(req, ErrorCode.INVALID_JSON);
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return apiError(req, ErrorCode.INVALID_REQUEST);
  }
  const body = data as CreateBody;

  try {
    if (!body.type) {
      return apiError(req, ErrorCode.SHARE_TYPE_REQUIRED);
    }

    const expiresAt = parseExpiresAt(body.expiresAt);
    if (expiresAt.invalid) {
      return apiError(req, ErrorCode.INVALID_REQUEST);
    }

    const session = await getServerSession(authOptions);
    const context = {
      userId: session?.user?.id ?? null,
      isAuthenticated: !!session,
      ip: getClientIp(req),
    };

    const { slug, password, maxViews } = body as {
      slug?: string;
      password?: string;
      maxViews?: unknown;
    };

    switch (body.type) {
      case "URL": {
        const result = await createLinkShare({
          urlOriginal: body.urlOriginal as string,
          context,
          expiresAt: expiresAt.date,
          slug,
          password,
          maxViews,
        });
        if (result?.errorCode) {
          return apiError(req, result.errorCode, result.params);
        }
        return NextResponse.json(
          { share: { linkShare: toPublicShare(result.share!) } },
          { status: 201 }
        );
      }
      case "PASTE": {
        const result = await createPasteShare({
          paste: body.paste as string,
          pastelanguage: body.pastelanguage as string,
          context,
          expiresAt: expiresAt.date,
          slug,
          password,
          maxViews,
          e2e: parseE2eFlag(body.e2e),
        });
        if (result?.errorCode) {
          return apiError(req, result.errorCode, result.params);
        }
        return NextResponse.json(
          { share: { pasteShare: toPublicShare(result.share!) } },
          { status: 201 }
        );
      }
      default:
        return apiError(req, ErrorCode.SHARE_TYPE_INVALID);
    }
  } catch (err) {
    // The slug was free when checked but taken by a concurrent request before the insert
    if (isUniqueConstraintError(err)) {
      return apiError(req, ErrorCode.SLUG_ALREADY_TAKEN);
    }
    console.error("POST /api/shares:", err);
    return internalError(req);
  }
}

export { POST };
