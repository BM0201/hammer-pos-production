-- Faltas de los días 1–15: salen del pago del 15 (no de fin de mes).
ALTER TABLE "PayrollLine" ADD COLUMN "firstHalfAbsence" DECIMAL(65,30) NOT NULL DEFAULT 0;
