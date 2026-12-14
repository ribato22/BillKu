ALTER TABLE "products" ADD COLUMN "stock_value" TEXT;
ALTER TABLE "invoice_item_costs" ADD COLUMN "line_cost" TEXT;
CREATE TABLE "stock_movements" (
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "business_id" TEXT NOT NULL,
  "product_id" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "source_id" TEXT,
  "reference" TEXT,
  "reason" TEXT,
  "actor_id" TEXT,
  "actor_name" TEXT,
  "previous_stock" INTEGER NOT NULL,
  "delta" INTEGER NOT NULL,
  "current_stock" INTEGER NOT NULL,
  "previous_value" TEXT,
  "stock_value" TEXT,
  "unit_cost" BIGINT,
  "currency_code" TEXT,
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "stock_movements_business_id_kind_source_id_key" ON "stock_movements"("business_id","kind","source_id");
CREATE INDEX "stock_movements_business_id_product_id_id_idx" ON "stock_movements"("business_id","product_id","id");

-- One opening balance, without replaying historical receipts or deliveries.
-- Leave oversized products for exact bigint multiplication in the application.
INSERT INTO "stock_movements" ("business_id","product_id","kind","previous_stock","delta","current_stock","stock_value","unit_cost","currency_code")
SELECT "business_id","id",'opening',0,"current_stock","current_stock",
  CASE WHEN typeof("current_stock" * "unit_cost") = 'integer' THEN CAST("current_stock" * "unit_cost" AS TEXT) END,
  "unit_cost","unit_cost_currency_code"
FROM "products" WHERE "track_stock" = true;
