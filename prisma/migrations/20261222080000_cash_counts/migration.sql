CREATE TABLE "cash_counts" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "account_id" TEXT NOT NULL,
    "business_id" TEXT NOT NULL,
    "request_id" TEXT NOT NULL,
    "payload_hash" TEXT NOT NULL,
    "prior_id" TEXT,
    "action" TEXT NOT NULL CHECK ("action" IN ('count','correct','cancel')),
    "currency_code" TEXT NOT NULL,
    "currency_minor_unit" INTEGER NOT NULL,
    "original_book" BIGINT NOT NULL,
    "original_expected" BIGINT NOT NULL,
    "before" BIGINT NOT NULL,
    "after" BIGINT NOT NULL,
    "delta" BIGINT NOT NULL CHECK ("delta" = "after" - "before"),
    "physical_delta" BIGINT NOT NULL,
    "reason" TEXT NOT NULL,
    "actor_name" TEXT NOT NULL,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "cash_counts_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "opening_balances" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "cash_counts_business_id_request_id_key" ON "cash_counts"("business_id","request_id");
CREATE UNIQUE INDEX "cash_counts_prior_id_key" ON "cash_counts"("prior_id");
CREATE INDEX "cash_counts_account_id_created_at_idx" ON "cash_counts"("account_id","created_at");
CREATE INDEX "cash_counts_business_id_currency_code_created_at_idx" ON "cash_counts"("business_id","currency_code","created_at");
