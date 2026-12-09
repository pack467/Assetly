-- =====================================================================
-- BATCH B: INTEGRITAS AUDITLOG, PARTIAL UNIQUE INDEXES, & INDEKS PERFORMA
-- =====================================================================

-- 0) Pemeriksaan fail-fast data duplikat eksisting sebelum membuat partial unique index
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "LoanItem"
    WHERE "checkoutEvidenceId" IS NOT NULL
    GROUP BY "checkoutEvidenceId" HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'Migrasi dibatalkan: ditemukan duplikat checkoutEvidenceId pada tabel LoanItem.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM "LoanItem"
    WHERE "returnEvidenceId" IS NOT NULL
    GROUP BY "returnEvidenceId" HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'Migrasi dibatalkan: ditemukan duplikat returnEvidenceId pada tabel LoanItem.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM "Handover"
    WHERE "evidenceId" IS NOT NULL
    GROUP BY "evidenceId" HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'Migrasi dibatalkan: ditemukan duplikat evidenceId pada tabel Handover.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM "Shift"
    WHERE "status" = 'OPEN'
    GROUP BY "userId" HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'Migrasi dibatalkan: ditemukan pengguna dengan lebih dari satu Shift berstatus OPEN.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM "Asset"
    WHERE "serialNumber" IS NOT NULL AND BTRIM("serialNumber") <> ''
    GROUP BY LOWER(BTRIM("serialNumber")) HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'Migrasi dibatalkan: ditemukan duplikat serialNumber (case-insensitive) pada tabel Asset.';
  END IF;
END $$;

-- 1) Perbaiki FK AuditLog.actorId menjadi ON DELETE RESTRICT agar selaras dengan trigger append-only (#12)
ALTER TABLE "AuditLog" DROP CONSTRAINT "AuditLog_actorId_fkey";
ALTER TABLE "AuditLog"
  ADD CONSTRAINT "AuditLog_actorId_fkey"
  FOREIGN KEY ("actorId") REFERENCES "User"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- 2) Blokir TRUNCATE pada AuditLog agar jejak audit benar-benar append-only (BR-13, #12)
CREATE TRIGGER audit_log_no_truncate
  BEFORE TRUNCATE ON "AuditLog"
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_immutable();

-- 3) Partial unique index untuk menjamin satu Evidence hanya dipakai sekali di level database (#10, #18)
CREATE UNIQUE INDEX "loan_item_checkout_evidence_unique"
  ON "LoanItem" ("checkoutEvidenceId")
  WHERE "checkoutEvidenceId" IS NOT NULL;

CREATE UNIQUE INDEX "loan_item_return_evidence_unique"
  ON "LoanItem" ("returnEvidenceId")
  WHERE "returnEvidenceId" IS NOT NULL;

CREATE UNIQUE INDEX "handover_evidence_unique"
  ON "Handover" ("evidenceId")
  WHERE "evidenceId" IS NOT NULL;

-- 4) Partial unique index: maksimal satu Shift OPEN per pengguna (#13, #18)
CREATE UNIQUE INDEX "one_open_shift_per_user"
  ON "Shift" ("userId")
  WHERE "status" = 'OPEN';

-- 5) Partial unique index: nomor seri barang unik secara case-insensitive bila diisi (#18)
CREATE UNIQUE INDEX "asset_serial_number_ci_unique"
  ON "Asset" (LOWER(BTRIM("serialNumber")))
  WHERE "serialNumber" IS NOT NULL AND BTRIM("serialNumber") <> '';

-- 6) Partial expression index untuk pencarian cepat Evidence tutup shift pada AuditLog tanpa sequential scan (#18)
CREATE INDEX "audit_log_shift_evidence_idx"
  ON "AuditLog" ((("after"->>'evidenceId')))
  WHERE "action" IN ('SHIFT_CLOSED', 'SHIFT_FORCE_CLOSED_BY_ADMIN')
    AND ("after"->>'evidenceId') IS NOT NULL;

-- 7) Indeks B-tree standar untuk foreign key & filter kueri berfrekuensi tinggi (#18)
CREATE INDEX "Session_userId_revokedAt_expiresAt_idx" ON "Session"("userId", "revokedAt", "expiresAt");
CREATE INDEX "Session_expiresAt_idx" ON "Session"("expiresAt");
CREATE INDEX "Asset_homeLocationId_idx" ON "Asset"("homeLocationId");
CREATE INDEX "Asset_nextMaintenanceAt_idx" ON "Asset"("nextMaintenanceAt");
CREATE INDEX "Handover_giverId_idx" ON "Handover"("giverId");
CREATE INDEX "Handover_receiverId_idx" ON "Handover"("receiverId");
CREATE INDEX "AuditLog_action_createdAt_idx" ON "AuditLog"("action", "createdAt");
CREATE INDEX "AuditLog_actorId_createdAt_idx" ON "AuditLog"("actorId", "createdAt");
