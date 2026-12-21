ALTER TABLE "products" ADD COLUMN "barcode" TEXT;
CREATE UNIQUE INDEX "products_business_id_barcode_key" ON "products"("business_id", "barcode");
