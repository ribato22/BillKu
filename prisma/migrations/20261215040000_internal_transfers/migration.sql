CREATE TABLE "internal_transfers" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "business_id" TEXT NOT NULL REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "request_id" TEXT NOT NULL,
    "payload_hash" TEXT NOT NULL,
    "source_id" TEXT NOT NULL REFERENCES "opening_balances"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "target_id" TEXT NOT NULL REFERENCES "opening_balances"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "currency_code" TEXT NOT NULL,
    "amount" BIGINT NOT NULL CHECK ("amount" > 0),
    "fee" BIGINT NOT NULL DEFAULT 0 CHECK ("fee" >= 0),
    "fee_expense_id" TEXT REFERENCES "expenses"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    "date" DATETIME NOT NULL,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "actor_id" TEXT NOT NULL,
    CHECK ("source_id" <> "target_id")
);
CREATE UNIQUE INDEX "internal_transfers_fee_expense_id_key" ON "internal_transfers"("fee_expense_id");
CREATE UNIQUE INDEX "internal_transfers_business_id_request_id_key" ON "internal_transfers"("business_id", "request_id");
CREATE INDEX "internal_transfers_business_id_currency_code_date_idx" ON "internal_transfers"("business_id", "currency_code", "date");
