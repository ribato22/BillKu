CREATE TABLE "customer_balance_reversals" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "business_id" TEXT NOT NULL,
  "source_invoice_id" TEXT NOT NULL,
  "original_request_id" TEXT NOT NULL,
  "request_id" TEXT NOT NULL,
  "payload_hash" TEXT NOT NULL,
  "original_proof" TEXT NOT NULL,
  "replacement_id" TEXT,
  "reason" TEXT NOT NULL,
  "actor_name" TEXT NOT NULL,
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY ("source_invoice_id") REFERENCES "invoices" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "customer_balance_reversals_business_id_request_id_key" ON "customer_balance_reversals"("business_id","request_id");
CREATE UNIQUE INDEX "customer_balance_reversals_business_id_original_request_id_key" ON "customer_balance_reversals"("business_id","original_request_id");
CREATE INDEX "customer_balance_reversals_source_invoice_id_idx" ON "customer_balance_reversals"("source_invoice_id");
