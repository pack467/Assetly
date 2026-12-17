BEGIN;
-- CreateEnum
CREATE TYPE "ContractKind" AS ENUM ('SOFTWARE', 'DOMAIN', 'SSL', 'CLOUD_VPS', 'HOSTING', 'ISP', 'PRINTER_RENTAL', 'VENDOR_MAINTENANCE');

-- CreateTable
CREATE TABLE "LicenseContract" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "kind" "ContractKind" NOT NULL,
    "name" TEXT NOT NULL,
    "vendorId" TEXT,
    "referenceNo" TEXT,
    "startsOn" DATE,
    "expiresOn" DATE,
    "seatLimit" INTEGER,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "renewalVersion" INTEGER NOT NULL DEFAULT 0,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LicenseContract_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LicenseSeatAssignment" (
    "id" TEXT NOT NULL,
    "contractId" TEXT NOT NULL,
    "userId" TEXT,
    "assetId" TEXT,
    "assignedById" TEXT NOT NULL,
    "assignedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "releasedAt" TIMESTAMP(3),
    "releasedById" TEXT,
    "releaseReason" TEXT,

    CONSTRAINT "LicenseSeatAssignment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "LicenseContract_code_key" ON "LicenseContract"("code");

-- CreateIndex
CREATE INDEX "LicenseContract_isActive_expiresOn_idx" ON "LicenseContract"("isActive", "expiresOn");

-- CreateIndex
CREATE INDEX "LicenseContract_vendorId_kind_idx" ON "LicenseContract"("vendorId", "kind");

-- CreateIndex
CREATE INDEX "LicenseSeatAssignment_contractId_releasedAt_idx" ON "LicenseSeatAssignment"("contractId", "releasedAt");

-- CreateIndex
CREATE INDEX "LicenseSeatAssignment_userId_releasedAt_idx" ON "LicenseSeatAssignment"("userId", "releasedAt");

-- CreateIndex
CREATE INDEX "LicenseSeatAssignment_assetId_releasedAt_idx" ON "LicenseSeatAssignment"("assetId", "releasedAt");

-- CreateIndex
CREATE INDEX "LicenseSeatAssignment_assignedById_idx" ON "LicenseSeatAssignment"("assignedById");

-- CreateIndex
CREATE INDEX "LicenseSeatAssignment_releasedById_idx" ON "LicenseSeatAssignment"("releasedById");

-- AddForeignKey
ALTER TABLE "LicenseContract" ADD CONSTRAINT "LicenseContract_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LicenseSeatAssignment" ADD CONSTRAINT "LicenseSeatAssignment_contractId_fkey" FOREIGN KEY ("contractId") REFERENCES "LicenseContract"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LicenseSeatAssignment" ADD CONSTRAINT "LicenseSeatAssignment_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LicenseSeatAssignment" ADD CONSTRAINT "LicenseSeatAssignment_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "Asset"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LicenseSeatAssignment" ADD CONSTRAINT "LicenseSeatAssignment_assignedById_fkey" FOREIGN KEY ("assignedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LicenseSeatAssignment" ADD CONSTRAINT "LicenseSeatAssignment_releasedById_fkey" FOREIGN KEY ("releasedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


CREATE UNIQUE INDEX contract_code_normalized ON "LicenseContract" (lower(btrim(code)));
ALTER TABLE "LicenseContract"
 ADD CHECK (btrim(code) <> '' AND btrim(name) <> '' AND ("referenceNo" IS NULL OR btrim("referenceNo") <> '')),
 ADD CHECK (version >= 0 AND "renewalVersion" >= 0),
 ADD CHECK ((kind = 'SOFTWARE' AND "seatLimit" IS NOT NULL AND "seatLimit" > 0)
         OR (kind <> 'SOFTWARE' AND "seatLimit" IS NULL)),
 ADD CHECK (kind = 'SOFTWARE' OR "expiresOn" IS NOT NULL),
 ADD CHECK ("startsOn" IS NULL OR "expiresOn" IS NULL OR "expiresOn" >= "startsOn");

ALTER TABLE "LicenseSeatAssignment"
 ADD CHECK (num_nonnulls("userId", "assetId") = 1),
 ADD CHECK (("releasedAt" IS NULL AND "releasedById" IS NULL AND "releaseReason" IS NULL)
         OR ("releasedAt" IS NOT NULL AND "releasedById" IS NOT NULL AND "releaseReason" IS NOT NULL
             AND btrim("releaseReason") <> '' AND "releasedAt" >= "assignedAt"));
CREATE UNIQUE INDEX active_personal_seat ON "LicenseSeatAssignment" ("contractId", "userId")
 WHERE "releasedAt" IS NULL AND "userId" IS NOT NULL;
CREATE UNIQUE INDEX active_device_seat ON "LicenseSeatAssignment" ("contractId", "assetId")
 WHERE "releasedAt" IS NULL AND "assetId" IS NOT NULL;

CREATE FUNCTION protect_license_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 RAISE EXCEPTION 'License history is permanent';
END $$;
CREATE TRIGGER keep_contract BEFORE DELETE OR TRUNCATE ON "LicenseContract"
 FOR EACH STATEMENT EXECUTE FUNCTION protect_license_history();
CREATE TRIGGER keep_seats BEFORE DELETE OR TRUNCATE ON "LicenseSeatAssignment"
 FOR EACH STATEMENT EXECUTE FUNCTION protect_license_history();

CREATE FUNCTION guard_license_seat() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
 parent "LicenseContract"%ROWTYPE;
 used bigint;
BEGIN
 IF TG_OP = 'UPDATE' THEN
   IF OLD."releasedAt" IS NOT NULL OR NEW."releasedAt" IS NULL
      OR (to_jsonb(NEW) - ARRAY['releasedAt','releasedById','releaseReason'])
         IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['releasedAt','releasedById','releaseReason']) THEN
     RAISE EXCEPTION 'Only one release is permitted';
   END IF;
 ELSIF NEW."releasedAt" IS NULL THEN
   SELECT * INTO STRICT parent FROM "LicenseContract" WHERE id = NEW."contractId" FOR UPDATE;
   IF parent.kind <> 'SOFTWARE' OR NOT parent."isActive" THEN
     RAISE EXCEPTION 'Inactive or non-software contract';
   END IF;
   -- Separate statement after waiting for the parent, for a fresh READ COMMITTED snapshot.
   SELECT count(*) INTO used FROM "LicenseSeatAssignment"
    WHERE "contractId" = NEW."contractId" AND "releasedAt" IS NULL;
   IF used >= parent."seatLimit" THEN RAISE EXCEPTION 'Seat limit reached'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER check_seat BEFORE INSERT OR UPDATE ON "LicenseSeatAssignment"
 FOR EACH ROW EXECUTE FUNCTION guard_license_seat();

CREATE FUNCTION guard_license_contract() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE used bigint;
BEGIN
 IF NEW.kind <> OLD.kind THEN RAISE EXCEPTION 'Contract kind is immutable'; END IF;
 PERFORM id FROM "LicenseContract" WHERE id = OLD.id FOR UPDATE;
 SELECT count(*) INTO used FROM "LicenseSeatAssignment"
  WHERE "contractId" = OLD.id AND "releasedAt" IS NULL;
 IF used > NEW."seatLimit" OR (used > 0 AND NOT NEW."isActive") THEN
   RAISE EXCEPTION 'Active seats prevent contract change';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER check_contract BEFORE UPDATE ON "LicenseContract"
 FOR EACH ROW EXECUTE FUNCTION guard_license_contract();
COMMIT;
