CREATE TABLE "delivery_corrections" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "delivery_item_id" TEXT NOT NULL,
    "previous_qty" DECIMAL NOT NULL,
    "actual_qty" DECIMAL NOT NULL,
    "stock_restored" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "actor_id" TEXT NOT NULL,
    "actor_email" TEXT NOT NULL,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "delivery_corrections_delivery_item_id_fkey" FOREIGN KEY ("delivery_item_id") REFERENCES "delivery_note_items" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "delivery_corrections_delivery_item_id_previous_qty_key" ON "delivery_corrections"("delivery_item_id", "previous_qty");
