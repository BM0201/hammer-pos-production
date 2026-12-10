-- Sucursales que cobran/depositan a una cuenta (vacío = según branchId; ambos vacíos = todas).
ALTER TABLE "TreasuryAccount" ADD COLUMN "branchIds" TEXT[] DEFAULT ARRAY[]::TEXT[];
