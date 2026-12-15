-- Existing quotations already reflect the agreed line totals.
ALTER TABLE "quotations" ADD COLUMN "discount_type" TEXT;
ALTER TABLE "quotations" ADD COLUMN "discount_value" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "quotations" ADD COLUMN "tax_enabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "quotations" ADD COLUMN "tax_rate_bps" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "recurring_invoices" ADD COLUMN "discount_type" TEXT;
ALTER TABLE "recurring_invoices" ADD COLUMN "discount_value" INTEGER NOT NULL DEFAULT 0;
