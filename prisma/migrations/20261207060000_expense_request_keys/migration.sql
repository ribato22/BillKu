CREATE TABLE "expense_create_requests" (
    "business_id" TEXT NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "payload_hash" TEXT NOT NULL,
    "expense_id" TEXT,
    PRIMARY KEY ("business_id", "idempotency_key"),
    CONSTRAINT "expense_create_requests_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "businesses" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "expense_create_requests_expense_id_fkey" FOREIGN KEY ("expense_id") REFERENCES "expenses" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "expense_create_requests_expense_id_key" ON "expense_create_requests"("expense_id");
