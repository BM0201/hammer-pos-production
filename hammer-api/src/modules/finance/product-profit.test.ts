import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildProductProfit, expenseRateByBranch } from "./product-profit";

describe("ganancia por producto", () => {
  it("% de gasto por sucursal suma su parte de lo central", () => {
    const rates = expenseRateByBranch([
      { branchId: "MGA", sales: 500_000, expenses: 75_000 },
      { branchId: "RIV", sales: 500_000, expenses: 25_000 },
    ], 10_000);
    assert.ok(Math.abs(rates.get("MGA")! - 0.16) < 1e-9); // 15% + 1% central
    assert.ok(Math.abs(rates.get("RIV")! - 0.06) < 1e-9);
  });

  it("venta − costo − gasto − fondo, y junta el mismo producto de dos sucursales", () => {
    const rates = new Map([["MGA", 0.15], ["RIV", 0.05]]);
    const [row] = buildProductProfit([
      { branchId: "MGA", productId: "p1", sku: "A", name: "Cemento", quantity: 2, sales: 1000, cost: 700, uncostedQuantity: 0 },
      { branchId: "RIV", productId: "p1", sku: "A", name: "Cemento", quantity: 1, sales: 500, cost: 350, uncostedQuantity: 0 },
    ], rates, 3);
    assert.equal(row.sales, 1500);
    assert.equal(row.grossProfit, 450);
    assert.equal(row.expenseShare, 175); // 1000×15% + 500×5%
    assert.equal(row.netProfit, 275);
    assert.equal(row.emergency, 45);
    assert.equal(row.free, 230);
    assert.equal(row.missingCost, false);
  });

  it("marca el producto vendido sin costo y una sucursal sin venta no rompe", () => {
    assert.equal(expenseRateByBranch([{ branchId: "X", sales: 0, expenses: 500 }], 0).get("X"), 0);
    const [row] = buildProductProfit([{ branchId: "Z", productId: "p2", sku: "B", name: "Clavo", quantity: 5, sales: 100, cost: 0, uncostedQuantity: 5 }], new Map(), 0);
    assert.equal(row.missingCost, true);
    assert.equal(row.free, 100);
  });
});
