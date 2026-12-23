import test from "node:test";
import assert from "node:assert/strict";
import { assertExplainable, retainedDifference } from "@/modules/treasury/retained-count";

test("diferencia = contado − sistema, a centavos", () => {
  assert.equal(retainedDifference(290385.5, 250000), -40385.5);
  assert.equal(retainedDifference(100.1, 100.3), 0.2);
  assert.equal(retainedDifference(500, 500), 0);
});

test("faltante: se puede explicar hasta lo que falta, no más", () => {
  assert.doesNotThrow(() => assertExplainable("EXPENSE", 1000, -1500));
  assert.doesNotThrow(() => assertExplainable("UNKNOWN", 1500, -1500));
  assert.throws(() => assertExplainable("SUPPLIER", 1500.01, -1500), /solo faltan/);
  assert.throws(() => assertExplainable("EXPENSE", 100, 0), /no falta dinero/);
  assert.throws(() => assertExplainable("EXPENSE", 100, 300), /no falta dinero/);
});

test("sobrante: solo cuando sobra, y hasta lo que sobra", () => {
  assert.doesNotThrow(() => assertExplainable("SURPLUS", 200, 200));
  assert.throws(() => assertExplainable("SURPLUS", 201, 200), /solo sobran/);
  assert.throws(() => assertExplainable("SURPLUS", 50, -10), /no sobra dinero/);
});

test("monto en cero o negativo se rechaza", () => {
  assert.throws(() => assertExplainable("UNKNOWN", 0, -100), /mayor que 0/);
});
