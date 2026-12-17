import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth/next";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { sendShareEmail, isEmailEnabled } from "@/lib/email";
import { apiError, ErrorCode } from "@/lib/api-errors";
import { isValidEmail } from "@/lib/constants";
import { detectLocale, translate } from "@/lib/i18n-server";
import {
  getRemainingEvents,
  getRetryAfter,
  rateLimitResponse,
  recordRateLimitHit,
  refundRateLimitHit,
} from "@/lib/rate-limit";

/** Maximum recipients per request, to keep the instance SMTP from being used as a relay */
const MAX_RECIPIENTS = 20;

export async function POST(request: NextRequest) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return apiError(request, ErrorCode.UNAUTHORIZED);
  }

  const emailEnabled = await isEmailEnabled();
  if (!emailEnabled) {
    return apiError(request, ErrorCode.EMAIL_NOT_CONFIGURED);
  }

  let body: { slug?: unknown; recipients?: unknown };
  try {
    body = await request.json();
  } catch (error) {
    console.error("send-email: invalid JSON body:", error);
    return apiError(request, ErrorCode.INVALID_JSON);
  }
  const { slug, recipients } = body;

  if (!slug || typeof slug !== "string") {
    return apiError(request, ErrorCode.MISSING_DATA);
  }

  if (!Array.isArray(recipients) || recipients.length === 0) {
    return apiError(request, ErrorCode.RECIPIENTS_REQUIRED);
  }

  if (recipients.length > MAX_RECIPIENTS) {
    return apiError(request, ErrorCode.TOO_MANY_RECIPIENTS, { max: MAX_RECIPIENTS });
  }

  const invalidEmail = recipients.find((r: unknown) => typeof r !== "string" || !isValidEmail(r));
  if (invalidEmail !== undefined) {
    return apiError(request, ErrorCode.INVALID_EMAIL_FORMAT);
  }

  // Each recipient counts toward the per-user hourly quota. The check and the reservation
  // run with no await in between, so parallel requests cannot all pass the check first.
  const userId = session.user.id;
  if (getRemainingEvents("sendEmail", userId) < recipients.length) {
    return rateLimitResponse(request, Math.max(1, getRetryAfter("sendEmail", userId)));
  }
  for (let i = 0; i < recipients.length; i++) {
    recordRateLimitHit("sendEmail", userId);
  }
  const releaseHits = () => {
    for (let i = 0; i < recipients.length; i++) {
      refundRateLimitHit("sendEmail", userId);
    }
  };

  let share;
  try {
    share = await prisma.share.findFirst({
      where: {
        slug,
        ownerId: userId,
      },
    });
  } catch (error) {
    releaseHits();
    throw error;
  }
  if (!share) {
    releaseHits();
    return apiError(request, ErrorCode.SHARE_NOT_FOUND);
  }
  // The key of an end-to-end encrypted share is only in the link the owner holds: a link sent
  // from here would not open the share, and adding the key would hand it to the server
  if (share.e2e) {
    releaseHits();
    return apiError(request, ErrorCode.E2E_EMAIL_UNAVAILABLE);
  }

  const baseUrl =
    process.env.NEXTAUTH_URL?.replace(/\/$/, "") ||
    `${request.nextUrl.protocol}//${request.nextUrl.host}`;
  let prefix = "l";
  if (share.type === "FILE") prefix = "f";
  else if (share.type === "PASTE") prefix = "p";
  const shareUrl = `${baseUrl}/${prefix}/${slug}`;

  // The hits stay reserved when sending fails: mails may already have left before the error
  let sent: boolean;
  try {
    sent = await sendShareEmail(shareUrl, slug, recipients);
  } catch (error) {
    console.error("send-email: failed to send share email:", error);
    return apiError(request, ErrorCode.EMAIL_SEND_FAILED);
  }

  // false means SMTP is not configured: nothing was sent, so the quota is given back
  if (!sent) {
    releaseHits();
    return apiError(request, ErrorCode.EMAIL_NOT_CONFIGURED);
  }

  return NextResponse.json({
    message: translate(detectLocale(request), "api.messages.email_sent"),
  });
}
