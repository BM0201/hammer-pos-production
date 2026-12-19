import { test } from "node:test";
import assert from "node:assert/strict";
import { absenceDeductionDays } from "./absence-pay";

const d = (iso: string) => new Date(`${iso}T00:00:00Z`);

test("injustificada descuenta el día; permiso pagado no; familiar enfermo la mitad", () => {
  assert.deepEqual(
    absenceDeductionDays([
      { date: d("2026-12-01"), kind: "UNJUSTIFIED" },
      { date: d("2026-12-02"), kind: "JUSTIFIED" },
      { date: d("2026-12-03"), kind: "JUSTIFIED_HALF" },
    ]),
    [1, 0, 0.5],
  );
});

test("reposo INSS: la empresa paga 3 días, desde el 4.º lo paga el INSS", () => {
  const days = ["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"];
  assert.deepEqual(absenceDeductionDays(days.map((x) => ({ date: d(x), kind: "SICK_LEAVE" }))), [0, 0, 0, 1, 1]);
});

test("reposo: el domingo sin pase cuenta como día del reposo y no lo corta", () => {
  // Vie, Sáb, (Dom sin marca), Lun → el lunes es el 4.º día de calendario.
  const days = ["2026-12-11", "2026-12-12", "2026-12-14"];
  assert.deepEqual(absenceDeductionDays(days.map((x) => ({ date: d(x), kind: "SICK_LEAVE" }))), [0, 0, 1]);
});

test("reposo nuevo días después vuelve a tener sus 3 días pagados", () => {
  const days = ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-15", "2026-12-16"];
  assert.deepEqual(absenceDeductionDays(days.map((x) => ({ date: d(x), kind: "SICK_LEAVE" }))), [0, 0, 0, 1, 0, 0]);
});

test("el orden de entrada no importa", () => {
  const recs = ["2026-12-10", "2026-12-07", "2026-12-09", "2026-12-08"].map((x) => ({ date: d(x), kind: "SICK_LEAVE" }));
  assert.deepEqual(absenceDeductionDays(recs), [1, 0, 0, 0]);
});
