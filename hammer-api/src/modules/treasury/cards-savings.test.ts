import assert from "node:assert/strict";
import test from "node:test";
import { nextMonthDay, rankSpendingPressure } from "@/modules/treasury/cards-overview";
import { emergencySavingsDelta } from "@/modules/treasury/emergency-savings";

// 18-dic-2026 10:00 en Managua (16:00 UTC).
const NOW = new Date("2026-12-18T16:00:00Z");

test("nextMonthDay: este mes si no pasó, el siguiente si ya pasó, último día en meses cortos", () => {
  assert.deepEqual(nextMonthDay(25, NOW), { date: "2026-12-25", daysUntil: 7 });
  assert.deepEqual(nextMonthDay(18, NOW), { date: "2026-12-18", daysUntil: 0 });
  assert.deepEqual(nextMonthDay(5, NOW), { date: "2027-01-05", daysUntil: 18 });
  // 31 en febrero → 28.
  assert.equal(nextMonthDay(31, new Date("2027-02-10T16:00:00Z")).date, "2027-02-28");
  // 23:30 del 17 en Managua sigue siendo el 17 aunque en UTC ya sea 18.
  assert.equal(nextMonthDay(17, new Date("2026-12-18T05:30:00Z")).daysUntil, 0);
});

test("rankSpendingPressure: ordena por gasto, mide presión y sugiere a qué cuenta pasar pagos", () => {
  const { rows, suggestion } = rankSpendingPressure([
    { accountId: "a", label: "BAC Córdobas", currencyCode: "NIO", spent: 90_000, received: 60_000, balance: 30_000 },
    { accountId: "b", label: "Lafise Córdobas", currencyCode: "NIO", spent: 10_000, received: 40_000, balance: 50_000 },
    { accountId: "c", label: "BAC Dólares", currencyCode: "USD", spent: 500, received: 0, balance: 1_000 },
  ]);
  assert.deepEqual(rows.map((r) => r.accountId), ["a", "b", "c"]);
  assert.equal(rows[0].share, 0.9);
  assert.equal(rows[0].pressure, 1.5);
  assert.equal(rows[0].daysOfCover, 10);
  assert.equal(rows[2].share, 1, "el dólar se compara solo con el dólar");
  assert.equal(rows[2].pressure, null);
  assert.match(suggestion ?? "", /BAC Córdobas paga más de lo que le entra.*Lafise Córdobas/);
});

test("rankSpendingPressure: sin cuenta con holgura no sugiere nada", () => {
  const { suggestion } = rankSpendingPressure([
    { accountId: "a", label: "A", currencyCode: "NIO", spent: 100, received: 200, balance: 0 },
    { accountId: "b", label: "B", currencyCode: "NIO", spent: 50, received: 200, balance: 0 },
  ]);
  assert.equal(suggestion, null);
});

test("emergencySavingsDelta: aparta el %, solo la diferencia al re-confirmar, y devuelve si bajó la venta", () => {
  assert.equal(emergencySavingsDelta(164_297.9, 5, 0), 8214.9);
  assert.equal(emergencySavingsDelta(164_297.9, 5, 8214.9), 0);
  assert.equal(emergencySavingsDelta(170_000, 5, 8214.9), 285.1);
  assert.equal(emergencySavingsDelta(100_000, 5, 8214.9), -3214.9);
  assert.equal(emergencySavingsDelta(100_000, 0, 0), 0, "0% = apagado");
  assert.equal(emergencySavingsDelta(0, 5, 0), 0);
});
