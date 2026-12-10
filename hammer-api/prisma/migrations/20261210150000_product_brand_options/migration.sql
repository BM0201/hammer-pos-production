-- Marcas por producto (con proveedor opcional) y marca en la línea de venta.
CREATE TABLE "ProductBrandOption" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "brand" TEXT NOT NULL,
    "supplierId" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ProductBrandOption_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ProductBrandOption_productId_brand_key" ON "ProductBrandOption"("productId", "brand");
CREATE INDEX "ProductBrandOption_brand_idx" ON "ProductBrandOption"("brand");
ALTER TABLE "ProductBrandOption" ADD CONSTRAINT "ProductBrandOption_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ProductBrandOption" ADD CONSTRAINT "ProductBrandOption_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "Supplier"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "SaleOrderLine" ADD COLUMN "brand" TEXT;
-- La marca que ya tiene el producto (en el nombre) es su primera marca.
INSERT INTO "ProductBrandOption" ("id", "productId", "brand", "updatedAt")
SELECT gen_random_uuid()::text, "id", "brand", CURRENT_TIMESTAMP FROM "Product" WHERE "brand" IS NOT NULL;
