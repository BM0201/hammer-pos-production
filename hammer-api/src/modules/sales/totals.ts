import { Prisma } from "@prisma/client";

export function calculateLineSubtotal(quantity: Prisma.Decimal, unitPrice: Prisma.Decimal, discountAmount: Prisma.Decimal) {
  const gross = quantity.mul(unitPrice);
  const subtotal = gross.minus(discountAmount);
  if (subtotal.lt(new Prisma.Decimal(0))) {
    throw new Error("INVALID_LINE_TOTAL");
  }
  // A 2 decimales: el cobro compara el total exacto con lo que el POS ve
  // redondeado; 1.5 × 12.75 = 19.125 era imposible de pagar.
  return subtotal.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
}

/**
 * El descuento de una línea es un monto TOTAL (no por unidad): al cambiar solo
 * la cantidad hay que reescalarlo, si no 10% sobre 1 saco queda 5% sobre 2.
 */
export function scaleDiscountToQuantity(discountAmount: Prisma.Decimal, fromQuantity: Prisma.Decimal, toQuantity: Prisma.Decimal) {
  if (fromQuantity.lte(0) || fromQuantity.eq(toQuantity)) return new Prisma.Decimal(discountAmount);
  return new Prisma.Decimal(discountAmount).mul(toQuantity).div(fromQuantity).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
}

export function aggregateOrderTotals(
  lines: Array<{ lineSubtotal: Prisma.Decimal; discountAmount: Prisma.Decimal }>,
  transportAmount: Prisma.Decimal = new Prisma.Decimal(0),
  cuttingAmount: Prisma.Decimal = new Prisma.Decimal(0),
) {
  const subtotal = lines.reduce((acc, line) => acc.plus(line.lineSubtotal), new Prisma.Decimal(0));
  const discountTotal = lines.reduce((acc, line) => acc.plus(line.discountAmount), new Prisma.Decimal(0));
  const taxTotal = new Prisma.Decimal(0);
  // grandTotal = subtotal (already has line-level discounts) + tax + transport + corte de madera

  const grandTotal = subtotal.plus(taxTotal).plus(transportAmount).plus(cuttingAmount);

  return { subtotal, discountTotal, taxTotal, grandTotal, transportAmount, cuttingAmount };
}
