CREATE TABLE "purchase_return_corrections" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "return_id" TEXT NOT NULL,
    "replacement_id" TEXT,
    "request_id" TEXT NOT NULL,
    "payload_hash" TEXT NOT NULL,
    "previous_qty" INTEGER NOT NULL,
    "previous_total" BIGINT NOT NULL,
    "previous_credit_amount" BIGINT NOT NULL,
    "previous_refund_amount" BIGINT NOT NULL,
    "actual_qty" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "actor_id" TEXT NOT NULL,
    "actor_name" TEXT NOT NULL,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "purchase_return_corrections_return_id_fkey" FOREIGN KEY ("return_id") REFERENCES "purchase_returns" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "purchase_return_corrections_replacement_id_fkey" FOREIGN KEY ("replacement_id") REFERENCES "purchase_returns" ("id") ON DELETE NO ACTION ON UPDATE NO ACTION
);
CREATE UNIQUE INDEX "purchase_return_corrections_return_id_key" ON "purchase_return_corrections"("return_id");
CREATE UNIQUE INDEX "purchase_return_corrections_replacement_id_key" ON "purchase_return_corrections"("replacement_id");
CREATE UNIQUE INDEX "purchase_return_corrections_request_id_key" ON "purchase_return_corrections"("request_id");
