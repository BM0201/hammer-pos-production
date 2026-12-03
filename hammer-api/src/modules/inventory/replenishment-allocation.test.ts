import assert from "node:assert/strict";
import test from "node:test";
import { allocateTransfers, evaluateBranchProduct, type BranchProductInput } from "@/modules/inventory/replenishment-allocation";

const base: BranchProductInput = {
  stock: 0,
  ownDailyDemand: 0,
  networkDailyDemand: 0,
  branchSells: true,
  safetyDays: 10,
  coverageDays: 14,
  mode: "AUTO",
  inbound: 0,
  outgoing: 0,
};

test("stock 0 sin ventas en ningún lado no es una falta", () => {
  const r = evaluateBranchProduct(base);
  assert.equal(r.severity, null);
  assert.equal(r.netNeed, 0);
});

test("una bodega sin ventas no recibe demanda de las tiendas y ofrece todo lo que tiene", () => {
  assert.equal(evaluateBranchProduct({ ...base, branchSells: false, networkDailyDemand: 5 }).netNeed, 0);
  assert.equal(evaluateBranchProduct({ ...base, branchSells: false, stock: 40, networkDailyDemand: 5 }).surplus, 40);
});

test("tienda en cero que nunca lo vendió usa el promedio de las otras, marcado como NETWORK", () => {
  const r = evaluateBranchProduct({ ...base, networkDailyDemand: 1 });
  assert.equal(r.demandSource, "NETWORK");
  assert.equal(r.netNeed, 31);
  assert.equal(r.severity, "LOW");
});

test("lo que ya viene en camino cubre la falta", () => {
  const r = evaluateBranchProduct({ ...base, ownDailyDemand: 1, inbound: 31 });
  assert.equal(r.severity, "COVERED");
  assert.equal(r.netNeed, 0);
  assert.equal(evaluateBranchProduct({ ...base, ownDailyDemand: 1, inbound: 11 }).netNeed, 20);
});

test("quien manda se queda con lo suyo y con lo ya prometido", () => {
  assert.equal(evaluateBranchProduct({ ...base, stock: 50, ownDailyDemand: 1 }).surplus, 19);
  assert.equal(evaluateBranchProduct({ ...base, stock: 50, ownDailyDemand: 1, outgoing: 10 }).surplus, 9);
});

test("un producto excluido no se pide, pero puede mandarse", () => {
  const r = evaluateBranchProduct({ ...base, mode: "EXCLUDED", stock: 5, ownDailyDemand: 1 });
  assert.equal(r.severity, null);
  assert.equal(r.netNeed, 0);
});

test("reparto: bodega primero, más urgente primero, y el sobrante no se ofrece dos veces", () => {
  const result = allocateTransfers([
    { branchId: "MGA", sells: false, need: 0, surplus: 10, daysLeft: null },
    { branchId: "MSY", sells: true, need: 8.2, surplus: 0, daysLeft: 1 },
    { branchId: "RIV", sells: true, need: 6, surplus: 0, daysLeft: 4 },
  ]);
  assert.deepEqual(result, [
    { fromBranchId: "MGA", toBranchId: "MSY", quantity: 9 },
    { fromBranchId: "MGA", toBranchId: "RIV", quantity: 1 },
  ]);
});

test("reparto: sin sobrante entero no sugiere nada", () => {
  assert.deepEqual(allocateTransfers([
    { branchId: "MSY", sells: true, need: 5, surplus: 0, daysLeft: 0 },
    { branchId: "RIV", sells: true, need: 0, surplus: 0.6, daysLeft: 90 },
  ]), []);
});
