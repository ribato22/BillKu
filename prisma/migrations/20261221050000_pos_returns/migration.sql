CREATE TABLE "pos_returns" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "business_id" TEXT NOT NULL,
  "transaction_id" TEXT NOT NULL,
  "currency_code" TEXT NOT NULL,
  "currency_minor_unit" INTEGER NOT NULL,
  "total" BIGINT NOT NULL,
  "tax_amount" BIGINT NOT NULL,
  "cost_amount" TEXT NOT NULL,
  "payment_method" TEXT NOT NULL,
  "cash_account_id" TEXT,
  "session_id" TEXT,
  "items" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY ("transaction_id") REFERENCES "pos_transactions" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  FOREIGN KEY ("cash_account_id") REFERENCES "opening_balances" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
  FOREIGN KEY ("session_id") REFERENCES "pos_sessions" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE INDEX "pos_returns_transaction_id_idx" ON "pos_returns" ("transaction_id");
CREATE INDEX "pos_returns_session_id_idx" ON "pos_returns" ("session_id");
CREATE INDEX "pos_returns_business_id_currency_code_created_at_idx" ON "pos_returns" ("business_id","currency_code","created_at");
