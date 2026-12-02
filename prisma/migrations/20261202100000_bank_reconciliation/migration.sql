CREATE TABLE "bank_statement_entries" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "business_id" TEXT NOT NULL REFERENCES "businesses" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "account" TEXT NOT NULL,
  "account_key" TEXT NOT NULL,
  "reference" TEXT NOT NULL,
  "description" TEXT NOT NULL,
  "date" DATETIME NOT NULL,
  "amount" BIGINT NOT NULL,
  "currency_code" TEXT NOT NULL,
  "currency_minor_unit" INTEGER NOT NULL,
  "invoice_id" TEXT,
  "invoice_number" TEXT,
  "payment_id" TEXT REFERENCES "payments" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
  "created_payment" BOOLEAN NOT NULL DEFAULT false
);
CREATE UNIQUE INDEX "bank_statement_entries_business_id_account_key_reference_key"
  ON "bank_statement_entries" ("business_id", "account_key", "reference");
CREATE UNIQUE INDEX "bank_statement_entries_payment_id_key" ON "bank_statement_entries" ("payment_id");
CREATE INDEX "bank_statement_entries_business_id_date_id_idx" ON "bank_statement_entries" ("business_id", "date", "id");
