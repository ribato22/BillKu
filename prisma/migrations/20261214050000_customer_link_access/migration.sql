-- Existing URLs stay usable until the owner explicitly limits their access.
ALTER TABLE "customer_statement_links" ADD COLUMN "access_revoked_at" DATETIME;
ALTER TABLE "customer_statement_links" ADD COLUMN "access_expires_at" DATETIME;
ALTER TABLE "invoices" ADD COLUMN "access_revoked_at" DATETIME;
ALTER TABLE "invoices" ADD COLUMN "access_expires_at" DATETIME;
ALTER TABLE "payments" ADD COLUMN "original_receipt_number" TEXT;
ALTER TABLE "payments" ADD COLUMN "access_revoked_at" DATETIME;
ALTER TABLE "payments" ADD COLUMN "access_expires_at" DATETIME;
ALTER TABLE "cancelled_payments" ADD COLUMN "original_receipt_number" TEXT;
ALTER TABLE "cancelled_payments" ADD COLUMN "access_revoked_at" DATETIME;
ALTER TABLE "cancelled_payments" ADD COLUMN "access_expires_at" DATETIME;
ALTER TABLE "payment_links" ADD COLUMN "access_revoked_at" DATETIME;
ALTER TABLE "payment_links" ADD COLUMN "access_expires_at" DATETIME;
ALTER TABLE "quotation_approval_links" ADD COLUMN "access_expires_at" DATETIME;
ALTER TABLE "quotation_approval_links" ADD COLUMN "shared_customer_id" TEXT;
CREATE INDEX "quotation_approval_links_shared_customer_id_idx" ON "quotation_approval_links"("shared_customer_id");

-- Earlier snapshots stored a name but no customer ID. Only the current content
-- version can unambiguously be associated with the quotation's current customer.
UPDATE "quotation_approval_links" SET "shared_customer_id" = (
  SELECT q."customer_id" FROM "quotations" q
  WHERE q."id" = "quotation_approval_links"."quotation_id"
    AND q."content_version" = "quotation_approval_links"."content_version"
);
