import assert from "node:assert/strict";
import test from "node:test";
import { Prisma } from "@prisma/client";
import { buildTruckPaymentRows, truckPaymentSchema, truckSchema } from "@/modules/internal-freight/trucks";

const base = { payee: null, receiptNumber: null, description: "x", createdAt: new Date("2026-12-01"), branch: { code: "MGA" } };

test("camiones: cada pago dice con qué se pagó y el total suma todo", () => {
  const { rows, total } = buildTruckPaymentRows(
    [
      { ...base, id: "e1", amount: new Prisma.Decimal("1500.50"), paidAt: new Date("2026-12-10"), cashMovementId: "cm1", concept: { name: "Combustible" } },
      { ...base, id: "e2", amount: new Prisma.Decimal("15000"), paidAt: null, cashMovementId: null, concept: { name: "Cuota o alquiler de camión" } },
      { ...base, id: "e3", amount: new Prisma.Decimal("99.25"), paidAt: null, cashMovementId: null, concept: null },
    ],
    [{ expensePaymentId: "e2", account: { bankName: "BAC", accountAlias: "BAC córdobas" }, card: { label: "Visa 1234" } }],
  );
  assert.deepEqual(rows.map((r) => r.method), ["Gaveta de caja (MGA)", "Banco: BAC córdobas · Visa 1234", "Sin salida de dinero"]);
  assert.equal(rows[1].date.toISOString(), base.createdAt.toISOString());
  assert.equal(rows[2].concept, "Transporte");
  assert.equal(total, 16599.75);
});

test("camiones: pago por banco exige la cuenta; la ficha valida lo básico", () => {
  assert.equal(truckPaymentSchema.safeParse({ method: "BANK", amount: 100, conceptId: "c1" }).success, false);
  assert.equal(truckPaymentSchema.safeParse({ method: "BANK", amount: 100, conceptId: "c1", accountId: "a1" }).success, true);
  assert.equal(truckPaymentSchema.safeParse({ method: "CASH_DRAWER", amount: 0, conceptId: "c1" }).success, false);
  assert.equal(truckSchema.safeParse({ name: "" }).success, false);
  assert.equal(truckSchema.safeParse({ name: "Volquete", ownership: "RENTED", capacityUnit: "M3", capacity: 12, paymentMethod: "CREDIT" }).success, true);
});
