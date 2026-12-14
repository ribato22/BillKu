-- The original installment and its cash-flow date stay intact. Corrections
-- point to that installment and post only their signed difference.
ALTER TABLE "supplier_payments" ADD COLUMN "corrects_payment_id" TEXT
    REFERENCES "supplier_payments" ("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "supplier_payments" ADD COLUMN "revision" INTEGER;
CREATE UNIQUE INDEX "supplier_payments_corrects_payment_id_revision_key"
    ON "supplier_payments"("corrects_payment_id", "revision");
