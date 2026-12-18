import { NextRequest, NextResponse } from "next/server";
import { getSettingsCached } from "@/lib/settings";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { normalizeEmail, isEmailTaken } from "@/lib/normalize-email";
import { hashPassword, verifyPassword } from "@/lib/security";
import { apiError, internalError, ErrorCode } from "@/lib/api-errors";
import {
  isValidEmail,
  isValidPassword,
  PASSWORD_MIN_LENGTH,
  PASSWORD_MAX_LENGTH,
} from "@/lib/constants";
import { sendVerificationEmail } from "@/lib/email";
import { revokePasswordResetTokens, revokeUserApiKeys } from "@/lib/password-reset";
import crypto from "node:crypto";

const MAX_NAME_LENGTH = 100;

function isPrismaError(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

const VALID_TABS = new Set(["linkshare", "pasteshare", "fileshare"]);

type ProfileUpdateData = {
  name?: string;
  email?: string;
  emailVerified?: Date | null;
  password?: string;
  mustChangePassword?: boolean;
  sessionsValidFrom?: Date;
  defaultTab?: "linkshare" | "pasteshare" | "fileshare";
  notifyOnAccess?: boolean;
};

/** Validates and applies the display name and default tab, or returns an error response. */
function applyNameAndTab(
  request: NextRequest,
  name: unknown,
  defaultTab: unknown,
  updateData: ProfileUpdateData
): NextResponse | null {
  if (name !== undefined) {
    if (name !== null && typeof name !== "string") {
      return apiError(request, ErrorCode.INVALID_REQUEST);
    }
    if (typeof name === "string" && name.length > MAX_NAME_LENGTH) {
      return apiError(request, ErrorCode.DISPLAY_NAME_TOO_LONG);
    }
    updateData.name = name as string;
  }

  if (defaultTab !== undefined) {
    if (!VALID_TABS.has(defaultTab as string)) {
      return apiError(request, ErrorCode.INVALID_REQUEST);
    }
    updateData.defaultTab = defaultTab as ProfileUpdateData["defaultTab"];
  }
  return null;
}

/** Re-authenticates the user with their current password. */
async function checkCurrentPassword(
  request: NextRequest,
  currentPassword: string | undefined,
  hashedPassword: string
): Promise<NextResponse | null> {
  if (!currentPassword) {
    return apiError(request, ErrorCode.CURRENT_PASSWORD_REQUIRED);
  }
  const isPasswordValid = await verifyPassword(currentPassword, hashedPassword);
  if (!isPasswordValid) {
    return apiError(request, ErrorCode.INCORRECT_CURRENT_PASSWORD);
  }
  return null;
}

/** Validates and applies an email change. Returns whether verification is needed, or an error response. */
async function applyEmailChange(
  request: NextRequest,
  userId: string,
  rawEmail: unknown,
  hasPassword: boolean,
  updateData: ProfileUpdateData
): Promise<boolean | NextResponse> {
  const email = typeof rawEmail === "string" ? normalizeEmail(rawEmail) : rawEmail;
  if (typeof email !== "string" || !isValidEmail(email)) {
    return apiError(request, ErrorCode.INVALID_EMAIL_FORMAT);
  }

  // Another account in any case; the user's own row may differ from the new address by case only
  if (await isEmailTaken(email, userId)) {
    return apiError(request, ErrorCode.USER_ALREADY_EXISTS);
  }

  const settings = await getSettingsCached();
  const needsEmailVerification = !!(settings?.emailVerificationRequired && settings.smtpEnabled);

  updateData.email = email;
  // A new address is unverified until proven otherwise. Passwordless (SSO) accounts never get it
  // for free: emailVerified makes them eligible for verified-email SSO auto-links (src/lib/auth.ts),
  // so switching to someone else's address must not let their SSO sign-in land here.
  updateData.emailVerified = needsEmailVerification || !hasPassword ? null : new Date();
  return needsEmailVerification;
}

/** Validates and applies a password change, or returns an error response. */
async function applyPasswordChange(
  request: NextRequest,
  newPassword: unknown,
  currentHash: string | null,
  mustChangePassword: boolean,
  updateData: ProfileUpdateData
): Promise<NextResponse | null> {
  if (!currentHash) {
    return apiError(request, ErrorCode.FORBIDDEN);
  }

  if (typeof newPassword !== "string" || !isValidPassword(newPassword)) {
    return apiError(request, ErrorCode.PASSWORD_LENGTH, {
      min: PASSWORD_MIN_LENGTH,
      max: PASSWORD_MAX_LENGTH,
    });
  }

  // The forced change exists because someone else knows the current password
  if (mustChangePassword && (await verifyPassword(newPassword, currentHash))) {
    return apiError(request, ErrorCode.PASSWORD_UNCHANGED);
  }

  updateData.password = await hashPassword(newPassword);
  updateData.mustChangePassword = false;
  // Other sessions (a stolen one, say) are signed out; the client reopens its own (reopenSession)
  updateData.sessionsValidFrom = new Date();
  return null;
}

async function reauthenticate(
  request: NextRequest,
  currentPassword: string | undefined,
  currentHash: string | null
): Promise<NextResponse | null> {
  if (!currentHash) return null;
  return checkCurrentPassword(request, currentPassword, currentHash);
}

async function sendEmailChangeVerification(email: string) {
  const token = crypto.randomBytes(32).toString("hex");
  await prisma.verificationToken.create({
    data: {
      identifier: `email-verify:${email}`,
      token,
      expires: new Date(Date.now() + 24 * 60 * 60 * 1000),
    },
  });
  try {
    await sendVerificationEmail(email, token);
  } catch (emailError) {
    console.error("Failed to send verification email after email change:", emailError);
  }
}

export async function GET(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions);

    if (!session?.user?.id) {
      return apiError(request, ErrorCode.UNAUTHORIZED);
    }

    const user = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: {
        id: true,
        name: true,
        email: true,
        image: true,
        createdAt: true,
        isAdmin: true,
        defaultTab: true,
        notifyOnAccess: true,
      },
    });

    if (!user) {
      return apiError(request, ErrorCode.USER_NOT_FOUND);
    }

    return NextResponse.json({ user });
  } catch (error) {
    console.error("Error fetching user profile:", error);
    return internalError(request);
  }
}

/**
 * Saves the profile changes. A credential change must be applied to the password hash that was
 * verified before: if an admin or a reset changed it in between, the update matches nothing
 * (P2025) instead of undoing that change.
 */
async function saveProfileUpdate(
  userId: string,
  verifiedPasswordHash: string | null,
  credentialChange: boolean,
  updateData: ProfileUpdateData
) {
  const userUpdate = prisma.user.update({
    where: credentialChange ? { id: userId, password: verifiedPasswordHash } : { id: userId },
    data: updateData,
    select: {
      id: true,
      name: true,
      email: true,
      image: true,
      createdAt: true,
      defaultTab: true,
      notifyOnAccess: true,
    },
  });

  // A reset link requested before a new password or a new address must not outlive it (links
  // go to the old address). Same transaction: no window to use one, and no half-done change.
  if (updateData.password || updateData.email) {
    const [updatedUser] = await prisma.$transaction([
      userUpdate,
      revokePasswordResetTokens(userId),
      // API keys issued under the old password do not survive a password change
      ...(updateData.password ? [revokeUserApiKeys(userId)] : []),
    ]);
    return updatedUser;
  }
  return userUpdate;
}

type ProfileUser = {
  id: string;
  email: string | null;
  password: string | null;
  mustChangePassword: boolean;
};

/**
 * Validates the request body and builds the update. Returns an error response when a field is
 * invalid or re-authentication fails.
 */
async function prepareProfileUpdate(
  request: NextRequest,
  user: ProfileUser,
  data: Record<string, unknown>
): Promise<
  | NextResponse
  | { updateData: ProfileUpdateData; credentialChange: boolean; needsEmailVerification: boolean }
> {
  const { name, email, currentPassword, newPassword, defaultTab, notifyOnAccess } = data as {
    name?: unknown;
    email?: string;
    currentPassword?: string;
    newPassword?: string;
    defaultTab?: unknown;
    notifyOnAccess?: unknown;
  };
  const updateData: ProfileUpdateData = {};

  const profileError = applyNameAndTab(request, name, defaultTab, updateData);
  if (profileError) return profileError;

  if (notifyOnAccess !== undefined && typeof notifyOnAccess !== "boolean") {
    return apiError(request, ErrorCode.INVALID_REQUEST);
  }
  if (typeof notifyOnAccess === "boolean") updateData.notifyOnAccess = notifyOnAccess;

  // Password-based accounts must re-authenticate before changing email or password
  const emailChanged =
    email !== undefined && (typeof email !== "string" || normalizeEmail(email) !== user.email);
  const credentialChange = emailChanged || !!newPassword;
  if (credentialChange) {
    const reauthError = await reauthenticate(request, currentPassword, user.password);
    if (reauthError) return reauthError;
  }

  let needsEmailVerification = false;
  if (emailChanged) {
    const emailResult = await applyEmailChange(
      request,
      user.id,
      email,
      !!user.password,
      updateData
    );
    if (emailResult instanceof NextResponse) return emailResult;
    needsEmailVerification = emailResult;
  }

  if (newPassword) {
    const passwordError = await applyPasswordChange(
      request,
      newPassword,
      user.password,
      user.mustChangePassword,
      updateData
    );
    if (passwordError) return passwordError;
  }

  return { updateData, credentialChange, needsEmailVerification };
}

export async function PATCH(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions);

    if (!session?.user?.id) {
      return apiError(request, ErrorCode.UNAUTHORIZED);
    }

    const data = await request.json();
    const user = await prisma.user.findUnique({
      where: { id: session.user.id },
    });

    if (!user) {
      return apiError(request, ErrorCode.USER_NOT_FOUND);
    }

    const prepared = await prepareProfileUpdate(request, user, data);
    if (prepared instanceof NextResponse) return prepared;
    const { updateData, credentialChange, needsEmailVerification } = prepared;

    const updatedUser = await saveProfileUpdate(
      session.user.id,
      user.password,
      credentialChange,
      updateData
    );

    if (needsEmailVerification && updateData.email) {
      await sendEmailChangeVerification(updateData.email);
    }

    return NextResponse.json({
      user: updatedUser,
      ...(needsEmailVerification && { requiresVerification: true }),
    });
  } catch (error) {
    if (isPrismaError(error, "P2025")) {
      return apiError(request, ErrorCode.CONCURRENT_UPDATE);
    }
    console.error("Error updating user profile:", error);
    return internalError(request);
  }
}
