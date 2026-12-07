ALTER TABLE "quotations" ADD COLUMN "revision_of_id" TEXT REFERENCES "quotations"("id") ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE "quotations" ADD COLUMN "content_version" INTEGER NOT NULL DEFAULT 0;
-- Existing accepted rows are locked by their status; their original acceptance time is unknown.
ALTER TABLE "quotations" ADD COLUMN "accepted_at" DATETIME;
CREATE UNIQUE INDEX "quotations_revision_of_id_key" ON "quotations"("revision_of_id");
