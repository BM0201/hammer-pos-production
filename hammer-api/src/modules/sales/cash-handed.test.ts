import assert from "node:assert/strict";
import test from "node:test";
import { Prisma } from "@prisma/client";
import { cashHandedLineCosts } from "@/modules/sales/service";
import { saleOrderDirectSaleSchema } from "@/modules/sales/validators";

const D = (n: number) => new Prisma.Decimal(n);

test("3 bolsas de cemento, 1 en efectivo: el costo junta las 2 que salieron y el efectivo de la otra", () => {
  // Cemento a 430 (costo 380): salieron 2, por la tercera se le dieron C$400. Soldadura y regla salieron completas.
  const { cashValue, unitCosts } = cashHandedLineCosts(
    [
      { id: "cemento", quantity: D(3), lineSubtotal: D(1290), costSnapshot: D(380), cashQuantity: D(1) },
      { id: "soldadura", quantity: D(10), lineSubtotal: D(900), costSnapshot: D(70), cashQuantity: D(0) },
      { id: "regla", quantity: D(1), lineSubtotal: D(100), costSnapshot: D(60), cashQuantity: D(0) },
    ],
    D(400),
  );
  assert.equal(cashValue.toNumber(), 430); // tope: el precio de la bolsa que se llevó en efectivo
  assert.equal(unitCosts.get("cemento")!.mul(3).toNumber(), 1160); // 2 × 380 + 400
  assert.equal(unitCosts.has("soldadura"), false); // lo que salió completo no se toca
  assert.equal(unitCosts.has("regla"), false);
});

test("varias líneas en efectivo: el efectivo se reparte según el precio de cada parte", () => {
  const { cashValue, unitCosts } = cashHandedLineCosts(
    [
      { id: "canal", quantity: D(2), lineSubtotal: D(860), costSnapshot: D(380), cashQuantity: D(2) },
      { id: "clavos", quantity: D(4), lineSubtotal: D(140), costSnapshot: null, cashQuantity: D(4) },
    ],
    D(900),
  );
  assert.equal(cashValue.toNumber(), 1000);
  assert.equal(unitCosts.get("canal")!.toNumber(), 387); // 900 × 860/1000 ÷ 2
  assert.equal(unitCosts.get("clavos")!.toNumber(), 31.5); // todo en efectivo: no importa que no tenga costo
});

test("salió producto sin costo cargado: la línea se queda sin costo en vez de inventar uno", () => {
  const { unitCosts } = cashHandedLineCosts([{ id: "a", quantity: D(3), lineSubtotal: D(300), costSnapshot: null, cashQuantity: D(1) }], D(90));
  assert.equal(unitCosts.get("a"), null);
});

test("el cobro acepta efectivo con sus líneas y rechaza montos o cantidades en cero", () => {
  const base = { cashSessionId: "cjld2cjxh0000qzrmn831i7rn", tenders: [{ method: "CREDIT", amount: 2290 }], credit: { customerId: "cjld2cyuq0000t3rmniod1foy" } };
  const lines = [{ lineId: "cjld2cjxh0000qzrmn831i7rn", quantity: 1 }];
  assert.equal(saleOrderDirectSaleSchema.safeParse({ ...base, cashHandedAmount: 400, cashHandedLines: lines }).success, true);
  assert.equal(saleOrderDirectSaleSchema.safeParse(base).success, true);
  assert.equal(saleOrderDirectSaleSchema.safeParse({ ...base, cashHandedAmount: null, cashHandedLines: null }).success, true);
  assert.equal(saleOrderDirectSaleSchema.safeParse({ ...base, cashHandedAmount: 0, cashHandedLines: lines }).success, false);
  assert.equal(saleOrderDirectSaleSchema.safeParse({ ...base, cashHandedAmount: 400, cashHandedLines: [{ lineId: "x", quantity: 0 }] }).success, false);
});
