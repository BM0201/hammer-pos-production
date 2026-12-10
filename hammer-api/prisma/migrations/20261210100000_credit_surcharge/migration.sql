-- Recargo % por cliente de crédito (cada producto sube ese % al vender al crédito). Solo agrega columnas en 0: no cambia datos existentes.
ALTER TABLE "CustomerCreditProfile" ADD COLUMN "surchargePercent" DECIMAL(65,30) NOT NULL DEFAULT 0;
ALTER TABLE "SaleOrder" ADD COLUMN "creditSurchargeAmount" DECIMAL(65,30) NOT NULL DEFAULT 0;
