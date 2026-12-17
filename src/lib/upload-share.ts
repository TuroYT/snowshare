/**
 * Shared logic for turning uploaded files into FILE shares.
 * Used by the tus server (server.js), /api/upload, /api/upload/bulk and /api/v1/upload.
 */

import { rename, unlink } from "node:fs/promises";
import path from "node:path";
import { prisma } from "@/lib/prisma";
import type { NextRequest } from "next/server";
import { apiErrorWithStatus, ErrorCode, internalError, type ErrorParams } from "@/lib/api-errors";
import { MultipartError, type ReceivedFile } from "@/lib/multipart-upload";
import { generateSafeFilename } from "@/lib/files";
import { getUploadLimits } from "@/lib/quota-shared";
import { getMimeType } from "@/lib/mime-types";
import { getUploadDir, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "@/lib/constants";
import { getSettingsCached } from "@/lib/settings";
import { E2E_META_MAX_LENGTH, isE2eText, parseE2eFlag } from "@/lib/e2e-format";
import { deleteShareFiles, isS3Enabled, uploadToStorage } from "@/lib/storage";
import { lookupIpGeolocation } from "@/lib/ip-geolocation";
import { parseMaxViews } from "@/lib/max-views";
import { isUniqueConstraintError } from "@/lib/prisma-errors";
import {
  generateRandomSlug,
  getMaxAnonExpiry,
  hashPassword,
  isValidSlug,
  MAX_ANON_EXPIRY_DAYS,
} from "@/lib/security";

export const MAX_NOTE_LENGTH = 2000;

/** Error carrying the HTTP status and translated error code to return to the client. */
export class UploadError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: ErrorCode,
    public readonly params?: ErrorParams
  ) {
    super(code);
    this.name = "UploadError";
  }
}

export interface UploadContext {
  clientIp: string;
  userId: string | null;
  isAuthenticated: boolean;
}

export interface RawUploadOptions {
  slug?: string | null;
  password?: string | null;
  expiresAt?: string | Date | null;
  maxViews?: number | string | null;
  note?: string | null;
  /** End-to-end encrypted share ("1"/"true"): see src/lib/e2e-format.ts */
  e2e?: string | boolean | null;
  /** Encrypted share metadata (note, single-file name and type) of an E2E share */
  e2eMeta?: string | null;
}

export interface ResolvedUploadOptions {
  slug: string | null;
  passwordHash: string | null;
  expiresAt: Date | null;
  maxViews: number | null;
  note: string | null;
  e2e: boolean;
  e2eMeta: string | null;
}

/** Rejects anonymous uploads when the admin disabled anonymous file sharing. */
export async function assertFileUploadAllowed(context: UploadContext): Promise<void> {
  if (context.isAuthenticated) return;
  const settings = await getSettingsCached();
  if (settings && !settings.allowAnonFileShare) {
    throw new UploadError(403, ErrorCode.ANON_FILE_SHARE_DISABLED);
  }
}

export interface ValidatedUploadOptions {
  slug: string | null;
  password: string | null;
  expiresAt: Date | null;
  maxViews: number | null;
  note: string | null;
  e2e: boolean;
  e2eMeta: string | null;
}

type AnonExpiryMode = "clamp" | "reject";

/** Parses the requested expiration; an invalid date is rejected or ignored depending on the mode. */
function parseRequestedExpiry(
  raw: RawUploadOptions["expiresAt"],
  anonExpiry: AnonExpiryMode
): Date | null {
  if (!raw) return null;
  const expiresAt = new Date(raw);
  if (Number.isNaN(expiresAt.getTime())) {
    if (anonExpiry === "reject") throw new UploadError(400, ErrorCode.INVALID_DATE_FORMAT);
    return null;
  }
  return expiresAt;
}

/** Anonymous uploads always expire, at most at the configured maximum. */
function applyAnonExpiryLimit(expiresAt: Date | null, anonExpiry: AnonExpiryMode): Date {
  const maxExpiry = getMaxAnonExpiry();
  if (!expiresAt) return maxExpiry;
  if (expiresAt > maxExpiry) {
    if (anonExpiry === "reject") {
      throw new UploadError(400, ErrorCode.EXPIRATION_TOO_FAR, { days: MAX_ANON_EXPIRY_DAYS });
    }
    return maxExpiry;
  }
  return expiresAt;
}

/** Same rules as the JSON API; an invalid limit is rejected instead of becoming unlimited. */
function parseUploadMaxViews(raw: RawUploadOptions["maxViews"]): number | null {
  const parsed = parseMaxViews(raw);
  if (!parsed.valid) throw new UploadError(400, ErrorCode.INVALID_MAX_VIEWS);
  return parsed.value;
}

async function validateUploadSlug(
  raw: RawUploadOptions["slug"],
  checkAvailability: boolean
): Promise<string | null> {
  const slug = raw?.trim() || null;
  if (!slug) return null;
  if (!isValidSlug(slug)) throw new UploadError(400, ErrorCode.SLUG_INVALID);
  if (checkAvailability) {
    const existing = await prisma.share.findUnique({ where: { slug }, select: { id: true } });
    if (existing) throw new UploadError(409, ErrorCode.SLUG_ALREADY_TAKEN);
  }
  return slug;
}

function validateUploadPassword(raw: RawUploadOptions["password"]): string | null {
  const password = raw?.trim() || null;
  if (
    password &&
    (password.length < PASSWORD_MIN_LENGTH || password.length > PASSWORD_MAX_LENGTH)
  ) {
    throw new UploadError(400, ErrorCode.PASSWORD_INVALID_LENGTH, {
      min: PASSWORD_MIN_LENGTH,
      max: PASSWORD_MAX_LENGTH,
    });
  }
  return password;
}

/**
 * End-to-end encrypted shares keep their note inside the encrypted metadata: a plaintext note
 * would defeat the point, so only ciphertext is accepted.
 */
function validateE2eOptions(raw: RawUploadOptions): { e2e: boolean; e2eMeta: string | null } {
  const e2e = parseE2eFlag(raw.e2e);
  const e2eMeta = raw.e2eMeta || null;
  if (e2eMeta !== null && !(e2e && isE2eText(e2eMeta, E2E_META_MAX_LENGTH))) {
    throw new UploadError(400, ErrorCode.E2E_INVALID_PAYLOAD);
  }
  return { e2e, e2eMeta };
}

/**
 * Validates and normalizes user-supplied share options (no hashing, cheap to call early).
 *
 * Anonymous expiration: "clamp" silently caps it to the maximum (tus behaviour),
 * "reject" returns EXPIRATION_TOO_FAR (multipart endpoints behaviour).
 */
export async function validateUploadOptions(
  raw: RawUploadOptions,
  context: UploadContext,
  {
    anonExpiry = "reject",
    checkSlugAvailability = true,
  }: {
    anonExpiry?: AnonExpiryMode;
    checkSlugAvailability?: boolean;
  } = {}
): Promise<ValidatedUploadOptions> {
  const maxViews = parseUploadMaxViews(raw.maxViews);
  const slug = await validateUploadSlug(raw.slug, checkSlugAvailability);

  let expiresAt = parseRequestedExpiry(raw.expiresAt, anonExpiry);
  if (!context.isAuthenticated) {
    expiresAt = applyAnonExpiryLimit(expiresAt, anonExpiry);
  }

  const password = validateUploadPassword(raw.password);
  const { e2e, e2eMeta } = validateE2eOptions(raw);

  return {
    slug,
    password,
    expiresAt,
    maxViews,
    note: e2e ? null : raw.note?.slice(0, MAX_NOTE_LENGTH) || null,
    e2e,
    e2eMeta,
  };
}

/** Validates the options and hashes the password, ready for createFileShareRecord(). */
export async function resolveUploadOptions(
  raw: RawUploadOptions,
  context: UploadContext,
  validation?: Parameters<typeof validateUploadOptions>[2]
): Promise<ResolvedUploadOptions> {
  const { password, ...options } = await validateUploadOptions(raw, context, validation);
  return { ...options, passwordHash: password ? await hashPassword(password) : null };
}

/** Per-IP chain of pending quota checks (shared by all route bundles of the process). */
function quotaLocks(): Map<string, Promise<void>> {
  const store = globalThis as { __snowshareQuotaLocks?: Map<string, Promise<void>> };
  store.__snowshareQuotaLocks ??= new Map();
  return store.__snowshareQuotaLocks;
}

/**
 * Runs `create` (which must make the uploaded bytes count towards the IP quota, e.g. by
 * creating the share) only if `bytes` still fit in the IP quota.
 *
 * The quota is re-read after the bytes were received: parallel uploads that each fitted when
 * they started are rejected once the earlier ones are recorded. Checks for the same IP are
 * serialized so two uploads cannot both pass the check before either one is recorded.
 * Throws UploadError(429, IP_QUOTA_EXCEEDED) otherwise; the caller deletes the stored bytes.
 */
export async function withIpQuota<T>(
  clientIp: string,
  isAuthenticated: boolean,
  bytes: number,
  create: () => Promise<T>
): Promise<T> {
  const locks = quotaLocks();
  const previous = locks.get(clientIp) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => mine);
  locks.set(clientIp, tail);

  await previous;
  try {
    const limits = await getUploadLimits(clientIp, isAuthenticated);
    if (bytes > limits.remainingQuotaBytes) {
      throw new UploadError(429, ErrorCode.IP_QUOTA_EXCEEDED, { quota: limits.ipQuotaMB });
    }
    return await create();
  } finally {
    release();
    if (locks.get(clientIp) === tail) locks.delete(clientIp);
  }
}

/**
 * Creates the FILE share row. A slug taken concurrently is reported as SLUG_ALREADY_TAKEN.
 */
export async function createFileShareRecord(
  options: ResolvedUploadOptions,
  context: UploadContext,
  { isBulk, size }: { isBulk: boolean; size?: number | null }
) {
  const slug =
    options.slug ??
    (await generateRandomSlug(
      async (s) => !!(await prisma.share.findUnique({ where: { slug: s }, select: { id: true } }))
    ));

  try {
    const share = await prisma.share.create({
      data: {
        slug,
        type: "FILE",
        filePath: isBulk ? null : "",
        size: !isBulk && size != null ? BigInt(size) : null,
        password: options.passwordHash,
        expiresAt: options.expiresAt,
        ipSource: context.clientIp,
        ownerId: context.userId,
        isBulk,
        maxViews: options.maxViews,
        note: options.note,
        e2e: options.e2e,
        e2eMeta: options.e2eMeta,
      },
    });
    lookupIpGeolocation(context.clientIp);
    return share;
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      throw new UploadError(409, ErrorCode.SLUG_ALREADY_TAKEN);
    }
    throw error;
  }
}

/**
 * Moves a finished temporary file to its final storage key:
 * uploaded to S3 when enabled (then removed locally), otherwise renamed into the upload dir.
 */
export async function moveToStorage(tempPath: string, key: string): Promise<void> {
  if (await isS3Enabled()) {
    await uploadToStorage(tempPath, key);
    await unlink(tempPath).catch((error) => {
      console.error("Upload: failed to remove temp file %s after S3 upload:", tempPath, error);
    });
    return;
  }
  await rename(tempPath, path.join(getUploadDir(), key));
}

/**
 * Moves received files into storage and records them on a bulk share. On failure, removes the
 * stored files and the share row, then rethrows.
 */
export async function storeBulkFiles(
  shareId: string,
  entries: { file: ReceivedFile; relativePath: string }[]
): Promise<void> {
  const stored: { filePath: string }[] = [];
  try {
    const rows = [];
    for (const { file, relativePath } of entries) {
      const key = generateSafeFilename(file.filename, shareId, { unique: true });
      await moveToStorage(file.tempPath, key);
      stored.push({ filePath: key });
      rows.push({
        shareId,
        filePath: key,
        originalName: file.filename,
        relativePath,
        size: BigInt(file.size),
        mimeType:
          file.mimeType !== "application/octet-stream" ? file.mimeType : getMimeType(file.filename),
      });
    }
    await prisma.shareFile.createMany({ data: rows });
  } catch (error) {
    // Leave nothing behind: stored files, then the share row
    await deleteShareFiles({ files: stored });
    await rollbackShare(shareId);
    throw error;
  }
}

/** Deletes a share created for an upload that could not be finalized. */
export async function rollbackShare(shareId: string): Promise<void> {
  await prisma.share.delete({ where: { id: shareId } }).catch((error) => {
    console.error("Upload: failed to roll back share %s:", shareId, error);
  });
}

const BYTES_PER_MB = 1024 * 1024;

/**
 * Translated error response for upload failures (UploadError, MultipartError or unexpected).
 */
export function uploadErrorResponse(
  request: NextRequest,
  error: unknown,
  limits?: { maxFileSizeBytes: number; ipQuotaBytes: number }
) {
  if (error instanceof UploadError) {
    return apiErrorWithStatus(request, error.code, error.status, error.params);
  }
  if (error instanceof MultipartError) {
    switch (error.kind) {
      case "FILE_TOO_LARGE":
        return apiErrorWithStatus(request, ErrorCode.FILE_TOO_LARGE, 413, {
          maxSizeMB: limits ? Math.round(limits.maxFileSizeBytes / BYTES_PER_MB) : undefined,
        });
      case "TOTAL_TOO_LARGE":
        return apiErrorWithStatus(request, ErrorCode.IP_QUOTA_EXCEEDED, 429, {
          quota: limits ? Math.round(limits.ipQuotaBytes / BYTES_PER_MB) : undefined,
        });
      case "TOO_MANY_FILES":
        return apiErrorWithStatus(request, ErrorCode.TOO_MANY_FILES, 400);
      case "INVALID_FILENAME":
        return apiErrorWithStatus(request, ErrorCode.FILENAME_INVALID, 400);
      default:
        console.error("Upload: malformed multipart request:", error.cause ?? error);
        return apiErrorWithStatus(request, ErrorCode.INVALID_REQUEST, 400);
    }
  }
  console.error("Upload: unexpected error:", error);
  return internalError(request);
}
