-- Medida del producto (2MM, 1/2) y grupo de medidas (las medidas de un mismo producto comparten sizeGroupId).
ALTER TABLE "Product" ADD COLUMN "size" TEXT, ADD COLUMN "sizeGroupId" TEXT;
CREATE INDEX "Product_sizeGroupId_idx" ON "Product"("sizeGroupId");
