-- CreateTable
CREATE TABLE "purchase_return_settlements" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "purchase_return_id" TEXT NOT NULL,
    "request_id" TEXT NOT NULL,
    "payload_hash" TEXT,
    "qty" INTEGER NOT NULL DEFAULT 0,
    "amount" BIGINT NOT NULL DEFAULT 0,
    "date" DATETIME NOT NULL,
    "refund_method" TEXT,
    "actor_id" TEXT NOT NULL,
    "actor_name" TEXT NOT NULL,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "purchase_return_settlements_purchase_return_id_fkey" FOREIGN KEY ("purchase_return_id") REFERENCES "purchase_returns" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- A returned replacement points to the delivery that actually arrived.
ALTER TABLE "purchase_returns" ADD COLUMN "source_settlement_id" TEXT
    REFERENCES "purchase_return_settlements" ("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- v1.23 used the return id as the stock movement source. Preserve it and
-- its original retry key. Debt-only credits have no settlement request.
INSERT INTO "purchase_return_settlements" (
    "id", "purchase_return_id", "request_id", "qty", "amount", "date", "refund_method",
    "actor_id", "actor_name", "created_at"
)
SELECT "id", "id", "settlement_request_id",
       CASE WHEN "mode" = 'replacement' THEN "qty" ELSE 0 END,
       "refund_amount", "settled_at", "refund_method",
       COALESCE("settlement_actor_id", "actor_id"), COALESCE("settlement_actor_name", "actor_name"), "settled_at"
FROM "purchase_returns"
WHERE "settled_at" IS NOT NULL AND "settlement_request_id" IS NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "purchase_return_settlements_request_id_key" ON "purchase_return_settlements"("request_id");

-- CreateIndex
CREATE INDEX "purchase_return_settlements_purchase_return_id_date_idx" ON "purchase_return_settlements"("purchase_return_id", "date");

-- CreateIndex
CREATE INDEX "purchase_returns_source_settlement_id_idx" ON "purchase_returns"("source_settlement_id");
