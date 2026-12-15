ALTER TABLE "payments" ADD COLUMN "cash_account_id" TEXT REFERENCES "opening_balances"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "expenses" ADD COLUMN "cash_account_id" TEXT REFERENCES "opening_balances"("id") ON DELETE SET NULL ON UPDATE CASCADE;
