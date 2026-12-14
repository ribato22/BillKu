ALTER TABLE "quotation_approval_links" ADD COLUMN "generation" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "quotation_approval_links" ADD COLUMN "revoked_at" DATETIME;
ALTER TABLE "quotation_approval_links" ADD COLUMN "first_opened_at" DATETIME;
ALTER TABLE "quotation_approval_links" ADD COLUMN "last_opened_at" DATETIME;
