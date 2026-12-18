-- Camiones: especificaciones, cómo se paga y pagos ligados (gasto de Transporte con truckId).
-- AlterTable
ALTER TABLE "Truck" ADD COLUMN     "branchId" TEXT,
ADD COLUMN     "brand" TEXT,
ADD COLUMN     "capacity" DECIMAL(65,30),
ADD COLUMN     "capacityUnit" TEXT,
ADD COLUMN     "driverEmployeeId" TEXT,
ADD COLUMN     "model" TEXT,
ADD COLUMN     "ownership" TEXT NOT NULL DEFAULT 'OWN',
ADD COLUMN     "payee" TEXT,
ADD COLUMN     "paymentAmount" DECIMAL(65,30),
ADD COLUMN     "paymentFrequency" TEXT,
ADD COLUMN     "paymentMethod" TEXT,
ADD COLUMN     "truckType" TEXT,
ADD COLUMN     "year" INTEGER;

-- AlterTable
ALTER TABLE "OperatingExpense" ADD COLUMN     "truckId" TEXT;

-- CreateIndex
CREATE INDEX "OperatingExpense_truckId_idx" ON "OperatingExpense"("truckId");

-- AddForeignKey
ALTER TABLE "Truck" ADD CONSTRAINT "Truck_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Truck" ADD CONSTRAINT "Truck_driverEmployeeId_fkey" FOREIGN KEY ("driverEmployeeId") REFERENCES "Employee"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OperatingExpense" ADD CONSTRAINT "OperatingExpense_truckId_fkey" FOREIGN KEY ("truckId") REFERENCES "Truck"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Conceptos de Transporte para los pagos del camión (idempotente).
INSERT INTO "ExpenseConcept" ("id", "category", "name", "sortOrder", "updatedAt") VALUES
  (concat('xpc_', gen_random_uuid()::text), 'TRANSPORT', 'Cuota o alquiler de camión', 6, CURRENT_TIMESTAMP),
  (concat('xpc_', gen_random_uuid()::text), 'TRANSPORT', 'Mantenimiento de camión',    7, CURRENT_TIMESTAMP)
ON CONFLICT ("category", "name") DO NOTHING;
