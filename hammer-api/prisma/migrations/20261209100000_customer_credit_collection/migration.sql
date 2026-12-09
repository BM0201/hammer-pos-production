-- Abonos a ventas al crédito. Solo agrega una tabla: no toca datos existentes.
CREATE TABLE "CustomerCreditCollection" (
    "id" TEXT NOT NULL,
    "saleOrderId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "amount" DECIMAL(65,30) NOT NULL,
    "method" TEXT NOT NULL,
    "cashMovementId" TEXT,
    "bankAccountId" TEXT,
    "reference" TEXT,
    "createdByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CustomerCreditCollection_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CustomerCreditCollection_cashMovementId_key" ON "CustomerCreditCollection"("cashMovementId");
CREATE INDEX "CustomerCreditCollection_saleOrderId_idx" ON "CustomerCreditCollection"("saleOrderId");
CREATE INDEX "CustomerCreditCollection_customerId_idx" ON "CustomerCreditCollection"("customerId");
CREATE INDEX "CustomerCreditCollection_branchId_createdAt_idx" ON "CustomerCreditCollection"("branchId", "createdAt");
ALTER TABLE "CustomerCreditCollection" ADD CONSTRAINT "CustomerCreditCollection_saleOrderId_fkey" FOREIGN KEY ("saleOrderId") REFERENCES "SaleOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CustomerCreditCollection" ADD CONSTRAINT "CustomerCreditCollection_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
