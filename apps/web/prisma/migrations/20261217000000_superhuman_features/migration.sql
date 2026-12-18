-- CreateEnum
CREATE TYPE "FollowUpReminderMode" AS ENUM ('OFF', 'AI', 'EXTERNAL');

-- CreateEnum
CREATE TYPE "MailRemoteImages" AS ENUM ('ALWAYS', 'ASK', 'NEVER');

-- CreateEnum
CREATE TYPE "MailNotificationMode" AS ENUM ('ALL', 'HIGH_PRIORITY', 'SPLITS', 'OFF');

-- CreateEnum
CREATE TYPE "BlockedSenderKind" AS ENUM ('ADDRESS', 'DOMAIN');

-- CreateEnum
CREATE TYPE "SnoozeMode" AS ENUM ('REGARDLESS', 'IF_NO_REPLY', 'SOMEDAY');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "MailSplitFilterKind" ADD VALUE 'SUBJECT';
ALTER TYPE "MailSplitFilterKind" ADD VALUE 'CC';

-- AlterTable
ALTER TABLE "EmailAccount" ADD COLUMN     "followUpReminderMode" "FollowUpReminderMode" NOT NULL DEFAULT 'OFF',
ADD COLUMN     "instantIntroText" TEXT,
ADD COLUMN     "mailAutoSummarize" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "mailInstantReply" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "mailNotificationMode" "MailNotificationMode",
ADD COLUMN     "mailRemoteImages" "MailRemoteImages" NOT NULL DEFAULT 'ALWAYS';

-- AlterTable
ALTER TABLE "MailSplit" ADD COLUMN     "hideWhenEmpty" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "notify" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "SnoozedThread" ADD COLUMN     "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "mode" "SnoozeMode" NOT NULL DEFAULT 'REGARDLESS',
ADD COLUMN     "reminderClearedAt" TIMESTAMP(3),
ADD COLUMN     "reminderLabelMessageId" TEXT,
ADD COLUMN     "reminderReturnedAt" TIMESTAMP(3),
ALTER COLUMN "scheduledFor" DROP NOT NULL;

-- AlterTable
ALTER TABLE "ScheduledEmail" ADD COLUMN     "cancelOnReply" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "cancelledByReplyAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "SentMessageOpen" ADD COLUMN     "recipients" TEXT,
ADD COLUMN     "subject" TEXT;

-- AlterTable
ALTER TABLE "ThreadTracker" ADD COLUMN     "reminderReturnAttempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "reminderReturnedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "BulkInboxActionJob" ADD COLUMN     "description" TEXT,
ADD COLUMN     "mailboxRun" JSONB,
ADD COLUMN     "restoredCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "undoRequestedAt" TIMESTAMP(3),
ADD COLUMN     "undoneAt" TIMESTAMP(3),
ALTER COLUMN "search" DROP NOT NULL;

-- AlterTable
ALTER TABLE "BulkInboxActionThread" ADD COLUMN     "acted" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "messageIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "restoreFailedAt" TIMESTAMP(3),
ADD COLUMN     "restoredAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "Snippet" ADD COLUMN     "bcc" TEXT,
ADD COLUMN     "cc" TEXT,
ADD COLUMN     "subject" TEXT,
ADD COLUMN     "to" TEXT;

-- CreateTable
CREATE TABLE "ThreadSummary" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "threadId" TEXT NOT NULL,
    "lastMessageId" TEXT NOT NULL,
    "summary" TEXT,
    "emailAccountId" TEXT NOT NULL,

    CONSTRAINT "ThreadSummary_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MutedThread" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "mutedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "threadId" TEXT NOT NULL,
    "emailAccountId" TEXT NOT NULL,

    CONSTRAINT "MutedThread_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BlockedSender" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "kind" "BlockedSenderKind" NOT NULL,
    "value" TEXT NOT NULL,
    "providerFilterId" TEXT,
    "emailAccountId" TEXT NOT NULL,

    CONSTRAINT "BlockedSender_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SplitThreadOverride" (
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "threadId" TEXT NOT NULL,
    "important" BOOLEAN NOT NULL,
    "emailAccountId" TEXT NOT NULL,

    CONSTRAINT "SplitThreadOverride_pkey" PRIMARY KEY ("emailAccountId","threadId")
);

-- CreateTable
CREATE TABLE "SnippetAttachment" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "filename" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "content" BYTEA NOT NULL,
    "snippetId" TEXT NOT NULL,

    CONSTRAINT "SnippetAttachment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ThreadSummary_updatedAt_idx" ON "ThreadSummary"("updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "ThreadSummary_emailAccountId_threadId_key" ON "ThreadSummary"("emailAccountId", "threadId");

-- CreateIndex
CREATE INDEX "MutedThread_emailAccountId_mutedAt_idx" ON "MutedThread"("emailAccountId", "mutedAt");

-- CreateIndex
CREATE UNIQUE INDEX "MutedThread_emailAccountId_threadId_key" ON "MutedThread"("emailAccountId", "threadId");

-- CreateIndex
CREATE UNIQUE INDEX "BlockedSender_emailAccountId_value_key" ON "BlockedSender"("emailAccountId", "value");

-- CreateIndex
CREATE INDEX "SnippetAttachment_snippetId_idx" ON "SnippetAttachment"("snippetId");

-- CreateIndex
CREATE INDEX "SnoozedThread_emailAccountId_reminderLabelMessageId_idx" ON "SnoozedThread"("emailAccountId", "reminderLabelMessageId");

-- CreateIndex
CREATE INDEX "SentMessageOpen_emailAccountId_lastOpenedAt_idx" ON "SentMessageOpen"("emailAccountId", "lastOpenedAt");

-- CreateIndex
CREATE INDEX "BulkInboxActionJob_emailAccountId_createdAt_idx" ON "BulkInboxActionJob"("emailAccountId", "createdAt");

-- CreateIndex
CREATE INDEX "BulkInboxActionThread_jobId_acted_restoredAt_idx" ON "BulkInboxActionThread"("jobId", "acted", "restoredAt");

-- AddForeignKey
ALTER TABLE "ThreadSummary" ADD CONSTRAINT "ThreadSummary_emailAccountId_fkey" FOREIGN KEY ("emailAccountId") REFERENCES "EmailAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MutedThread" ADD CONSTRAINT "MutedThread_emailAccountId_fkey" FOREIGN KEY ("emailAccountId") REFERENCES "EmailAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BlockedSender" ADD CONSTRAINT "BlockedSender_emailAccountId_fkey" FOREIGN KEY ("emailAccountId") REFERENCES "EmailAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SplitThreadOverride" ADD CONSTRAINT "SplitThreadOverride_emailAccountId_fkey" FOREIGN KEY ("emailAccountId") REFERENCES "EmailAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SnippetAttachment" ADD CONSTRAINT "SnippetAttachment_snippetId_fkey" FOREIGN KEY ("snippetId") REFERENCES "Snippet"("id") ON DELETE CASCADE ON UPDATE CASCADE;
