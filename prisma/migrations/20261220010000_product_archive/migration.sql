-- Existing products remain active. Archiving does not change stock or document links.
ALTER TABLE "products" ADD COLUMN "archived_at" DATETIME;
