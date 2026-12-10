import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { findUserByEmail } from "@/lib/normalize-email";
import { apiError, internalError, ErrorCode } from "@/lib/api-errors";

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const token = searchParams.get("token");
    const rawEmail = searchParams.get("email");

    if (!token) {
      return apiError(request, ErrorCode.TOKEN_REQUIRED);
    }
    if (!rawEmail) {
      return apiError(request, ErrorCode.EMAIL_REQUIRED);
    }
    const typed = rawEmail.trim();

    // Tokens are keyed by the exact address stored on the account ("BOB@x.com" and "bob@x.com" may
    // be two accounts): the link must carry that very address, never its lowercase form
    const address = typed;
    const identifier = `email-verify:${address}`;
    const verificationToken = await prisma.verificationToken.findUnique({
      where: { identifier_token: { identifier, token } },
    });

    if (!verificationToken) {
      return apiError(request, ErrorCode.TOKEN_INVALID_OR_EXPIRED);
    }

    if (verificationToken.expires < new Date()) {
      await prisma.verificationToken.delete({
        where: { identifier_token: { identifier, token } },
      });
      return apiError(request, ErrorCode.TOKEN_EXPIRED);
    }

    // Exact account of the token's address first, a single lower() match only for old links
    const user = await findUserByEmail(address, { select: { id: true, email: true } });
    // The token vouches for one address: never verify an account holding another one
    if (!user || user.email.toLowerCase() !== address.toLowerCase()) {
      return apiError(request, ErrorCode.USER_NOT_FOUND);
    }

    await prisma.user.update({
      where: { id: user.id },
      data: { emailVerified: new Date() },
    });

    await prisma.verificationToken.delete({
      where: { identifier_token: { identifier, token } },
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Email verification error:", error);
    return internalError(request);
  }
}
