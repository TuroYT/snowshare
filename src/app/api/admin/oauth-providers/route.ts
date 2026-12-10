import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import type { Prisma } from "@/generated/prisma";
import { encrypt } from "@/lib/crypto-link";
import { getServerSession } from "next-auth";
import { getAuthOptions, invalidateProvidersCache } from "@/lib/auth";
import { isValidDisplayName } from "@/lib/validation";
import { apiError, internalError, ErrorCode } from "@/lib/api-errors";

interface ProviderInput {
  name: string;
  displayName: string;
  enabled: boolean | undefined;
  clientId: string | undefined;
  issuer: string | undefined;
  tenantId: string | undefined;
}

/**
 * Upserts a provider. When password sign-in is off, refuses to disable the last enabled
 * provider (nobody could sign in anymore). The check and the write share one serializable
 * transaction so two concurrent requests cannot each disable "the other" provider.
 */
async function saveProvider(input: ProviderInput, encryptedSecret: string | undefined) {
  const { name, displayName, enabled, clientId, issuer, tenantId } = input;
  for (let attempt = 1; ; attempt++) {
    try {
      return await prisma.$transaction(
        async (tx) => {
          if (enabled === false) {
            const existing = await tx.oAuthProvider.findUnique({
              where: { name },
              select: { enabled: true },
            });
            if (existing?.enabled) {
              const settings = await tx.settings.findFirst({
                select: { disableCredentialsLogin: true },
              });
              const otherEnabled = await tx.oAuthProvider.count({
                where: { enabled: true, name: { not: name } },
              });
              if (settings?.disableCredentialsLogin && otherEnabled === 0) {
                return { ok: false as const };
              }
            }
          }
          const provider = await tx.oAuthProvider.upsert({
            where: { name },
            create: {
              name,
              displayName,
              enabled,
              clientId,
              clientSecret: encryptedSecret,
              issuer,
              tenantId,
            },
            update: {
              displayName,
              enabled,
              clientId,
              ...(encryptedSecret && { clientSecret: encryptedSecret }),
              issuer,
              tenantId,
            },
          });
          return { ok: true as const, provider };
        },
        { isolationLevel: "Serializable" satisfies Prisma.TransactionIsolationLevel }
      );
    } catch (error) {
      const conflict = (error as { code?: string } | null)?.code === "P2034";
      if (!conflict || attempt >= 3) throw error;
    }
  }
}

export async function GET(request: NextRequest) {
  const authOptions = await getAuthOptions();
  const session = await getServerSession(authOptions);

  if (!session?.user?.id) {
    return apiError(request, ErrorCode.UNAUTHORIZED);
  }

  const user = await prisma.user.findUnique({
    where: { id: session.user.id },
    select: { isAdmin: true },
  });

  if (!user?.isAdmin) {
    return apiError(request, ErrorCode.ADMIN_ONLY);
  }

  const providers = await prisma.oAuthProvider.findMany({
    select: {
      id: true,
      name: true,
      displayName: true,
      enabled: true,
      clientId: true,
      issuer: true,
      tenantId: true,
      updatedAt: true,
      // Never return clientSecret
    },
  });

  return NextResponse.json({ providers });
}

export async function POST(request: NextRequest) {
  const authOptions = await getAuthOptions();
  const session = await getServerSession(authOptions);

  if (!session?.user?.id) {
    return apiError(request, ErrorCode.UNAUTHORIZED);
  }

  const user = await prisma.user.findUnique({
    where: { id: session.user.id },
    select: { isAdmin: true },
  });

  if (!user?.isAdmin) {
    return apiError(request, ErrorCode.ADMIN_ONLY);
  }

  try {
    const { name, displayName, enabled, clientId, clientSecret, issuer, tenantId } =
      await request.json();

    const dnValidation = isValidDisplayName(displayName);
    if (!dnValidation.valid) {
      return apiError(request, ErrorCode.INVALID_DISPLAY_NAME);
    }
    const safeDisplayName = (displayName as string).trim();

    // Ensure NEXTAUTH_SECRET is available when encrypting client secrets
    if (clientSecret && !process.env.NEXTAUTH_SECRET) {
      console.error(
        "Missing NEXTAUTH_SECRET while attempting to encrypt an OAuth provider clientSecret"
      );
      return apiError(request, ErrorCode.SERVER_CONFIG_ERROR);
    }

    const secretKey = process.env.NEXTAUTH_SECRET;
    const encryptedSecret =
      clientSecret && secretKey ? encrypt(clientSecret, secretKey) : undefined;

    const saved = await saveProvider(
      { name, displayName: safeDisplayName, enabled, clientId, issuer, tenantId },
      encryptedSecret
    );
    if (!saved.ok) {
      return apiError(request, ErrorCode.LAST_LOGIN_METHOD);
    }
    const provider = saved.provider;
    // The providers list is cached for 60 s in src/lib/auth.ts: apply the change right away
    invalidateProvidersCache();

    return NextResponse.json({
      provider: {
        id: provider.id,
        name: provider.name,
        displayName: provider.displayName,
        enabled: provider.enabled,
        clientId: provider.clientId,
        updatedAt: provider.updatedAt,
      },
    });
  } catch (error) {
    console.error("Error saving provider:", error);
    return internalError(request);
  }
}
