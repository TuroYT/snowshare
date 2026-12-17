import { prisma } from "@/lib/prisma";
import { getSettingsCached } from "@/lib/settings";
import { encrypt } from "@/lib/crypto-link";
import {
  isValidUrl as validateUrl,
  PASSWORD_MIN_LENGTH,
  PASSWORD_MAX_LENGTH,
  isValidPasteLanguage,
  MAX_PASTE_SIZE,
} from "@/lib/constants";
import { getClientIp } from "@/lib/getClientIp";
import { isE2eText, maxE2ePasteLength } from "@/lib/e2e-format";
import { lookupIpGeolocation } from "@/lib/ip-geolocation";
import { emitShareEvent } from "@/lib/webhooks";
import {
  hashPassword,
  isValidSlug,
  resolveAnonExpiry,
  generateRandomSlug,
  MAX_ANON_EXPIRY_DAYS,
} from "@/lib/security";
import { ErrorCode } from "@/lib/api-errors";
import { parseMaxViews } from "@/lib/max-views";
import { isUniqueConstraintError } from "@/lib/prisma-errors";
import { NextRequest } from "next/server";
import type { pasteType, Share } from "@/generated/prisma";

export interface ShareContext {
  /** The authenticated user's ID, or null for anonymous. */
  userId: string | null;
  /** Whether the request is authenticated (session or API key). */
  isAuthenticated: boolean;
  /** Client IP for quota tracking. */
  ip: string;
}

function getContextFromRequest(request: NextRequest, overrideUserId?: string | null): ShareContext {
  return {
    userId: overrideUserId ?? null,
    isAuthenticated: overrideUserId != null,
    ip: getClientIp(request),
  };
}

/**
 * Strips server-only fields (password hash, uploader IP, storage key) from a share
 * before it is sent to a client, exposing `hasPassword` instead.
 */
export function toPublicShare<
  T extends { password?: string | null; ipSource?: string | null; filePath?: string | null },
>(share: T): Omit<T, "password" | "ipSource" | "filePath"> & { hasPassword: boolean } {
  const { password, ipSource: _ipSource, filePath: _filePath, ...rest } = share;
  return { ...rest, hasPassword: !!password };
}

// Callers run these checks in sequence: the order decides which error is reported first

type ShareError = { errorCode: ErrorCode; params?: Record<string, number> };

/** Either a validation error (errorCode, params) or the created share. */
type ShareCreationResult =
  | (ShareError & { share?: undefined })
  | { share: Share; errorCode?: undefined; params?: undefined };

type AnonShareSetting = "allowAnonLinkShare" | "allowAnonPasteShare" | "allowAnonFileShare";

/** Slug format, then uniqueness. Returns null when there is no slug or it is usable. */
async function validateRequestedSlug(slug: string | undefined): Promise<ShareError | null> {
  if (!slug) return null;
  if (!isValidSlug(slug)) {
    return { errorCode: ErrorCode.SLUG_INVALID };
  }
  const existing = await prisma.share.findUnique({ where: { slug }, select: { id: true } });
  if (existing) return { errorCode: ErrorCode.SLUG_ALREADY_TAKEN };
  return null;
}

function validateExpiration(expiresAt: Date | undefined): ShareError | null {
  if (!expiresAt) return null;
  if (Number.isNaN(expiresAt.getTime())) {
    return { errorCode: ErrorCode.INVALID_REQUEST };
  }
  if (expiresAt <= new Date()) {
    return { errorCode: ErrorCode.EXPIRATION_IN_PAST };
  }
  return null;
}

function validatePasswordLength(password: string | undefined): ShareError | null {
  if (
    password &&
    (password.length < PASSWORD_MIN_LENGTH || password.length > PASSWORD_MAX_LENGTH)
  ) {
    return {
      errorCode: ErrorCode.PASSWORD_INVALID_LENGTH,
      params: { min: PASSWORD_MIN_LENGTH, max: PASSWORD_MAX_LENGTH },
    };
  }
  return null;
}

/** Whether the admin settings allow anonymous users to create this kind of share. */
async function isAnonShareAllowed(setting: AnonShareSetting): Promise<boolean> {
  const settings = await getSettingsCached();
  return !settings || Boolean(settings[setting]);
}

/** Anonymous shares cannot expire later than the configured maximum. */
function validateAnonExpiryRange(expiresAt: Date): ShareError | null {
  const result = resolveAnonExpiry(new Date(expiresAt));
  if (result.error) {
    return { errorCode: ErrorCode.EXPIRATION_TOO_FAR, params: { days: MAX_ANON_EXPIRY_DAYS } };
  }
  return null;
}

/** Anonymous restrictions for link and paste shares: enabled, and an expiration is required. */
async function validateAnonymousExpiringShare(
  setting: AnonShareSetting,
  disabledCode: ErrorCode,
  expiresAt: Date | undefined
): Promise<ShareError | null> {
  if (!(await isAnonShareAllowed(setting))) {
    return { errorCode: disabledCode };
  }
  if (!expiresAt) {
    return { errorCode: ErrorCode.EXPIRATION_REQUIRED };
  }
  return validateAnonExpiryRange(expiresAt);
}

async function generateUniqueSlug(): Promise<string> {
  return generateRandomSlug(
    async (s) => !!(await prisma.share.findUnique({ where: { slug: s }, select: { id: true } }))
  );
}

/** Rejects a view limit that is not a positive integer up to the INT4 maximum. */
function validateMaxViews(maxViews: unknown): ShareError | null {
  return parseMaxViews(maxViews).valid ? null : { errorCode: ErrorCode.INVALID_MAX_VIEWS };
}

/** The validated limit (null for no limit); call validateMaxViews first. */
function resolveMaxViews(maxViews: unknown): number | null {
  const parsed = parseMaxViews(maxViews);
  return parsed.valid ? parsed.value : null;
}

/** Rejects non-string slug/password (JSON bodies are not type-checked by the routes). */
function validateOptionalStrings(slug: unknown, password: unknown): ShareError | null {
  if (slug != null && typeof slug !== "string") return { errorCode: ErrorCode.SLUG_INVALID };
  if (password != null && typeof password !== "string") {
    return { errorCode: ErrorCode.INVALID_REQUEST };
  }
  return null;
}

/** Creates the row; a slug taken between the availability check and the insert is reported. */
async function createShareRow(
  data: Parameters<typeof prisma.share.create>[0]["data"]
): Promise<ShareCreationResult> {
  try {
    return { share: await prisma.share.create({ data }) };
  } catch (error) {
    if (isUniqueConstraintError(error)) return { errorCode: ErrorCode.SLUG_ALREADY_TAKEN };
    throw error;
  }
}

export interface CreateLinkShareParams {
  urlOriginal: string;
  context: ShareContext;
  expiresAt?: Date;
  slug?: string;
  password?: string;
  /** Positive integer or numeric string; anything else is rejected with INVALID_MAX_VIEWS */
  maxViews?: unknown;
}

export async function createLinkShare(params: CreateLinkShareParams): Promise<ShareCreationResult> {
  const { context, expiresAt, maxViews } = params;
  let { urlOriginal, slug, password } = params;

  const urlValidation = validateUrl(urlOriginal);
  if (!urlValidation.valid) {
    return { errorCode: ErrorCode.INVALID_URL };
  }

  const typeError = validateOptionalStrings(slug, password);
  if (typeError) return typeError;

  const slugError = await validateRequestedSlug(slug);
  if (slugError) return slugError;

  const maxViewsError = validateMaxViews(maxViews);
  if (maxViewsError) return maxViewsError;

  const expirationError = validateExpiration(expiresAt);
  if (expirationError) return expirationError;

  const passwordError = validatePasswordLength(password);
  if (passwordError) return passwordError;

  if (!context.isAuthenticated) {
    const anonError = await validateAnonymousExpiringShare(
      "allowAnonLinkShare",
      ErrorCode.ANON_LINK_SHARE_DISABLED,
      expiresAt
    );
    if (anonError) return anonError;
  }

  if (password) {
    const hashedPassword = await hashPassword(password);
    urlOriginal = encrypt(urlOriginal, password);
    password = hashedPassword;
  }

  if (!slug) {
    slug = await generateUniqueSlug();
  }

  const parsedMaxViews = resolveMaxViews(maxViews);

  const created = await createShareRow({
    urlOriginal,
    expiresAt,
    slug,
    password: password || null,
    ownerId: context.userId,
    type: "URL",
    ipSource: context.ip,
    maxViews: parsedMaxViews,
  });
  if (!created.share) return created;
  const { share } = created;

  lookupIpGeolocation(context.ip);
  void emitShareEvent("share.created", share);
  return { share };
}

export interface CreatePasteShareParams {
  paste: string;
  pastelanguage: string;
  context: ShareContext;
  expiresAt?: Date;
  slug?: string;
  password?: string;
  /** Positive integer or numeric string; anything else is rejected with INVALID_MAX_VIEWS */
  maxViews?: unknown;
  /**
   * End-to-end encrypted paste: `paste` is ciphertext (`e2e1.…`) holding the content and its
   * language, encrypted in the browser; the server stores it as is.
   */
  e2e?: boolean;
}

/** Checks the paste content (plaintext or end-to-end ciphertext) and its language. */
function validatePasteContent(
  paste: unknown,
  pastelanguage: unknown,
  e2e: boolean
): ShareCreationResult | null {
  if (typeof paste !== "string" || paste.length < 1) {
    return { errorCode: ErrorCode.PASTE_CONTENT_EMPTY };
  }
  if (e2e && !isE2eText(paste, maxE2ePasteLength(MAX_PASTE_SIZE))) {
    return { errorCode: ErrorCode.E2E_INVALID_PAYLOAD };
  }
  if (!e2e && paste.length > MAX_PASTE_SIZE) {
    return {
      errorCode: ErrorCode.FILE_TOO_LARGE,
      params: { maxSizeMB: Math.round(MAX_PASTE_SIZE / (1024 * 1024)) },
    };
  }
  if (typeof pastelanguage !== "string" || !isValidPasteLanguage(pastelanguage)) {
    return { errorCode: ErrorCode.PASTE_LANGUAGE_INVALID };
  }
  return null;
}

export async function createPasteShare(
  params: CreatePasteShareParams
): Promise<ShareCreationResult> {
  const { context, expiresAt, maxViews } = params;
  const { paste, pastelanguage } = params;
  const e2e = params.e2e === true;
  let { slug, password } = params;

  const contentError = validatePasteContent(paste, pastelanguage, e2e);
  if (contentError) return contentError;

  const typeError = validateOptionalStrings(slug, password);
  if (typeError) return typeError;

  const slugError = await validateRequestedSlug(slug);
  if (slugError) return slugError;

  const maxViewsError = validateMaxViews(maxViews);
  if (maxViewsError) return maxViewsError;

  const expirationError = validateExpiration(expiresAt);
  if (expirationError) return expirationError;

  const passwordError = validatePasswordLength(password);
  if (passwordError) return passwordError;

  if (!context.isAuthenticated) {
    const anonError = await validateAnonymousExpiringShare(
      "allowAnonPasteShare",
      ErrorCode.ANON_PASTE_SHARE_DISABLED,
      expiresAt
    );
    if (anonError) return anonError;
  }

  // Encrypt the content with the plaintext password, then hash the password. End-to-end
  // encrypted content is already unreadable here: the password only gates access to it.
  const serverEncrypted = !!password && !e2e;
  const storedPaste = serverEncrypted ? encrypt(paste, password!) : paste;
  if (password) {
    password = await hashPassword(password);
  }

  if (!slug) {
    slug = await generateUniqueSlug();
  }

  const parsedMaxViews = resolveMaxViews(maxViews);

  const created = await createShareRow({
    paste: storedPaste,
    pasteEncrypted: serverEncrypted,
    e2e,
    pastelanguage: pastelanguage as pasteType,
    expiresAt,
    slug,
    password: password || null,
    ownerId: context.userId,
    type: "PASTE",
    ipSource: context.ip,
    maxViews: parsedMaxViews,
  });
  if (!created.share) return created;
  const { share } = created;

  lookupIpGeolocation(context.ip);
  void emitShareEvent("share.created", share);
  return { share };
}

export interface CreateFileShareParams {
  filename: string;
  filePath: string;
  /** File size in bytes (used for quota accounting) */
  size?: number;
  context: ShareContext;
  expiresAt?: Date;
  slug?: string;
  password?: string;
  /** Positive integer or numeric string; anything else is rejected with INVALID_MAX_VIEWS */
  maxViews?: unknown;
}

export async function createFileShare(params: CreateFileShareParams): Promise<ShareCreationResult> {
  const { context, expiresAt, maxViews, filePath, filename: _filename } = params;
  let { slug, password } = params;

  const typeError = validateOptionalStrings(slug, password);
  if (typeError) return typeError;

  const slugError = await validateRequestedSlug(slug);
  if (slugError) return slugError;

  const maxViewsError = validateMaxViews(maxViews);
  if (maxViewsError) return maxViewsError;

  const expirationError = validateExpiration(expiresAt);
  if (expirationError) return expirationError;

  const passwordError = validatePasswordLength(password);
  if (passwordError) return passwordError;

  if (!context.isAuthenticated) {
    if (!(await isAnonShareAllowed("allowAnonFileShare"))) {
      return { errorCode: ErrorCode.ANON_FILE_SHARE_DISABLED };
    }
    if (expiresAt) {
      const expiryError = validateAnonExpiryRange(expiresAt);
      if (expiryError) return expiryError;
    } else {
      const result = resolveAnonExpiry(null);
      params.expiresAt = result.date;
    }
  }

  if (password) {
    password = await hashPassword(password);
  }

  if (!slug) {
    slug = await generateUniqueSlug();
  }

  const parsedMaxViews = resolveMaxViews(maxViews);

  const created = await createShareRow({
    filePath,
    size: params.size != null ? BigInt(params.size) : null,
    slug,
    type: "FILE",
    password: password || null,
    expiresAt: params.expiresAt,
    ipSource: context.ip,
    ownerId: context.userId,
    isBulk: false,
    maxViews: parsedMaxViews,
  });
  if (!created.share) return created;
  const { share } = created;

  lookupIpGeolocation(context.ip);
  return { share };
}

export { getContextFromRequest };
