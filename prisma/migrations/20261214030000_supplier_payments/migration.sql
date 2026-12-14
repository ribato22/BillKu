ALTER TABLE "purchase_orders" ADD COLUMN "payment_terms" TEXT NOT NULL DEFAULT 'credit';
ALTER TABLE "purchase_orders" ADD COLUMN "due_date" DATETIME;
ALTER TABLE "purchase_orders" ADD COLUMN "has_legacy_receipts" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "purchase_orders" ADD COLUMN "received_amount" BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "purchase_orders" ADD COLUMN "paid_amount" BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "purchase_receipts" ADD COLUMN "billable" BOOLEAN NOT NULL DEFAULT true;

-- No supplier balance or payment was recorded for earlier deliveries. Only future
-- receipts and their own corrections contribute to the payable, including on open orders.
UPDATE "purchase_receipts" SET "billable" = false;
UPDATE "purchase_orders" SET "has_legacy_receipts" = true
WHERE "status" = 'received' OR "id" IN (SELECT "purchase_order_id" FROM "purchase_receipts")
   OR "id" IN (SELECT "purchase_order_id" FROM "purchase_order_items" WHERE "received_qty" > 0);

CREATE TABLE "supplier_payments" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "purchase_order_id" TEXT NOT NULL,
    "request_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "amount" BIGINT NOT NULL,
    "expected_remaining_amount" BIGINT,
    "date" DATETIME NOT NULL,
    "note" TEXT,
    "actor_id" TEXT NOT NULL,
    "actor_name" TEXT NOT NULL,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "supplier_payments_purchase_order_id_fkey" FOREIGN KEY ("purchase_order_id") REFERENCES "purchase_orders" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "supplier_payments_request_id_key" ON "supplier_payments"("request_id");
CREATE INDEX "supplier_payments_purchase_order_id_date_idx" ON "supplier_payments"("purchase_order_id","date");
