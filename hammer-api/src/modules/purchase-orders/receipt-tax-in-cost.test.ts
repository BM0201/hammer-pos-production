import assert from "node:assert/strict";
import test from "node:test";
import { computeOrderDebt, receiptCostIncludesTax } from "@/modules/purchase-orders/payables";

test("receiptCostIncludesTax: solo INCLUDE_IN_COST creado desde el corte", () => {
  assert.equal(receiptCostIncludesTax({ purchaseTaxTreatment: "INCLUDE_IN_COST", createdAt: new Date("2026-12-13T00:00:00Z") }), true);
  assert.equal(receiptCostIncludesTax({ purchaseTaxTreatment: "INCLUDE_IN_COST", createdAt: new Date("2026-12-10T00:00:00Z") }), false);
  assert.equal(receiptCostIncludesTax({ purchaseTaxTreatment: "SEPARATE_CREDIT", createdAt: new Date("2026-12-13T00:00:00Z") }), false);
  assert.equal(receiptCostIncludesTax({ purchaseTaxTreatment: "INCLUDE_IN_COST" }), false);
});

test("computeOrderDebt: con el IVA ya en el movimiento no se suma dos veces", () => {
  const lines = [{ productId: "p1", unitTaxAmount: 1.5 }];
  assert.equal(computeOrderDebt({ lines, movements: [{ productId: "p1", quantity: 100, unitCost: 11.5 }], taxInMovements: true }), 1150);
  assert.equal(computeOrderDebt({ lines, movements: [{ productId: "p1", quantity: 100, unitCost: 10 }] }), 1150);
});
