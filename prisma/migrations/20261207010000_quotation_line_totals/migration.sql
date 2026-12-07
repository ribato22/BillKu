-- NULL preserves the original rounding used for quotations issued before line totals were stored.
ALTER TABLE "quotation_items" ADD COLUMN "total" BIGINT;
