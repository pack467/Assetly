-- =====================================================================
-- M5 & STAGE 2A FOUNDATION: SKEMA ADITIF + PARTIAL UNIQUE & CHECK CONSTRAINTS
-- =====================================================================

-- CreateEnum
CREATE TYPE "SupportTicketType" AS ENUM ('INCIDENT', 'SERVICE_REQUEST');

-- CreateEnum
CREATE TYPE "SupportTicketStatus" AS ENUM ('NEW', 'IN_PROGRESS', 'ON_HOLD', 'SOLVED', 'CLOSED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "SupportTicketSource" AS ENUM ('WEB_PORTAL', 'MOBILE_APP', 'QUICK_QR', 'ON_BEHALF');

-- CreateEnum
CREATE TYPE "TicketTaskStatus" AS ENUM ('TODO', 'IN_PROGRESS', 'DONE', 'SKIPPED');

-- CreateEnum
CREATE TYPE "OutageSeverity" AS ENUM ('INFO', 'DEGRADED', 'MAJOR_OUTAGE');

-- CreateEnum
CREATE TYPE "OutageStatus" AS ENUM ('ACTIVE', 'RESOLVED');

-- CreateEnum
CREATE TYPE "NotificationChannel" AS ENUM ('IN_APP', 'TELEGRAM', 'WHATSAPP');

-- CreateEnum
CREATE TYPE "NotificationDeliveryStatus" AS ENUM ('PENDING', 'SENT', 'FAILED', 'SKIPPED');

-- AlterEnum
ALTER TYPE "EvidencePurpose" ADD VALUE 'TICKET';

-- AlterTable
ALTER TABLE "Evidence" ADD COLUMN     "purgeReason" TEXT,
ADD COLUMN     "purgedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "LoanItem" ADD COLUMN     "damageEvidenceId" TEXT;

-- AlterTable
ALTER TABLE "Location" ADD COLUMN     "quickReportToken" TEXT;

-- CreateTable
CREATE TABLE "TicketCategory" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "defaultType" "SupportTicketType" NOT NULL DEFAULT 'INCIDENT',
    "responseSlaMinutes" INTEGER NOT NULL DEFAULT 60,
    "resolveSlaMinutes" INTEGER NOT NULL DEFAULT 480,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TicketCategory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupportTicket" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "type" "SupportTicketType" NOT NULL DEFAULT 'INCIDENT',
    "status" "SupportTicketStatus" NOT NULL DEFAULT 'NEW',
    "source" "SupportTicketSource" NOT NULL DEFAULT 'MOBILE_APP',
    "priority" INTEGER NOT NULL DEFAULT 2,
    "categoryId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "requesterId" TEXT,
    "guestReporterName" TEXT,
    "guestReporterNik" TEXT,
    "guestReporterContact" TEXT,
    "createdById" TEXT,
    "assignedToId" TEXT,
    "assetId" TEXT,
    "locationId" TEXT,
    "maintenanceTicketId" TEXT,
    "firstRespondDueAt" TIMESTAMP(3) NOT NULL,
    "firstRespondedAt" TIMESTAMP(3),
    "resolveDueAt" TIMESTAMP(3) NOT NULL,
    "solvedAt" TIMESTAMP(3),
    "solutionSummary" TEXT,
    "closedAt" TIMESTAMP(3),
    "satisfactionRating" INTEGER,
    "satisfactionComment" TEXT,
    "reopenCount" INTEGER NOT NULL DEFAULT 0,
    "clientOpId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SupportTicket_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TicketTask" (
    "id" TEXT NOT NULL,
    "ticketId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "status" "TicketTaskStatus" NOT NULL DEFAULT 'TODO',
    "assigneeId" TEXT,
    "spentMinutes" INTEGER NOT NULL DEFAULT 0,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "completedAt" TIMESTAMP(3),
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TicketTask_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TicketFollowup" (
    "id" TEXT NOT NULL,
    "ticketId" TEXT NOT NULL,
    "authorId" TEXT,
    "authorName" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "isPrivate" BOOLEAN NOT NULL DEFAULT false,
    "evidenceId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TicketFollowup_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupportTicketEvidence" (
    "id" TEXT NOT NULL,
    "ticketId" TEXT NOT NULL,
    "evidenceId" TEXT NOT NULL,
    "caption" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupportTicketEvidence_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OutageAnnouncement" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "serviceName" TEXT NOT NULL,
    "vendorName" TEXT,
    "severity" "OutageSeverity" NOT NULL DEFAULT 'MAJOR_OUTAGE',
    "status" "OutageStatus" NOT NULL DEFAULT 'ACTIVE',
    "showBanner" BOOLEAN NOT NULL DEFAULT true,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "estimatedUpAt" TIMESTAMP(3),
    "resolvedAt" TIMESTAMP(3),
    "downtimeMinutes" INTEGER,
    "rootCauseNote" TEXT,
    "createdById" TEXT NOT NULL,
    "resolvedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OutageAnnouncement_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "NotificationDelivery" (
    "id" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "channel" "NotificationChannel" NOT NULL,
    "recipientUserId" TEXT,
    "destination" TEXT,
    "subject" TEXT,
    "body" TEXT NOT NULL,
    "status" "NotificationDeliveryStatus" NOT NULL DEFAULT 'PENDING',
    "errorMessage" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "NotificationDelivery_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ScheduledJobRun" (
    "id" TEXT NOT NULL,
    "jobName" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "ok" BOOLEAN NOT NULL DEFAULT true,
    "summary" JSONB,
    "errorText" TEXT,

    CONSTRAINT "ScheduledJobRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "TicketCategory_name_key" ON "TicketCategory"("name");

-- CreateIndex
CREATE UNIQUE INDEX "SupportTicket_code_key" ON "SupportTicket"("code");

-- CreateIndex
CREATE UNIQUE INDEX "SupportTicket_maintenanceTicketId_key" ON "SupportTicket"("maintenanceTicketId");

-- CreateIndex
CREATE UNIQUE INDEX "SupportTicket_clientOpId_key" ON "SupportTicket"("clientOpId");

-- CreateIndex
CREATE INDEX "SupportTicket_status_priority_resolveDueAt_idx" ON "SupportTicket"("status", "priority", "resolveDueAt");

-- CreateIndex
CREATE INDEX "SupportTicket_requesterId_status_idx" ON "SupportTicket"("requesterId", "status");

-- CreateIndex
CREATE INDEX "SupportTicket_assignedToId_status_idx" ON "SupportTicket"("assignedToId", "status");

-- CreateIndex
CREATE INDEX "SupportTicket_assetId_idx" ON "SupportTicket"("assetId");

-- CreateIndex
CREATE INDEX "SupportTicket_locationId_idx" ON "SupportTicket"("locationId");

-- CreateIndex
CREATE INDEX "TicketTask_ticketId_sortOrder_idx" ON "TicketTask"("ticketId", "sortOrder");

-- CreateIndex
CREATE INDEX "TicketTask_assigneeId_status_idx" ON "TicketTask"("assigneeId", "status");

-- CreateIndex
CREATE INDEX "TicketFollowup_ticketId_createdAt_idx" ON "TicketFollowup"("ticketId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "SupportTicketEvidence_evidenceId_key" ON "SupportTicketEvidence"("evidenceId");

-- CreateIndex
CREATE INDEX "SupportTicketEvidence_ticketId_idx" ON "SupportTicketEvidence"("ticketId");

-- CreateIndex
CREATE INDEX "OutageAnnouncement_status_showBanner_startedAt_idx" ON "OutageAnnouncement"("status", "showBanner", "startedAt");

-- CreateIndex
CREATE UNIQUE INDEX "NotificationDelivery_dedupeKey_key" ON "NotificationDelivery"("dedupeKey");

-- CreateIndex
CREATE INDEX "NotificationDelivery_recipientUserId_createdAt_idx" ON "NotificationDelivery"("recipientUserId", "createdAt");

-- CreateIndex
CREATE INDEX "NotificationDelivery_status_createdAt_idx" ON "NotificationDelivery"("status", "createdAt");

-- CreateIndex
CREATE INDEX "ScheduledJobRun_jobName_startedAt_idx" ON "ScheduledJobRun"("jobName", "startedAt");

-- CreateIndex
CREATE UNIQUE INDEX "Location_quickReportToken_key" ON "Location"("quickReportToken");

-- AddForeignKey
ALTER TABLE "LoanItem" ADD CONSTRAINT "LoanItem_damageEvidenceId_fkey" FOREIGN KEY ("damageEvidenceId") REFERENCES "Evidence"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportTicket" ADD CONSTRAINT "SupportTicket_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "TicketCategory"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportTicket" ADD CONSTRAINT "SupportTicket_requesterId_fkey" FOREIGN KEY ("requesterId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportTicket" ADD CONSTRAINT "SupportTicket_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportTicket" ADD CONSTRAINT "SupportTicket_assignedToId_fkey" FOREIGN KEY ("assignedToId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportTicket" ADD CONSTRAINT "SupportTicket_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "Asset"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportTicket" ADD CONSTRAINT "SupportTicket_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "Location"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportTicket" ADD CONSTRAINT "SupportTicket_maintenanceTicketId_fkey" FOREIGN KEY ("maintenanceTicketId") REFERENCES "MaintenanceTicket"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TicketTask" ADD CONSTRAINT "TicketTask_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "SupportTicket"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TicketTask" ADD CONSTRAINT "TicketTask_assigneeId_fkey" FOREIGN KEY ("assigneeId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TicketTask" ADD CONSTRAINT "TicketTask_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TicketFollowup" ADD CONSTRAINT "TicketFollowup_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "SupportTicket"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TicketFollowup" ADD CONSTRAINT "TicketFollowup_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TicketFollowup" ADD CONSTRAINT "TicketFollowup_evidenceId_fkey" FOREIGN KEY ("evidenceId") REFERENCES "Evidence"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportTicketEvidence" ADD CONSTRAINT "SupportTicketEvidence_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "SupportTicket"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportTicketEvidence" ADD CONSTRAINT "SupportTicketEvidence_evidenceId_fkey" FOREIGN KEY ("evidenceId") REFERENCES "Evidence"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutageAnnouncement" ADD CONSTRAINT "OutageAnnouncement_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutageAnnouncement" ADD CONSTRAINT "OutageAnnouncement_resolvedById_fkey" FOREIGN KEY ("resolvedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "NotificationDelivery" ADD CONSTRAINT "NotificationDelivery_recipientUserId_fkey" FOREIGN KEY ("recipientUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- =====================================================================
-- CONSTRAINT SQL TAMBAHAN (PLAN_M5_2A.md Bagian 2.3)
-- =====================================================================

-- 1) Partial unique index: satu foto detail kerusakan (damageEvidenceId) hanya boleh dipakai sekali (S-03 / BR-09)
CREATE UNIQUE INDEX "loan_item_damage_evidence_unique"
  ON "LoanItem" ("damageEvidenceId")
  WHERE "damageEvidenceId" IS NOT NULL;

-- 2) Partial unique index: satu foto tindak lanjut tiket (TicketFollowup.evidenceId) hanya boleh dipakai sekali
CREATE UNIQUE INDEX "ticket_followup_evidence_unique"
  ON "TicketFollowup" ("evidenceId")
  WHERE "evidenceId" IS NOT NULL;

-- 3) CHECK constraint: rating kepuasan tiket Helpdesk hanya bernilai 1..5 bila diisi
ALTER TABLE "SupportTicket"
  ADD CONSTRAINT "support_ticket_rating_range"
  CHECK ("satisfactionRating" IS NULL OR ("satisfactionRating" BETWEEN 1 AND 5));
