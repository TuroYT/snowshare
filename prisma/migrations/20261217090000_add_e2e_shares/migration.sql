-- AlterTable
ALTER TABLE "Share" ADD COLUMN     "e2e" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "e2eMeta" TEXT;

-- AlterTable
ALTER TABLE "ShareFile" ADD COLUMN     "e2eMeta" TEXT;
