ALTER TABLE "businesses" ADD COLUMN "default_tax_enabled" BOOLEAN NOT NULL DEFAULT false
    CHECK ("default_tax_enabled" IN (0, 1));
ALTER TABLE "businesses" ADD COLUMN "default_tax_rate_bps" INTEGER NOT NULL DEFAULT 1100
    CHECK (typeof("default_tax_rate_bps") = 'integer' AND "default_tax_rate_bps" BETWEEN 0 AND 10000);
