-- INSS laboral a mano por empleado: null = % de ley, 0 = no asegurado, >0 = monto fijo por mes.
ALTER TABLE "Employee" ADD COLUMN "inssFixedLaboral" DECIMAL(65,30);
