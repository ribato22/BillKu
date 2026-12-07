ALTER TABLE "quotations" ADD COLUMN "converted_with_approval" BOOLEAN NOT NULL DEFAULT false;
UPDATE "quotations" SET "converted_with_approval" = true WHERE "status" = 'converted' AND "accepted_at" IS NOT NULL;

CREATE TABLE "quotation_approval_links" (
    "public_id" TEXT NOT NULL PRIMARY KEY,
    "quotation_id" TEXT NOT NULL,
    "content_version" INTEGER NOT NULL,
    "snapshot" TEXT NOT NULL,
    "decision" TEXT,
    "decision_source" TEXT,
    "decided_at" DATETIME,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "quotation_approval_links_quotation_id_fkey" FOREIGN KEY ("quotation_id") REFERENCES "quotations" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "quotation_approval_links_quotation_id_content_version_key" ON "quotation_approval_links"("quotation_id", "content_version");
