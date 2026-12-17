BEGIN;
-- CreateEnum
CREATE TYPE "AccessKind" AS ENUM ('EMAIL', 'ERP', 'FILE_SERVER_NAS', 'VPN', 'WIFI_MAC', 'ATTENDANCE', 'DOOR_ACCESS', 'SAAS', 'OTHER');

-- CreateEnum
CREATE TYPE "ClearanceReason" AS ENUM ('RESIGN', 'TRANSFER');

-- CreateEnum
CREATE TYPE "ClearanceState" AS ENUM ('OPEN', 'FINALIZED', 'CANCELLED');

-- CreateTable
CREATE TABLE "EmployeeAccountAccess" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "kind" "AccessKind" NOT NULL,
    "systemName" TEXT NOT NULL,
    "accountIdentifier" TEXT NOT NULL,
    "accessScope" TEXT NOT NULL,
    "grantedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "grantedById" TEXT NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "revokedById" TEXT,
    "revocationRef" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmployeeAccountAccess_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ItClearance" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "reason" "ClearanceReason" NOT NULL,
    "state" "ClearanceState" NOT NULL DEFAULT 'OPEN',
    "fromDepartmentId" TEXT,
    "toDepartmentId" TEXT,
    "openedById" TEXT NOT NULL,
    "openedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closedById" TEXT,
    "closedAt" TIMESTAMP(3),
    "cancelReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "ItClearance_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ClearanceDocument" (
    "id" TEXT NOT NULL,
    "clearanceId" TEXT NOT NULL,
    "documentNo" TEXT NOT NULL,
    "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "issuedById" TEXT NOT NULL,
    "templateVersion" INTEGER NOT NULL,
    "snapshot" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ClearanceDocument_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "EmployeeAccountAccess_employeeId_revokedAt_idx" ON "EmployeeAccountAccess"("employeeId", "revokedAt");

-- CreateIndex
CREATE INDEX "EmployeeAccountAccess_grantedById_idx" ON "EmployeeAccountAccess"("grantedById");

-- CreateIndex
CREATE INDEX "EmployeeAccountAccess_revokedById_idx" ON "EmployeeAccountAccess"("revokedById");

-- CreateIndex
CREATE INDEX "ItClearance_employeeId_openedAt_idx" ON "ItClearance"("employeeId", "openedAt");

-- CreateIndex
CREATE INDEX "ItClearance_state_openedAt_idx" ON "ItClearance"("state", "openedAt");

-- CreateIndex
CREATE INDEX "ItClearance_fromDepartmentId_idx" ON "ItClearance"("fromDepartmentId");

-- CreateIndex
CREATE INDEX "ItClearance_toDepartmentId_idx" ON "ItClearance"("toDepartmentId");

-- CreateIndex
CREATE INDEX "ItClearance_openedById_idx" ON "ItClearance"("openedById");

-- CreateIndex
CREATE INDEX "ItClearance_closedById_idx" ON "ItClearance"("closedById");

-- CreateIndex
CREATE UNIQUE INDEX "ClearanceDocument_clearanceId_key" ON "ClearanceDocument"("clearanceId");

-- CreateIndex
CREATE UNIQUE INDEX "ClearanceDocument_documentNo_key" ON "ClearanceDocument"("documentNo");

-- CreateIndex
CREATE INDEX "ClearanceDocument_issuedById_idx" ON "ClearanceDocument"("issuedById");

-- AddForeignKey
ALTER TABLE "EmployeeAccountAccess" ADD CONSTRAINT "EmployeeAccountAccess_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmployeeAccountAccess" ADD CONSTRAINT "EmployeeAccountAccess_grantedById_fkey" FOREIGN KEY ("grantedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmployeeAccountAccess" ADD CONSTRAINT "EmployeeAccountAccess_revokedById_fkey" FOREIGN KEY ("revokedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ItClearance" ADD CONSTRAINT "ItClearance_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ItClearance" ADD CONSTRAINT "ItClearance_openedById_fkey" FOREIGN KEY ("openedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ItClearance" ADD CONSTRAINT "ItClearance_closedById_fkey" FOREIGN KEY ("closedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ItClearance" ADD CONSTRAINT "ItClearance_fromDepartmentId_fkey" FOREIGN KEY ("fromDepartmentId") REFERENCES "Department"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ItClearance" ADD CONSTRAINT "ItClearance_toDepartmentId_fkey" FOREIGN KEY ("toDepartmentId") REFERENCES "Department"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClearanceDocument" ADD CONSTRAINT "ClearanceDocument_clearanceId_fkey" FOREIGN KEY ("clearanceId") REFERENCES "ItClearance"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClearanceDocument" ADD CONSTRAINT "ClearanceDocument_issuedById_fkey" FOREIGN KEY ("issuedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


ALTER TABLE "EmployeeAccountAccess"
 ADD CHECK (btrim("systemName") <> '' AND btrim("accountIdentifier") <> '' AND btrim("accessScope") <> ''),
 ADD CHECK (("revokedAt" IS NULL AND "revokedById" IS NULL AND "revocationRef" IS NULL)
  OR ("revokedAt" IS NOT NULL AND "revokedById" IS NOT NULL AND "revocationRef" IS NOT NULL
   AND btrim("revocationRef") <> '' AND "revokedAt" >= "grantedAt"));
CREATE UNIQUE INDEX active_account_scope ON "EmployeeAccountAccess"
 ("employeeId",kind,lower(btrim("systemName")),lower(btrim("accountIdentifier")),lower(btrim("accessScope")))
 WHERE "revokedAt" IS NULL;

CREATE UNIQUE INDEX one_open_clearance ON "ItClearance" ("employeeId") WHERE state = 'OPEN';
ALTER TABLE "ItClearance"
 ADD CHECK (version >= 0),
 ADD CHECK ((reason='TRANSFER' AND "toDepartmentId" IS NOT NULL AND
   ("fromDepartmentId" IS NULL OR "toDepartmentId" <> "fromDepartmentId"))
   OR (reason='RESIGN' AND "toDepartmentId" IS NULL)),
 ADD CHECK ((state='OPEN' AND "closedById" IS NULL AND "closedAt" IS NULL AND "cancelReason" IS NULL)
  OR ("closedById" IS NOT NULL AND "closedAt" IS NOT NULL AND "closedAt">="openedAt" AND
    ((state='FINALIZED' AND "cancelReason" IS NULL AND "closedById"<>"employeeId")
    OR (state='CANCELLED' AND "cancelReason" IS NOT NULL AND btrim("cancelReason")<>''))));

CREATE SEQUENCE clearance_doc_seq MAXVALUE 999999 NO CYCLE;
ALTER TABLE "ClearanceDocument"
 ADD CHECK ("documentNo" ~ '^CLR-[0-9]{4}-[0-9]{6}$'),
 ADD CHECK ("templateVersion">0 AND jsonb_typeof(snapshot)='object');

CREATE FUNCTION keep_clearance_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 RAISE EXCEPTION 'Clearance history is immutable';
END $$;
CREATE TRIGGER access_history BEFORE DELETE OR TRUNCATE ON "EmployeeAccountAccess"
 FOR EACH STATEMENT EXECUTE FUNCTION keep_clearance_history();
CREATE TRIGGER clearance_history BEFORE DELETE OR TRUNCATE ON "ItClearance"
 FOR EACH STATEMENT EXECUTE FUNCTION keep_clearance_history();
CREATE TRIGGER document_history BEFORE DELETE OR TRUNCATE OR UPDATE ON "ClearanceDocument"
 FOR EACH STATEMENT EXECUTE FUNCTION keep_clearance_history();

CREATE FUNCTION check_clearance_transition() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE allowed text[];
BEGIN
 IF TG_TABLE_NAME='EmployeeAccountAccess' THEN
   IF OLD."revokedAt" IS NOT NULL OR NEW."revokedAt" IS NULL THEN
     RAISE EXCEPTION 'Account can only be revoked once';
   END IF;
   allowed:=ARRAY['revokedAt','revokedById','revocationRef'];
 ELSE
   IF OLD.state<>'OPEN' OR NEW.state='OPEN' THEN
     RAISE EXCEPTION 'Clearance can only be closed once';
   END IF;
   allowed:=ARRAY['state','closedById','closedAt','cancelReason','version','updatedAt'];
 END IF;
 IF (to_jsonb(OLD)-allowed) IS DISTINCT FROM (to_jsonb(NEW)-allowed) THEN
   RAISE EXCEPTION 'Original record cannot change';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER access_transition BEFORE UPDATE ON "EmployeeAccountAccess"
 FOR EACH ROW EXECUTE FUNCTION check_clearance_transition();
CREATE TRIGGER clearance_transition BEFORE UPDATE ON "ItClearance"
 FOR EACH ROW EXECUTE FUNCTION check_clearance_transition();

-- Re-read the final state, including when opening and closing in the same transaction.
CREATE FUNCTION check_clearance_document() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target text;
BEGIN
 IF TG_TABLE_NAME='ItClearance' THEN target:=NEW.id; ELSE target:=NEW."clearanceId"; END IF;
 IF EXISTS (SELECT 1 FROM "ItClearance" c WHERE c.id=target AND
   ((c.state='FINALIZED') <> EXISTS(SELECT 1 FROM "ClearanceDocument" d WHERE d."clearanceId"=target))) THEN
   RAISE EXCEPTION 'Document required only for finalized clearance';
 END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER enforce_clearance_document AFTER INSERT OR UPDATE ON "ItClearance"
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_clearance_document();
CREATE CONSTRAINT TRIGGER enforce_document_parent AFTER INSERT ON "ClearanceDocument"
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_clearance_document();
COMMIT;
