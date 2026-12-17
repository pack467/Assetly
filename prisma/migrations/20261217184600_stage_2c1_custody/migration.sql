BEGIN;

-- CreateEnum
CREATE TYPE "CustodyState" AS ENUM ('WITH_EMPLOYEE', 'IN_SERVICE', 'READY_FOR_HANDOFF', 'CLOSED');

-- CreateEnum
CREATE TYPE "CustodyEnd" AS ENUM ('RETURNED', 'LOST', 'RETIRED');

-- CreateEnum
CREATE TYPE "CustodyEventKind" AS ENUM ('ISSUE', 'RETURN', 'SERVICE_IN', 'SERVICE_OUT', 'LOST', 'RETIRED');

-- AlterTable
ALTER TABLE "Evidence" ADD COLUMN     "contentSha256" TEXT,
ADD COLUMN     "purgePendingAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "MaintenanceTicket" ADD COLUMN     "assignmentId" TEXT;

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "employeeCode" TEXT,
ADD COLUMN     "jobTitle" TEXT;

-- CreateTable
CREATE TABLE "Operation2C" (
    "id" TEXT NOT NULL,
    "clientOpId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "resultType" TEXT NOT NULL,
    "resultId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Operation2C_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AssetAssignment" (
    "id" TEXT NOT NULL,
    "assetId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "assignedById" TEXT NOT NULL,
    "assignedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "state" "CustodyState" NOT NULL DEFAULT 'WITH_EMPLOYEE',
    "endedAt" TIMESTAMP(3),
    "endedById" TEXT,
    "endReason" "CustodyEnd",
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AssetAssignment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CustodyEvent" (
    "id" TEXT NOT NULL,
    "assignmentId" TEXT NOT NULL,
    "kind" "CustodyEventKind" NOT NULL,
    "actorId" TEXT NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "locationId" TEXT,
    "ticketId" TEXT,
    "condition" "ItemCondition",
    "note" TEXT,
    "decisionRef" TEXT,
    "accessories" JSONB NOT NULL,
    "evidenceId" TEXT,
    "damageEvidenceId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CustodyEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CustodyDocument" (
    "id" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "documentNo" TEXT NOT NULL,
    "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "issuedById" TEXT NOT NULL,
    "templateVersion" INTEGER NOT NULL,
    "snapshot" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CustodyDocument_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Operation2C_clientOpId_key" ON "Operation2C"("clientOpId");

-- CreateIndex
CREATE INDEX "Operation2C_actorId_createdAt_idx" ON "Operation2C"("actorId", "createdAt");

-- CreateIndex
CREATE INDEX "AssetAssignment_employeeId_endedAt_idx" ON "AssetAssignment"("employeeId", "endedAt");

-- CreateIndex
CREATE INDEX "AssetAssignment_assetId_assignedAt_idx" ON "AssetAssignment"("assetId", "assignedAt");

-- CreateIndex
CREATE INDEX "AssetAssignment_assignedById_idx" ON "AssetAssignment"("assignedById");

-- CreateIndex
CREATE INDEX "AssetAssignment_endedById_idx" ON "AssetAssignment"("endedById");

-- CreateIndex
CREATE UNIQUE INDEX "CustodyEvent_evidenceId_key" ON "CustodyEvent"("evidenceId");

-- CreateIndex
CREATE UNIQUE INDEX "CustodyEvent_damageEvidenceId_key" ON "CustodyEvent"("damageEvidenceId");

-- CreateIndex
CREATE INDEX "CustodyEvent_assignmentId_occurredAt_idx" ON "CustodyEvent"("assignmentId", "occurredAt");

-- CreateIndex
CREATE INDEX "CustodyEvent_actorId_idx" ON "CustodyEvent"("actorId");

-- CreateIndex
CREATE INDEX "CustodyEvent_locationId_idx" ON "CustodyEvent"("locationId");

-- CreateIndex
CREATE INDEX "CustodyEvent_ticketId_idx" ON "CustodyEvent"("ticketId");

-- CreateIndex
CREATE UNIQUE INDEX "CustodyDocument_eventId_key" ON "CustodyDocument"("eventId");

-- CreateIndex
CREATE UNIQUE INDEX "CustodyDocument_documentNo_key" ON "CustodyDocument"("documentNo");

-- CreateIndex
CREATE INDEX "CustodyDocument_issuedById_idx" ON "CustodyDocument"("issuedById");

-- CreateIndex
CREATE INDEX "Evidence_purgedAt_purgePendingAt_receivedAtServer_idx" ON "Evidence"("purgedAt", "purgePendingAt", "receivedAtServer");

-- CreateIndex
CREATE INDEX "MaintenanceTicket_assignmentId_idx" ON "MaintenanceTicket"("assignmentId");

-- AddForeignKey
ALTER TABLE "MaintenanceTicket" ADD CONSTRAINT "MaintenanceTicket_assignmentId_fkey" FOREIGN KEY ("assignmentId") REFERENCES "AssetAssignment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Operation2C" ADD CONSTRAINT "Operation2C_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AssetAssignment" ADD CONSTRAINT "AssetAssignment_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "Asset"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AssetAssignment" ADD CONSTRAINT "AssetAssignment_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AssetAssignment" ADD CONSTRAINT "AssetAssignment_assignedById_fkey" FOREIGN KEY ("assignedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AssetAssignment" ADD CONSTRAINT "AssetAssignment_endedById_fkey" FOREIGN KEY ("endedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustodyEvent" ADD CONSTRAINT "CustodyEvent_assignmentId_fkey" FOREIGN KEY ("assignmentId") REFERENCES "AssetAssignment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustodyEvent" ADD CONSTRAINT "CustodyEvent_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustodyEvent" ADD CONSTRAINT "CustodyEvent_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "Location"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustodyEvent" ADD CONSTRAINT "CustodyEvent_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "MaintenanceTicket"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustodyEvent" ADD CONSTRAINT "CustodyEvent_evidenceId_fkey" FOREIGN KEY ("evidenceId") REFERENCES "Evidence"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustodyEvent" ADD CONSTRAINT "CustodyEvent_damageEvidenceId_fkey" FOREIGN KEY ("damageEvidenceId") REFERENCES "Evidence"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustodyDocument" ADD CONSTRAINT "CustodyDocument_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "CustodyEvent"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustodyDocument" ADD CONSTRAINT "CustodyDocument_issuedById_fkey" FOREIGN KEY ("issuedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Sequences terpisah untuk BAST penyerahan (BAST-S) dan pengembalian (BAST-K) (§4.3)
CREATE SEQUENCE bast_issue_seq MAXVALUE 999999 NO CYCLE;
CREATE SEQUENCE bast_return_seq MAXVALUE 999999 NO CYCLE;

-- Partial unique indexes & CHECK constraints (§2.1, §4.1, §4.3, §4.4)
CREATE UNIQUE INDEX user_employee_code_ci_unique
  ON "User" (lower(btrim("employeeCode")))
  WHERE "employeeCode" IS NOT NULL;

ALTER TABLE "User"
  ADD CONSTRAINT user_employee_code_nonempty CHECK ("employeeCode" IS NULL OR (btrim("employeeCode") <> '' AND "employeeCode" = btrim("employeeCode"))),
  ADD CONSTRAINT user_job_title_nonempty CHECK ("jobTitle" IS NULL OR (btrim("jobTitle") <> '' AND "jobTitle" = btrim("jobTitle")));

ALTER TABLE "Evidence"
  ADD CONSTRAINT evidence_sha256_format CHECK ("contentSha256" IS NULL OR "contentSha256" ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT evidence_2c_purpose_requirements CHECK (
    "purpose" NOT IN ('CUSTODY_ISSUE', 'CUSTODY_RETURN', 'CUSTODY_SERVICE_IN', 'CUSTODY_SERVICE_OUT', 'CUSTODY_DAMAGE', 'PM_EXECUTION')
    OR ("userId" IS NOT NULL AND "contentSha256" IS NOT NULL)
  );

ALTER TABLE "Operation2C"
  ADD CONSTRAINT operation_2c_fields_nonempty CHECK (
    btrim("clientOpId") <> ''
    AND btrim("action") <> ''
    AND btrim("requestHash") <> ''
    AND btrim("resultType") <> ''
    AND btrim("resultId") <> ''
  );

CREATE UNIQUE INDEX one_open_custody_per_asset
  ON "AssetAssignment" ("assetId")
  WHERE "endedAt" IS NULL;

ALTER TABLE "AssetAssignment"
  ADD CONSTRAINT asset_assignment_version_nonneg CHECK ("version" >= 0),
  ADD CONSTRAINT asset_assignment_closure_consistent CHECK (
    ("state" = 'CLOSED' AND "endedAt" IS NOT NULL AND "endedById" IS NOT NULL AND "endReason" IS NOT NULL AND "endedAt" >= "assignedAt")
    OR
    ("state" <> 'CLOSED' AND "endedAt" IS NULL AND "endedById" IS NULL AND "endReason" IS NULL)
  );

CREATE UNIQUE INDEX one_in_progress_ticket_per_assignment
  ON "MaintenanceTicket" ("assignmentId")
  WHERE "assignmentId" IS NOT NULL AND "status" = 'IN_PROGRESS';

CREATE UNIQUE INDEX custody_event_one_issue_per_assignment
  ON "CustodyEvent" ("assignmentId")
  WHERE "kind" = 'ISSUE';

CREATE UNIQUE INDEX custody_event_one_closing_per_assignment
  ON "CustodyEvent" ("assignmentId")
  WHERE "kind" IN ('RETURN', 'LOST', 'RETIRED');

CREATE UNIQUE INDEX custody_event_one_service_in_per_ticket
  ON "CustodyEvent" ("ticketId")
  WHERE "kind" = 'SERVICE_IN' AND "ticketId" IS NOT NULL;

CREATE UNIQUE INDEX custody_event_one_service_out_per_ticket
  ON "CustodyEvent" ("ticketId")
  WHERE "kind" = 'SERVICE_OUT' AND "ticketId" IS NOT NULL;

ALTER TABLE "CustodyEvent"
  ADD CONSTRAINT custody_event_valid CHECK (
    jsonb_typeof("accessories"::jsonb) = 'array'
    AND ("evidenceId" IS NULL OR "damageEvidenceId" IS NULL OR "evidenceId" <> "damageEvidenceId")
    AND (
      ("kind" = 'ISSUE' AND "condition" = 'NORMAL' AND "evidenceId" IS NOT NULL AND "damageEvidenceId" IS NULL AND "ticketId" IS NULL)
      OR
      ("kind" = 'SERVICE_OUT' AND "condition" = 'NORMAL' AND "evidenceId" IS NOT NULL AND "damageEvidenceId" IS NULL AND "ticketId" IS NOT NULL)
      OR
      ("kind" = 'RETURN' AND "condition" IS NOT NULL AND "evidenceId" IS NOT NULL AND "ticketId" IS NULL
       AND (("condition" = 'NORMAL' AND "damageEvidenceId" IS NULL)
            OR ("condition" = 'DAMAGED' AND "damageEvidenceId" IS NOT NULL AND "note" IS NOT NULL AND btrim("note") <> '')))
      OR
      ("kind" = 'SERVICE_IN' AND "condition" IS NOT NULL AND "evidenceId" IS NOT NULL AND "ticketId" IS NOT NULL
       AND (("condition" = 'NORMAL' AND "damageEvidenceId" IS NULL)
            OR ("condition" = 'DAMAGED' AND "damageEvidenceId" IS NOT NULL AND "note" IS NOT NULL AND btrim("note") <> '')))
      OR
      ("kind" = 'LOST' AND "condition" IS NULL AND "evidenceId" IS NULL AND "damageEvidenceId" IS NULL AND "ticketId" IS NULL
       AND "decisionRef" IS NOT NULL AND btrim("decisionRef") <> '' AND "note" IS NOT NULL AND btrim("note") <> '')
      OR
      ("kind" = 'RETIRED' AND "condition" IS NULL AND "evidenceId" IS NULL AND "damageEvidenceId" IS NULL AND "ticketId" IS NOT NULL
       AND "decisionRef" IS NOT NULL AND btrim("decisionRef") <> '' AND "note" IS NOT NULL AND btrim("note") <> '')
    )
  );

ALTER TABLE "CustodyDocument"
  ADD CONSTRAINT custody_document_snapshot_object CHECK (jsonb_typeof("snapshot"::jsonb) = 'object'),
  ADD CONSTRAINT custody_document_version_pos CHECK ("templateVersion" > 0),
  ADD CONSTRAINT custody_document_number_fmt CHECK ("documentNo" ~ '^BAST-(S|K)-[0-9]{4}-[0-9]{6}$');

-- Append-only & immutable triggers (§2.1, §4.1, §4.3)
CREATE FUNCTION reject_operation_2c_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Operation2C is immutable';
END;
$$;

CREATE TRIGGER operation_2c_immutable
  BEFORE UPDATE OR DELETE OR TRUNCATE ON "Operation2C"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_operation_2c_change();

CREATE FUNCTION reject_custody_event_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'CustodyEvent is append-only';
END;
$$;

CREATE TRIGGER custody_event_immutable
  BEFORE UPDATE OR DELETE OR TRUNCATE ON "CustodyEvent"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_custody_event_change();

CREATE FUNCTION reject_custody_document_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'CustodyDocument is immutable';
END;
$$;

CREATE TRIGGER custody_document_immutable
  BEFORE UPDATE OR DELETE OR TRUNCATE ON "CustodyDocument"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_custody_document_change();

CREATE FUNCTION reject_asset_assignment_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'AssetAssignment cannot be deleted';
END;
$$;

CREATE TRIGGER asset_assignment_no_delete
  BEFORE DELETE OR TRUNCATE ON "AssetAssignment"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_asset_assignment_delete();

-- Cross-table BEFORE row lock guards: LoanItem vs AssetAssignment (§4.2)
CREATE FUNCTION guard_loan_item_vs_custody() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW."assetId" IS DISTINCT FROM OLD."assetId" THEN
      RAISE EXCEPTION 'LoanItem assetId is immutable' USING ERRCODE = '23514';
    END IF;
    IF OLD."returnedAt" IS NOT NULL AND NEW."returnedAt" IS NULL THEN
      RAISE EXCEPTION 'Closed LoanItem cannot be reopened' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW."returnedAt" IS NULL THEN
    PERFORM 1 FROM "Asset" WHERE id = NEW."assetId" FOR UPDATE;
    IF EXISTS (
      SELECT 1 FROM "AssetAssignment"
      WHERE "assetId" = NEW."assetId" AND "endedAt" IS NULL
    ) THEN
      RAISE EXCEPTION 'Asset has active custody assignment' USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER loan_item_vs_custody_guard
  BEFORE INSERT OR UPDATE ON "LoanItem"
  FOR EACH ROW EXECUTE FUNCTION guard_loan_item_vs_custody();

CREATE FUNCTION guard_custody_vs_loan_item() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW."assetId" IS DISTINCT FROM OLD."assetId"
       OR NEW."employeeId" IS DISTINCT FROM OLD."employeeId"
       OR NEW."assignedById" IS DISTINCT FROM OLD."assignedById"
       OR NEW."assignedAt" IS DISTINCT FROM OLD."assignedAt" THEN
      RAISE EXCEPTION 'AssetAssignment identity and start fields are immutable' USING ERRCODE = '23514';
    END IF;
    IF OLD."endedAt" IS NOT NULL OR OLD."state" = 'CLOSED' THEN
      RAISE EXCEPTION 'Closed AssetAssignment cannot be modified or reopened' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW."endedAt" IS NULL THEN
    PERFORM 1 FROM "Asset" WHERE id = NEW."assetId" FOR UPDATE;
    IF EXISTS (
      SELECT 1 FROM "LoanItem"
      WHERE "assetId" = NEW."assetId" AND "returnedAt" IS NULL
    ) THEN
      RAISE EXCEPTION 'Asset has open loan item' USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER custody_vs_loan_item_guard
  BEFORE INSERT OR UPDATE ON "AssetAssignment"
  FOR EACH ROW EXECUTE FUNCTION guard_custody_vs_loan_item();

CREATE FUNCTION guard_maintenance_ticket_assignment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD."assignmentId" IS NOT NULL AND NEW."assignmentId" IS DISTINCT FROM OLD."assignmentId" THEN
    RAISE EXCEPTION 'MaintenanceTicket assignmentId cannot be reassigned' USING ERRCODE = '23514';
  END IF;

  IF NEW."assignmentId" IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM "AssetAssignment"
      WHERE id = NEW."assignmentId" AND "assetId" = NEW."assetId"
    ) THEN
      RAISE EXCEPTION 'MaintenanceTicket assignmentId asset mismatch' USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER maintenance_ticket_assignment_guard
  BEFORE INSERT OR UPDATE ON "MaintenanceTicket"
  FOR EACH ROW EXECUTE FUNCTION guard_maintenance_ticket_assignment();

CREATE FUNCTION guard_custody_event_refs() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  asg_asset_id TEXT;
  ev_rec "Evidence"%ROWTYPE;
  dmg_rec "Evidence"%ROWTYPE;
  expected_purpose "EvidencePurpose";
BEGIN
  SELECT "assetId" INTO asg_asset_id FROM "AssetAssignment" WHERE id = NEW."assignmentId";
  IF NOT FOUND THEN
    RAISE EXCEPTION 'AssetAssignment not found for CustodyEvent' USING ERRCODE = '23514';
  END IF;

  IF NEW."ticketId" IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM "MaintenanceTicket"
      WHERE id = NEW."ticketId"
        AND "assetId" = asg_asset_id
        AND "assignmentId" = NEW."assignmentId"
    ) THEN
      RAISE EXCEPTION 'CustodyEvent ticketId does not match AssetAssignment' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW."evidenceId" IS NOT NULL THEN
    SELECT * INTO ev_rec FROM "Evidence" WHERE id = NEW."evidenceId";
    IF NOT FOUND OR ev_rec."purgedAt" IS NOT NULL OR ev_rec."purgePendingAt" IS NOT NULL THEN
      RAISE EXCEPTION 'CustodyEvent evidence missing or purged' USING ERRCODE = '23514';
    END IF;
    IF ev_rec."userId" IS DISTINCT FROM NEW."actorId" THEN
      RAISE EXCEPTION 'CustodyEvent evidence owner mismatch' USING ERRCODE = '23514';
    END IF;
    expected_purpose := CASE NEW."kind"
      WHEN 'ISSUE' THEN 'CUSTODY_ISSUE'::"EvidencePurpose"
      WHEN 'RETURN' THEN 'CUSTODY_RETURN'::"EvidencePurpose"
      WHEN 'SERVICE_IN' THEN 'CUSTODY_SERVICE_IN'::"EvidencePurpose"
      WHEN 'SERVICE_OUT' THEN 'CUSTODY_SERVICE_OUT'::"EvidencePurpose"
      ELSE NULL
    END;
    IF expected_purpose IS NULL OR ev_rec."purpose" IS DISTINCT FROM expected_purpose THEN
      RAISE EXCEPTION 'CustodyEvent evidence purpose mismatch' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW."damageEvidenceId" IS NOT NULL THEN
    SELECT * INTO dmg_rec FROM "Evidence" WHERE id = NEW."damageEvidenceId";
    IF NOT FOUND OR dmg_rec."purgedAt" IS NOT NULL OR dmg_rec."purgePendingAt" IS NOT NULL THEN
      RAISE EXCEPTION 'CustodyEvent damage evidence missing or purged' USING ERRCODE = '23514';
    END IF;
    IF dmg_rec."userId" IS DISTINCT FROM NEW."actorId" OR dmg_rec."purpose" <> 'CUSTODY_DAMAGE' THEN
      RAISE EXCEPTION 'CustodyEvent damage evidence owner or purpose mismatch' USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER custody_event_refs_guard
  BEFORE INSERT ON "CustodyEvent"
  FOR EACH ROW EXECUTE FUNCTION guard_custody_event_refs();

CREATE FUNCTION guard_custody_document_kind() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  ev_kind "CustodyEventKind";
BEGIN
  SELECT "kind" INTO ev_kind FROM "CustodyEvent" WHERE id = NEW."eventId";
  IF NOT FOUND THEN
    RAISE EXCEPTION 'CustodyEvent not found for CustodyDocument' USING ERRCODE = '23514';
  END IF;
  IF (ev_kind = 'ISSUE' AND NEW."documentNo" LIKE 'BAST-S-%')
     OR (ev_kind = 'RETURN' AND NEW."documentNo" LIKE 'BAST-K-%') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'CustodyDocument is only valid for ISSUE (BAST-S) or RETURN (BAST-K)' USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER custody_document_kind_guard
  BEFORE INSERT ON "CustodyDocument"
  FOR EACH ROW EXECUTE FUNCTION guard_custody_document_kind();

-- DEFERRABLE INITIALLY DEFERRED end-of-transaction consistency trigger (§4.1 & §4.2)
CREATE FUNCTION assert_custody_asset_invariants(target_asset_id TEXT) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  a_status "AssetStatus";
  open_asg "AssetAssignment"%ROWTYPE;
  has_open_asg BOOLEAN := false;
  asg_rec RECORD;
  issue_ev_id TEXT;
  return_ev_id TEXT;
BEGIN
  IF target_asset_id IS NULL THEN
    RETURN;
  END IF;

  SELECT "status" INTO a_status FROM "Asset" WHERE id = target_asset_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT * INTO open_asg FROM "AssetAssignment"
  WHERE "assetId" = target_asset_id AND "endedAt" IS NULL;
  has_open_asg := FOUND;

  IF a_status = 'ASSIGNED' THEN
    IF NOT has_open_asg OR open_asg."state" NOT IN ('WITH_EMPLOYEE', 'READY_FOR_HANDOFF') THEN
      RAISE EXCEPTION 'Asset with status ASSIGNED must have open AssetAssignment in WITH_EMPLOYEE or READY_FOR_HANDOFF' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (SELECT 1 FROM "LoanItem" WHERE "assetId" = target_asset_id AND "returnedAt" IS NULL) THEN
      RAISE EXCEPTION 'Asset with status ASSIGNED cannot have open LoanItem' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (SELECT 1 FROM "MaintenanceTicket" WHERE "assetId" = target_asset_id AND "status" = 'IN_PROGRESS') THEN
      RAISE EXCEPTION 'Asset with status ASSIGNED cannot have IN_PROGRESS MaintenanceTicket' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF has_open_asg THEN
    IF open_asg."state" IN ('WITH_EMPLOYEE', 'READY_FOR_HANDOFF') AND a_status <> 'ASSIGNED' THEN
      RAISE EXCEPTION 'Open AssetAssignment (% state) requires Asset.status = ASSIGNED (got %)', open_asg."state", a_status USING ERRCODE = '23514';
    END IF;
    IF open_asg."state" = 'IN_SERVICE' THEN
      IF a_status <> 'IN_MAINTENANCE' THEN
        RAISE EXCEPTION 'AssetAssignment IN_SERVICE requires Asset.status = IN_MAINTENANCE' USING ERRCODE = '23514';
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM "MaintenanceTicket"
        WHERE "assetId" = target_asset_id
          AND "assignmentId" = open_asg.id
          AND "status" = 'IN_PROGRESS'
      ) THEN
        RAISE EXCEPTION 'AssetAssignment IN_SERVICE requires active IN_PROGRESS MaintenanceTicket' USING ERRCODE = '23514';
      END IF;
    END IF;
  END IF;

  FOR asg_rec IN
    SELECT id, "state", "endReason" FROM "AssetAssignment" WHERE "assetId" = target_asset_id
  LOOP
    SELECT id INTO issue_ev_id FROM "CustodyEvent"
    WHERE "assignmentId" = asg_rec.id AND "kind" = 'ISSUE';
    IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM "CustodyDocument" WHERE "eventId" = issue_ev_id) THEN
      RAISE EXCEPTION 'AssetAssignment must have an ISSUE CustodyEvent and BAST-S CustodyDocument' USING ERRCODE = '23514';
    END IF;

    IF asg_rec."state" = 'CLOSED' THEN
      IF asg_rec."endReason" = 'RETURNED' THEN
        SELECT id INTO return_ev_id FROM "CustodyEvent"
        WHERE "assignmentId" = asg_rec.id AND "kind" = 'RETURN';
        IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM "CustodyDocument" WHERE "eventId" = return_ev_id) THEN
          RAISE EXCEPTION 'AssetAssignment closed as RETURNED must have RETURN CustodyEvent and BAST-K CustodyDocument' USING ERRCODE = '23514';
        END IF;
      ELSIF asg_rec."endReason" = 'LOST' THEN
        IF NOT EXISTS (SELECT 1 FROM "CustodyEvent" WHERE "assignmentId" = asg_rec.id AND "kind" = 'LOST') THEN
          RAISE EXCEPTION 'AssetAssignment closed as LOST must have LOST CustodyEvent' USING ERRCODE = '23514';
        END IF;
      ELSIF asg_rec."endReason" = 'RETIRED' THEN
        IF NOT EXISTS (SELECT 1 FROM "CustodyEvent" WHERE "assignmentId" = asg_rec.id AND "kind" = 'RETIRED') THEN
          RAISE EXCEPTION 'AssetAssignment closed as RETIRED must have RETIRED CustodyEvent' USING ERRCODE = '23514';
        END IF;
      END IF;
    END IF;
  END LOOP;
END;
$$;

CREATE FUNCTION check_custody_consistency_trigger() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  target_asset TEXT;
BEGIN
  IF TG_TABLE_NAME = 'Asset' THEN
    target_asset := COALESCE(NEW.id, OLD.id);
  ELSIF TG_TABLE_NAME = 'AssetAssignment' THEN
    target_asset := COALESCE(NEW."assetId", OLD."assetId");
  ELSIF TG_TABLE_NAME = 'MaintenanceTicket' THEN
    target_asset := COALESCE(NEW."assetId", OLD."assetId");
  ELSIF TG_TABLE_NAME = 'CustodyEvent' THEN
    SELECT "assetId" INTO target_asset FROM "AssetAssignment"
    WHERE id = COALESCE(NEW."assignmentId", OLD."assignmentId");
  ELSIF TG_TABLE_NAME = 'CustodyDocument' THEN
    SELECT a."assetId" INTO target_asset
    FROM "CustodyEvent" e
    JOIN "AssetAssignment" a ON a.id = e."assignmentId"
    WHERE e.id = COALESCE(NEW."eventId", OLD."eventId");
  END IF;

  PERFORM assert_custody_asset_invariants(target_asset);
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER asset_custody_deferred_check
  AFTER INSERT OR UPDATE ON "Asset"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_custody_consistency_trigger();

CREATE CONSTRAINT TRIGGER assignment_custody_deferred_check
  AFTER INSERT OR UPDATE ON "AssetAssignment"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_custody_consistency_trigger();

CREATE CONSTRAINT TRIGGER maintenance_custody_deferred_check
  AFTER INSERT OR UPDATE ON "MaintenanceTicket"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_custody_consistency_trigger();

CREATE CONSTRAINT TRIGGER event_custody_deferred_check
  AFTER INSERT ON "CustodyEvent"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_custody_consistency_trigger();

CREATE CONSTRAINT TRIGGER document_custody_deferred_check
  AFTER INSERT ON "CustodyDocument"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_custody_consistency_trigger();

COMMIT;
