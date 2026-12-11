-- Pagos y adelantos de aguinaldo (registro de lo pagado; no mueve caja ni banco).
CREATE TABLE "AguinaldoPayment" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "periodYear" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "amount" DECIMAL(65,30) NOT NULL,
    "date" TIMESTAMP(3) NOT NULL,
    "notes" TEXT,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AguinaldoPayment_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "AguinaldoPayment_employeeId_periodYear_idx" ON "AguinaldoPayment"("employeeId", "periodYear");
CREATE INDEX "AguinaldoPayment_periodYear_idx" ON "AguinaldoPayment"("periodYear");

ALTER TABLE "AguinaldoPayment" ADD CONSTRAINT "AguinaldoPayment_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
