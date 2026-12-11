-- Servicio de corte de madera cobrado en la venta; ya va dentro de grandTotal (como transportAmount).
ALTER TABLE "SaleOrder" ADD COLUMN "cuttingAmount" DECIMAL(65,30) NOT NULL DEFAULT 0;
