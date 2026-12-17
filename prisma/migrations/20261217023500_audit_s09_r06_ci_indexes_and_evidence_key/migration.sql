-- AlterTable (R-06: Idempotensi unggah Evidence terhadap retry saat koneksi terputus)
ALTER TABLE "Evidence" ADD COLUMN "clientEvidenceKey" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "Evidence_clientEvidenceKey_key" ON "Evidence"("clientEvidenceKey");

-- CreateIndex (S-09: Case-insensitive unique indexes untuk data master & kode aset)
CREATE UNIQUE INDEX IF NOT EXISTS "category_name_ci_unique" ON "Category" (LOWER(BTRIM("name")));
CREATE UNIQUE INDEX IF NOT EXISTS "location_name_ci_unique" ON "Location" (LOWER(BTRIM("name")));
CREATE UNIQUE INDEX IF NOT EXISTS "user_email_ci_unique" ON "User" (LOWER(BTRIM("email")));
CREATE UNIQUE INDEX IF NOT EXISTS "asset_code_ci_unique" ON "Asset" (LOWER(BTRIM("code")));
CREATE UNIQUE INDEX IF NOT EXISTS "ticket_category_name_ci_unique" ON "TicketCategory" (LOWER(BTRIM("name")));
