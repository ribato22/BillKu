ALTER TABLE "delivery_notes" ADD COLUMN "confirmed_at" DATETIME;
ALTER TABLE "delivery_note_items" ADD COLUMN "invoice_item_id" TEXT REFERENCES "invoice_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "delivery_note_items" ADD COLUMN "stock_product_id" TEXT;
ALTER TABLE "delivery_note_items" ADD COLUMN "stock_deducted" INTEGER NOT NULL DEFAULT 0;
CREATE INDEX "delivery_note_items_invoice_item_id_idx" ON "delivery_note_items"("invoice_item_id");
