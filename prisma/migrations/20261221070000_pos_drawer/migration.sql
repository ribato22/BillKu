ALTER TABLE "pos_sessions" ADD COLUMN "drawer_account_id" TEXT REFERENCES "opening_balances"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE TABLE "pos_drawer_movements" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "business_id" TEXT NOT NULL,
  "session_id" TEXT NOT NULL REFERENCES "pos_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "actor_id" TEXT NOT NULL,
  "actor_name" TEXT NOT NULL,
  "request_id" TEXT NOT NULL,
  "payload_hash" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "amount" BIGINT NOT NULL,
  "reason" TEXT NOT NULL,
  "counter_account_id" TEXT,
  "counter_name" TEXT,
  "transfer_id" TEXT REFERENCES "internal_transfers"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "expense_id" TEXT REFERENCES "expenses"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "pos_drawer_movements_transfer_id_key" ON "pos_drawer_movements"("transfer_id");
CREATE UNIQUE INDEX "pos_drawer_movements_expense_id_key" ON "pos_drawer_movements"("expense_id");
CREATE UNIQUE INDEX "pos_drawer_movements_business_id_request_id_key" ON "pos_drawer_movements"("business_id","request_id");
CREATE INDEX "pos_drawer_movements_session_id_created_at_idx" ON "pos_drawer_movements"("session_id","created_at");
