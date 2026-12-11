import { Prisma } from "@prisma/client";
import { aggregateOrderTotals, calculateLineSubtotal } from "@/modules/sales/totals";

/**
 * Recargos que suben el precio de CADA producto (crédito, retención): el
 * cliente ve el recargo dentro del precio en su factura, no como fila aparte.
 * El frontend repite estas cuentas (payment-composer retentionCharge): mismo redondeo.
 */

/** precio × (1 + %), a 2 decimales (.5 hacia arriba). Pura. */
export function raisedUnitPrice(unitPrice: Prisma.Decimal, percent: number): Prisma.Decimal {
  if (!(percent > 0)) return unitPrice;
  return unitPrice.mul(new Prisma.Decimal(100).add(percent)).div(100).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
}

/** Lo que el cliente retiene de la factura: total × %, a 2 decimales. Pura. */
export function retentionAmountFor(invoice: Prisma.Decimal, percent: number): Prisma.Decimal {
  return invoice.mul(percent).div(100).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
}

/** Sube cada producto de la orden por `percent` y rehace sus totales. Devuelve cuánto subió y el total nuevo. */
export async function raiseOrderLinePricesTx(tx: Prisma.TransactionClient, saleOrderId: string, percent: number, transportAmount?: Prisma.Decimal, cuttingAmount?: Prisma.Decimal) {
  const order = await tx.saleOrder.findUniqueOrThrow({ where: { id: saleOrderId }, select: { transportAmount: true, cuttingAmount: true, lines: true } });
  const transport = transportAmount ?? order.transportAmount;
  const cutting = cuttingAmount ?? order.cuttingAmount;
  const before = aggregateOrderTotals(order.lines, transport, cutting);
  const lines = [];
  for (const line of order.lines) {
    const unitPrice = raisedUnitPrice(line.unitPrice, percent);
    const lineSubtotal = calculateLineSubtotal(line.quantity, unitPrice, line.discountAmount).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    await tx.saleOrderLine.update({ where: { id: line.id }, data: { unitPrice, lineSubtotal } });
    lines.push({ lineSubtotal, discountAmount: line.discountAmount });
  }
  const after = aggregateOrderTotals(lines, transport, cutting);
  await tx.saleOrder.update({ where: { id: saleOrderId }, data: { subtotal: after.subtotal, grandTotal: after.grandTotal } });
  return { increase: after.grandTotal.sub(before.grandTotal), grandTotal: after.grandTotal };
}
