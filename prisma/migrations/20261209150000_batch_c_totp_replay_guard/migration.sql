-- =====================================================================
-- BATCH C: ANTI-REPLAY TOTP ATOMIK PADA USER (#8)
-- =====================================================================

ALTER TABLE "User" ADD COLUMN "lastTotpStep" INTEGER;
