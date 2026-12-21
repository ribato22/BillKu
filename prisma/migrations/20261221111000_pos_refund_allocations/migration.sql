CREATE TABLE "pos_refund_allocations" (
  "return_id" TEXT NOT NULL PRIMARY KEY,
  "entry_id" TEXT NOT NULL,
  "kind" TEXT NOT NULL CHECK ("kind" IN ('debit','qris')),
  CONSTRAINT "pos_refund_allocations_return_id_fkey" FOREIGN KEY ("return_id") REFERENCES "pos_returns" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "pos_refund_allocations_entry_id_fkey" FOREIGN KEY ("entry_id") REFERENCES "bank_statement_entries" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "pos_refund_allocations_entry_id_idx" ON "pos_refund_allocations"("entry_id");
