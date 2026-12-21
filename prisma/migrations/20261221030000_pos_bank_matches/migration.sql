CREATE TABLE "pos_bank_matches" (
    "entry_id" TEXT NOT NULL PRIMARY KEY,
    "fee_expense_id" TEXT,
    CONSTRAINT "pos_bank_matches_entry_id_fkey" FOREIGN KEY ("entry_id") REFERENCES "bank_statement_entries" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "pos_bank_matches_fee_expense_id_fkey" FOREIGN KEY ("fee_expense_id") REFERENCES "expenses" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "pos_bank_matches_fee_expense_id_key" ON "pos_bank_matches"("fee_expense_id");

CREATE TABLE "pos_bank_allocations" (
    "entry_id" TEXT NOT NULL,
    "transaction_id" TEXT NOT NULL,
    PRIMARY KEY ("entry_id", "transaction_id"),
    CONSTRAINT "pos_bank_allocations_entry_id_fkey" FOREIGN KEY ("entry_id") REFERENCES "pos_bank_matches" ("entry_id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "pos_bank_allocations_transaction_id_fkey" FOREIGN KEY ("transaction_id") REFERENCES "pos_transactions" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "pos_bank_allocations_transaction_id_key" ON "pos_bank_allocations"("transaction_id");
