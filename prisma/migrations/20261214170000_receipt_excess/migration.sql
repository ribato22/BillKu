-- Preserve what was allocated to customer credit at receipt time, even after it is used.
ALTER TABLE "payments" ADD COLUMN "receipt_excess_amount" BIGINT
  CHECK ("receipt_excess_amount" > 0 AND "receipt_excess_amount" <= "amount");
ALTER TABLE "cancelled_payments" ADD COLUMN "receipt_excess_amount" BIGINT
  CHECK ("receipt_excess_amount" > 0 AND "receipt_excess_amount" <= "amount");
