import { PaymentMethod, Prisma } from "@prisma/client";
import { raiseOrderLinePricesTx } from "@/modules/sales/line-surcharge";

/**
 * Los precios ya traen un 6% de descuento de contado. Con tarjeta el cliente
 * pierde ese descuento: C$440 → C$466.40; el banco luego cobra su 6% sobre lo
 * pasado por el datáfono y quedan ~C$438.42, casi el precio de contado.
 */
export const CARD_PRICE_RATE = new Prisma.Decimal("0.06");

/**
 * Sube cada línea de tarjeta al precio sin descuento de contado. `extra` es lo
 * que se suma al total de la orden (cardPriceAmount). Pura.
 */
export function applyCardPrice<T extends { method: PaymentMethod; amount: number }>(tenders: readonly T[]) {
  let extra = new Prisma.Decimal(0);
  const charged = tenders.map((tender) => {
    if (tender.method !== PaymentMethod.CARD) return tender;
    const base = new Prisma.Decimal(tender.amount);
    const add = base.mul(CARD_PRICE_RATE).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    extra = extra.add(add);
    return { ...tender, amount: base.add(add).toNumber() };
  });
  return { tenders: charged, extra };
}

/** El 6% como porcentaje entero, para subir precios por producto (line-surcharge). */
export const CARD_PRICE_PERCENT = CARD_PRICE_RATE.mul(100).toNumber();

/** Pura: toda la venta con tarjeta (una sola forma, sin retención). Entonces el 6% va en cada producto, no aparte. */
export function isWholeSaleByCard(tenders: ReadonlyArray<{ method: PaymentMethod }>, retentionPercent?: number | null) {
  return tenders.length === 1 && tenders[0].method === PaymentMethod.CARD && !retentionPercent;
}

/**
 * Dentro del cobro. Toda la venta con tarjeta: cada producto, el transporte y
 * el corte suben el 6% (se paga la factura entera de un solo: 750 → 795) y el
 * total es la suma (cardPriceAmount queda en 0).
 * Mezclado o con retención: el extra de tarjeta se guarda aparte (applyCardPrice).
 */
export async function applyCardPriceTx<T extends { method: PaymentMethod; amount: number }>(
  tx: Prisma.TransactionClient,
  input: { saleOrderId: string; tenders: readonly T[]; retentionPercent?: number | null; grandTotal: Prisma.Decimal; transportAmount?: Prisma.Decimal; cuttingAmount?: Prisma.Decimal },
) {
  if (!isWholeSaleByCard(input.tenders, input.retentionPercent)) return { ...applyCardPrice(input.tenders), grandTotal: input.grandTotal };
  const { grandTotal } = await raiseOrderLinePricesTx(tx, input.saleOrderId, CARD_PRICE_PERCENT, input.transportAmount, input.cuttingAmount, true);
  return { tenders: [{ ...input.tenders[0], amount: grandTotal.toNumber() }], extra: new Prisma.Decimal(0), grandTotal };
}
