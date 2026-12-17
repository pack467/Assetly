BEGIN;
-- CreateEnum
CREATE TYPE "AssetSecretKind" AS ENUM ('BITLOCKER_RECOVERY_KEY', 'BIOS_UEFI_PASSWORD', 'LOCAL_ADMIN');

-- CreateTable
CREATE TABLE "AssetSecret" (
    "id" TEXT NOT NULL,
    "assetId" TEXT NOT NULL,
    "kind" "AssetSecretKind" NOT NULL,
    "ciphertext" BYTEA NOT NULL,
    "iv" BYTEA NOT NULL,
    "authTag" BYTEA NOT NULL,
    "keyVersion" INTEGER NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "updatedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AssetSecret_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AssetSecret_updatedById_idx" ON "AssetSecret"("updatedById");

-- CreateIndex
CREATE UNIQUE INDEX "AssetSecret_assetId_kind_key" ON "AssetSecret"("assetId", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "AssetSecret_keyVersion_iv_key" ON "AssetSecret"("keyVersion", "iv");

-- AddForeignKey
ALTER TABLE "AssetSecret" ADD CONSTRAINT "AssetSecret_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "Asset"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AssetSecret" ADD CONSTRAINT "AssetSecret_updatedById_fkey" FOREIGN KEY ("updatedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


ALTER TABLE "AssetSecret"
  ADD CONSTRAINT asset_secret_iv_length CHECK (octet_length("iv") = 12),
  ADD CONSTRAINT asset_secret_tag_length CHECK (octet_length("authTag") = 16),
  ADD CONSTRAINT asset_secret_ciphertext_present CHECK (octet_length("ciphertext") > 0),
  ADD CONSTRAINT asset_secret_versions_positive CHECK ("keyVersion" > 0 AND "revision" > 0);
COMMIT;
