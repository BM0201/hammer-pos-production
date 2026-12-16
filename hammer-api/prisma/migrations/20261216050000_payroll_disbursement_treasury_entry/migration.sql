-- Quincena pagada por transferencia desde Tesorería: no se descuenta de ninguna caja.
ALTER TABLE "PayrollDisbursement" ADD COLUMN "treasuryEntryId" TEXT;
CREATE UNIQUE INDEX "PayrollDisbursement_treasuryEntryId_key" ON "PayrollDisbursement"("treasuryEntryId");
