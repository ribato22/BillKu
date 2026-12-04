CREATE TABLE "cancelled_payments" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "invoice_id" TEXT NOT NULL REFERENCES "invoices"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "receipt_public_id" TEXT NOT NULL,
    "date" DATETIME NOT NULL,
    "amount" BIGINT NOT NULL,
    "currency_code" TEXT NOT NULL,
    "method" TEXT NOT NULL,
    "note" TEXT,
    "created_at" DATETIME NOT NULL,
    "receipt_invoice_number" TEXT NOT NULL,
    "receipt_business_name" TEXT NOT NULL,
    "receipt_customer_name" TEXT NOT NULL,
    "receipt_remaining_after" BIGINT,
    "receipt_invoice_total" BIGINT,
    "cancelled_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cancelled_by_user_id" TEXT NOT NULL,
    "cancelled_by" TEXT NOT NULL,
    "cancellation_reason" TEXT
);
CREATE UNIQUE INDEX "cancelled_payments_receipt_public_id_key" ON "cancelled_payments"("receipt_public_id");
CREATE INDEX "cancelled_payments_invoice_id_date_idx" ON "cancelled_payments"("invoice_id", "date");
