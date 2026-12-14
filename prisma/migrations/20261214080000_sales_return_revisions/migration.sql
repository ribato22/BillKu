-- AlterTable
ALTER TABLE "sales_returns" ADD COLUMN "replacement_id" TEXT;
ALTER TABLE "sales_returns" ADD COLUMN "reversal_hash" TEXT;
ALTER TABLE "sales_returns" ADD COLUMN "reversal_id" TEXT;
ALTER TABLE "sales_returns" ADD COLUMN "reversal_reason" TEXT;
ALTER TABLE "sales_returns" ADD COLUMN "reversed_at" DATETIME;
ALTER TABLE "sales_returns" ADD COLUMN "reversed_by" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "sales_returns_reversal_id_key" ON "sales_returns"("reversal_id");

-- CreateIndex
CREATE UNIQUE INDEX "sales_returns_replacement_id_key" ON "sales_returns"("replacement_id");

-- CreateIndex
CREATE INDEX "sales_returns_business_id_reversed_at_idx" ON "sales_returns"("business_id", "reversed_at");
