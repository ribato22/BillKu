-- CreateTable
CREATE TABLE "purchase_returns" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "purchase_order_id" TEXT NOT NULL,
    "receipt_item_id" INTEGER NOT NULL,
    "request_id" TEXT NOT NULL,
    "payload_hash" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "qty" INTEGER NOT NULL,
    "total" BIGINT NOT NULL,
    "credit_amount" BIGINT NOT NULL,
    "refund_amount" BIGINT NOT NULL,
    "reason" TEXT NOT NULL,
    "actor_id" TEXT NOT NULL,
    "actor_name" TEXT NOT NULL,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "settled_at" DATETIME,
    "settlement_request_id" TEXT,
    "settlement_actor_id" TEXT,
    "settlement_actor_name" TEXT,
    "refund_method" TEXT,
    CONSTRAINT "purchase_returns_purchase_order_id_fkey" FOREIGN KEY ("purchase_order_id") REFERENCES "purchase_orders" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "purchase_returns_receipt_item_id_fkey" FOREIGN KEY ("receipt_item_id") REFERENCES "purchase_receipt_items" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "purchase_returns_request_id_key" ON "purchase_returns"("request_id");

-- CreateIndex
CREATE UNIQUE INDEX "purchase_returns_settlement_request_id_key" ON "purchase_returns"("settlement_request_id");

-- CreateIndex
CREATE INDEX "purchase_returns_purchase_order_id_settled_at_idx" ON "purchase_returns"("purchase_order_id", "settled_at");

-- CreateIndex
CREATE INDEX "purchase_returns_receipt_item_id_idx" ON "purchase_returns"("receipt_item_id");
