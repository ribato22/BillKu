ALTER TABLE "pos_transactions" ADD COLUMN "voided_at" DATETIME;
ALTER TABLE "pos_transactions" ADD COLUMN "corrected_at" DATETIME;
ALTER TABLE "pos_transactions" ADD COLUMN "tax_percent" INTEGER;
