-- CreateTable
CREATE TABLE "sales_returns" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "request_id" TEXT NOT NULL,
    "payload_hash" TEXT NOT NULL,
    "business_id" TEXT NOT NULL,
    "invoice_id" TEXT NOT NULL,
    "return_number" TEXT NOT NULL,
    "public_id" TEXT NOT NULL,
    "access_revoked_at" DATETIME,
    "access_expires_at" DATETIME,
    "credit_note_id" TEXT,
    "currency_code" TEXT NOT NULL,
    "total" BIGINT NOT NULL,
    "credit_amount" BIGINT NOT NULL,
    "refund_amount" BIGINT NOT NULL,
    "remaining_after" BIGINT NOT NULL,
    "refund_method" TEXT,
    "actor_id" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "sales_returns_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "invoices" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "sales_returns_credit_note_id_fkey" FOREIGN KEY ("credit_note_id") REFERENCES "credit_notes" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "sales_return_items" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "sales_return_id" TEXT NOT NULL,
    "invoice_item_id" TEXT NOT NULL,
    "delivery_item_id" TEXT,
    "stock_product_id" TEXT,
    "description" TEXT NOT NULL,
    "qty" DECIMAL NOT NULL,
    "amount" BIGINT NOT NULL,
    "cost_amount" TEXT,
    "restock" BOOLEAN NOT NULL,
    CONSTRAINT "sales_return_items_sales_return_id_fkey" FOREIGN KEY ("sales_return_id") REFERENCES "sales_returns" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "sales_return_items_invoice_item_id_fkey" FOREIGN KEY ("invoice_item_id") REFERENCES "invoice_items" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "sales_return_items_delivery_item_id_fkey" FOREIGN KEY ("delivery_item_id") REFERENCES "delivery_note_items" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "sales_returns_request_id_key" ON "sales_returns"("request_id");

-- CreateIndex
CREATE UNIQUE INDEX "sales_returns_public_id_key" ON "sales_returns"("public_id");

-- CreateIndex
CREATE UNIQUE INDEX "sales_returns_credit_note_id_key" ON "sales_returns"("credit_note_id");

-- CreateIndex
CREATE INDEX "sales_returns_invoice_id_created_at_idx" ON "sales_returns"("invoice_id", "created_at");

-- CreateIndex
CREATE INDEX "sales_returns_business_id_created_at_idx" ON "sales_returns"("business_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "sales_returns_business_id_return_number_key" ON "sales_returns"("business_id", "return_number");

-- CreateIndex
CREATE INDEX "sales_return_items_sales_return_id_idx" ON "sales_return_items"("sales_return_id");

-- CreateIndex
CREATE INDEX "sales_return_items_invoice_item_id_idx" ON "sales_return_items"("invoice_item_id");

-- CreateIndex
CREATE INDEX "sales_return_items_delivery_item_id_idx" ON "sales_return_items"("delivery_item_id");
