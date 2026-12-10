import assert from "node:assert/strict";
import test from "node:test";
import { buildBrandReport } from "@/modules/catalog/brand-report";

const CLAVO = { productId: "p1", productName: 'CLAVO ESTANDAR 2"' };

test("buildBrandReport: preferencia, margen con el costo de la marca y existencia estimada", () => {
  const { rows, brands } = buildBrandReport({
    purchases: [
      { ...CLAVO, brand: "FERROMAX", quantity: 100, unitCost: 2 },
      { ...CLAVO, brand: "CLAVOS MIL", quantity: 50, unitCost: 3 },
    ],
    sales: [
      { ...CLAVO, brand: "FERROMAX", quantity: 30, revenue: 120, unitCostSnapshot: 9 },
      { ...CLAVO, brand: "CLAVOS MIL", quantity: 10, revenue: 45, unitCostSnapshot: 9 },
    ],
    soldAllTime: [
      { productId: "p1", brand: "FERROMAX", quantity: 30 },
      { productId: "p1", brand: "CLAVOS MIL", quantity: 10 },
    ],
  });
  const fx = rows.find((r) => r.brand === "FERROMAX")!;
  assert.equal(fx.shareOfProduct, 75);
  assert.equal(fx.profit, 60); // 120 − 30×2 (costo de la marca, no el snapshot)
  assert.equal(fx.marginPercent, 50);
  assert.equal(fx.estimatedStock, 70);
  const mil = rows.find((r) => r.brand === "CLAVOS MIL")!;
  assert.equal(mil.profit, 15);
  assert.equal(mil.estimatedStock, 40);
  assert.deepEqual(brands.map((b) => b.brand), ["FERROMAX", "CLAVOS MIL"]);
});

test("buildBrandReport: sin costo de marca usa el costo de la venta; sin ningún costo, ganancia null", () => {
  const { rows } = buildBrandReport({
    purchases: [],
    sales: [
      { ...CLAVO, brand: "FERROMAX", quantity: 10, revenue: 50, unitCostSnapshot: 3 },
      { productId: "p2", productName: "TUBO", brand: "AMANCO", quantity: 2, revenue: 20, unitCostSnapshot: null },
    ],
    soldAllTime: [],
  });
  assert.equal(rows.find((r) => r.brand === "FERROMAX")!.profit, 20);
  assert.equal(rows.find((r) => r.brand === "AMANCO")!.profit, null);
});
