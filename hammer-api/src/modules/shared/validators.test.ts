import assert from "node:assert/strict";
import test from "node:test";
import { positiveMoneySchema } from "@/modules/shared/validators";

test("LA QUE IMPORTA — C$5,037.98 (transferencia con retención 2%, MGA 2026-12-12) es un monto válido", () => {
  assert.equal(positiveMoneySchema.safeParse(5037.98).success, true);
});

test("todo monto con centavos de C$0.01 a C$10,000 pasa", () => {
  for (let cents = 1; cents <= 1_000_000; cents++) {
    if (!positiveMoneySchema.safeParse(cents / 100).success) assert.fail(`rechazó C$${cents / 100}`);
  }
});

test("más de 2 decimales sigue rechazado", () => {
  assert.equal(positiveMoneySchema.safeParse(10.001).success, false);
  assert.equal(positiveMoneySchema.safeParse(5037.985).success, false);
});
