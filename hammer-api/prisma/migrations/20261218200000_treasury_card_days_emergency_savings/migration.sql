-- Tarjetas de crédito: día de corte y día límite de pago.
ALTER TABLE "TreasuryCard" ADD COLUMN "statementDay" INTEGER;
ALTER TABLE "TreasuryCard" ADD COLUMN "paymentDueDay" INTEGER;

-- Ahorro de emergencia: % de la venta del día apartado al confirmar el día.
ALTER TYPE "TreasuryEntryType" ADD VALUE 'EMERGENCY_SAVINGS';
