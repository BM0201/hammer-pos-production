-- Tarjetas: % de comisión del adquirente guardado en la cuenta "por liquidar", para proponer el neto al liquidar.
ALTER TABLE "TreasuryAccount" ADD COLUMN "cardFeePercent" DECIMAL(5,2);
