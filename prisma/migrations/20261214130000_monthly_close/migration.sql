ALTER TABLE "businesses" ADD COLUMN "closed_through" TEXT;
ALTER TABLE "businesses" ADD COLUMN "closing_revision" INTEGER NOT NULL DEFAULT 0;
CREATE TABLE "monthly_closures" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "business_id" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "request_id" TEXT NOT NULL,
    "payload_hash" TEXT NOT NULL,
    "month" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "previous_month" TEXT,
    "closed_through" TEXT,
    "snapshot" TEXT,
    "reason" TEXT,
    "actor_id" TEXT NOT NULL,
    "actor_name" TEXT NOT NULL,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY ("business_id") REFERENCES "businesses" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "monthly_closures_business_id_request_id_key" ON "monthly_closures"("business_id", "request_id");
CREATE UNIQUE INDEX "monthly_closures_business_id_revision_key" ON "monthly_closures"("business_id", "revision");
