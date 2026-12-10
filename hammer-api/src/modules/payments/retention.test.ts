import { test } from "node:test";
import assert from "node:assert/strict";
import { PaymentMethod, Prisma } from "@prisma/client";
import { assertRetentionTenders } from "./retention";
import { raisedUnitPrice, retentionAmountFor } from "@/modules/sales/line-surcharge";
import { calculateRefundableAmount } from "@/modules/sales-returns/service";

const D = (n: number | string) => new Prisma.Decimal(n);

test("raisedUnitPrice: cada producto sube el %, a 2 decimales (.5 hacia arriba)", () => {
  assert.equal(raisedUnitPrice(D(440), 2).toString(), "448.8");
  assert.equal(raisedUnitPrice(D(14.5), 3).toString(), "14.94"); // 14.935
  assert.equal(raisedUnitPrice(D(1411), 0).toString(), "1411");
});

test("retentionAmountFor: el % de la factura", () => {
  assert.equal(retentionAmountFor(D(10200), 2).toString(), "204");
  assert.equal(retentionAmountFor(D(448.8), 3).toString(), "13.46"); // 13.464
});

test("assertRetentionTenders: retención + una sola forma de pago", () => {
  const cash = { method: PaymentMethod.CASH };
  const ret = { method: PaymentMethod.RETENTION };
  assert.equal(assertRetentionTenders(null, [cash]), false);
  assert.equal(assertRetentionTenders(2, [cash, ret]), true);
  assert.equal(assertRetentionTenders(3, [{ method: PaymentMethod.CARD }, ret]), true);
  // Nadie se salta el cobro mandando una "retención" sin %.
  assert.throws(() => assertRetentionTenders(null, [ret]), /necesita su porcentaje/);
  assert.throws(() => assertRetentionTenders(2, [cash]), /una sola forma/);
  assert.throws(() => assertRetentionTenders(2, [cash, { method: PaymentMethod.TRANSFER }, ret]), /una sola forma/);
  // Al crédito con retención: el cliente queda debiendo la factura menos la retención.
  assert.equal(assertRetentionTenders(2, [{ method: PaymentMethod.CREDIT }, ret]), true);
  assert.throws(() => assertRetentionTenders(2, [{ method: PaymentMethod.MIXED }, ret]), /efectivo/);
  assert.throws(() => assertRetentionTenders(2, [{ method: PaymentMethod.CASH, receivedUsdAmount: 100 }, ret]), /córdobas/);
  assert.throws(() => assertRetentionTenders(15, [cash, ret]), /0.5% a 10%/);
});

test("devolución de factura con retención: se devuelve lo pagado, sin lo retenido", () => {
  // Factura C$10,200 (productos con +2%), retuvo C$204, pagó C$9,996. Devuelve la mitad.
  const amount = calculateRefundableAmount({ quantity: D(1), originalQuantity: D(2), lineSubtotal: D(10200), grandTotal: D(10200), retentionAmount: D(204) });
  assert.equal(amount.toString(), "4998");
});
