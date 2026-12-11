import { PaymentMethod, Prisma } from "@prisma/client";
import { raiseOrderLinePricesTx, retentionAmountFor } from "@/modules/sales/line-surcharge";
import { creditSurchargePercentTx } from "@/modules/credit/service";

/**
 * Factura con retención (2026-12-10): el cliente retiene un % de la factura y
 * entrega la constancia. Para no perderlo, cada producto sube ese %; el cliente
 * paga la factura menos la retención. La retención viaja como un tender
 * RETENTION (no entra a la caja ni al banco); el resto, con UN solo método.
 * Con tarjeta, el 6% se suma después sobre lo que pasa por el datáfono.
 * Al crédito: cada producto sube retención % + recargo de crédito % del
 * cliente (sumados) y el cliente queda debiendo la factura menos la retención.
 */
const RETENTION_PAY_METHODS: PaymentMethod[] = [PaymentMethod.CASH, PaymentMethod.TRANSFER, PaymentMethod.CARD, PaymentMethod.CREDIT];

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
  if (retention.length !== 1 || others.length !== 1) throw new Error("VALIDATION_ERROR: Con retención se paga con una sola forma (efectivo, transferencia, tarjeta o crédito).");
  if (!RETENTION_PAY_METHODS.includes(others[0].method) || others[0].receivedUsdAmount != null) {
    throw new Error("VALIDATION_ERROR: Con retención se paga en efectivo (córdobas), transferencia, tarjeta o al crédito.");
  }
  return true;
}

/**
 * Dentro del cobro, antes de validar montos: sube los productos, comprueba que
 * la retención mandada sea la correcta y la deja anotada en la orden.
 */
export async function prepareRetentionTx(
  tx: Prisma.TransactionClient,
  input: { saleOrderId: string; percent: number | null | undefined; transportAmount?: Prisma.Decimal; cuttingAmount?: Prisma.Decimal; creditCustomerId?: string | null; tenders: ReadonlyArray<{ method: PaymentMethod; amount: number; receivedUsdAmount?: number | null }> },
) {
  if (!assertRetentionTenders(input.percent, input.tenders)) return null;
  const percent = input.percent!;
  const onCredit = input.tenders.some((t) => t.method === PaymentMethod.CREDIT);
  const creditPercent = onCredit && input.creditCustomerId ? await creditSurchargePercentTx(tx, input.creditCustomerId) : 0;
  const { grandTotal, increase } = await raiseOrderLinePricesTx(tx, input.saleOrderId, percent + creditPercent, input.transportAmount, input.cuttingAmount);
  const retentionAmount = retentionAmountFor(grandTotal, percent);
  // Parte de la subida que es recargo de crédito (para anotarla en la orden).
  const creditSurcharge = creditPercent > 0 ? increase.mul(creditPercent).div(percent + creditPercent).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP) : new Prisma.Decimal(0);
  const sent = input.tenders.find((t) => t.method === PaymentMethod.RETENTION)!;
  if (!new Prisma.Decimal(sent.amount).eq(retentionAmount)) throw new Error("INVALID_PAYMENT_AMOUNT");
  await tx.saleOrder.update({ where: { id: input.saleOrderId }, data: { retentionPercent: new Prisma.Decimal(percent), retentionAmount } });
  return { grandTotal, retentionAmount, creditSurcharge };
}
