CREATE TABLE "customer_statement_links" (
    "customer_id" TEXT NOT NULL PRIMARY KEY REFERENCES "customers" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "public_id" TEXT NOT NULL
);
CREATE UNIQUE INDEX "customer_statement_links_public_id_key" ON "customer_statement_links" ("public_id");
