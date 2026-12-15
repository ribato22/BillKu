CREATE TABLE "opening_balances" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "business_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL CHECK ("kind" IN ('cash','bank')),
    "account" TEXT NOT NULL,
    "account_key" TEXT NOT NULL,
    "currency_code" TEXT NOT NULL,
    "currency_minor_unit" INTEGER NOT NULL CHECK ("currency_minor_unit" BETWEEN 0 AND 9),
    "amount" BIGINT NOT NULL CHECK ("amount" >= 0),
    "date" DATETIME NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    FOREIGN KEY ("business_id") REFERENCES "businesses" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "opening_balances_business_id_currency_code_kind_account_key_key"
    ON "opening_balances"("business_id", "currency_code", "kind", "account_key");
