import { test } from "node:test";
import assert from "node:assert/strict";
import { doublePostedEmployeeNames, pendingHalvesAfterAdjust } from "./payroll-service";

test("pendingHalvesAfterAdjust — baja con 1ª ya pagada: la 2ª es neto − pagado (Marvin, nov-2026)", () => {
  const r = pendingHalvesAfterAdjust({ netPay: 5586.35, firstHalf: 3958.34, secondHalf: 1628.01 }, 4750, ["SECOND_HALF"]);
  assert.equal(r.amounts.get("SECOND_HALF"), 836.35);
  assert.equal(r.overpaid, 0);
});

test("pendingHalvesAfterAdjust — nada pagado: reparto normal; pagado de más: 2ª en 0 y se informa", () => {
  const none = pendingHalvesAfterAdjust({ netPay: 9000, firstHalf: 5000, secondHalf: 4000 }, 0, ["FIRST_HALF", "SECOND_HALF"]);
  assert.equal(none.amounts.get("FIRST_HALF"), 5000);
  assert.equal(none.amounts.get("SECOND_HALF"), 4000);
  const over = pendingHalvesAfterAdjust({ netPay: 3000, firstHalf: 3000, secondHalf: 0 }, 4750, ["SECOND_HALF"]);
  assert.equal(over.amounts.get("SECOND_HALF"), 0);
  assert.equal(over.overpaid, 1750);
});

test("doublePostedEmployeeNames — solo marca a quien ya está en otra planilla posteada del mes", () => {
  const posted = new Map([["harry", "Harry"], ["mercedes", "Mercedes"]]);
  assert.deepEqual(doublePostedEmployeeNames(["carolina", "harry", "mercedes", "harry"], posted), ["Harry", "Mercedes"]);
  assert.deepEqual(doublePostedEmployeeNames(["carolina", "karen"], posted), []);
});
