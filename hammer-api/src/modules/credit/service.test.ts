import { test } from "node:test";
import assert from "node:assert/strict";
import { PaymentMethod, Prisma } from "@prisma/client";
import { addCreditSurcharge, assertCreditTenders, creditLimitCheck } from "./service";

test("creditLimitCheck: pasa si cabe en lo disponible y dice el límite que haría falta", () => {
  assert.deepEqual(creditLimitCheck({ limit: 10000, outstanding: 6000, amount: 4000 }), { ok: true, available: 4000, neededLimit: 10000 });
  assert.deepEqual(creditLimitCheck({ limit: 10000, outstanding: 6000, amount: 4500 }), { ok: false, available: 4000, neededLimit: 10500 });
  // Cliente nuevo: límite 0, toda venta al crédito pide a Master.
  assert.equal(creditLimitCheck({ limit: 0, outstanding: 0, amount: 1 }).ok, false);
});

test("assertCreditTenders: el crédito va solo, nunca mezclado", () => {
  assert.equal(assertCreditTenders([{ method: PaymentMethod.CASH }]), false);
  assert.equal(assertCreditTenders([{ method: PaymentMethod.CREDIT }]), true);
  assert.throws(() => assertCreditTenders([{ method: PaymentMethod.CREDIT }, { method: PaymentMethod.CASH }]), /sin mezclar/);
  // La retención sí va al lado del crédito.
  assert.equal(assertCreditTenders([{ method: PaymentMethod.CREDIT }, { method: PaymentMethod.RETENTION }]), true);
  assert.throws(() => assertCreditTenders([{ method: PaymentMethod.CREDIT }, { method: PaymentMethod.CREDIT }]), /sin mezclar/);
});

test("addCreditSurcharge: sube solo la línea al crédito", () => {
  const out = addCreditSurcharge([{ method: PaymentMethod.CREDIT, amount: 10000 }], new Prisma.Decimal(200));
  assert.deepEqual(out, [{ method: PaymentMethod.CREDIT, amount: 10200 }]);
  assert.deepEqual(addCreditSurcharge([{ method: PaymentMethod.CASH, amount: 500 }], new Prisma.Decimal(0)), [{ method: PaymentMethod.CASH, amount: 500 }]);
});
