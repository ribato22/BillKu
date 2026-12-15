-- Retain request keys after deletion so a late retry cannot recreate a removed document.
CREATE TABLE "document_create_requests" (
    "business_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "client_request_id" TEXT NOT NULL,
    "payload_hash" TEXT NOT NULL,
    "quotation_id" TEXT,
    "recurring_id" TEXT,
    PRIMARY KEY ("business_id", "kind", "client_request_id"),
    FOREIGN KEY ("business_id") REFERENCES "businesses" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    FOREIGN KEY ("quotation_id") REFERENCES "quotations" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    FOREIGN KEY ("recurring_id") REFERENCES "recurring_invoices" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "document_create_requests_quotation_id_key" ON "document_create_requests"("quotation_id");
CREATE UNIQUE INDEX "document_create_requests_recurring_id_key" ON "document_create_requests"("recurring_id");
