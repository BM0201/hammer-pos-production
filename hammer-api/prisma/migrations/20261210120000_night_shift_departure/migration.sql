-- Turno de noche (CPF): hora de retiro en la mañana siguiente.
ALTER TABLE "AttendanceMark" ADD COLUMN "departureAt" TIMESTAMP(3);
