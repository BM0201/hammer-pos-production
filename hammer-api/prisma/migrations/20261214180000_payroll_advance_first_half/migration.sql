-- Adelanto de pago y préstamo quincenal: parte de los préstamos que se descuenta en la 1ª quincena.
ALTER TABLE "PayrollLine" ADD COLUMN "firstHalfDeductions" DECIMAL(65,30) NOT NULL DEFAULT 0;

-- Los adelantos ya dados (aprobados como "Adelanto", sin cuota) pasan a adelanto de pago
-- (aprobado por el dueño el 2026-12-14: Alexander, Reynaldo, Manuel L., Walter, Harlyn).
UPDATE "EmployeeLoan"
SET "installmentFrequency" = 'ADVANCE'
WHERE "status" = 'ACTIVE' AND "installmentAmount" IS NULL AND "notes" ILIKE '%adelanto%';
