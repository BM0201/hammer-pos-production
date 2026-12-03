import assert from "node:assert/strict";
import test from "node:test";
import { buildSuggestions, countByBranch, packageEquivalent, type ReplenishmentNetwork, type ReplenishmentSignal } from "../../src/lib/replenishment-logic";

const signal = (over: Partial<ReplenishmentSignal>): ReplenishmentSignal => ({
  productId: "p", sku: "S", name: "P", branchId: "MSY", stockOnHand: 0, averageDailyDemand: 1, demandSource: "OWN",
  coverageDaysRemaining: 0, inboundQuantity: 0, netNeed: 10, severity: "CRITICAL", sources: [], ...over,
});
const product = (id: string, signals: ReplenishmentSignal[]) => ({ productId: id, sku: id, name: id, unit: "UN", packageUnit: null, stocks: [], signals });

const network: ReplenishmentNetwork = {
  generatedAt: "",
  branches: [{ id: "MGA", code: "MGA", name: "Managua", sells: false }, { id: "MSY", code: "MSY", name: "Masaya", sells: true }, { id: "RIV", code: "RIV", name: "Rivas", sells: true }],
  products: [
    product("a", [signal({ coverageDaysRemaining: 5, sources: [{ type: "TRANSFER", branchId: "MGA", quantity: 6 }, { type: "PURCHASE", quantity: 4 }] })]),
    product("b", [signal({ coverageDaysRemaining: 1, sources: [{ type: "TRANSFER", branchId: "MGA", quantity: 2 }] }), signal({ branchId: "RIV", severity: "COVERED" })]),
    product("c", [signal({ branchId: "RIV", demandSource: "NETWORK", severity: "LOW", sources: [{ type: "TRANSFER", branchId: "MSY", quantity: 1 }] })]),
  ],
};

test("agrupa por origen y destino, lo más urgente primero, y separa las ideas", () => {
  const { moves, buys, coming } = buildSuggestions(network, null);
  assert.deepEqual(moves.map((m) => [m.key, m.rows.map((r) => r.product.productId), m.ideas.length]), [["MGA:MSY", ["b", "a"], 0], ["MSY:RIV", [], 1]]);
  assert.deepEqual(buys.map((b) => [b.branchId, b.rows[0].quantity]), [["MSY", 4]]);
  assert.equal(coming.length, 1);
});

test("con una bodega elegida se ven los envíos que salen de ella", () => {
  const { moves, buys } = buildSuggestions(network, "MGA");
  assert.deepEqual(moves.map((m) => m.key), ["MGA:MSY"]);
  assert.equal(buys.length, 0);
});

test("las ideas no cuentan como faltantes", () => {
  const counts = countByBranch(network);
  assert.deepEqual(counts.get("MSY"), { missing: 2, canSend: 2, gives: 1 });
  assert.deepEqual(counts.get("RIV"), { missing: 0, canSend: 0, gives: 0 });
  assert.equal(counts.get("MGA")?.gives, 2);
});

test("equivalente en paquete", () => {
  assert.equal(packageEquivalent({ packageUnit: { label: "QUINTAL", factor: 14 } }, 35), "≈ 2.5 quintal");
  assert.equal(packageEquivalent({ packageUnit: { label: "QUINTAL", factor: 14 } }, 3), null);
  assert.equal(packageEquivalent({ packageUnit: null }, 35), null);
});
