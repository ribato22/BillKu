ALTER TABLE "purchase_orders" ADD COLUMN "currency_code" TEXT NOT NULL DEFAULT 'IDR';
ALTER TABLE "purchase_orders" ADD COLUMN "currency_minor_unit" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "purchase_order_items" ADD COLUMN "received_qty" INTEGER NOT NULL DEFAULT 0;

-- Older orders used the shop's currency and did not keep a separate receipt ledger.
UPDATE "purchase_orders"
SET "currency_code" = COALESCE((SELECT b."default_currency_code" FROM "businesses" b WHERE b."id" = "purchase_orders"."business_id"), 'IDR');
UPDATE "purchase_orders"
SET "currency_minor_unit" = COALESCE((SELECT c."minor_unit" FROM "currencies" c WHERE c."code" = "purchase_orders"."currency_code"), 0);
UPDATE "purchase_order_items" SET "received_qty" = "qty"
WHERE "purchase_order_id" IN (SELECT "id" FROM "purchase_orders" WHERE "status" = 'received');

CREATE TABLE "purchase_receipts" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "purchase_order_id" TEXT NOT NULL,
    "actor_id" TEXT NOT NULL,
    "actor_name" TEXT NOT NULL,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "purchase_receipts_purchase_order_id_fkey" FOREIGN KEY ("purchase_order_id") REFERENCES "purchase_orders" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "purchase_receipts_purchase_order_id_idx" ON "purchase_receipts"("purchase_order_id");

CREATE TABLE "purchase_receipt_items" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "receipt_id" TEXT NOT NULL,
    "item_id" TEXT NOT NULL,
    "expected_received_qty" INTEGER NOT NULL,
    "qty" INTEGER NOT NULL,
    "actual_qty" INTEGER NOT NULL,
    "stock_product_id" TEXT,
    "cost_source_product_id" TEXT,
    "prior_unit_cost" BIGINT,
    "prior_currency" TEXT,
    "prior_receipt_item_id" INTEGER,
    CONSTRAINT "purchase_receipt_items_receipt_id_fkey" FOREIGN KEY ("receipt_id") REFERENCES "purchase_receipts" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "purchase_receipt_items_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "purchase_order_items" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "purchase_receipt_items_receipt_id_item_id_key" ON "purchase_receipt_items"("receipt_id", "item_id");
CREATE UNIQUE INDEX "purchase_receipt_items_cost_source_product_id_key" ON "purchase_receipt_items"("cost_source_product_id");
CREATE INDEX "purchase_receipt_items_stock_product_id_id_idx" ON "purchase_receipt_items"("stock_product_id", "id");

CREATE TABLE "purchase_corrections" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "receipt_item_id" INTEGER NOT NULL,
    "previous_qty" INTEGER NOT NULL,
    "actual_qty" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "actor_id" TEXT NOT NULL,
    "actor_name" TEXT NOT NULL,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "purchase_corrections_receipt_item_id_fkey" FOREIGN KEY ("receipt_item_id") REFERENCES "purchase_receipt_items" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "purchase_corrections_receipt_item_id_previous_qty_key" ON "purchase_corrections"("receipt_item_id", "previous_qty");
