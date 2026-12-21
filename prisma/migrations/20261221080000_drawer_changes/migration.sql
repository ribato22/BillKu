ALTER TABLE "pos_drawer_movements" ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "pos_drawer_movements" ADD COLUMN "cancelled_at" DATETIME;
