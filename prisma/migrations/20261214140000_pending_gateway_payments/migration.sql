CREATE TABLE "pending_gateway_payments" (
    "link_id" TEXT NOT NULL PRIMARY KEY,
    "external_id" TEXT NOT NULL,
    "amount" BIGINT NOT NULL,
    "paid_at" DATETIME NOT NULL,
    "payment_method" TEXT,
    "is_sandbox" BOOLEAN NOT NULL,
    "verified_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" DATETIME,
    "processed_by" TEXT,
    CONSTRAINT "pending_gateway_payments_link_id_fkey" FOREIGN KEY ("link_id") REFERENCES "payment_links" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "pending_gateway_payments_processed_at_paid_at_idx" ON "pending_gateway_payments"("processed_at", "paid_at");
