-- Existing schedules acquire their anchor from the next scheduled date on first use.
ALTER TABLE "recurring_invoices" ADD COLUMN "anchor_day" INTEGER;

CREATE TABLE "recurring_invoice_occurrences" (
    "recurring_invoice_id" TEXT NOT NULL,
    "scheduled_day" TEXT NOT NULL,
    "invoice_id" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY ("recurring_invoice_id", "scheduled_day"),
    FOREIGN KEY ("recurring_invoice_id") REFERENCES "recurring_invoices" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    FOREIGN KEY ("invoice_id") REFERENCES "invoices" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "recurring_invoice_occurrences_invoice_id_key" ON "recurring_invoice_occurrences"("invoice_id");
