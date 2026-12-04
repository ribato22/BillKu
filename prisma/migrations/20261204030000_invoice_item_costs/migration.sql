-- Existing issued invoices have no reliable acquisition cost at the date of issue.
CREATE TABLE "invoice_cost_snapshots" (
    "invoice_id" TEXT NOT NULL PRIMARY KEY REFERENCES "invoices" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "invoice_item_costs" (
    "item_id" TEXT NOT NULL PRIMARY KEY REFERENCES "invoice_items" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "invoice_id" TEXT NOT NULL REFERENCES "invoice_cost_snapshots" ("invoice_id") ON DELETE CASCADE ON UPDATE CASCADE,
    "unit_cost" BIGINT,
    "currency_code" TEXT
);
CREATE INDEX "invoice_item_costs_invoice_id_idx" ON "invoice_item_costs"("invoice_id");
