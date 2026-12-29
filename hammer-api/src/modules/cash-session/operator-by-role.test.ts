// Una sola gaveta por sucursal: quien tiene rol de caja ahí usa la caja abierta aunque la abrió otro.
import assert from "node:assert/strict";
import test from "node:test";
import type { Prisma, RoleCode } from "@prisma/client";
import { userCanOperateCashSessionTx } from "@/modules/cash-session/service";
import { canCollectSale } from "@/modules/rbac/policies";

function fakeTx(opts: { roles: RoleCode[]; operator?: boolean; disabled?: RoleCode[]; active?: boolean }) {
  return {
    user: { findUnique: async () => ({ globalRole: null, isActive: opts.active ?? true }) },
    cashSessionOperator: { findFirst: async () => (opts.operator ? { id: "op" } : null) },
    userBranchRole: { findMany: async () => opts.roles.map((roleCode) => ({ roleCode })) },
    branchRoleConfig: { findMany: async () => (opts.disabled ?? []).map((role) => ({ role })) },
  } as unknown as Prisma.TransactionClient;
}
const input = { cashSessionId: "cs", userId: "u", branchId: "b" };

test("cajera que no abrió la caja la puede usar", async () => {
  assert.equal(await userCanOperateCashSessionTx(fakeTx({ roles: ["CASHIER", "SALES"] }), input), true);
  assert.equal(await userCanOperateCashSessionTx(fakeTx({ roles: ["BRANCH_ADMIN"] }), input), true);
});

test("solo vendedora, rol de caja apagado o usuario inactivo: no", async () => {
  assert.equal(await userCanOperateCashSessionTx(fakeTx({ roles: ["SALES"] }), input), false);
  assert.equal(await userCanOperateCashSessionTx(fakeTx({ roles: ["CASHIER"], disabled: ["CASHIER"] }), input), false);
  assert.equal(await userCanOperateCashSessionTx(fakeTx({ roles: ["CASHIER"], active: false }), input), false);
});

test("operador asignado a mano sigue valiendo", async () => {
  assert.equal(await userCanOperateCashSessionTx(fakeTx({ roles: ["SALES"], operator: true }), input), true);
});

test("vendedora: registra su venta en la caja abierta solo donde no hay fila de Cobros", async () => {
  const g = globalThis as unknown as { prisma: unknown };
  const setMode = (paymentWorkflowMode: string) => { g.prisma = { branchModuleConfig: { findUnique: async () => ({ paymentWorkflowMode }) } }; };
  const sale = { ...input, sale: true };

  setMode("DIRECT_ONLY");
  assert.equal(await userCanOperateCashSessionTx(fakeTx({ roles: ["SALES"] }), sale), true);
  assert.equal(await userCanOperateCashSessionTx(fakeTx({ roles: ["SALES"] }), input), false); // mover o cerrar la caja: no
  assert.equal(await userCanOperateCashSessionTx(fakeTx({ roles: ["SALES"], disabled: ["SALES"] }), sale), false);
  assert.equal(await userCanOperateCashSessionTx(fakeTx({ roles: ["WAREHOUSE"] }), sale), false);

  setMode("HYBRID");
  assert.equal(await userCanOperateCashSessionTx(fakeTx({ roles: ["SALES"] }), sale), false);
});

test("canCollectSale: la vendedora cobra solo sin fila de Cobros; bodega nunca", () => {
  const s = (...roles: RoleCode[]) => ({ globalRoles: [], branchMemberships: roles.map((roleCode) => ({ branchId: "b", roleCode })) }) as unknown as Parameters<typeof canCollectSale>[0];
  assert.equal(canCollectSale(s("SALES"), "b", "DIRECT_ONLY"), true);
  assert.equal(canCollectSale(s("SALES"), "b", "HYBRID"), false);
  assert.equal(canCollectSale(s("SALES"), "otra", "DIRECT_ONLY"), false);
  assert.equal(canCollectSale(s("SALES", "CASHIER"), "b", "HYBRID"), true);
  assert.equal(canCollectSale(s("BRANCH_ADMIN"), "b", "HYBRID"), true);
  assert.equal(canCollectSale(s("WAREHOUSE"), "b", "DIRECT_ONLY"), false);
});
