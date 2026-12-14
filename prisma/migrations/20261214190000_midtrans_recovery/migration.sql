ALTER TABLE "payment_links" ADD COLUMN "last_checked_at" DATETIME;
ALTER TABLE "payment_links" ADD COLUMN "checkout_sandbox" BOOLEAN;
CREATE INDEX "payment_links_status_last_checked_at_idx" ON "payment_links"("status", "last_checked_at");
