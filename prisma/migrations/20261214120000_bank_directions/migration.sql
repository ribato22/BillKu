-- Existing rows were imported as incoming payments only.
ALTER TABLE "bank_statement_entries" ADD COLUMN "direction" TEXT NOT NULL DEFAULT 'incoming';
ALTER TABLE "bank_statement_entries" ADD COLUMN "record_kind" TEXT;
ALTER TABLE "bank_statement_entries" ADD COLUMN "record_id" TEXT;
ALTER TABLE "bank_statement_entries" ADD COLUMN "record_label" TEXT;
CREATE UNIQUE INDEX "bank_statement_entries_business_id_record_kind_record_id_key"
    ON "bank_statement_entries"("business_id", "record_kind", "record_id");
