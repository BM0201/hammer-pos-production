-- Subproducto bueno por receta: un segundo producto del mismo corte con su parte del costo.
ALTER TABLE "ProductionRecipe" ADD COLUMN "byproductProductId" TEXT, ADD COLUMN "byproductQuantity" DOUBLE PRECISION, ADD COLUMN "byproductCostShare" DECIMAL(65,30);
ALTER TABLE "ProductionRecipe" ADD CONSTRAINT "ProductionRecipe_byproductProductId_fkey" FOREIGN KEY ("byproductProductId") REFERENCES "Product"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "ProductionBatch" ADD COLUMN "byproductQuantity" DOUBLE PRECISION, ADD COLUMN "byproductUnitCost" DECIMAL(65,30);
