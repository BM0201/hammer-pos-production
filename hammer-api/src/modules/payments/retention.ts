import { PaymentMethod, Prisma } from "@prisma/client";
import { raiseOrderLinePricesTx, retentionAmountFor } from "@/modules/sales/line-surcharge";

/**
 * Factura con retención (2026-12-10): el cliente retiene un % de la factura y
 * entrega la constancia. Para no perderlo, cada producto sube ese %; el cliente
 * paga la factura menos la retención. La retención viaja como un tender
 * RETENTION (no entra a la caja ni al banco); el resto, con UN solo método.
 * Con tarjeta, el 6% se suma después sobre lo que pasa por el datáfono.
 */
const RETENTION_PAY_METHODS: PaymentMethod[] = [PaymentMethod.CASH, PaymentMethod.TRANSFER, PaymentMethod.CARD];

/** Pura: qué se acepta antes de tocar la orden. */
export function assertRetentionTenders(
  percent: number | null | undefined,
  tenders: ReadonlyArray<{ method: PaymentMethod; receivedUsdAmount?: number | null }>,
) {
  const retention = tenders.filter((t) => t.method === PaymentMethod.RETENTION);
  if (!percent) {
    if (retention.length > 0) throw new Error("VALIDATION_ERROR: La retención necesita su porcentaje.");
    return false;
  }
  if (!(percent > 0 && percent <= 10)) throw new Error("VALIDATION_ERROR: La retención va de 0.5% a 10%.");
  const others = tenders.filter((t) => t.method !== PaymentMethod.RETENTION);
  if (retention.length !== 1 || others.length !== 1) throw new Error("VALIDATION_ERROR: Con retención se paga con una sola forma (efectivo, transferencia o tarjeta).");
  if (!RETENTION_PAY_METHODS.includes(others[0].method) || others[0].receivedUsdAmount != null) {
    throw new Error("VALIDATION_ERROR: Con retención se paga en efectivo (córdobas), transferencia o tarjeta.");
  }
  return true;
}

/**
 * Dentro del cobro, antes de validar montos: sube los productos, comprueba que
 * la retención mandada sea la correcta y la deja anotada en la orden.
 */
export async function prepareRetentionTx(
  tx: Prisma.TransactionClient,
  input: { saleOrderId: string; percent: number | null | undefined; transportAmount?: Prisma.Decimal; tenders: ReadonlyArray<{ method: PaymentMethod; amount: number; receivedUsdAmount?: number | null }> },
) {
  if (!assertRetentionTenders(input.percent, input.tenders)) return null;
  const percent = input.percent!;
  const { grandTotal } = await raiseOrderLinePricesTx(tx, input.saleOrderId, percent, input.transportAmount);
  const retentionAmount = retentionAmountFor(grandTotal, percent);
  const sent = input.tenders.find((t) => t.method === PaymentMethod.RETENTION)!;
  if (!new Prisma.Decimal(sent.amount).eq(retentionAmount)) throw new Error("INVALID_PAYMENT_AMOUNT");
  await tx.saleOrder.update({ where: { id: input.saleOrderId }, data: { retentionPercent: new Prisma.Decimal(percent), retentionAmount } });
  return { grandTotal, retentionAmount };
}
