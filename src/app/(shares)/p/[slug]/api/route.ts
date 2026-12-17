import { prisma } from "@/lib/prisma";
import type { Prisma } from "@/generated/prisma";
import { NextRequest } from "next/server";
import { apiError, internalError, ErrorCode } from "@/lib/api-errors";
import { detectLocale, translate } from "@/lib/i18n-server";
import { logShareAccess } from "@/lib/access-log";
import { decrypt } from "@/lib/crypto-link";
import {
  accessDeniedResponse,
  checkShareAvailability,
  consumeView,
  verifySharePassword,
} from "@/lib/share-access";

const PASTE_SELECT = {
  id: true,
  type: true,
  paste: true,
  pasteEncrypted: true,
  e2e: true,
  pastelanguage: true,
  password: true,
  createdAt: true,
  expiresAt: true,
  slug: true,
  ownerId: true,
  maxViews: true,
  viewCount: true,
} satisfies Prisma.ShareSelect;

type PasteShare = Prisma.ShareGetPayload<{ select: typeof PASTE_SELECT }>;

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
    },
  });
}

/**
 * End-to-end encrypted pastes can only be read with the key from the link fragment, which the
 * server never sees. The page says whether it has one (`hasKey`): without it, refuse before a
 * view is counted, so opening a link that lost its key does not burn a view.
 */
function missingKeyResponse(request: NextRequest, share: PasteShare, hasKey: boolean) {
  if (!share.e2e || hasKey) return null;
  const locale = detectLocale(request);
  return jsonResponse(
    {
      error: translate(locale, "api.errors.e2e_key_required"),
      requiresKey: true,
      e2e: true,
    },
    400
  );
}

/**
 * Counts the view, logs the access and returns the paste content, decrypted with the
 * (already verified) password when it is stored encrypted. End-to-end encrypted content is
 * returned as stored: the page decrypts it with the key from the link.
 */
async function servePaste(request: NextRequest, share: PasteShare, password?: string) {
  let paste = share.paste;
  if (share.pasteEncrypted && paste) {
    try {
      paste = decrypt(paste, password ?? "");
    } catch (error) {
      console.error("Failed to decrypt paste content:", error);
      return internalError(request);
    }
  }

  if (!(await consumeView(share.id))) {
    return apiError(request, ErrorCode.SHARE_EXPIRED);
  }

  void logShareAccess(request, share.id);

  return jsonResponse({
    success: true,
    data: {
      paste,
      e2e: share.e2e,
      language: share.pastelanguage,
      slug: share.slug,
      createdAt: share.createdAt,
      expiresAt: share.expiresAt,
      ownerId: share.ownerId,
    },
  });
}

export async function GET(request: NextRequest, { params }: { params: Promise<{ slug: string }> }) {
  try {
    const { slug } = await params;

    if (!slug) {
      return apiError(request, ErrorCode.MISSING_DATA);
    }

    const share = await prisma.share.findUnique({
      where: { slug },
      select: PASTE_SELECT,
    });

    if (!share) {
      return apiError(request, ErrorCode.SHARE_NOT_FOUND);
    }

    const unavailable = checkShareAvailability(share);
    if (unavailable) return accessDeniedResponse(request, unavailable);

    if (share.type !== "PASTE") {
      return apiError(request, ErrorCode.INVALID_REQUEST);
    }

    if (share.password) {
      const locale = detectLocale(request);
      const errorMsg = translate(locale, "api.errors.password_required");
      return jsonResponse(
        {
          error: errorMsg,
          requiresPassword: true,
          slug: share.slug,
          createdAt: share.createdAt,
          expiresAt: share.expiresAt,
        },
        403
      );
    }

    const hasKey = new URL(request.url).searchParams.get("hasKey") === "1";
    const keyMissing = missingKeyResponse(request, share, hasKey);
    if (keyMissing) return keyMissing;

    return servePaste(request, share);
  } catch (error) {
    console.error("Error fetching paste:", error);
    return internalError(request);
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ slug: string }> }
) {
  try {
    const { slug } = await params;

    if (!slug) {
      return apiError(request, ErrorCode.MISSING_DATA);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return apiError(request, ErrorCode.INVALID_JSON);
    }

    const { password } = body;

    if (!password || typeof password !== "string") {
      return apiError(request, ErrorCode.MISSING_DATA);
    }

    const share = await prisma.share.findUnique({
      where: { slug },
      select: PASTE_SELECT,
    });

    if (!share) {
      return apiError(request, ErrorCode.SHARE_NOT_FOUND);
    }

    const unavailable = checkShareAvailability(share);
    if (unavailable) return accessDeniedResponse(request, unavailable);

    if (share.type !== "PASTE") {
      return apiError(request, ErrorCode.INVALID_REQUEST);
    }

    if (!share.password) {
      return apiError(request, ErrorCode.INVALID_REQUEST);
    }

    const denied = await verifySharePassword(request, share, password);
    if (denied) return accessDeniedResponse(request, denied);

    const keyMissing = missingKeyResponse(request, share, body.hasKey === true);
    if (keyMissing) return keyMissing;

    return servePaste(request, share, password);
  } catch (error) {
    console.error("Error verifying paste password:", error);
    return internalError(request);
  }
}
