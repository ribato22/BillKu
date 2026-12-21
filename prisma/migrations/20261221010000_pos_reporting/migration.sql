-- Existing tickets do not establish their currency, precision or historical cost.
ALTER TABLE "pos_sessions" ADD COLUMN "currency_code" TEXT;
ALTER TABLE "pos_sessions" ADD COLUMN "currency_minor_unit" INTEGER;
ALTER TABLE "pos_transactions" ADD COLUMN "currency_code" TEXT;
ALTER TABLE "pos_transactions" ADD COLUMN "currency_minor_unit" INTEGER;
ALTER TABLE "pos_transactions" ADD COLUMN "cash_account_id" TEXT REFERENCES "opening_balances"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "pos_transaction_items" ADD COLUMN "cost_amount" TEXT;
CREATE INDEX "pos_transactions_business_id_currency_code_created_at_idx" ON "pos_transactions"("business_id","currency_code","created_at");
CREATE INDEX "pos_transaction_items_transaction_id_idx" ON "pos_transaction_items"("transaction_id");
