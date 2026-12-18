import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { normalizeEmail, isEmailTaken } from "@/lib/normalize-email";
import { NextRequest, NextResponse } from "next/server";
import {
  isValidEmail,
  isValidPassword,
  PASSWORD_MIN_LENGTH,
  PASSWORD_MAX_LENGTH,
} from "@/lib/constants";
import { apiError, internalError, ErrorCode } from "@/lib/api-errors";
import { hashPassword } from "@/lib/security";
import { revokePasswordResetTokens, revokeUserApiKeys } from "@/lib/password-reset";
import { deleteShareFiles } from "@/lib/storage";
import { emitShareEvent } from "@/lib/webhooks";
import type { Prisma } from "@/generated/prisma";

const SERIALIZATION_RETRIES = 3;
/** Deleting a user with thousands of shares can exceed Prisma's 5 s default. */
const USER_TX_TIMEOUT_MS = 30_000;

type AdminChange =
  | { ok: true; deletedShares: Prisma.ShareGetPayload<{ include: { files: true } }>[] }
  | { ok: false; reason: "NOT_FOUND" | "LAST_ADMIN" };

/**
 * Runs a transaction that counts admins before changing one. Serializable isolation makes two
 * concurrent "remove an admin" requests conflict instead of both seeing the other admin
 * still there; the loser is retried and then sees the up-to-date count.
 */
async function runAdminTransaction(
  fn: (tx: Prisma.TransactionClient) => Promise<AdminChange>
): Promise<AdminChange> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await prisma.$transaction(fn, {
        isolationLevel: "Serializable" satisfies Prisma.TransactionIsolationLevel,
        timeout: USER_TX_TIMEOUT_MS,
      });
    } catch (error) {
      const conflict = (error as { code?: string } | null)?.code === "P2034";
      if (!conflict || attempt >= SERIALIZATION_RETRIES) throw error;
    }
  }
}

/** True when removing the admin role from `target` would leave no administrator. */
async function isLastAdmin(tx: Prisma.TransactionClient, userId: string): Promise<boolean> {
  const others = await tx.user.count({ where: { isAdmin: true, id: { not: userId } } });
  return others === 0;
}

async function demoteUser(userId: string): Promise<AdminChange> {
  return runAdminTransaction(async (tx) => {
    const target = await tx.user.findUnique({ where: { id: userId }, select: { isAdmin: true } });
    if (!target) return { ok: false, reason: "NOT_FOUND" };
    if (target.isAdmin && (await isLastAdmin(tx, userId))) {
      return { ok: false, reason: "LAST_ADMIN" };
    }
    await tx.user.update({ where: { id: userId }, data: { isAdmin: false } });
    return { ok: true, deletedShares: [] };
  });
}

/** Deletes the user and every share they own (DB rows first; stored files are removed afterwards). */
async function deleteUser(userId: string): Promise<AdminChange> {
  return runAdminTransaction(async (tx) => {
    const target = await tx.user.findUnique({ where: { id: userId }, select: { isAdmin: true } });
    if (!target) return { ok: false, reason: "NOT_FOUND" };
    if (target.isAdmin && (await isLastAdmin(tx, userId))) {
      return { ok: false, reason: "LAST_ADMIN" };
    }
    const deletedShares = await tx.share.findMany({
      where: { ownerId: userId },
      include: { files: true },
    });
    // ShareFile and ShareAccessLog rows go with their share (onDelete: Cascade)
    await tx.share.deleteMany({ where: { ownerId: userId } });
    // Reverse shares and API keys cascade from the user row
    await tx.user.delete({ where: { id: userId } });
    return { ok: true, deletedShares };
  });
}

/** Removes the stored files of deleted shares. Failures are logged: the DB rows are already gone. */
async function cleanupDeletedShares(
  shares: Prisma.ShareGetPayload<{ include: { files: true } }>[]
) {
  for (const share of shares) {
    try {
      await deleteShareFiles(share);
    } catch (error) {
      console.error("Error deleting files of share %s:", share.id, error);
    }
    void emitShareEvent("share.deleted", share);
  }
}

export async function GET(request: NextRequest) {
  const session = await getServerSession(authOptions);

  if (!session?.user?.id) {
    return apiError(request, ErrorCode.UNAUTHORIZED);
  }

  const user = await prisma.user.findUnique({
    where: { id: session.user.id },
  });

  if (!user?.isAdmin) {
    return apiError(request, ErrorCode.ADMIN_ONLY);
  }

  try {
    const { searchParams } = new URL(request.url);
    const limitParam = searchParams.get("limit");
    const offsetParam = searchParams.get("offset");

    let take: number | undefined;
    if (limitParam !== null) {
      const parsedLimit = Number.parseInt(limitParam, 10);
      if (!Number.isNaN(parsedLimit)) {
        take = Math.min(100, Math.max(1, parsedLimit));
      }
    }

    let skip: number | undefined;
    if (offsetParam !== null) {
      const parsedOffset = Number.parseInt(offsetParam, 10);
      if (!Number.isNaN(parsedOffset) && parsedOffset >= 0) {
        skip = parsedOffset;
      }
    }

    const users = await prisma.user.findMany({
      select: {
        id: true,
        email: true,
        name: true,
        isAdmin: true,
        ssoAutoLink: true,
        mustChangePassword: true,
        createdAt: true,
        _count: {
          select: { shares: true },
        },
      },
      orderBy: { createdAt: "desc" },
      ...(take !== undefined ? { take } : {}),
      ...(skip !== undefined ? { skip } : {}),
    });

    return NextResponse.json({ users });
  } catch (error) {
    console.error("Error fetching users:", error);
    return internalError(request);
  }
}

/** Sets a user's password (lost password), optionally forcing them to pick their own at sign-in. */
async function setUserPassword(
  request: NextRequest,
  userId: unknown,
  password: unknown,
  mustChangePassword: unknown
): Promise<NextResponse> {
  if (typeof userId !== "string") {
    return apiError(request, ErrorCode.INVALID_REQUEST);
  }
  if (mustChangePassword !== undefined && typeof mustChangePassword !== "boolean") {
    return apiError(request, ErrorCode.INVALID_REQUEST);
  }
  if (typeof password !== "string" || !isValidPassword(password)) {
    return apiError(request, ErrorCode.PASSWORD_LENGTH, {
      min: PASSWORD_MIN_LENGTH,
      max: PASSWORD_MAX_LENGTH,
    });
  }

  const target = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
  if (!target) {
    return apiError(request, ErrorCode.USER_NOT_FOUND);
  }

  const hashedPassword = await hashPassword(password);
  // One transaction: a reset link requested before the admin stepped in cannot be used between
  // the two writes to undo the new password
  await prisma.$transaction([
    prisma.user.update({
      where: { id: userId },
      data: {
        password: hashedPassword,
        mustChangePassword: mustChangePassword === true,
        // Sessions opened with the old password (a compromised account, say) stop working
        sessionsValidFrom: new Date(),
      },
    }),
    revokePasswordResetTokens(userId),
    revokeUserApiKeys(userId),
  ]);
  return NextResponse.json({ success: true });
}

export async function PATCH(request: NextRequest) {
  const session = await getServerSession(authOptions);

  if (!session?.user?.id) {
    return apiError(request, ErrorCode.UNAUTHORIZED);
  }

  const user = await prisma.user.findUnique({
    where: { id: session.user.id },
  });

  if (!user?.isAdmin) {
    return apiError(request, ErrorCode.ADMIN_ONLY);
  }

  try {
    const { userId, action, password, mustChangePassword } = await request.json();

    if (!userId || !action) {
      return apiError(request, ErrorCode.MISSING_DATA);
    }

    // Arm or cancel the one-time SSO auto-link (allowed on self: it only affects the next SSO sign-in)
    if (action === "enableSsoAutoLink" || action === "disableSsoAutoLink") {
      await prisma.user.update({
        where: { id: userId },
        data: { ssoAutoLink: action === "enableSsoAutoLink" },
      });
      return NextResponse.json({ success: true });
    }

    if (userId === session.user.id && action !== "view") {
      return apiError(request, ErrorCode.FORBIDDEN);
    }

    if (action === "setPassword") {
      return await setUserPassword(request, userId, password, mustChangePassword);
    }

    if (action === "promote") {
      await prisma.user.update({
        where: { id: userId },
        data: { isAdmin: true },
      });
      return NextResponse.json({ success: true });
    }

    if (action === "demote") {
      const result = await demoteUser(userId);
      if (!result.ok) {
        return apiError(
          request,
          result.reason === "LAST_ADMIN" ? ErrorCode.LAST_ADMIN : ErrorCode.USER_NOT_FOUND
        );
      }
      return NextResponse.json({ success: true });
    }

    if (action === "delete") {
      const result = await deleteUser(userId);
      if (!result.ok) {
        return apiError(
          request,
          result.reason === "LAST_ADMIN" ? ErrorCode.LAST_ADMIN : ErrorCode.USER_NOT_FOUND
        );
      }
      await cleanupDeletedShares(result.deletedShares);
      return NextResponse.json({ success: true });
    }

    return apiError(request, ErrorCode.INVALID_REQUEST);
  } catch (error) {
    console.error("Error updating user:", error);
    return internalError(request);
  }
}

/** Validates the new-user payload, returning an error response if invalid. */
function validateNewUser(
  request: NextRequest,
  email: unknown,
  password: unknown,
  ssoAutoLink: unknown,
  mustChangePassword: unknown
): NextResponse | null {
  if (!email || typeof email !== "string") {
    return apiError(request, ErrorCode.EMAIL_PASSWORD_REQUIRED);
  }

  if (!isValidEmail(email)) {
    return apiError(request, ErrorCode.INVALID_EMAIL_FORMAT);
  }

  // Explicit boolean validation — reject non-boolean values (e.g. "true" as a string) with a 400
  if (ssoAutoLink !== undefined && typeof ssoAutoLink !== "boolean") {
    return apiError(request, ErrorCode.INVALID_REQUEST);
  }

  if (mustChangePassword !== undefined && typeof mustChangePassword !== "boolean") {
    return apiError(request, ErrorCode.INVALID_REQUEST);
  }

  // Password is required unless this is an SSO-only user
  if (ssoAutoLink !== true && (!password || typeof password !== "string")) {
    return apiError(request, ErrorCode.EMAIL_PASSWORD_REQUIRED);
  }

  // Validate password length whenever a password is provided, even for SSO users
  const hasPassword = password !== undefined && password !== null && password !== "";
  if (hasPassword && (typeof password !== "string" || !isValidPassword(password))) {
    return apiError(request, ErrorCode.PASSWORD_LENGTH, {
      min: PASSWORD_MIN_LENGTH,
      max: PASSWORD_MAX_LENGTH,
    });
  }
  return null;
}

export async function POST(request: NextRequest) {
  const session = await getServerSession(authOptions);

  if (!session?.user?.id) {
    return apiError(request, ErrorCode.UNAUTHORIZED);
  }

  const user = await prisma.user.findUnique({
    where: { id: session.user.id },
  });

  if (!user?.isAdmin) {
    return apiError(request, ErrorCode.ADMIN_ONLY);
  }

  try {
    const {
      email: rawEmail,
      name,
      password,
      isAdmin: makeAdmin,
      ssoAutoLink,
      mustChangePassword,
    } = await request.json();

    const email = typeof rawEmail === "string" ? normalizeEmail(rawEmail) : rawEmail;
    const validationError = validateNewUser(
      request,
      email,
      password,
      ssoAutoLink,
      mustChangePassword
    );
    if (validationError) return validationError;
    const ssoAutoLinkBool = ssoAutoLink === true;

    if (await isEmailTaken(email)) {
      return apiError(request, ErrorCode.USER_ALREADY_EXISTS);
    }

    const hashedPassword = password ? await hashPassword(password) : undefined;

    const newUser = await prisma.user.create({
      data: {
        email,
        name: name || undefined,
        password: hashedPassword,
        isAdmin: makeAdmin || false,
        ssoAutoLink: ssoAutoLinkBool,
        // Meaningless without a password to replace
        mustChangePassword: mustChangePassword === true && !!hashedPassword,
      },
      select: {
        id: true,
        email: true,
        name: true,
        isAdmin: true,
        ssoAutoLink: true,
        mustChangePassword: true,
        createdAt: true,
        _count: { select: { shares: true } },
      },
    });

    return NextResponse.json({ user: newUser }, { status: 201 });
  } catch (error) {
    console.error("Error creating user:", error);
    return internalError(request);
  }
}
