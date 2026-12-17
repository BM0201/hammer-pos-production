-- Compra pagada con la gaveta ligada a un pedido de compra: cuenta como pago en Por pagar.
ALTER TABLE "CashPurchase" ADD COLUMN "purchaseOrderId" TEXT;
CREATE INDEX "CashPurchase_purchaseOrderId_idx" ON "CashPurchase"("purchaseOrderId");
ALTER TABLE "CashPurchase" ADD CONSTRAINT "CashPurchase_purchaseOrderId_fkey" FOREIGN KEY ("purchaseOrderId") REFERENCES "PurchaseOrder"("id") ON DELETE SET NULL ON UPDATE CASCADE;
