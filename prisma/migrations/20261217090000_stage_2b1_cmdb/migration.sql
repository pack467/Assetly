BEGIN;
-- AlterTable
ALTER TABLE "Asset" ADD COLUMN     "cpu" TEXT,
ADD COLUMN     "departmentId" TEXT,
ADD COLUMN     "hostname" TEXT,
ADD COLUMN     "macAddress" TEXT,
ADD COLUMN     "os" TEXT,
ADD COLUMN     "osEdition" TEXT,
ADD COLUMN     "poNumber" TEXT,
ADD COLUMN     "purchasePrice" DECIMAL(14,2),
ADD COLUMN     "ramGb" INTEGER,
ADD COLUMN     "ramType" TEXT,
ADD COLUMN     "remoteId" TEXT,
ADD COLUMN     "remoteProvider" TEXT,
ADD COLUMN     "storageGb" INTEGER,
ADD COLUMN     "storageType" TEXT,
ADD COLUMN     "supplierId" TEXT,
ADD COLUMN     "warrantyExpiresAt" TIMESTAMP(3),
ADD COLUMN     "warrantyStartsAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "NotificationDelivery" ADD COLUMN     "claimId" TEXT,
ADD COLUMN     "claimedUntil" TIMESTAMP(3),
ADD COLUMN     "nextAttemptAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "departmentId" TEXT;

-- CreateTable
CREATE TABLE "Department" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Department_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Vendor" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "address" TEXT,
    "serviceContact" TEXT,
    "phone" TEXT,
    "email" TEXT,

    CONSTRAINT "Vendor_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Department_code_key" ON "Department"("code");

-- CreateIndex
CREATE UNIQUE INDEX "Vendor_code_key" ON "Vendor"("code");

-- CreateIndex
CREATE INDEX "Asset_departmentId_idx" ON "Asset"("departmentId");

-- CreateIndex
CREATE INDEX "Asset_supplierId_idx" ON "Asset"("supplierId");

-- CreateIndex
CREATE INDEX "Asset_warrantyExpiresAt_idx" ON "Asset"("warrantyExpiresAt");

-- CreateIndex
CREATE INDEX "Asset_hostname_idx" ON "Asset"("hostname");

-- CreateIndex
CREATE INDEX "Asset_macAddress_idx" ON "Asset"("macAddress");

-- CreateIndex
CREATE INDEX "NotificationDelivery_status_nextAttemptAt_idx" ON "NotificationDelivery"("status", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "User_departmentId_idx" ON "User"("departmentId");

-- AddForeignKey
ALTER TABLE "User" ADD CONSTRAINT "User_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Asset" ADD CONSTRAINT "Asset_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Asset" ADD CONSTRAINT "Asset_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "Vendor"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


CREATE UNIQUE INDEX department_code_ci ON "Department" (LOWER(BTRIM(code)));
CREATE UNIQUE INDEX vendor_code_ci ON "Vendor" (LOWER(BTRIM(code)));
ALTER TABLE "Department" ADD CONSTRAINT department_nonempty CHECK (code ~ '[^[:space:]]' AND name ~ '[^[:space:]]');
ALTER TABLE "Vendor" ADD CONSTRAINT vendor_nonempty CHECK (code ~ '[^[:space:]]' AND name ~ '[^[:space:]]');
ALTER TABLE "Asset"
 ADD CONSTRAINT asset_capacity_positive CHECK ("ramGb" > 0 AND "storageGb" > 0),
 ADD CONSTRAINT asset_price_nonnegative CHECK ("purchasePrice" >= 0 AND "purchasePrice" <> 'NaN'),
 ADD CONSTRAINT asset_warranty_dates CHECK ("warrantyExpiresAt" >= "warrantyStartsAt"),
 ADD CONSTRAINT asset_mac_format CHECK ("macAddress" ~ '^([0-9A-F]{2}:){5}[0-9A-F]{2}$');
COMMIT;
