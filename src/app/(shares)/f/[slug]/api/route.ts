import { NextRequest, NextResponse } from "next/server";
import { getFileShare } from "@/app/api/shares/(fileShare)/fileshare";
import { getStorageFileSize } from "@/lib/storage";
import { apiError, internalError, ErrorCode } from "@/lib/api-errors";
import { detectLocale, translate } from "@/lib/i18n-server";
import { logShareAccess } from "@/lib/access-log";
import {
  accessDeniedResponse,
  consumeView,
  createDownloadToken,
  DOWNLOAD_TOKEN_TTL_SECONDS,
  isShareExpired,
  readDownloadToken,
} from "@/lib/share-access";
import { DOWNLOAD_GRANT_MAX_SECONDS } from "@/lib/share-constants";
import { prisma } from "@/lib/prisma";
import { streamStoredFile } from "@/lib/file-response";
import { getClientIp } from "@/lib/getClientIp";

type FileShareResult = Awaited<ReturnType<typeof getFileShare>>;

/** Response for the "info" action. */
async function handleInfo(request: NextRequest, slug: string, password: string | undefined) {
  const result = await getFileShare(slug, password, { request });

  if (result.errorCode && !result.requiresPassword) {
    return accessDeniedResponse(request, {
      errorCode: result.errorCode,
      retryAfter: result.retryAfter,
    });
  }

  if (result.requiresPassword) {
    const locale = detectLocale(request);
    return NextResponse.json({
      filename: translate(locale, "api.file_protected"),
      requiresPassword: true,
      isBulk: result.isBulk || false,
    });
  }

  if (result.isBulk && result.share) {
    return bulkInfoResponse(request, result);
  }

  const { storageKey, originalFilename } = result;
  if (!storageKey) {
    return apiError(request, ErrorCode.FILE_NOT_FOUND);
  }

  const fileSize = await getStorageFileSize(storageKey);

  return NextResponse.json({
    filename: originalFilename,
    fileSize,
    requiresPassword: false,
    isBulk: false,
    note: result.share?.note ?? null,
    // End-to-end encrypted: the real name, type and note are in e2eMeta (ciphertext) and
    // fileSize is the encrypted size; the page decrypts both with the key from the link
    ...e2eFields(result),
  });
}

function e2eFields(result: FileShareResult) {
  return result.share?.e2e ? { e2e: true, e2eMeta: result.share.e2eMeta ?? null } : {};
}

function bulkInfoResponse(request: NextRequest, result: FileShareResult) {
  const share = result.share!;
  const files = share.files || [];
  const totalSize = files.reduce((sum, file) => sum + Number(file.size), 0);
  const fileList = files.map((file) => ({
    name: file.originalName,
    path: file.relativePath || file.originalName,
    size: Number(file.size),
    ...(share.e2e ? { e2eMeta: file.e2eMeta ?? null } : {}),
  }));

  const locale = detectLocale(request);
  return NextResponse.json({
    filename: translate(locale, "api.file_count", { count: files.length }),
    fileSize: totalSize,
    requiresPassword: false,
    isBulk: true,
    fileCount: files.length,
    files: fileList,
    note: share.note ?? null,
    // Lets the page link individual files without putting the password in URLs
    accessToken: share.password
      ? createDownloadToken(share.id, "access", getClientIp(request))
      : undefined,
    ...e2eFields(result),
  });
}

/** Response for the "download" action. */
async function handleDownload(request: NextRequest, slug: string, password: string | undefined) {
  const result = await getFileShare(slug, password, { request });

  if (result.errorCode) {
    return accessDeniedResponse(request, {
      errorCode: result.errorCode,
      retryAfter: result.retryAfter,
    });
  }

  if (!result.share || (!result.isBulk && !result.storageKey)) {
    return apiError(request, ErrorCode.FILE_NOT_FOUND);
  }

  // Count the view atomically; fails if the last view was taken concurrently
  if (!(await consumeView(result.share.id))) {
    return apiError(request, ErrorCode.SHARE_EXPIRED);
  }
  void logShareAccess(request, result.share.id);

  // The signed token replaces the password in the URL and proves the view was counted
  const rawToken = createDownloadToken(result.share.id, "download", getClientIp(request));
  const token = encodeURIComponent(rawToken);
  const downloadUrl = result.isBulk
    ? `/f/${slug}/bulk-download?token=${token}`
    : `/f/${slug}/download?token=${token}`;

  // The token also unlocks previews and individual bulk files for its lifetime
  return NextResponse.json({
    downloadUrl,
    isBulk: !!result.isBulk,
    token: rawToken,
    tokenExpiresIn: DOWNLOAD_TOKEN_TTL_SECONDS,
  });
}

/**
 * Response for the "refresh" action: swaps a still valid download token of an end-to-end
 * encrypted share for a new one, without counting another view. The browser builds the ZIP
 * of such a share itself and opens each file in turn, which can take longer than a token
 * lives; plain shares are zipped by the server in one request and never need this.
 */
async function handleRefresh(request: NextRequest, slug: string, token: unknown) {
  if (typeof token !== "string" || !token) {
    return apiError(request, ErrorCode.INVALID_REQUEST);
  }
  const share = await prisma.share.findUnique({
    where: { slug },
    select: { id: true, type: true, e2e: true, expiresAt: true },
  });
  if (!share || share.type !== "FILE") {
    return apiError(request, ErrorCode.FILE_NOT_FOUND);
  }
  const clientIp = getClientIp(request);
  const claims = share.e2e ? readDownloadToken(token, share.id, clientIp) : null;
  // The renewed token keeps the time of the original grant: one counted view cannot be
  // stretched into unlimited access by renewing forever.
  const grantEndsAt = claims?.grantedAt != null ? claims.grantedAt + DOWNLOAD_GRANT_MAX_SECONDS : 0;
  const ttl = Math.min(DOWNLOAD_TOKEN_TTL_SECONDS, grantEndsAt - Math.floor(Date.now() / 1000));
  if (claims?.purpose !== "download" || claims.grantedAt === null || ttl <= 0) {
    return apiError(request, ErrorCode.TOKEN_INVALID_OR_EXPIRED);
  }
  if (isShareExpired(share)) {
    return apiError(request, ErrorCode.SHARE_EXPIRED);
  }
  return NextResponse.json({
    token: createDownloadToken(share.id, "download", clientIp, ttl, claims.grantedAt),
    tokenExpiresIn: ttl,
  });
}

// Handle POST requests for file info and download actions
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ slug: string }> }
) {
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

  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return apiError(request, ErrorCode.INVALID_REQUEST);
  }

  const { action, password, token } = body as {
    action?: unknown;
    password?: unknown;
    token?: unknown;
  };

  if (!action || typeof action !== "string") {
    return apiError(request, ErrorCode.INVALID_REQUEST);
  }
  if (password != null && typeof password !== "string") {
    return apiError(request, ErrorCode.INVALID_REQUEST);
  }

  try {
    if (action === "info") {
      return await handleInfo(request, slug, password ?? undefined);
    }

    if (action === "download") {
      return await handleDownload(request, slug, password ?? undefined);
    }

    if (action === "refresh") {
      return await handleRefresh(request, slug, token);
    }

    return apiError(request, ErrorCode.INVALID_REQUEST);
  } catch (error) {
    console.error("File share error:", error);
    return internalError(request);
  }
}

// Keep GET for backward compatibility and direct downloads
export async function GET(request: NextRequest, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;

  if (!slug) {
    return apiError(request, ErrorCode.MISSING_DATA);
  }

  try {
    const url = new URL(request.url);
    const password = url.searchParams.get("password") || undefined;
    const token = url.searchParams.get("token");

    const result = await getFileShare(slug, password, { request, token });

    if (result.errorCode) {
      if (result.requiresPassword && !password) {
        const pageUrl = new URL(`/f/${slug}`, url.origin);
        return Response.redirect(pageUrl.toString(), 302);
      }

      return accessDeniedResponse(request, {
        errorCode: result.errorCode,
        retryAfter: result.retryAfter,
      });
    }

    const { storageKey, originalFilename } = result;

    if (!storageKey || !result.share) {
      return apiError(request, ErrorCode.FILE_NOT_FOUND);
    }

    // Without a pre-counted "download" token every request (Range requests included) is a view
    if (result.tokenPurpose !== "download") {
      if (!(await consumeView(result.share.id))) {
        return apiError(request, ErrorCode.SHARE_EXPIRED);
      }
      void logShareAccess(request, result.share.id);
    }

    return streamStoredFile(request, {
      key: storageKey,
      filename: originalFilename || "download",
      disposition: "inline-when-browsing",
    });
  } catch (error) {
    console.error("Download error:", error);
    return internalError(request);
  }
}
