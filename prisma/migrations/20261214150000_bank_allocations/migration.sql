CREATE TABLE "bank_allocations" (
    "entry_id" TEXT NOT NULL,
    "invoice_id" TEXT NOT NULL,
    "invoice_number" TEXT NOT NULL,
    "payment_id" TEXT NOT NULL,
    "amount" BIGINT NOT NULL CHECK ("amount" > 0),
    PRIMARY KEY ("entry_id", "invoice_id"),
    CONSTRAINT "bank_allocations_entry_id_fkey" FOREIGN KEY ("entry_id") REFERENCES "bank_statement_entries" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "bank_allocations_payment_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "payments" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "bank_allocations_payment_id_key" ON "bank_allocations"("payment_id");
