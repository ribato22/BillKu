-- The settlement retains its effective amount and quantity. Its first
-- correction preserves the original values, including for imported records.
CREATE TABLE "purchase_return_settlement_corrections" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "settlement_id" TEXT NOT NULL,
    "request_id" TEXT NOT NULL,
    "payload_hash" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "previous_qty" INTEGER NOT NULL,
    "actual_qty" INTEGER NOT NULL,
    "previous_amount" BIGINT NOT NULL,
    "actual_amount" BIGINT NOT NULL,
    "reason" TEXT NOT NULL,
    "date" DATETIME NOT NULL,
    "actor_id" TEXT NOT NULL,
    "actor_name" TEXT NOT NULL,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "purchase_return_settlement_corrections_settlement_id_fkey"
        FOREIGN KEY ("settlement_id") REFERENCES "purchase_return_settlements" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "purchase_return_settlement_corrections_request_id_key"
    ON "purchase_return_settlement_corrections"("request_id");
CREATE UNIQUE INDEX "purchase_return_settlement_corrections_settlement_id_revision_key"
    ON "purchase_return_settlement_corrections"("settlement_id", "revision");
