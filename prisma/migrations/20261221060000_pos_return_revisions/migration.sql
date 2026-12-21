ALTER TABLE "pos_returns" ADD COLUMN "cancelled_at" DATETIME;
ALTER TABLE "pos_returns" ADD COLUMN "revised_at" DATETIME;
ALTER TABLE "pos_returns" ADD COLUMN "replaces_id" TEXT;
CREATE UNIQUE INDEX "pos_returns_replaces_id_key" ON "pos_returns"("replaces_id");
