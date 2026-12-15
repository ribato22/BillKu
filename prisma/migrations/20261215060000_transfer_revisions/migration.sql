ALTER TABLE "internal_transfers" ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "internal_transfers" ADD COLUMN "cancelled_at" DATETIME;
