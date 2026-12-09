import { test } from "node:test";
import assert from "node:assert/strict";
import type { SessionPayload } from "@/types/auth";
import { getAccumulatedRetainedTx } from "@/modules/treasury/cash-monitor";
import { changeMaterialPurchaseProductTx, materialUnitCost, rejectMaterialPurchaseTx, requestMaterialPurchase, spendRetainedCashTx } from "./material-purchase-requests-service";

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

/** Solicitud pendiente de compra de material (Piedrín por error) pagada con caja C$5,640. */
function fakeMaterialRequestTx(opts: { paidFrom: "CASH_BOX" | "RETAINED"; openSession: boolean }) {
  const request = {
    id: "req-1", branchId: "b1", status: "REQUESTED", referenceType: "MATERIAL_PURCHASE", requestedByUserId: "cajero",
    reason: "Compra con caja: METRO DE PIEDRIN",
    payloadJson: { paidFrom: opts.paidFrom, cashPurchaseId: opts.paidFrom === "CASH_BOX" ? "cp-1" : null, retainedAdjustmentId: opts.paidFrom === "RETAINED" ? "adj-0" : null, productId: "piedrin", productName: "METRO DE PIEDRIN", unit: "METRO", quantity: 12, amount: 5640, unitCost: 470, supplierName: "Henry Falcon" } as Record<string, unknown>,
  };
  const purchase = { id: "cp-1", description: "METRO DE PIEDRIN × 12 METRO" };
  const movements: Array<{ type: string; amount: unknown }> = [];
  const adjustments: Array<{ amount: unknown }> = [];
  const audits: Array<{ action: string }> = [];
  const tx = {
    $queryRaw: async () => [],
    approvalRequest: {
      findUniqueOrThrow: async () => ({ ...request }),
      updateMany: async ({ where, data }: { where: { status: string }; data: Record<string, unknown> }) => {
        if (where.status !== request.status) return { count: 0 };
        Object.assign(request, data);
        return { count: 1 };
      },
      update: async ({ data }: { data: Record<string, unknown> }) => Object.assign(request, data),
    },
    product: { findFirst: async ({ where }: { where: { id: string } }) => (where.id === "arena" ? { id: "arena", name: "METRO DE ARENA 100P GRANDES", unit: "METRO" } : null) },
    cashPurchase: {
      findUnique: async () => ({ ...purchase }),
      update: async ({ data }: { data: { description: string } }) => Object.assign(purchase, data),
    },
    cashSession: { findFirst: async () => (opts.openSession ? { id: "cs-1" } : null) },
    cashMovement: { create: async ({ data }: { data: { type: string; amount: unknown } }) => { movements.push(data); return data; } },
    retainedCashAdjustment: { create: async ({ data }: { data: { amount: unknown } }) => { adjustments.push(data); return data; } },
    auditLog: { create: async ({ data }: { data: { action: string } }) => { audits.push(data); return data; } },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
  return { tx, request, purchase, movements, adjustments, audits };
}

test("Master cambia Piedrín por Arena: mismo pago, cantidad y costo; la compra con caja cambia de nombre", async () => {
  const { tx, request, purchase, audits } = fakeMaterialRequestTx({ paidFrom: "CASH_BOX", openSession: true });
  const next = await changeMaterialPurchaseProductTx(tx, { requestId: "req-1", productId: "arena", actorUserId: "master" });
  assert.equal(next.productId, "arena");
  assert.equal(next.amount, 5640);
  assert.equal(next.unitCost, 470);
  assert.equal((request.payloadJson as { productName: string }).productName, "METRO DE ARENA 100P GRANDES");
  assert.equal(purchase.description, "METRO DE ARENA 100P GRANDES × 12 METRO");
  assert.ok(audits.some((a) => a.action === "MATERIAL_PURCHASE_PRODUCT_CHANGED"));
  await assert.rejects(changeMaterialPurchaseProductTx(tx, { requestId: "req-1", productId: "cemento", actorUserId: "master" }), /material suelto/);
});

test("Rechazar devuelve el dinero a la caja abierta y queda rechazada; un segundo rechazo no devuelve otra vez", async () => {
  const { tx, request, purchase, movements, adjustments } = fakeMaterialRequestTx({ paidFrom: "CASH_BOX", openSession: true });
  // Lo último es recalcular la caja abierta: aquí se corta con una señal para ver que sí se llama.
  tx.cashSession.findUniqueOrThrow = async ({ where }: { where: { id: string } }) => { throw new Error(`SYNC_CAJA:${where.id}`); };
  await assert.rejects(rejectMaterialPurchaseTx(tx, { requestId: "req-1", actorUserId: "master", reason: "Era arena, no piedrín" }), /SYNC_CAJA:cs-1/);
  assert.equal(request.status, "REJECTED");
  assert.equal(movements.length, 1);
  assert.equal(movements[0].type, "CORRECTION", "entra a la gaveta");
  assert.equal(String(movements[0].amount), "5640");
  assert.equal(adjustments.length, 0);
  assert.ok(purchase.description.startsWith("RECHAZADA · "));
  await assert.rejects(rejectMaterialPurchaseTx(tx, { requestId: "req-1", actorUserId: "master", reason: "otra vez" }), /APPROVAL_ALREADY_RESOLVED/);
  assert.equal(movements.length, 1);
});

test("Rechazar con la caja ya cerrada, o pagada con lo guardado, devuelve a lo guardado", async () => {
  for (const paidFrom of ["CASH_BOX", "RETAINED"] as const) {
    const { tx, movements, adjustments } = fakeMaterialRequestTx({ paidFrom, openSession: false });
    const result = await rejectMaterialPurchaseTx(tx, { requestId: "req-1", actorUserId: "master", reason: "Era arena" });
    assert.equal(result.returnedTo, "RETAINED");
    assert.equal(movements.length, 0);
    assert.equal(String(adjustments[0].amount), "5640");
  }
});
