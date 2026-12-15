-- Keep the request after draft deletion so a late retry cannot recreate the invoice.
CREATE TABLE "invoice_create_requests" (
    "business_id" TEXT NOT NULL,
    "client_request_id" TEXT NOT NULL,
    "payload_hash" TEXT NOT NULL,
    "invoice_id" TEXT,
    PRIMARY KEY ("business_id", "client_request_id"),
    CONSTRAINT "invoice_create_requests_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "businesses" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "invoice_create_requests_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "invoices" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "invoice_create_requests_invoice_id_key" ON "invoice_create_requests"("invoice_id");
