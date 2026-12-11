import assert from "node:assert/strict";
import test from "node:test";
import { Prisma } from "@prisma/client";
import { aggregateOrderTotals } from "@/modules/sales/totals";

const d = (n: number) => new Prisma.Decimal(n);

test("LA QUE IMPORTA — el corte de madera entra al total igual que el transporte", () => {
  const lines = [{ lineSubtotal: d(500), discountAmount: d(0) }, { lineSubtotal: d(250), discountAmount: d(10) }];
  const totals = aggregateOrderTotals(lines, d(100), d(15));
  assert.equal(totals.subtotal.toNumber(), 750);
  assert.equal(totals.grandTotal.toNumber(), 865, "750 + 100 transporte + 15 corte");
  assert.equal(totals.cuttingAmount.toNumber(), 15);
});

test("sin corte ni transporte el total es el subtotal (ventas viejas no cambian)", () => {
  const totals = aggregateOrderTotals([{ lineSubtotal: d(300), discountAmount: d(0) }]);
  assert.equal(totals.grandTotal.toNumber(), 300);
  assert.equal(totals.cuttingAmount.toNumber(), 0);
});
