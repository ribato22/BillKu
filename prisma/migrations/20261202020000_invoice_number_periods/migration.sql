CREATE TABLE "invoice_number_periods" (
    "business_id" TEXT NOT NULL,
    "period_key" TEXT NOT NULL,
    "last_sequence" INTEGER NOT NULL,
    PRIMARY KEY ("business_id", "period_key"),
    FOREIGN KEY ("business_id") REFERENCES "invoice_number_rules" ("business_id") ON DELETE CASCADE ON UPDATE CASCADE
);
