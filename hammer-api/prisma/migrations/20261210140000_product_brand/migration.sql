-- Marca del producto (aditiva). El nombre la sigue llevando entre paréntesis.
ALTER TABLE "Product" ADD COLUMN "brand" TEXT;
CREATE INDEX "Product_brand_idx" ON "Product"("brand");
