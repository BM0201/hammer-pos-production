import assert from "node:assert/strict";
import test from "node:test";
import { readTypedNumber } from "../../src/lib/read-typed-number";

// Caso real (Compra de material, 09-12-26): "12 metros" daba "Escribe la cantidad que llegó".
test("lee el número aunque traiga la unidad o separadores", () => {
  assert.equal(readTypedNumber("12 metros"), 12);
  assert.equal(readTypedNumber("5640"), 5640);
  assert.equal(readTypedNumber("C$5,640"), 5640);
  assert.equal(readTypedNumber("83,100.50"), 83100.5);
  assert.equal(readTypedNumber("1,5"), 1.5);
  assert.equal(readTypedNumber("2.5 latas"), 2.5);
  assert.ok(Number.isNaN(readTypedNumber("doce")));
  assert.ok(Number.isNaN(readTypedNumber("")));
});
