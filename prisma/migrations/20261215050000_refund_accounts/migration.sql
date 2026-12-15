ALTER TABLE "supplier_payments" ADD COLUMN "cash_account_id" TEXT REFERENCES "opening_balances"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "sales_returns" ADD COLUMN "cash_account_id" TEXT REFERENCES "opening_balances"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "customer_balance_uses" ADD COLUMN "cash_account_id" TEXT REFERENCES "opening_balances"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "purchase_orders" ADD COLUMN "legacy_cash_account_id" TEXT REFERENCES "opening_balances"("id") ON DELETE SET NULL ON UPDATE CASCADE;
