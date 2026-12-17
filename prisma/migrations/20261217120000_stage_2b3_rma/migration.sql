BEGIN;

-- CreateEnum
CREATE TYPE "MaintenanceClaimType" AS ENUM ('WARRANTY', 'PAID');

-- CreateEnum
CREATE TYPE "GatePassDirection" AS ENUM ('OUT', 'IN');

-- AlterTable
ALTER TABLE "MaintenanceTicket" ADD COLUMN     "carrierCompany" TEXT,
ADD COLUMN     "carrierName" TEXT,
ADD COLUMN     "claimType" "MaintenanceClaimType",
ADD COLUMN     "costDetails" TEXT,
ADD COLUMN     "receiptEvidenceId" TEXT,
ADD COLUMN     "returnedFromVendorAt" TIMESTAMP(3),
ADD COLUMN     "rmaNumber" TEXT,
ADD COLUMN     "serviceWarrantyExpiresAt" TIMESTAMP(3),
ADD COLUMN     "trackingNumber" TEXT,
ADD COLUMN     "vendorId" TEXT;

-- CreateTable
CREATE TABLE "GatePass" (
    "id" TEXT NOT NULL,
    "ticketId" TEXT NOT NULL,
    "direction" "GatePassDirection" NOT NULL,
    "documentNo" TEXT NOT NULL,
    "issuedById" TEXT NOT NULL,
    "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "snapshot" JSONB NOT NULL,
    "templateVersion" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GatePass_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "GatePass_documentNo_key" ON "GatePass"("documentNo");

-- CreateIndex
CREATE UNIQUE INDEX "GatePass_ticketId_direction_key" ON "GatePass"("ticketId", "direction");

-- CreateIndex
CREATE UNIQUE INDEX "MaintenanceTicket_receiptEvidenceId_key" ON "MaintenanceTicket"("receiptEvidenceId");

-- CreateIndex
CREATE INDEX "MaintenanceTicket_vendorId_idx" ON "MaintenanceTicket"("vendorId");

-- CreateIndex
CREATE INDEX "MaintenanceTicket_rmaNumber_idx" ON "MaintenanceTicket"("rmaNumber");

-- AddForeignKey
ALTER TABLE "GatePass" ADD CONSTRAINT "GatePass_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "MaintenanceTicket"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GatePass" ADD CONSTRAINT "GatePass_issuedById_fkey" FOREIGN KEY ("issuedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MaintenanceTicket" ADD CONSTRAINT "MaintenanceTicket_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MaintenanceTicket" ADD CONSTRAINT "MaintenanceTicket_receiptEvidenceId_fkey" FOREIGN KEY ("receiptEvidenceId") REFERENCES "Evidence"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE SEQUENCE gate_pass_seq MAXVALUE 999999 NO CYCLE;

ALTER TABLE "MaintenanceTicket"
 ADD CONSTRAINT maintenance_vendor_claim CHECK ("vendorId" IS NULL OR ("handler" IS NOT DISTINCT FROM 'VENDOR' AND "claimType" IS NOT NULL)),
 ADD CONSTRAINT maintenance_return_date CHECK ("returnedFromVendorAt" IS NULL OR ("sentToVendorAt" IS NOT NULL AND "returnedFromVendorAt" >= "sentToVendorAt")),
 ADD CONSTRAINT maintenance_warranty_date CHECK ("serviceWarrantyExpiresAt" IS NULL OR ("returnedFromVendorAt" IS NOT NULL AND "serviceWarrantyExpiresAt" >= "returnedFromVendorAt")),
 ADD CONSTRAINT maintenance_cost CHECK ("cost" >= 0 AND "cost" <> 'NaN'::numeric);

ALTER TABLE "GatePass"
 ADD CONSTRAINT gate_pass_snapshot CHECK (jsonb_typeof("snapshot"::jsonb) = 'object'),
 ADD CONSTRAINT gate_pass_version CHECK ("templateVersion" > 0),
 ADD CONSTRAINT gate_pass_number CHECK ("documentNo" ~ '^SJ-[0-9]{4}-[0-9]{6}$');

CREATE FUNCTION reject_gate_pass_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 RAISE EXCEPTION 'GatePass is immutable';
END;
$$;

CREATE TRIGGER gate_pass_immutable
 BEFORE UPDATE OR DELETE OR TRUNCATE ON "GatePass"
 FOR EACH STATEMENT EXECUTE FUNCTION reject_gate_pass_change();

COMMIT;
