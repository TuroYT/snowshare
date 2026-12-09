import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { NextRequest, NextResponse } from "next/server";
import {
  S3Client,
  HeadBucketCommand,
  ListObjectsV2Command,
  S3ServiceException,
} from "@aws-sdk/client-s3";
import { apiError, ErrorCode } from "@/lib/api-errors";
import { detectLocale, translate } from "@/lib/i18n-server";
import { decryptSettingsSecrets } from "@/lib/settings-secrets";

// Error codes (from a response body) meaning the credentials were rejected.
const BAD_CREDENTIAL_CODES = new Set([
  "SignatureDoesNotMatch",
  "InvalidAccessKeyId",
  "InvalidToken",
  "ExpiredToken",
  "TokenRefreshRequired",
  "AuthorizationHeaderMalformed",
  "AccountProblem",
  "InvalidSecurity",
]);

/**
 * The stored secret is only reused against the stored endpoint and access key, so it is
 * never sent (signed) to a different server than the one it was configured for.
 */
async function resolveS3TestSecret(
  fromBody: string | undefined,
  endpoint: string | undefined,
  accessKeyId: string | undefined
): Promise<string | undefined> {
  if (fromBody) return fromBody;
  const settings = await prisma.settings.findFirst({
    select: { s3SecretAccessKey: true, s3Endpoint: true, s3AccessKeyId: true },
  });
  const sameTarget =
    (settings?.s3Endpoint || undefined) === endpoint &&
    (settings?.s3AccessKeyId || undefined) === accessKeyId;
  if (!sameTarget || !settings) return undefined;
  return decryptSettingsSecrets(settings).s3SecretAccessKey ?? undefined;
}

function buildS3TestClient(
  region: string,
  endpoint: string | undefined,
  accessKeyId: string | undefined,
  secretAccessKey: string | undefined
): S3Client {
  return new S3Client({
    region,
    ...(endpoint && { endpoint }),
    ...(accessKeyId && secretAccessKey && { credentials: { accessKeyId, secretAccessKey } }),
    forcePathStyle: !!endpoint,
  });
}

function s3Failure(err: S3ServiceException, bucket: string): { success: false; error: string } {
  const status = err.$metadata?.httpStatusCode;
  if (err.name === "NoSuchBucket" || status === 404) {
    return { success: false, error: `Bucket "${bucket}" does not exist (NoSuchBucket)` };
  }
  if (BAD_CREDENTIAL_CODES.has(err.name)) {
    return { success: false, error: `S3 rejected the credentials (${err.name}): ${err.message}` };
  }
  if (status === 301 || err.name === "PermanentRedirect") {
    return {
      success: false,
      error: "The bucket is in another region or endpoint: check the region.",
    };
  }
  return { success: false, error: err.message || err.name };
}

/**
 * A HEAD response has no body, so a 403 cannot tell a wrong secret from a missing
 * permission. A ListObjectsV2 call returns the S3 error code, which can.
 * AccessDenied proves the credentials were accepted (the key just lacks list rights),
 * which is enough for uploads to work.
 */
async function resolveForbidden(
  s3: S3Client,
  bucket: string
): Promise<{ success: boolean; error?: string }> {
  try {
    await s3.send(new ListObjectsV2Command({ Bucket: bucket, MaxKeys: 1 }));
    return { success: true };
  } catch (err) {
    if (err instanceof S3ServiceException) {
      if (err.name === "AccessDenied") return { success: true };
      return s3Failure(err, bucket);
    }
    throw err;
  }
}

async function testS3Connectivity(
  s3: S3Client,
  bucket: string
): Promise<{ success: boolean; error?: string }> {
  try {
    await s3.send(new HeadBucketCommand({ Bucket: bucket }));
    return { success: true };
  } catch (err) {
    if (err instanceof S3ServiceException) {
      if (err.$metadata?.httpStatusCode === 403) return resolveForbidden(s3, bucket);
      return s3Failure(err, bucket);
    }
    throw err;
  }
}

export async function POST(request: NextRequest) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) return apiError(request, ErrorCode.UNAUTHORIZED);

  const user = await prisma.user.findUnique({ where: { id: session.user.id } });
  if (!user?.isAdmin) return apiError(request, ErrorCode.ADMIN_ONLY);

  try {
    const body = await request.json();
    const bucket: string | undefined = body.s3Bucket || undefined;
    const region: string = body.s3Region || "us-east-1";
    const endpoint: string | undefined = body.s3Endpoint || undefined;
    const accessKeyId: string | undefined = body.s3AccessKeyId || undefined;
    const secretFromBody: string | undefined =
      body.s3SecretAccessKey && body.s3SecretAccessKey !== "••••••••"
        ? body.s3SecretAccessKey
        : undefined;

    if (!bucket) {
      return NextResponse.json(
        {
          success: false,
          error: translate(detectLocale(request), "api.errors.s3_bucket_required"),
        },
        { status: 400 }
      );
    }

    const resolvedSecret = await resolveS3TestSecret(secretFromBody, endpoint, accessKeyId);
    const s3 = buildS3TestClient(region, endpoint, accessKeyId, resolvedSecret);
    const result = await testS3Connectivity(s3, bucket);
    return NextResponse.json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Connection failed";
    console.error("S3 test error:", error);
    return NextResponse.json({ success: false, error: message });
  }
}
