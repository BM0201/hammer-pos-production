import { test } from "node:test";
import assert from "node:assert/strict";
import type { SessionPayload } from "@/types/auth";
import { getAccumulatedRetainedTx } from "@/modules/treasury/cash-monitor";
import { materialUnitCost, requestMaterialPurchase, spendRetainedCashTx } from "./material-purchase-requests-service";

test("materialUnitCost: lo pagado entre la cantidad, a 4 decimales", () => {
  assert.equal(materialUnitCost(4700, 10), 470);
  assert.equal(materialUnitCost(100, 3), 33.3333);
});

test("requestMaterialPurchase rechaza cantidad, monto y sucursal ajena antes de tocar la caja", async () => {
  const session = { userId: "u1", globalRoles: [], branchMemberships: [] } as unknown as SessionPayload;
  const base = { branchId: "b1", productId: "p1", quantity: 10, amount: 4700 };
  await assert.rejects(requestMaterialPurchase({ ...base, quantity: 0 }, session), /cantidad/);
  await assert.rejects(requestMaterialPurchase({ ...base, amount: -1 }, session), /cuánto pagaste/);
  await assert.rejects(requestMaterialPurchase(base, session), /FORBIDDEN_BRANCH/);
});

/** Sucursal con C$1,000 guardado sin depositar (un cierre retenido, sin depósitos después). */
function fakeRetainedTx() {
  const adjustments: Array<{ amount: number; createdAt: Date }> = [];
  const tx = {
    $executeRaw: async () => 0,
    systemSetting: { findUnique: async () => null },
    treasuryEntry: { findFirst: async () => null, findMany: async () => [] },
    cashDestinationDeclaration: { findMany: async () => [{ retainAwaitingDepositPortion: 1000, createdAt: new Date("2026-12-01") }] },
    operatingExpense: { findMany: async () => [] },
    bankDeposit: { findMany: async () => [] },
    retainedCashAdjustment: {
      findMany: async () => adjustments,
      create: async ({ data }: { data: { amount: number } }) => {
        const row = { id: `adj-${adjustments.length + 1}`, ...data, createdAt: new Date() };
        adjustments.push(row);
        return row;
      },
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
  return { tx, adjustments };
}

test("pagar material con lo guardado baja lo que falta depositar, y no deja gastar más de lo que hay", async () => {
  const { tx, adjustments } = fakeRetainedTx();
  const input = { branchId: "b1", reason: "Compra de material: LATA DE ARENA × 40 LATA", userId: "u1" };

  await spendRetainedCashTx(tx, { ...input, amount: 300 });
  assert.equal(adjustments[0].amount, -300);
  assert.equal((await getAccumulatedRetainedTx(tx, "b1")).accumulatedAmount, 700);

  await assert.rejects(spendRetainedCashTx(tx, { ...input, amount: 800 }), /Solo hay C\$700\.00 guardado/);
  assert.equal(adjustments.length, 1, "si no alcanza, no se anota nada");
});
