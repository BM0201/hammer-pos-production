import { test } from "node:test";
import assert from "node:assert/strict";
import { nightShiftState } from "./employee-absences-service";

const d = (iso: string) => new Date(iso);

test("turno de noche: llegó anoche y no se ha retirado → turno abierto", () => {
  const s = nightShiftState([{ date: d("2026-12-09T00:00:00Z"), arrivalAt: d("2026-12-10T00:10:00Z"), departureAt: null }]);
  assert.equal(s.openSince, "2026-12-10T00:10:00.000Z");
  assert.equal(s.last, null);
});

test("turno de noche: ya se retiró → sin turno abierto, queda el último completo", () => {
  const s = nightShiftState([
    { date: d("2026-12-09T00:00:00Z"), arrivalAt: d("2026-12-10T00:10:00Z"), departureAt: d("2026-12-10T12:05:00Z") },
    { date: d("2026-12-10T00:00:00Z"), arrivalAt: null, departureAt: null },
  ]);
  assert.equal(s.openSince, null);
  assert.deepEqual(s.last, { arrivalAt: "2026-12-10T00:10:00.000Z", departureAt: "2026-12-10T12:05:00.000Z" });
});
