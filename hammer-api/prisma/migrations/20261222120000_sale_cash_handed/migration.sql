-- Venta al crédito donde el cliente se llevó efectivo en vez de parte (o todo) del producto:
-- cuánto efectivo se le dio y, por línea, qué cantidad fue en efectivo (esa parte no sale del inventario).
ALTER TABLE "SaleOrder" ADD COLUMN "cashHandedAmount" DECIMAL(65,30) NOT NULL DEFAULT 0;
ALTER TABLE "SaleOrderLine" ADD COLUMN "cashHandedQuantity" DECIMAL(65,30) NOT NULL DEFAULT 0;
