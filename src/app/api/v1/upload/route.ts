/**
 * POST /api/v1/upload — Upload a file via multipart/form-data
 *
 * Fields:
 *   file       — the file (required)
 *   slug       — custom slug (optional)
 *   password   — password protection (optional)
 *   expiresAt  — ISO 8601 expiration date (optional)
 *   maxViews   — max view count (optional)
 */

import { NextRequest, NextResponse } from "next/server";
import { emitShareEvent } from "@/lib/webhooks";
import { mkdir } from "node:fs/promises";
import { authenticateApiRequest } from "@/lib/api-auth";
import { rateLimitResponse } from "@/lib/rate-limit";
import { createFileShare } from "@/lib/shares";
import { generateSafeFilename } from "@/lib/files";
import { getClientIp } from "@/lib/getClientIp";
import { getUploadDir } from "@/lib/constants";
import { getUploadLimits } from "@/lib/quota-shared";
import { prisma } from "@/lib/prisma";
import { apiError, ErrorCode } from "@/lib/api-errors";
import {
  MultipartError,
  receiveMultipart,
  removeTempFiles,
  type ReceivedFile,
} from "@/lib/multipart-upload";
import {
  moveToStorage,
  rollbackShare,
  uploadErrorResponse,
  UploadError,
  withIpQuota,
} from "@/lib/upload-share";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type UploadLimits = Awaited<ReturnType<typeof getUploadLimits>>;

/** Keeps this endpoint's documented status codes (default ErrorCode mapping). */
function multipartErrorResponse(request: NextRequest, error: unknown, limits: UploadLimits) {
  if (error instanceof UploadError && error.code === ErrorCode.IP_QUOTA_EXCEEDED) {
    return apiError(request, ErrorCode.IP_QUOTA_EXCEEDED, { quota: limits.ipQuotaMB });
  }
  if (error instanceof MultipartError && error.kind === "FILE_TOO_LARGE") {
    return apiError(request, ErrorCode.FILE_TOO_LARGE, { maxSizeMB: limits.maxFileSizeMB });
  }
  if (error instanceof MultipartError && error.kind === "TOTAL_TOO_LARGE") {
    return apiError(request, ErrorCode.IP_QUOTA_EXCEEDED, { quota: limits.ipQuotaMB });
  }
  return uploadErrorResponse(request, error, limits);
}

export async function POST(request: NextRequest) {
  const auth = await authenticateApiRequest(request);
  if (auth.retryAfter) return rateLimitResponse(request, auth.retryAfter);
  const { user } = auth;
  const ip = getClientIp(request);
  const isAuthenticated = user != null;

  const context = {
    userId: user?.id ?? null,
    isAuthenticated,
    ip,
  };

  const limits = await getUploadLimits(ip, isAuthenticated);
  if (limits.remainingQuotaBytes <= 0) {
    return apiError(request, ErrorCode.IP_QUOTA_EXCEEDED, { quota: limits.ipQuotaMB });
  }

  let files: ReceivedFile[] = [];
  try {
    const uploadsDir = getUploadDir();
    await mkdir(uploadsDir, { recursive: true });

    // Stream the file to disk while enforcing size limits (the body is never buffered)
    const received = await receiveMultipart(request, {
      tempDir: uploadsDir,
      maxFileBytes: limits.maxFileSizeBytes,
      maxTotalBytes: limits.remainingQuotaBytes,
      maxFiles: 1,
      acceptFile: (fieldName) => fieldName === "file",
    });
    files = received.files;
    const { fields } = received;

    const file = files[0];
    if (!file) return apiError(request, ErrorCode.FILE_REQUIRED);

    const expiresAt = fields.expiresAt ? new Date(fields.expiresAt) : undefined;
    if (expiresAt && Number.isNaN(expiresAt.getTime())) {
      await removeTempFiles(files);
      return apiError(request, ErrorCode.INVALID_REQUEST);
    }
    const maxViews = fields.maxViews ? Number.parseInt(fields.maxViews, 10) : undefined;

    // Create share record with the temporary path first
    const tempKey = file.tempPath.slice(uploadsDir.length + 1);
    // Re-check the quota now that the bytes are here: parallel uploads may have used it up
    const result = await withIpQuota(ip, isAuthenticated, file.size, () =>
      createFileShare({
        filename: file.filename,
        filePath: tempKey,
        size: file.size,
        context,
        expiresAt,
        slug: fields.slug || undefined,
        password: fields.password || undefined,
        maxViews,
      })
    );

    if (result.errorCode || !result.share) {
      await removeTempFiles(files);
      return apiError(request, result.errorCode as ErrorCode, result.params);
    }

    const share = result.share;

    // Move to canonical name: {shareId}_{originalName}
    const safeFilename = generateSafeFilename(file.filename, share.id);
    try {
      await moveToStorage(file.tempPath, safeFilename);
      await prisma.share.update({
        where: { id: share.id },
        data: { filePath: safeFilename },
      });
    } catch (error) {
      await rollbackShare(share.id);
      throw error;
    }
    void emitShareEvent("share.created", share);

    return NextResponse.json(
      {
        share: {
          slug: share.slug,
          url: `/f/${share.slug}`,
          expiresAt: share.expiresAt,
        },
      },
      { status: 201 }
    );
  } catch (error) {
    await removeTempFiles(files);
    return multipartErrorResponse(request, error, limits);
  }
}
