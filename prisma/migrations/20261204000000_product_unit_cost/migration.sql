-- An existing selling price does not establish an acquisition cost.
ALTER TABLE "products" ADD COLUMN "unit_cost" BIGINT;
ALTER TABLE "products" ADD COLUMN "unit_cost_currency_code" TEXT;
