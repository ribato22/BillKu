CREATE TABLE "bank_imports" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "business_id" TEXT NOT NULL REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "account_id" TEXT REFERENCES "opening_balances"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  "account" TEXT NOT NULL,
  "created_at" DATETIME,
  "revision" INTEGER NOT NULL DEFAULT 0,
  "cancelled_at" DATETIME,
  "cancelled_summary" TEXT
);
CREATE INDEX "bank_imports_business_id_created_at_id_idx" ON "bank_imports"("business_id","created_at","id");
ALTER TABLE "bank_statement_entries" ADD COLUMN "import_id" TEXT REFERENCES "bank_imports"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "bank_statement_entries_import_id_idx" ON "bank_statement_entries"("import_id");

-- The old audit log only recorded a count. Do not group unrelated uploads.
INSERT INTO "bank_imports" ("id", "business_id", "account", "account_id")
SELECT s."id", s."business_id", s."account", a."id"
FROM "bank_statement_entries" s
LEFT JOIN "opening_balances" a ON a."business_id"=s."business_id" AND a."kind"='bank'
  AND a."currency_code"=s."currency_code" AND a."account_key"=s."account_key";
UPDATE "bank_statement_entries" SET "import_id"="id";
