-- Rebuild to give existing rows and older writers their own random, shareable receipt IDs.
-- Historical balances may depend on credits or payments that were subsequently reversed.
BEGIN IMMEDIATE;
CREATE TABLE "new_payments" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "invoice_id" TEXT NOT NULL REFERENCES "invoices"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "date" DATETIME NOT NULL,
  "amount" BIGINT NOT NULL DEFAULT 0,
  "currency_code" TEXT NOT NULL REFERENCES "currencies"("code") ON DELETE RESTRICT ON UPDATE CASCADE,
  "method" TEXT NOT NULL,
  "note" TEXT,
  "gateway_link_id" TEXT REFERENCES "payment_links"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "receipt_public_id" TEXT NOT NULL DEFAULT (lower(hex(randomblob(16)))),
  "receipt_remaining_after" BIGINT,
  "receipt_invoice_total" BIGINT,
  "receipt_invoice_number" TEXT,
  "receipt_business_name" TEXT,
  "receipt_customer_name" TEXT,
  "idempotency_key" TEXT
);
INSERT INTO "new_payments" ("id","invoice_id","date","amount","currency_code","method","note","gateway_link_id","created_at")
  SELECT "id","invoice_id","date","amount","currency_code","method","note","gateway_link_id","created_at" FROM "payments";
DROP TABLE "payments";
ALTER TABLE "new_payments" RENAME TO "payments";
CREATE INDEX "payments_invoice_id_date_idx" ON "payments"("invoice_id","date");
CREATE UNIQUE INDEX "payments_gateway_link_id_key" ON "payments"("gateway_link_id");
CREATE UNIQUE INDEX "payments_receipt_public_id_key" ON "payments"("receipt_public_id");
CREATE UNIQUE INDEX "payments_invoice_id_idempotency_key_key" ON "payments"("invoice_id","idempotency_key");

CREATE TABLE "reversed_payment_requests" (
  "invoice_id" TEXT NOT NULL REFERENCES "invoices"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "idempotency_key" TEXT NOT NULL,
  PRIMARY KEY ("invoice_id","idempotency_key")
);
COMMIT;
