CREATE TABLE "customer_balance_uses" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "business_id" TEXT NOT NULL,
    "request_id" TEXT NOT NULL,
    "payload_hash" TEXT NOT NULL,
    "source_invoice_id" TEXT NOT NULL,
    "target_payment_id" TEXT,
    "amount" BIGINT NOT NULL CHECK ("amount" > 0),
    "currency_code" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "date" DATETIME NOT NULL,
    "method" TEXT,
    "reason" TEXT NOT NULL,
    "actor_name" TEXT NOT NULL,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "customer_balance_uses_source_invoice_id_fkey" FOREIGN KEY ("source_invoice_id") REFERENCES "invoices" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "customer_balance_uses_target_payment_id_fkey" FOREIGN KEY ("target_payment_id") REFERENCES "payments" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CHECK (("kind" = 'apply' AND "target_payment_id" IS NOT NULL AND "method" IS NULL)
        OR ("kind" = 'refund' AND "target_payment_id" IS NULL AND "method" IS NOT NULL AND "method" IN ('cash', 'transfer')))
);

CREATE UNIQUE INDEX "customer_balance_uses_target_payment_id_key" ON "customer_balance_uses"("target_payment_id");
CREATE UNIQUE INDEX "customer_balance_uses_business_id_request_id_key" ON "customer_balance_uses"("business_id", "request_id");
CREATE INDEX "customer_balance_uses_source_invoice_id_idx" ON "customer_balance_uses"("source_invoice_id");
CREATE INDEX "customer_balance_uses_business_id_currency_code_date_idx" ON "customer_balance_uses"("business_id", "currency_code", "date");
