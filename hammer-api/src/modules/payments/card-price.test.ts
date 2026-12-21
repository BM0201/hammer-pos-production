import assert from "node:assert/strict";
import test from "node:test";
import { PaymentMethod, Prisma } from "@prisma/client";
import { applyCardPrice, applyCardPriceTx, isWholeSaleByCard } from "@/modules/payments/card-price";

test("cemento C$440 con tarjeta: se cobran C$466.40 (sin el 6% de descuento de contado)", () => {
  const { tenders, extra } = applyCardPrice([{ method: PaymentMethod.CARD, amount: 440, referenceNumber: "123" }]);
  assert.equal(tenders[0].amount, 466.4);
  assert.equal(tenders[0].referenceNumber, "123");
  assert.equal(extra.toNumber(), 26.4);
});

test("pago mixto: solo la parte de tarjeta pierde el descuento", () => {
  const { tenders, extra } = applyCardPrice([
    { method: PaymentMethod.CASH, amount: 1000 },
    { method: PaymentMethod.CARD, amount: 333.33 },
    { method: PaymentMethod.TRANSFER, amount: 200 },
  ]);
  assert.deepEqual(tenders.map((t) => t.amount), [1000, 353.33, 200]); // 333.33 × 6% = 19.9998 → 20.00
  assert.equal(extra.toNumber(), 20);
});

test("sin tarjeta no cambia nada", () => {
  const input = [{ method: PaymentMethod.CASH, amount: 440 }];
  const { tenders, extra } = applyCardPrice(input);
  assert.equal(tenders[0], input[0]);
  assert.equal(extra.toNumber(), 0);
});

test("toda la venta con tarjeta: productos, transporte y corte suben 6% y el total es la suma, nada aparte", async () => {
  const lines = [
    { id: "l1", quantity: new Prisma.Decimal(1), unitPrice: new Prisma.Decimal(440), discountAmount: new Prisma.Decimal(0), lineSubtotal: new Prisma.Decimal(440) },
    { id: "l2", quantity: new Prisma.Decimal(3), unitPrice: new Prisma.Decimal("12.75"), discountAmount: new Prisma.Decimal(0), lineSubtotal: new Prisma.Decimal("38.25") },
  ];
  const updates: Array<{ id: string; unitPrice: string }> = [];
  let orderData: Record<string, Prisma.Decimal> = {};
  const tx = {
    saleOrder: {
      findUniqueOrThrow: async () => ({ transportAmount: new Prisma.Decimal(50), cuttingAmount: new Prisma.Decimal(15), lines }),
      update: async ({ data }: { data: Record<string, Prisma.Decimal> }) => { orderData = data; return {}; },
    },
    saleOrderLine: { update: async ({ where, data }: { where: { id: string }; data: { unitPrice: Prisma.Decimal } }) => { updates.push({ id: where.id, unitPrice: data.unitPrice.toFixed(2) }); return {}; } },
  } as unknown as Prisma.TransactionClient;
  const result = await applyCardPriceTx(tx, { saleOrderId: "so", tenders: [{ method: PaymentMethod.CARD, amount: 543.25 }], grandTotal: new Prisma.Decimal("543.25") });
  assert.deepEqual(updates, [{ id: "l1", unitPrice: "466.40" }, { id: "l2", unitPrice: "13.52" }]);
  // 466.40 + 3 × 13.52 + transporte 50 → 53 + corte 15 → 15.90 (la factura entera, como en papel: 750 → 795)
  assert.equal(orderData.transportAmount.toFixed(2), "53.00");
  assert.equal(orderData.cuttingAmount.toFixed(2), "15.90");
  assert.equal(result.grandTotal.toFixed(2), "575.86");
  assert.equal(result.tenders[0].amount, 575.86);
  assert.equal(result.extra.toNumber(), 0);
});

test("mezclado o con retención no toca los productos: el extra de tarjeta va aparte", async () => {
  const tx = { saleOrder: { findUniqueOrThrow: async () => { throw new Error("no debe leer la orden"); } } } as unknown as Prisma.TransactionClient;
  const mixed = await applyCardPriceTx(tx, { saleOrderId: "so", tenders: [{ method: PaymentMethod.CASH, amount: 100 }, { method: PaymentMethod.CARD, amount: 340 }], grandTotal: new Prisma.Decimal(440) });
  assert.equal(mixed.extra.toNumber(), 20.4);
  assert.equal(mixed.grandTotal.toNumber(), 440);
  const withRetention = await applyCardPriceTx(tx, { saleOrderId: "so", tenders: [{ method: PaymentMethod.CARD, amount: 440 }], retentionPercent: 2, grandTotal: new Prisma.Decimal(440) });
  assert.equal(withRetention.extra.toNumber(), 26.4);
  assert.equal(isWholeSaleByCard([{ method: PaymentMethod.CARD }]), true);
});
