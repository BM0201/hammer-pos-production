-- Factura con retención: método de pago RETENTION y % / monto retenido en la orden. Solo agrega columnas en 0: no cambia datos existentes.
ALTER TYPE "PaymentMethod" ADD VALUE 'RETENTION';
ALTER TABLE "SaleOrder" ADD COLUMN "retentionPercent" DECIMAL(65,30) NOT NULL DEFAULT 0;
ALTER TABLE "SaleOrder" ADD COLUMN "retentionAmount" DECIMAL(65,30) NOT NULL DEFAULT 0;
